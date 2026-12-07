const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19044;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';
const AGENT_SECRET = 'dp_ag_fedcba9876543210fedcba9876543210';

async function rpc(method, params, id = 1) {
    const res = await fetch(`${BASE_URL}/api/mcp`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${AGENT_SECRET}`
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            ...(id !== null ? { id } : {}),
            method,
            ...(params !== undefined ? { params } : {})
        })
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
}

function parseToolPayload(rpcResponse) {
    assert.strictEqual(rpcResponse.status, 200);
    assert.ok(rpcResponse.body?.result?.content?.[0]?.text);
    return {
        isError: rpcResponse.body.result.isError === true,
        data: JSON.parse(rpcResponse.body.result.content[0].text)
    };
}

async function waitForServer(child) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Server exited early: ${child.exitCode}`);
        try {
            const res = await fetch(`${BASE_URL}/health`);
            if (res.ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Timed out waiting for MCP test server');
}

async function run() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-mcp-routes-'));
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_AGENT_TOKENS: `codex:direct:${AGENT_SECRET}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        await waitForServer(child);

        // 1. initialize + notifications/initialized + tools/list
        const initRes = await rpc('initialize', { protocolVersion: '2025-03-26' }, 1);
        assert.strictEqual(initRes.status, 200);
        assert.strictEqual(initRes.body.result.protocolVersion, '2025-03-26');
        assert.strictEqual(initRes.body.result.serverInfo.name, 'dumbpad-mcp');

        const notifRes = await rpc('notifications/initialized', {}, null);
        assert.strictEqual(notifRes.status, 202);

        const listRes = await rpc('tools/list', {}, 2);
        assert.strictEqual(listRes.status, 200);
        const toolNames = listRes.body.result.tools.map(t => t.name);
        assert.deepStrictEqual(toolNames, [
            'get_workspace_overview',
            'search_workspace',
            'get_document_outline',
            'read_targeted_content',
            'read_full_content',
            'capture_content',
            'update_metadata_and_keypoints',
            'edit_article_content',
            'get_edit_history'
        ]);

        // Seed a flowchart canvas via REST so MCP can inspect canvas topology
        const cvRes = await fetch(`${BASE_URL}/api/canvases`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AGENT_SECRET}` },
            body: JSON.stringify({ name: 'MCP 拓扑测试图', template: 'flowchart', projects: ['alpha'] })
        });
        const cvCreated = await cvRes.json();
        const canvasId = cvCreated.canvas.id;

        // 2. capture_content (notepad + thought + instant_draft + idempotency)
        const cap1 = parseToolPayload(await rpc('tools/call', {
            name: 'capture_content',
            arguments: {
                target: 'notepad',
                title: 'MCP 设计笔记',
                type: 'project',
                projects: ['alpha'],
                content: '# MCP 设计笔记\n\n## 核心结论\n采用纯 Express 原生 JSON-RPC 2.0 暴露 8 个工具。\n\n## 后续计划\n接入变更账本。',
                idempotencyKey: 'cap-note-1'
            }
        }, 3));
        assert.strictEqual(cap1.isError, false);
        const noteId = cap1.data.notepad.id;

        const capReplay = parseToolPayload(await rpc('tools/call', {
            name: 'capture_content',
            arguments: {
                target: 'notepad',
                title: 'MCP 设计笔记',
                content: 'ignored',
                idempotencyKey: 'cap-note-1'
            }
        }, 4));
        assert.strictEqual(capReplay.data.idempotentReplay, true);
        assert.strictEqual(capReplay.data.notepad.id, noteId);

        const capThought = parseToolPayload(await rpc('tools/call', {
            name: 'capture_content',
            arguments: { target: 'thought', content: 'MCP 验证灵感', tags: ['mcp'] }
        }, 5));
        assert.strictEqual(capThought.isError, false);

        const capDraft = parseToolPayload(await rpc('tools/call', {
            name: 'capture_content',
            arguments: { target: 'instant_draft', content: '今日即时备忘' }
        }, 6));
        assert.strictEqual(capDraft.isError, false);

        // 3. update_metadata_and_keypoints (adds keypoint without bumping note version)
        const metaKp = parseToolPayload(await rpc('tools/call', {
            name: 'update_metadata_and_keypoints',
            arguments: {
                kind: 'notepad',
                id: noteId,
                tags: ['mcp', 'architecture'],
                addKeypoints: [{
                    label: '协议定论',
                    role: 'decision',
                    quote: '采用纯 Express 原生 JSON-RPC 2.0 暴露 8 个工具。'
                }]
            }
        }, 7));
        assert.strictEqual(metaKp.isError, false);
        assert.strictEqual(metaKp.data.version, 1);
        assert.strictEqual(metaKp.data.addedKeypoints.length, 1);
        const kpId = metaKp.data.addedKeypoints[0].id;

        // 4. get_workspace_overview
        const overview = parseToolPayload(await rpc('tools/call', {
            name: 'get_workspace_overview',
            arguments: {}
        }, 8));
        assert.strictEqual(overview.isError, false);
        assert.ok(overview.data.projects.some(p => p.name === 'alpha'));
        assert.ok(overview.data.counts.canvases >= 1);

        // 5. get_document_outline (both notepad & canvas)
        const noteOutline = parseToolPayload(await rpc('tools/call', {
            name: 'get_document_outline',
            arguments: { kind: 'notepad', id: noteId }
        }, 9));
        assert.strictEqual(noteOutline.isError, false);
        assert.strictEqual(noteOutline.data.keypointsSummary.length, 1);

        const canvasOutline = parseToolPayload(await rpc('tools/call', {
            name: 'get_document_outline',
            arguments: { kind: 'canvas', id: canvasId }
        }, 10));
        assert.strictEqual(canvasOutline.isError, false);
        assert.strictEqual(canvasOutline.data.nodes.length, 3);
        assert.strictEqual(canvasOutline.data.edges.length, 2);

        // 6. read_targeted_content (section + missing section self-heal + keypoint + queryKeypoints)
        const secRead = parseToolPayload(await rpc('tools/call', {
            name: 'read_targeted_content',
            arguments: { noteId, sectionSlug: '核心结论' }
        }, 11));
        assert.strictEqual(secRead.isError, false);
        assert.ok(secRead.data.content.includes('JSON-RPC 2.0'));

        const secMissing = parseToolPayload(await rpc('tools/call', {
            name: 'read_targeted_content',
            arguments: { noteId, sectionSlug: '不存在的小节' }
        }, 12));
        assert.strictEqual(secMissing.isError, true);
        assert.strictEqual(secMissing.data.code, 'SECTION_NOT_FOUND');
        assert.ok(Array.isArray(secMissing.data.outline) && secMissing.data.outline.length >= 2);
        assert.ok(secMissing.data.recoveryHint);

        const kpRead = parseToolPayload(await rpc('tools/call', {
            name: 'read_targeted_content',
            arguments: { noteId, keypointId: kpId }
        }, 13));
        assert.strictEqual(kpRead.isError, false);
        assert.strictEqual(kpRead.data.keypoint.located.anchorStatus, 'anchored');

        const kpQuery = parseToolPayload(await rpc('tools/call', {
            name: 'read_targeted_content',
            arguments: { queryKeypoints: { project: 'alpha', role: 'decision' } }
        }, 14));
        assert.strictEqual(kpQuery.isError, false);
        assert.strictEqual(kpQuery.data.keypoints.length, 1);

        // 7. search_workspace & read_full_content
        const searchRes = parseToolPayload(await rpc('tools/call', {
            name: 'search_workspace',
            arguments: { project: 'alpha' }
        }, 15));
        assert.strictEqual(searchRes.isError, false);
        assert.ok(searchRes.data.results.some(r => r.id === noteId));
        assert.ok(searchRes.data.results.some(r => r.id === canvasId));

        const fullRes = parseToolPayload(await rpc('tools/call', {
            name: 'read_full_content',
            arguments: { kind: 'notepad', id: noteId }
        }, 16));
        assert.strictEqual(fullRes.isError, false);
        assert.ok(fullRes.data.content.includes('接入变更账本。'));

        // 8. edit_article_content (dryRun, real edit, conflict self-heal, overwrite block)
        const dryRes = parseToolPayload(await rpc('tools/call', {
            name: 'edit_article_content',
            arguments: {
                noteId,
                baseVersion: 1,
                dryRun: true,
                edits: [{ action: 'append_to_section', section: '后续计划', text: '\n补充提案队列。' }]
            }
        }, 17));
        assert.strictEqual(dryRes.isError, false);
        assert.strictEqual(dryRes.data.dryRun, true);

        const realEdit = parseToolPayload(await rpc('tools/call', {
            name: 'edit_article_content',
            arguments: {
                noteId,
                baseVersion: 1,
                summary: '追加提案队列计划',
                idempotencyKey: 'mcp-edit-1',
                edits: [{ action: 'append_to_section', section: '后续计划', text: '\n补充提案队列。' }]
            }
        }, 18));
        assert.strictEqual(realEdit.isError, false);
        assert.strictEqual(realEdit.data.version, 2);

        const staleConflict = parseToolPayload(await rpc('tools/call', {
            name: 'edit_article_content',
            arguments: {
                noteId,
                baseVersion: 1,
                edits: [{ action: 'append', text: '\nstale' }]
            }
        }, 19));
        assert.strictEqual(staleConflict.isError, true);
        assert.strictEqual(staleConflict.data.code, 'VERSION_CONFLICT');
        assert.strictEqual(staleConflict.data.currentVersion, 2);
        assert.ok(staleConflict.data.recoveryHint);

        const overwriteErr = parseToolPayload(await rpc('tools/call', {
            name: 'edit_article_content',
            arguments: {
                noteId,
                baseVersion: 2,
                edits: [{ action: 'overwrite', text: 'bad' }]
            }
        }, 20));
        assert.strictEqual(overwriteErr.isError, true);
        assert.strictEqual(overwriteErr.data.code, 'AGENT_OVERWRITE_FORBIDDEN');

        // 9. Verify scripts/mcp-stdio-bridge.js end-to-end over real stdin/stdout
        const bridgeOutput = await new Promise((resolve, reject) => {
            const bridge = spawn(process.execPath, ['scripts/mcp-stdio-bridge.js'], {
                cwd: ROOT,
                env: {
                    ...process.env,
                    DUMBPAD_URL: BASE_URL,
                    DUMBPAD_AGENT_TOKEN: AGENT_SECRET
                },
                stdio: ['pipe', 'pipe', 'pipe']
            });
            let stdout = '';
            let stderr = '';
            bridge.stdout.on('data', chunk => { stdout += chunk.toString(); });
            bridge.stderr.on('data', chunk => { stderr += chunk.toString(); });
            bridge.on('error', reject);
            bridge.on('close', code => {
                if (code !== 0) return reject(new Error(`Bridge exited ${code}: ${stderr}`));
                resolve(stdout.trim());
            });
            bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: {} }) + '\n');
            bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            bridge.stdin.end();
        });
        const bridgeFrame = JSON.parse(bridgeOutput);
        assert.strictEqual(bridgeFrame.id, 99);
        assert.strictEqual(bridgeFrame.result.serverInfo.name, 'dumbpad-mcp');

        const editHistory = parseToolPayload(await rpc('tools/call', {
            name: 'get_edit_history',
            arguments: { noteId, limit: 10 }
        }, 16));
        assert.strictEqual(editHistory.isError, false);
        assert.strictEqual(editHistory.data.noteId, noteId);
        assert.ok(Array.isArray(editHistory.data.entries), 'get_edit_history must return entries array');
        assert.ok(Array.isArray(editHistory.data.rejectedProposals), 'get_edit_history must return rejectedProposals array');

        console.log('test_mcp_routes: PASS');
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
