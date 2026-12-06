const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { collectCanonicalLocalFiles } = require('../scripts/backup/canonical-local-source');
const {
    MAX_LEDGER_ENTRIES,
    buildReverseEdit,
    applyLedgerRevert,
    createLedgerEntry
} = require('../scripts/coauthor/edit-ledger');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19046;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';
const AGENT_SECRET = 'dp_ag_22223333444455556666777788889999';

async function request(route, options = {}) {
    const response = await fetch(`${BASE_URL}${route}`, {
        ...options,
        headers: {
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {})
        }
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    return { response, body };
}

async function waitForServer(child) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Server exited early: ${child.exitCode}`);
        try {
            const { response } = await request('/health');
            if (response.ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Timed out waiting for edit ledger test server');
}

async function run() {
    // 1. Pure unit tests for reverse edit & conflict detection
    const before = '# 标题\n\n## 第一节\n原始内容 A。\n\n## 第二节\n原始内容 B。';
    const after = '# 标题\n\n## 第一节\nAI 修改后的内容 A。\n\n## 第二节\n原始内容 B。';
    const rev = buildReverseEdit(before, after);
    assert.strictEqual(rev.action, 'replace');
    assert.strictEqual(rev.expectedCount, 1);

    // Reverting while human edited Section B preserves Section B cleanly
    const withHumanB = '# 标题\n\n## 第一节\nAI 修改后的内容 A。\n\n## 第二节\n人类补充的内容 B+。';
    const entry = createLedgerEntry({
        beforeContent: before,
        afterContent: after,
        edits: [{ action: 'replace', target: '原始内容 A。', replacement: 'AI 修改后的内容 A。' }],
        baseVersion: 1,
        version: 2,
        actor: { id: 'agent:bot', label: 'bot' },
        summary: '更新第一节'
    });
    const reverted = applyLedgerRevert(withHumanB, entry);
    assert.strictEqual(reverted.ok, true);
    assert.ok(reverted.content.includes('原始内容 A。'), 'Section A must revert');
    assert.ok(reverted.content.includes('人类补充的内容 B+。'), 'Section B human edit must be preserved');

    // Overlapping edit in Section A triggers REVERT_CONFLICT
    const withHumanConflictA = '# 标题\n\n## 第一节\nAI 修改后人类又改了 A。\n\n## 第二节\n原始内容 B。';
    const conflictRes = applyLedgerRevert(withHumanConflictA, entry);
    assert.strictEqual(conflictRes.ok, false);
    assert.strictEqual(conflictRes.code, 'REVERT_CONFLICT');

    // 2. Full HTTP server integration test
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-ledger-'));
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_AGENT_TOKENS: `bot:direct:${AGENT_SECRET}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        await waitForServer(child);
        const ownerHeaders = { Authorization: `Bearer ${PIN}`, Origin: BASE_URL };
        const agentHeaders = { Authorization: `Bearer ${AGENT_SECRET}`, Origin: BASE_URL };

        const created = await request('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({
                name: '变更账本测试',
                type: 'project',
                content: '# 变更账本测试\n\n## 第一节\n初版内容 A。\n\n## 第二节\n初版内容 B。'
            })
        });
        assert.strictEqual(created.response.status, 200);
        const noteId = created.body.id;

        // AI edits Section A (v1 -> v2)
        const aiEdit = await request(`/api/notes/${noteId}/edits`, {
            method: 'POST',
            headers: agentHeaders,
            body: JSON.stringify({
                baseVersion: 1,
                summary: 'AI 润色第一节',
                edits: [{ action: 'replace_section', section: '第一节', text: 'AI 润色后的内容 A。' }]
            })
        });
        assert.strictEqual(aiEdit.response.status, 200);
        assert.strictEqual(aiEdit.body.version, 2);
        assert.ok(aiEdit.body.ledgerEntryId);
        const firstEntryId = aiEdit.body.ledgerEntryId;

        // Human edits Section B (v2 -> v3)
        const humanEditB = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({
                baseVersion: 2,
                action: 'replace_section',
                section: '第二节',
                text: '人类手写的第二节内容 B+。'
            })
        });
        assert.strictEqual(humanEditB.response.status, 200);
        assert.strictEqual(humanEditB.body.version, 3);

        // Revert AI edit on Section A -> v4; Section B human edit stays intact!
        const revertOk = await request(`/api/notes/${noteId}/ledger/${firstEntryId}/revert`, {
            method: 'POST',
            headers: ownerHeaders
        });
        assert.strictEqual(revertOk.response.status, 200);
        assert.strictEqual(revertOk.body.version, 4);

        const noteAfterRevert = await request(`/api/notes/${noteId}`, { headers: ownerHeaders });
        assert.ok(noteAfterRevert.body.content.includes('初版内容 A。'), 'Section A should be restored');
        assert.ok(noteAfterRevert.body.content.includes('人类手写的第二节内容 B+。'), 'Human Section B must not be clobbered');

        // Re-reverting the same entry returns 409 REVERT_CONFLICT
        const doubleRevert = await request(`/api/notes/${noteId}/ledger/${firstEntryId}/revert`, {
            method: 'POST',
            headers: ownerHeaders
        });
        assert.strictEqual(doubleRevert.response.status, 409);
        assert.strictEqual(doubleRevert.body.code, 'REVERT_CONFLICT');

        // Conflict test: AI edits Section A (v4 -> v5), then human edits Section A (v5 -> v6)
        const aiEdit2 = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: agentHeaders,
            body: JSON.stringify({
                baseVersion: 4,
                action: 'replace',
                target: '初版内容 A。',
                replacement: 'AI 第二次改写 A。'
            })
        });
        assert.strictEqual(aiEdit2.response.status, 200);
        const conflictEntryId = aiEdit2.body.ledgerEntryId;

        const humanOverlap = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({
                baseVersion: 5,
                action: 'replace',
                target: 'AI 第二次改写 A。',
                replacement: '人类已定稿的内容 A！'
            })
        });
        assert.strictEqual(humanOverlap.response.status, 200);

        const revertConflict = await request(`/api/notes/${noteId}/ledger/${conflictEntryId}/revert`, {
            method: 'POST',
            headers: ownerHeaders
        });
        assert.strictEqual(revertConflict.response.status, 409);
        assert.strictEqual(revertConflict.body.code, 'REVERT_CONFLICT');

        const notePreserved = await request(`/api/notes/${noteId}`, { headers: ownerHeaders });
        assert.ok(notePreserved.body.content.includes('人类已定稿的内容 A！'), 'conflicting revert must leave newer human prose untouched');

        // Ring buffer cap test: push 55 sequential appends and verify ledger caps at 50 entries
        const ringNote = await request('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ name: '环形上限测试', type: 'log', content: '# 日志\n' })
        });
        const ringId = ringNote.body.id;
        let version = 1;
        for (let i = 1; i <= 55; i += 1) {
            const r = await request(`/api/notes/${ringId}`, {
                method: 'PATCH',
                headers: agentHeaders,
                body: JSON.stringify({
                    baseVersion: version,
                    action: 'append',
                    text: `line-${i}\n`,
                    summary: `append-${i}`
                })
            });
            assert.strictEqual(r.response.status, 200);
            version = r.body.version;
        }
        const ledgerRes = await request(`/api/notes/${ringId}/ledger`, { headers: ownerHeaders });
        assert.strictEqual(ledgerRes.response.status, 200);
        assert.strictEqual(ledgerRes.body.total, MAX_LEDGER_ENTRIES);
        assert.strictEqual(ledgerRes.body.entries.length, MAX_LEDGER_ENTRIES);
        assert.strictEqual(ledgerRes.body.entries[0].summary, 'append-55', 'newest entry should be first');
        assert.strictEqual(ledgerRes.body.entries[MAX_LEDGER_ENTRIES - 1].summary, 'append-6', 'oldest 5 entries should be evicted');

        // Verify edit-ledger/ is included in canonical backups
        const canonical = await collectCanonicalLocalFiles(dataDir);
        assert.ok(
            canonical.some(f => f.path === `edit-ledger/notepad/${noteId}.json`),
            'canonical backup must include edit-ledger files'
        );

        console.log('test_edit_ledger_revert: PASS');
    } finally {
        child.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
