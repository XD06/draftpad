const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19045;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';
const AGENT_SECRET = 'dp_ag_11112222333344445555666677778888';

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
    throw new Error('Timed out waiting for metadata org test server');
}

async function run() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-meta-org-'));
    // Pre-seed a legacy notepad without `status` field to verify legacy -> 'active'
    const now = Date.now();
    fs.writeFileSync(path.join(dataDir, 'notepads.json'), JSON.stringify({
        notepads: [
            { id: 'default', name: 'Default Notepad', createdAt: now - 2000, updatedAt: now - 2000 },
            { id: 'legacy-note', name: '历史旧文', createdAt: now - 1000, updatedAt: now - 1000 }
        ]
    }, null, 2));
    fs.writeFileSync(path.join(dataDir, 'default.txt'), 'Default content', 'utf8');
    fs.writeFileSync(path.join(dataDir, '历史旧文.txt'), '历史旧文包含独特关键词 legacy_marker', 'utf8');

    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_AGENT_TOKENS: `organizer:direct:${AGENT_SECRET}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        await waitForServer(child);
        const ownerHeaders = { Authorization: `Bearer ${PIN}`, Origin: BASE_URL };
        const agentHeaders = { Authorization: `Bearer ${AGENT_SECRET}`, Origin: BASE_URL };

        // 1. Legacy notepad missing status normalizes to 'active' (never floods inbox)
        const legacyRes = await request('/api/notepads/legacy-note', { headers: ownerHeaders });
        assert.strictEqual(legacyRes.response.status, 200);
        assert.strictEqual(legacyRes.body.status, 'active');
        assert.strictEqual(legacyRes.body.type, 'scratch');

        // 2. Newly created unclassified notepad defaults to 'inbox'
        const inboxCreate = await request('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ name: '随手速记', content: '一条待整理草稿 unique_inbox_kw' })
        });
        assert.strictEqual(inboxCreate.response.status, 200);
        assert.strictEqual(inboxCreate.body.status, 'inbox');
        const inboxId = inboxCreate.body.id;

        // 3. Newly created classified notepad (with projects or non-scratch type) defaults to 'active'
        const projCreate = await request('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({
                name: '项目设计书',
                type: 'project',
                projects: ['apollo'],
                content: '阿波罗计划核心架构 archive_filter_kw'
            })
        });
        assert.strictEqual(projCreate.response.status, 200);
        assert.strictEqual(projCreate.body.status, 'active');
        const projNoteId = projCreate.body.id;

        // 4. Create canvas & thought under the same project 'apollo'
        const canvasRes = await request('/api/canvases', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ name: '阿波罗流程图', template: 'flowchart', projects: ['apollo'] })
        });
        assert.strictEqual(canvasRes.response.status, 201);
        const canvasId = canvasRes.body.canvas.id;

        const thoughtRes = await request('/api/thoughts', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ text: '阿波罗发布清单要点', tags: ['release'] })
        });
        assert.strictEqual(thoughtRes.response.status, 200);
        const thoughtId = thoughtRes.body.id;

        // Attach thought to project 'apollo' via MCP update_metadata_and_keypoints
        const mcpMeta = await request('/api/mcp', {
            method: 'POST',
            headers: agentHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'update_metadata_and_keypoints',
                    arguments: { kind: 'thought', id: thoughtId, projects: ['apollo'] }
                }
            })
        });
        assert.strictEqual(mcpMeta.response.status, 200);
        assert.strictEqual(mcpMeta.body.result.isError, false);

        // 5. Cross-domain project aggregation (/api/organization/projects)
        const orgRes = await request('/api/organization/projects?project=apollo', { headers: ownerHeaders });
        assert.strictEqual(orgRes.response.status, 200);
        assert.strictEqual(orgRes.body.projects.length, 1);
        const apollo = orgRes.body.projects[0];
        assert.strictEqual(apollo.name, 'apollo');
        assert.deepStrictEqual(apollo.counts, { notepads: 1, thoughts: 1, canvases: 1 });
        assert.strictEqual(apollo.total, 3);

        // 6. Status & project filtering on GET /api/notepads
        const inboxList = await request('/api/notepads?status=inbox', { headers: ownerHeaders });
        assert.ok(inboxList.body.notepads_list.some(n => n.id === inboxId));
        assert.ok(!inboxList.body.notepads_list.some(n => n.id === 'legacy-note'), 'legacy note must not appear in inbox');

        const apolloNotes = await request('/api/notepads?project=apollo&type=project', { headers: ownerHeaders });
        assert.strictEqual(apolloNotes.body.notepads_list.length, 1);
        assert.strictEqual(apolloNotes.body.notepads_list[0].id, projNoteId);

        // 7. Archiving hides from default list & default search, revealed with includeArchived=1
        // Wait briefly for initial search indexing then verify hit before archive
        await new Promise(resolve => setTimeout(resolve, 400));
        const searchBefore = await request('/api/search?query=archive_filter_kw', { headers: ownerHeaders });
        assert.ok(searchBefore.body.results.some(r => r.id === projNoteId), 'active note must appear in default search');

        const archiveRes = await request(`/api/notepads/${projNoteId}/meta`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({ status: 'archived' })
        });
        assert.strictEqual(archiveRes.response.status, 200);
        assert.strictEqual(archiveRes.body.status, 'archived');

        const defaultList = await request('/api/notepads', { headers: ownerHeaders });
        assert.ok(!defaultList.body.notepads_list.some(n => n.id === projNoteId), 'archived note must be hidden from default list');

        const withArchivedList = await request('/api/notepads?includeArchived=1', { headers: ownerHeaders });
        assert.ok(withArchivedList.body.notepads_list.some(n => n.id === projNoteId), 'includeArchived=1 must reveal archived note');

        const searchAfterArchive = await request('/api/search?query=archive_filter_kw', { headers: ownerHeaders });
        assert.ok(!searchAfterArchive.body.results.some(r => r.id === projNoteId), 'archived note must be hidden from default search immediately');

        const searchWithArchived = await request('/api/search?query=archive_filter_kw&includeArchived=1', { headers: ownerHeaders });
        assert.ok(searchWithArchived.body.results.some(r => r.id === projNoteId), 'includeArchived=1 search must reveal archived note');

        // Project aggregation excludes archived note by default, includes with includeArchived=1
        const orgAfterArchive = await request('/api/organization/projects?project=apollo', { headers: ownerHeaders });
        assert.deepStrictEqual(orgAfterArchive.body.projects[0].counts, { notepads: 0, thoughts: 1, canvases: 1 });

        const orgIncludeArchived = await request('/api/organization/projects?project=apollo&includeArchived=1', { headers: ownerHeaders });
        assert.deepStrictEqual(orgIncludeArchived.body.projects[0].counts, { notepads: 1, thoughts: 1, canvases: 1 });

        // Canvas archive also hides from default /api/canvases
        const archiveCanvas = await request(`/api/canvases/${canvasId}`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({ status: 'archived' })
        });
        assert.strictEqual(archiveCanvas.response.status, 200);
        const defaultCanvases = await request('/api/canvases', { headers: ownerHeaders });
        assert.ok(!defaultCanvases.body.canvases.some(c => c.id === canvasId));

        console.log('test_metadata_organization: PASS');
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
