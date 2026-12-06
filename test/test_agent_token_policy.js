const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseAgentTokens } = require('../config');
const { createIdempotencyStore } = require('../scripts/coauthor/idempotency-store');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19043;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';
const AGENT_SECRET = 'dp_ag_0123456789abcdef0123456789abcdef';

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
    throw new Error('Timed out waiting for agent token test server');
}

async function run() {
    // 1. Unit test parseAgentTokens
    const parsed = parseAgentTokens(`claude:direct:${AGENT_SECRET},bad:short:1234,evil:admin:${AGENT_SECRET}`);
    assert.strictEqual(parsed.length, 1);
    assert.strictEqual(parsed[0].name, 'claude');
    assert.strictEqual(parsed[0].writePolicy, 'direct');

    // 2. Unit test idempotency store LRU & TTL
    let now = 1000;
    const store = createIdempotencyStore({ ttlMs: 500, maxEntries: 2, now: () => now });
    store.set('k1', { v: 1 });
    store.set('k2', { v: 2 });
    assert.deepStrictEqual(store.get('k1'), { v: 1 });
    store.set('k3', { v: 3 }); // evicts k2 (LRU)
    assert.strictEqual(store.get('k2'), null);
    assert.deepStrictEqual(store.get('k1'), { v: 1 });
    now += 600;
    assert.strictEqual(store.get('k1'), null, 'expired entry must return null');

    // 3. Integration test with DUMBPAD_AGENT_TOKENS & PIN
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-agent-policy-'));
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_AGENT_TOKENS: `claude:direct:${AGENT_SECRET}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        await waitForServer(child);

        const agentHeaders = { Authorization: `Bearer ${AGENT_SECRET}`, Origin: BASE_URL };
        const ownerHeaders = { Authorization: `Bearer ${PIN}`, Origin: BASE_URL };

        // Unauthenticated fails 401
        const unauth = await request('/api/notepads');
        assert.strictEqual(unauth.response.status, 401);

        // Agent token authenticates cleanly without PIN
        const createNote = await request('/api/notepads', {
            method: 'POST',
            headers: agentHeaders,
            body: JSON.stringify({
                name: '运维日志',
                type: 'log',
                projects: ['infra'],
                content: '# 运维日志\n\n## 今日记录\n初始日志。'
            })
        });
        assert.strictEqual(createNote.response.status, 200);
        const noteId = createNote.body.id;

        // Sidecar meta update does NOT bump version
        const metaRes = await request(`/api/notepads/${noteId}/meta`, {
            method: 'PATCH',
            headers: agentHeaders,
            body: JSON.stringify({ projects: ['infra', 'ops'], tags: ['prod'] })
        });
        assert.strictEqual(metaRes.response.status, 200);
        assert.strictEqual(metaRes.body.version, 1, 'sidecar meta update must not bump note version');
        assert.deepStrictEqual(metaRes.body.projects, ['infra', 'ops']);

        // Agent overwrite is permanently forbidden (403)
        const overwriteRes = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: agentHeaders,
            body: JSON.stringify({ action: 'overwrite', text: 'wiped', baseVersion: 1 })
        });
        assert.strictEqual(overwriteRes.response.status, 403);
        assert.strictEqual(overwriteRes.body.code, 'AGENT_OVERWRITE_FORBIDDEN');

        // Log document blocks replace for agent (403 LOG_APPEND_ONLY)
        const replaceLogRes = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: agentHeaders,
            body: JSON.stringify({ action: 'replace', target: '初始日志。', replacement: '篡改', baseVersion: 1 })
        });
        assert.strictEqual(replaceLogRes.response.status, 403);
        assert.strictEqual(replaceLogRes.body.code, 'LOG_APPEND_ONLY');

        // Agent append with Idempotency-Key succeeds once and replays cleanly
        const append1 = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: { ...agentHeaders, 'Idempotency-Key': 'append-log-1' },
            body: JSON.stringify({ action: 'append', text: '\n第二条日志。', baseVersion: 1 })
        });
        assert.strictEqual(append1.response.status, 200);
        assert.strictEqual(append1.body.version, 2);

        const appendReplay = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: { ...agentHeaders, 'Idempotency-Key': 'append-log-1' },
            body: JSON.stringify({ action: 'append', text: '\n第二条日志。', baseVersion: 1 })
        });
        assert.strictEqual(appendReplay.response.status, 200);
        assert.strictEqual(appendReplay.body.version, 2);

        const noteAfter = await request(`/api/notes/${noteId}`, { headers: agentHeaders });
        assert.strictEqual((noteAfter.body.content.match(/第二条日志。/g) || []).length, 1, 'idempotent retry must not duplicate append');

        // Agent blocked from DELETE /api/trash and /api/data-management/*
        const delTrash = await request('/api/trash', { method: 'DELETE', headers: agentHeaders });
        assert.strictEqual(delTrash.response.status, 403);
        assert.strictEqual(delTrash.body.code, 'AGENT_FORBIDDEN');

        const dataMgmt = await request('/api/data-management/status', { headers: agentHeaders });
        assert.strictEqual(dataMgmt.response.status, 403);
        assert.strictEqual(dataMgmt.body.code, 'AGENT_FORBIDDEN');

        // Owner PIN is still allowed to overwrite
        const ownerOverwrite = await request(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({ action: 'overwrite', text: '# 运维日志\n\n## 今日记录\n主人重置。', baseVersion: 2 })
        });
        assert.strictEqual(ownerOverwrite.response.status, 200);
        assert.strictEqual(ownerOverwrite.body.version, 3);

        // Keypoint CRUD does NOT bump version
        const kpCreate = await request(`/api/notes/${noteId}/keypoints`, {
            method: 'POST',
            headers: agentHeaders,
            body: JSON.stringify({ label: '重置记录', role: 'fact', quote: '主人重置。' })
        });
        assert.strictEqual(kpCreate.response.status, 201);
        assert.strictEqual(kpCreate.body.keypoint.located.anchorStatus, 'anchored');

        const outlineRes = await request(`/api/notes/${noteId}/outline`, { headers: agentHeaders });
        assert.strictEqual(outlineRes.body.version, 3, 'keypoint creation must not bump version');
        assert.strictEqual(outlineRes.body.keypointsSummary.length, 1);

        console.log('test_agent_token_policy: PASS');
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
