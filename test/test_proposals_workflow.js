const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { collectCanonicalLocalFiles } = require('../scripts/backup/canonical-local-source');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19047;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';
const PROPOSAL_AGENT_SECRET = 'dp_ag_aaaa1111bbbb2222cccc3333dddd4444';
const DIRECT_AGENT_SECRET = 'dp_ag_eeee5555ffff6666aaaa7777bbbb8888';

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
    throw new Error('Timed out waiting for proposals test server');
}

function openWebSocket(cookie) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(BASE_URL.replace(/^http/, 'ws'), {
            headers: { Origin: BASE_URL, Cookie: cookie }
        });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
    });
}

function nextSocketMessage(ws, predicate) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.off('message', onMessage);
            reject(new Error('Timed out waiting for WS message'));
        }, 3000);
        function onMessage(raw) {
            const msg = JSON.parse(String(raw));
            if (!predicate(msg)) return;
            clearTimeout(timer);
            ws.off('message', onMessage);
            resolve(msg);
        }
        ws.on('message', onMessage);
    });
}

async function run() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-proposals-'));
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_AGENT_TOKENS: `reviewer:proposal:${PROPOSAL_AGENT_SECRET},trusted:direct:${DIRECT_AGENT_SECRET}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let ws = null;
    try {
        await waitForServer(child);

        const loginRes = await fetch(`${BASE_URL}/api/verify-pin`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: BASE_URL },
            body: JSON.stringify({ pin: PIN })
        });
        assert.strictEqual(loginRes.status, 200);
        const setCookies = typeof loginRes.headers.getSetCookie === 'function'
            ? loginRes.headers.getSetCookie()
            : [loginRes.headers.get('set-cookie')].filter(Boolean);
        const cookie = setCookies.map(c => c.split(';')[0]).join('; ');
        ws = await openWebSocket(cookie);

        const ownerHeaders = { Authorization: `Bearer ${PIN}`, Origin: BASE_URL };
        const proposalAgentHeaders = { Authorization: `Bearer ${PROPOSAL_AGENT_SECRET}`, Origin: BASE_URL };
        const directAgentHeaders = { Authorization: `Bearer ${DIRECT_AGENT_SECRET}`, Origin: BASE_URL };

        // 1. Create a protected `project` note and a `scratch` note
        const projNoteRes = await request('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({
                name: '核心路线图',
                type: 'project',
                projects: ['dumbpad'],
                content: '# 核心路线图\n\n## 目标\n原定目标 v1。\n\n## 里程碑\n阶段一已完成。'
            })
        });
        assert.strictEqual(projNoteRes.response.status, 200);
        const projId = projNoteRes.body.id;

        const scratchNoteRes = await request('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({
                name: '临时草稿',
                type: 'scratch',
                content: '第一行草稿。'
            })
        });
        assert.strictEqual(scratchNoteRes.response.status, 200);
        const scratchId = scratchNoteRes.body.id;

        // 2. Scratch note: proposal-policy agent CAN append directly, but replace becomes proposal
        const scratchAppend = await request(`/api/notes/${scratchId}`, {
            method: 'PATCH',
            headers: proposalAgentHeaders,
            body: JSON.stringify({ baseVersion: 1, action: 'append', text: '\nAI 追加一行。' })
        });
        assert.strictEqual(scratchAppend.response.status, 200);
        assert.strictEqual(scratchAppend.body.version, 2);

        const scratchReplace = await request(`/api/notes/${scratchId}`, {
            method: 'PATCH',
            headers: proposalAgentHeaders,
            body: JSON.stringify({ baseVersion: 2, action: 'replace', target: '第一行草稿。', replacement: '改写第一行。' })
        });
        assert.strictEqual(scratchReplace.response.status, 202);
        assert.strictEqual(scratchReplace.body.mode, 'proposal');
        assert.strictEqual(scratchReplace.body.proposal.status, 'pending');

        // 3. Project note via MCP edit_article_content under proposal-policy agent routes to Proposal
        const wsCreatedPromise = nextSocketMessage(ws, m => m.type === 'proposals_update' && m.action === 'created');
        const mcpPropRes = await request('/api/mcp', {
            method: 'POST',
            headers: proposalAgentHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'edit_article_content',
                    arguments: {
                        noteId: projId,
                        baseVersion: 1,
                        summary: '升级核心目标至 v2',
                        citations: [{ type: 'notepad', id: scratchId }],
                        edits: [{ action: 'replace_section', section: '目标', text: '升级后的目标 v2。' }]
                    }
                }
            })
        });
        assert.strictEqual(mcpPropRes.response.status, 200);
        const mcpPropData = JSON.parse(mcpPropRes.body.result.content[0].text);
        assert.strictEqual(mcpPropData.mode, 'proposal');
        assert.strictEqual(mcpPropData.proposalCreated, true);
        const prop1Id = mcpPropData.proposal.id;
        assert.strictEqual(mcpPropData.proposal.status, 'pending');
        assert.strictEqual(mcpPropData.proposal.citations.length, 1);

        const wsCreated = await wsCreatedPromise;
        assert.strictEqual(wsCreated.proposal.id, prop1Id);

        // Verify original project note was NOT modified yet
        const projStillV1 = await request(`/api/notes/${projId}`, { headers: ownerHeaders });
        assert.strictEqual(projStillV1.body.version, 1);
        assert.ok(projStillV1.body.content.includes('原定目标 v1。'));

        // Verify MCP get_workspace_overview reports pendingProposals >= 2
        const overviewRes = await request('/api/mcp', {
            method: 'POST',
            headers: proposalAgentHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: { name: 'get_workspace_overview', arguments: {} }
            })
        });
        const overviewData = JSON.parse(overviewRes.body.result.content[0].text);
        assert.strictEqual(overviewData.counts.pendingProposals, 2);

        // 4. Proposal-policy agent CANNOT self-approve its own proposal (403)
        const selfApprove = await request(`/api/proposals/${prop1Id}/accept`, {
            method: 'POST',
            headers: proposalAgentHeaders
        });
        assert.strictEqual(selfApprove.response.status, 403);
        assert.strictEqual(selfApprove.body.code, 'PROPOSAL_APPROVAL_FORBIDDEN');

        // 5. Section-level rebase test: human edits UNRELATED section `## 里程碑` (v1 -> v2)
        const humanEditOtherSec = await request(`/api/notes/${projId}`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({
                baseVersion: 1,
                action: 'append_to_section',
                section: '里程碑',
                text: '阶段二进行中。'
            })
        });
        assert.strictEqual(humanEditOtherSec.response.status, 200);
        assert.strictEqual(humanEditOtherSec.body.version, 2);

        // Owner accepts prop1 -> succeeds via safe section rebase (v2 -> v3) + writes ledger + WS broadcasts
        const wsAcceptedPromise = nextSocketMessage(ws, m => m.type === 'proposals_update' && m.action === 'accepted');
        const acceptRes = await request(`/api/proposals/${prop1Id}/accept`, {
            method: 'POST',
            headers: ownerHeaders
        });
        assert.strictEqual(acceptRes.response.status, 200);
        assert.strictEqual(acceptRes.body.version, 3);
        assert.strictEqual(acceptRes.body.proposal.status, 'accepted');
        assert.strictEqual(acceptRes.body.ledgerEntry.proposalId, prop1Id);
        await wsAcceptedPromise;

        const projV3 = await request(`/api/notes/${projId}`, { headers: ownerHeaders });
        assert.ok(projV3.body.content.includes('升级后的目标 v2。'), 'accepted proposal edit must apply');
        assert.ok(projV3.body.content.includes('阶段二进行中。'), 'human edit in another section must survive rebase');

        // 6. Stale conflict test: submit proposal at v3 on `## 目标`, then human modifies `## 目标` (v3 -> v4)
        const stalePropCreate = await request('/api/proposals', {
            method: 'POST',
            headers: proposalAgentHeaders,
            body: JSON.stringify({
                targetType: 'notepad',
                targetId: projId,
                baseVersion: 3,
                summary: '再次修改目标',
                edits: [{ action: 'replace_section', section: '目标', text: '过期的 AI 方案 v3。' }]
            })
        });
        assert.strictEqual(stalePropCreate.response.status, 201);
        const stalePropId = stalePropCreate.body.proposal.id;

        const humanEditTargetSec = await request(`/api/notes/${projId}`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({
                baseVersion: 3,
                action: 'replace_section',
                section: '目标',
                text: '主人亲自定下的目标。'
            })
        });
        assert.strictEqual(humanEditTargetSec.response.status, 200);

        const acceptStale = await request(`/api/proposals/${stalePropId}/accept`, {
            method: 'POST',
            headers: ownerHeaders
        });
        assert.strictEqual(acceptStale.response.status, 409);
        assert.strictEqual(acceptStale.body.code, 'PROPOSAL_STALE');
        assert.strictEqual(acceptStale.body.proposal.status, 'stale');

        const projAfterStale = await request(`/api/notes/${projId}`, { headers: ownerHeaders });
        assert.ok(projAfterStale.body.content.includes('主人亲自定下的目标。'), 'stale proposal must not overwrite human edit');

        // 7. Reject workflow
        const scratchPropId = scratchReplace.body.proposal.id;
        const rejectRes = await request(`/api/proposals/${scratchPropId}/reject`, {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ reason: '保留原文措辞' })
        });
        assert.strictEqual(rejectRes.response.status, 200);
        assert.strictEqual(rejectRes.body.proposal.status, 'rejected');
        assert.strictEqual(rejectRes.body.proposal.rejectReason, '保留原文措辞');

        // 8. Direct-policy agent writes directly to project note (v4 -> v5) and records ledger
        const directEdit = await request(`/api/notes/${projId}`, {
            method: 'PATCH',
            headers: directAgentHeaders,
            body: JSON.stringify({
                baseVersion: 4,
                action: 'append_to_section',
                section: '里程碑',
                text: '信任 Agent 直写记录。'
            })
        });
        assert.strictEqual(directEdit.response.status, 200);
        assert.strictEqual(directEdit.body.version, 5);
        assert.ok(directEdit.body.ledgerEntryId);

        // 9. Canonical backup includes proposals/
        const canonical = await collectCanonicalLocalFiles(dataDir);
        assert.ok(
            canonical.some(f => f.path === `proposals/${prop1Id}.json`),
            'canonical backup must include proposal files'
        );

        // 10. Proposal sourceRefs citations + edit-before-accept (editedText)
        const citePropRes = await request('/api/proposals', {
            method: 'POST',
            headers: proposalAgentHeaders,
            body: JSON.stringify({
                targetType: 'notepad',
                targetId: projId,
                baseVersion: 5,
                summary: '依据 Thought 补充里程碑',
                sourceRefs: [
                    { kind: 'thought', id: 'th-demo-1', label: '触控笔实测反馈', excerpt: '需要在平板复测离线恢复' }
                ],
                edits: [{ action: 'append_to_section', section: '里程碑', text: 'AI 原始建议文案。' }]
            })
        });
        assert.strictEqual(citePropRes.response.status, 201);
        assert.strictEqual(citePropRes.body.proposal.citations.length, 1);
        assert.strictEqual(citePropRes.body.proposal.citations[0].type, 'thought');
        assert.strictEqual(citePropRes.body.proposal.citations[0].excerpt, '需要在平板复测离线恢复');

        const editedAccept = await request(`/api/proposals/${citePropRes.body.proposal.id}/accept`, {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ editedText: '主人微调后的里程碑文案。' })
        });
        assert.strictEqual(editedAccept.response.status, 200);
        assert.strictEqual(editedAccept.body.proposal.editedByOwner, true);
        const projV6 = await request(`/api/notes/${projId}`, { headers: ownerHeaders });
        assert.ok(projV6.body.content.includes('主人微调后的里程碑文案。'), 'editedText must be written on edit-before-accept');
        assert.ok(!projV6.body.content.includes('AI 原始建议文案。'), 'original raw text must be replaced by editedText');

        console.log('test_proposals_workflow: PASS');
    } finally {
        if (ws) ws.close();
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
