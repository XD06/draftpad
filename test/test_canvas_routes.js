const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { degradeCanvasImagesForShare } = require('../scripts/share-renderer');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19037;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';

async function request(route, options = {}, cookie = '') {
    const headers = {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(options.headers || {})
    };
    const response = await fetch(`${BASE_URL}${route}`, { ...options, headers });
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        return { response, body: await response.json() };
    }
    return { response, buffer: Buffer.from(await response.arrayBuffer()) };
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
    throw new Error('Timed out waiting for canvas test server');
}

function openWebSocket(cookie) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(BASE_URL.replace(/^http/, 'ws'), {
            headers: {
                Origin: BASE_URL,
                ...(cookie ? { Cookie: cookie } : {})
            }
        });
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
    });
}

function nextSocketMessage(ws, predicate) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.off('message', onMessage);
            reject(new Error('Timed out waiting for canvas WS message'));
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
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-canvas-routes-'));
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_SHARE_SECRET: 'canvas-route-test-secret'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });

    let ws = null;
    try {
        await waitForServer(child);

        // 1. Auth gate blocks unauthenticated requests
        const unauth = await request('/api/canvases');
        assert.strictEqual(unauth.response.status, 401, 'unauthenticated /api/canvases must return 401');

        // Login with PIN
        const loginRes = await fetch(`${BASE_URL}/api/verify-pin`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: BASE_URL },
            body: JSON.stringify({ pin: PIN })
        });
        assert.strictEqual(loginRes.status, 200, 'PIN login must succeed');
        const setCookies = typeof loginRes.headers.getSetCookie === 'function'
            ? loginRes.headers.getSetCookie()
            : [loginRes.headers.get('set-cookie')].filter(Boolean);
        const cookie = setCookies.map(c => c.split(';')[0]).join('; ');
        assert.ok(cookie.length > 0, 'login must return session cookie');

        ws = await openWebSocket(cookie);

        // 2. Create flowchart canvas & receive WS broadcast
        const createWsPromise = nextSocketMessage(ws, m => m.type === 'canvas_change' && m.action === 'create');
        const created = await request('/api/canvases', {
            method: 'POST',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({ name: '订单状态流转', template: 'flowchart', projects: ['commerce'], tags: ['arch'] })
        }, cookie);
        assert.strictEqual(created.response.status, 201);
        assert.strictEqual(created.body.version, 1);
        const canvasId = created.body.canvas.id;
        assert.ok(canvasId.startsWith('cv_'));
        assert.strictEqual(created.body.canvas.type, 'flowchart');
        const createWs = await createWsPromise;
        assert.strictEqual(createWs.canvasId, canvasId);

        // 3. List & filter
        const listAll = await request('/api/canvases', {}, cookie);
        assert.strictEqual(listAll.response.status, 200);
        assert.strictEqual(listAll.body.canvases.length, 1);

        const listFiltered = await request('/api/canvases?kind=flowchart&project=commerce', {}, cookie);
        assert.strictEqual(listFiltered.body.canvases.length, 1);

        // 4. Preview placeholder SVG before WebP uploaded
        const placeholderRes = await request(`/api/canvases/${canvasId}/preview`, {}, cookie);
        assert.strictEqual(placeholderRes.response.status, 200);
        assert.ok((placeholderRes.response.headers.get('content-type') || '').includes('image/svg+xml'));
        assert.ok(placeholderRes.buffer.toString('utf8').includes('订单状态流转'));

        // 5. PUT scene update + WebP preview + mutationId idempotency + lightweight WS
        const updatedScene = {
            ...created.body.scene,
            elements: [
                ...created.body.scene.elements,
                { id: 'note_extra', type: 'text', text: '关键节点 Kafka 队列', containerId: null, isDeleted: false }
            ]
        };
        const fakeWebp = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ');
        const updateWsPromise = nextSocketMessage(ws, m => m.type === 'canvas_update' && m.canvasId === canvasId);
        const putRes = await request(`/api/canvases/${canvasId}`, {
            method: 'PUT',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({
                baseVersion: 1,
                mutationId: 'mut-001',
                scene: updatedScene,
                previewWebpBase64: `data:image/webp;base64,${fakeWebp.toString('base64')}`
            })
        }, cookie);
        assert.strictEqual(putRes.response.status, 200);
        assert.strictEqual(putRes.body.version, 2);

        const updateWs = await updateWsPromise;
        assert.strictEqual(updateWs.version, 2);
        assert.strictEqual(updateWs.scene, undefined, 'WS canvas_update must stay lightweight without scene payload');

        // Idempotent retry with same mutationId returns 200 version 2 instead of 409
        const retryRes = await request(`/api/canvases/${canvasId}`, {
            method: 'PUT',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({
                baseVersion: 1,
                mutationId: 'mut-001',
                scene: updatedScene
            })
        }, cookie);
        assert.strictEqual(retryRes.response.status, 200);
        assert.strictEqual(retryRes.body.version, 2);

        // Stale baseVersion with new mutationId triggers 409 conflict with server scene
        const conflictRes = await request(`/api/canvases/${canvasId}`, {
            method: 'PUT',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({
                baseVersion: 1,
                mutationId: 'mut-002',
                scene: updatedScene
            })
        }, cookie);
        assert.strictEqual(conflictRes.response.status, 409);
        assert.strictEqual(conflictRes.body.code, 'VERSION_CONFLICT');
        assert.strictEqual(conflictRes.body.currentVersion, 2);
        assert.ok(conflictRes.body.scene && Array.isArray(conflictRes.body.scene.elements));

        // WebP preview + ETag 304
        const webpRes = await request(`/api/canvases/${canvasId}/preview`, {}, cookie);
        assert.strictEqual(webpRes.response.status, 200);
        assert.strictEqual(webpRes.response.headers.get('content-type'), 'image/webp');
        const etag = webpRes.response.headers.get('etag');
        assert.ok(etag);
        const notMod = await request(`/api/canvases/${canvasId}/preview`, {
            headers: { 'If-None-Match': etag }
        }, cookie);
        assert.strictEqual(notMod.response.status, 304);

        // 5b. Large inline image in scene.files (>= 64KB) is auto-externalized to /api/assets/<id>/original & deduplicated
        const largePngBuffer = Buffer.alloc(72 * 1024, 0x42);
        const largeDataUrl = `data:image/png;base64,${largePngBuffer.toString('base64')}`;
        const sceneWithLargeImage = {
            ...updatedScene,
            elements: [
                ...updatedScene.elements,
                { id: 'img_elem_1', type: 'image', fileId: 'file_big_1', isDeleted: false }
            ],
            files: {
                file_big_1: {
                    id: 'file_big_1',
                    mimeType: 'image/png',
                    dataURL: largeDataUrl,
                    created: Date.now()
                }
            }
        };
        const extPut = await request(`/api/canvases/${canvasId}`, {
            method: 'PUT',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({
                baseVersion: 2,
                mutationId: 'mut-ext-1',
                scene: sceneWithLargeImage
            })
        }, cookie);
        assert.strictEqual(extPut.response.status, 200);
        assert.strictEqual(extPut.body.version, 3);
        const extRef = extPut.body.externalizedFiles?.file_big_1;
        assert.ok(extRef && extRef.assetId && extRef.url === `/api/assets/${extRef.assetId}/original`,
            'large canvas image should return externalized asset reference');

        const reloadedExt = await request(`/api/canvases/${canvasId}`, {}, cookie);
        assert.strictEqual(reloadedExt.response.status, 200);
        const persistedFile = reloadedExt.body.scene.files?.file_big_1;
        assert.ok(persistedFile, 'persisted scene keeps file metadata entry');
        assert.strictEqual(persistedFile.dataURL, undefined, 'heavy inline base64 must be stripped from persisted scene.json');
        assert.strictEqual(persistedFile.assetId, extRef.assetId);
        assert.strictEqual(persistedFile.url, extRef.url);

        // Fetch externalized binary via asset route
        const fetchedImg = await request(extRef.url, {}, cookie);
        assert.strictEqual(fetchedImg.response.status, 200);
        assert.strictEqual(fetchedImg.buffer.length, largePngBuffer.length);
        assert.ok(fetchedImg.buffer.equals(largePngBuffer), 'externalized image bytes roundtrip intact');

        // Re-uploading the same image under a second fileId deduplicates to the same assetId
        const dedupePut = await request(`/api/canvases/${canvasId}`, {
            method: 'PUT',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({
                baseVersion: 3,
                mutationId: 'mut-ext-2',
                scene: {
                    ...reloadedExt.body.scene,
                    files: {
                        ...reloadedExt.body.scene.files,
                        file_big_2: {
                            id: 'file_big_2',
                            mimeType: 'image/png',
                            dataURL: largeDataUrl,
                            created: Date.now()
                        }
                    }
                }
            })
        }, cookie);
        assert.strictEqual(dedupePut.response.status, 200);
        assert.strictEqual(dedupePut.body.externalizedFiles?.file_big_2?.assetId, extRef.assetId,
            'identical large image must deduplicate to existing assetId');

        // 6. Projection endpoint
        const proj = await request(`/api/canvases/${canvasId}/projection`, {}, cookie);
        assert.strictEqual(proj.response.status, 200);
        assert.strictEqual(proj.body.nodes.length, 4);
        assert.ok(proj.body.searchableText.includes('Kafka'));

        // 7. Global search finds canvas by projected text
        const searchRes = await request('/api/search?q=Kafka&scope=canvases', {}, cookie);
        assert.strictEqual(searchRes.response.status, 200);
        assert.strictEqual(searchRes.body.results.length, 1);
        assert.strictEqual(searchRes.body.results[0].type, 'canvas');
        assert.strictEqual(searchRes.body.results[0].id, canvasId);

        const searchAll = await request('/api/search?q=Kafka&scope=all', {}, cookie);
        assert.ok(searchAll.body.results.some(r => r.type === 'canvas' && r.id === canvasId));

        // 8. PATCH pin + rename
        const patchRes = await request(`/api/canvases/${canvasId}`, {
            method: 'PATCH',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({ name: '核心订单流转图', pinned: true })
        }, cookie);
        assert.strictEqual(patchRes.response.status, 200);
        assert.strictEqual(patchRes.body.canvas.pinned, true);
        assert.strictEqual(patchRes.body.canvas.name, '核心订单流转图');

        // 9. DELETE soft-deletes to Trash & restore brings it back
        const delRes = await request(`/api/canvases/${canvasId}`, {
            method: 'DELETE',
            headers: { Origin: BASE_URL }
        }, cookie);
        assert.strictEqual(delRes.response.status, 200);
        assert.ok(delRes.body.trashId);

        const afterDel = await request(`/api/canvases/${canvasId}`, {}, cookie);
        assert.strictEqual(afterDel.response.status, 404);

        const restoreWsPromise = nextSocketMessage(ws, m => m.type === 'canvas_change' && m.action === 'restore');
        const restoreRes = await request(`/api/trash/${delRes.body.trashId}/restore`, {
            method: 'POST',
            headers: { Origin: BASE_URL }
        }, cookie);
        assert.strictEqual(restoreRes.response.status, 200);
        assert.strictEqual(restoreRes.body.restored.type, 'canvas');
        const restoreWs = await restoreWsPromise;
        assert.strictEqual(restoreWs.canvasId, canvasId);

        const afterRestore = await request(`/api/canvases/${canvasId}`, {}, cookie);
        assert.strictEqual(afterRestore.response.status, 200);

        // 10. Share renderer degrades canvas preview embeds into privacy card
        const shareHtml = degradeCanvasImagesForShare(
            `<p><img src="/api/canvases/${canvasId}/preview" alt="核心订单流转图" title="dumbpad-canvas=${canvasId}"></p>`
        );
        assert.ok(!shareHtml.includes('<img'), 'share page must not emit <img> for private canvas preview');
        assert.ok(shareHtml.includes('画布预览仅登录后可见'));
        assert.ok(shareHtml.includes('核心订单流转图'));

        console.log('test_canvas_routes: PASS');
    } finally {
        if (ws) ws.close();
        child.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
        fs.rmSync(dataDir, { recursive: true, force: true });
        if (stderr && process.env.DEBUG) console.error(stderr);
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
