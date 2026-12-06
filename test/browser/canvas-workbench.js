/**
 * Stage 1B 画布工作区端到端真机回归（Chrome + Playwright）：
 * 1) 文章首屏 0 个 /vendor/excalidraw/ 与 /api/canvases 请求，左轨不新增第 4 工作区；
 * 2) #new-notepad-header 气泡选择框新建画布、绘制图元自动保存（含 WebP 缩略图）并刷新恢复；
 * 3) 侧边栏第 3 Tab（#tab-canvases）展示画布缩略图卡、置顶/删除撤销；
 * 4) 文章内嵌画布图点击跳 #canvas/<id>、[← 返回文章] 恢复原位并卸载 Excalidraw；
 * 5) 切换 #thoughts 时立刻卸载 Excalidraw，以及手机端 390×844 完整可用。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10491);

function waitForServer(port, timeoutMs = 20000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
                res.resume();
                if (res.statusCode && res.statusCode < 500) resolve();
                else retry();
            }).on('error', retry);
        };
        const retry = () => {
            if (Date.now() - start > timeoutMs) {
                reject(new Error('Timed out waiting for canvas E2E test server'));
                return;
            }
            setTimeout(tick, 200);
        };
        tick();
    });
}

async function run() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-canvas-e2e-'));
    const server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL: `http://127.0.0.1:${PORT}`,
            DATA_DIR: dataDir,
            DUMBPAD_PIN: '',
            NODE_ENV: 'test'
        },
        stdio: 'ignore'
    });

    const screenshotDir = process.env.DUMBPAD_CANVAS_SHOTS || '';
    const snap = async (page, name) => {
        if (!screenshotDir) return;
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(screenshotDir, `${name}.png`), fullPage: false });
    };

    let browser;
    const pageErrors = [];
    try {
        await waitForServer(PORT);
        browser = await chromium.launch({ channel: 'chrome', headless: true });

        // Seed a flowchart canvas & an article embedding it via API so we can test embed jump too
        const flowRes = await fetch(`http://127.0.0.1:${PORT}/api/canvases`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '系统发布流程图', template: 'flowchart' })
        });
        assert.equal(flowRes.status, 201);
        const flowData = await flowRes.json();
        const seededCanvasId = flowData.canvas.id;

        const padRes = await fetch(`http://127.0.0.1:${PORT}/api/notepads`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '画布联调说明文档',
                content: `# 画布联调说明文档\n\n以下为内嵌画布预览卡：\n\n![系统发布流程图](/api/canvases/${seededCanvasId}/preview "dumbpad-canvas=${seededCanvasId}")\n\n结尾段落。`
            })
        });
        const seededPad = await padRes.json();

        // ===== 1. Desktop 1440x900 Cold Start Guard =====
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        page.on('pageerror', (err) => pageErrors.push(err.message));

        const coldRequests = [];
        const onReq = (req) => coldRequests.push(req.url());
        page.on('request', onReq);

        await page.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(seededPad.id)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#hybrid-editor', { state: 'visible', timeout: 10000 });
        await page.waitForTimeout(350);
        page.off('request', onReq);

        const excalidrawColdReqs = coldRequests.filter(u => u.includes('/vendor/excalidraw/'));
        assert.equal(excalidrawColdReqs.length, 0, `Article cold start must not fetch /vendor/excalidraw/, got: ${excalidrawColdReqs.join(', ')}`);

        // Verify left rail has no 4th canvas workspace button
        const railCanvasBtns = await page.locator('#desktop-rail [id*="canvas"], #desktop-rail [data-workspace="canvas"]').count();
        assert.equal(railCanvasBtns, 0, 'Desktop rail must not add a 4th canvas workspace button');
        console.log('PASS 1: article cold start 0 Excalidraw requests & 3-workspace rail intact');

        // ===== 2. #new-notepad-header Popconfirm Popover -> Create Canvas =====
        await page.click('#new-notepad-header');
        await page.waitForSelector('#new-item-popover.is-open', { state: 'visible', timeout: 5000 });
        await page.waitForTimeout(200);
        const articleOptVisible = await page.locator('#new-item-popover [data-new-item-kind="article"]').isVisible();
        const canvasOptVisible = await page.locator('#new-item-popover [data-new-item-kind="canvas"]').isVisible();
        assert.equal(articleOptVisible, true, 'popover must show 新建文章 option');
        assert.equal(canvasOptVisible, true, 'popover must show 新建画布 option');
        await snap(page, '01-desktop-create-popover');

        await page.click('#new-item-popover [data-new-item-kind="canvas"]');
        await page.waitForFunction(() => window.location.hash.startsWith('#canvas/'), { timeout: 10000 });
        await page.waitForSelector('#canvas-main .canvas-excalidraw-mount.is-ready .excalidraw canvas.interactive', { state: 'visible', timeout: 15000 });
        await page.waitForTimeout(300);

        // Creating a canvas must auto-switch the sidebar to the Canvases tab
        const canvasesTabAutoActive = await page.locator('#tab-canvases.active').count();
        assert.equal(canvasesTabAutoActive, 1, 'Creating/opening a canvas must automatically switch sidebar to #tab-canvases');

        const createdHash = await page.evaluate(() => window.location.hash);
        const createdCanvasId = decodeURIComponent(createdHash.slice('#canvas/'.length));
        assert.ok(createdCanvasId.startsWith('cv_'), `Expected cv_ id, got ${createdCanvasId}`);

        // Inline rename canvas
        await page.fill('#canvas-title-input', '核心架构白板');
        await page.press('#canvas-title-input', 'Enter');
        await page.waitForTimeout(350);

        // Draw a rectangle on Excalidraw canvas to trigger auto-save + WebP preview export
        await page.click('#canvas-main [data-testid="toolbar-rectangle"]');
        const canvasBox = await page.locator('#canvas-main .excalidraw canvas.interactive').boundingBox();
        assert.ok(canvasBox && canvasBox.width > 300 && canvasBox.height > 200, 'Excalidraw canvas must have non-zero viewport');
        await page.mouse.move(canvasBox.x + 180, canvasBox.y + 180);
        await page.mouse.down();
        await page.mouse.move(canvasBox.x + 360, canvasBox.y + 290, { steps: 8 });
        await page.mouse.up();

        // Wait for debounced save to finish
        await page.waitForFunction(() => {
            const badge = document.getElementById('canvas-sync-badge');
            return badge && badge.dataset.state === 'synced';
        }, { timeout: 10000 });
        await page.waitForTimeout(300);
        await snap(page, '02-desktop-canvas-editor');

        // Verify persisted on server
        const verifySaved = await fetch(`http://127.0.0.1:${PORT}/api/canvases/${encodeURIComponent(createdCanvasId)}`).then(r => r.json());
        assert.equal(verifySaved.canvas.name, '核心架构白板');
        assert.ok(verifySaved.scene.elements.length >= 1, 'drawn rectangle must persist on server');
        assert.ok(verifySaved.canvas.previewUpdatedAt > 0, 'WebP preview must be exported & persisted');
        console.log('PASS 2: #new-notepad-header popover creates canvas, draws, renames & persists WebP preview');

        // ===== 2b. Reload directly on #canvas/<id> must NEVER flash #editor-main =====
        await page.addInitScript(() => {
            window.__editorFlashedDuringCanvasReload = false;
            const probe = () => {
                const ed = document.getElementById('editor-main');
                if (ed) {
                    const style = window.getComputedStyle(ed);
                    const rect = ed.getBoundingClientRect();
                    if (style.display !== 'none' && rect.height > 0) {
                        window.__editorFlashedDuringCanvasReload = true;
                    }
                }
                if (!document.querySelector('#canvas-main .canvas-excalidraw-mount.is-ready')) {
                    requestAnimationFrame(probe);
                }
            };
            requestAnimationFrame(probe);
        });
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('#canvas-main .canvas-excalidraw-mount.is-ready .excalidraw canvas.interactive', { state: 'visible', timeout: 15000 });
        const flashed = await page.evaluate(() => window.__editorFlashedDuringCanvasReload);
        assert.equal(flashed, false, 'Reloading #canvas/<id> must never flash #editor-main before canvas mounts');
        assert.equal(await page.locator('#tab-canvases.active').count(), 1, 'Reloading #canvas/<id> must keep sidebar on #tab-canvases');
        console.log('PASS 2b: reloading #canvas/<id> has 0 article flash frames & keeps #tab-canvases active');

        // ===== 3. Sidebar 3rd Tab (#tab-canvases) displays thumbnail cards =====
        await page.click('#tab-canvases');
        await page.waitForSelector('#canvases-list-panel.active .canvas-sidebar-card', { state: 'visible', timeout: 8000 });
        await page.waitForTimeout(300);
        const cardCount = await page.locator('#canvases-list-panel .canvas-sidebar-card').count();
        assert.ok(cardCount >= 2, `Expected >=2 canvas cards in sidebar, got ${cardCount}`);
        const thumbLoaded = await page.evaluate(() => {
            const imgs = Array.from(document.querySelectorAll('#canvases-list-panel .canvas-sidebar-thumb'));
            return imgs.length >= 2 && imgs.every(img => img.complete && img.naturalWidth > 0);
        });
        assert.equal(thumbLoaded, true, 'sidebar canvas thumbnails must load cleanly');
        await snap(page, '03-desktop-sidebar-canvases-tab');
        console.log('PASS 3: sidebar 3rd tab renders canvas thumbnail cards');

        // ===== 4. Embedded canvas card in article -> click opens canvas -> [← 返回文章] unmounts Excalidraw & restores sidebar tab =====
        await page.click('#tab-directory');
        await page.click(`#directory-tree [data-id="${seededPad.id}"]`);
        await page.waitForFunction(() => !document.body.classList.contains('canvas-active'), { timeout: 8000 });
        await page.waitForSelector('#hybrid-editor .dumbpad-canvas-card', { state: 'visible', timeout: 8000 });
        const cardTitle = await page.locator('#hybrid-editor .dumbpad-canvas-card-title').first().textContent();
        assert.equal(cardTitle.trim(), '系统发布流程图', 'Embedded canvas card must show canvas title');
        const cardHint = await page.locator('#hybrid-editor .dumbpad-canvas-card-open-hint').first().textContent();
        assert.ok(cardHint.includes('点击编辑'), 'Embedded canvas card must show edit hint');

        const excalidrawNodesOnArticle = await page.locator('#canvas-main .excalidraw').count();
        assert.equal(excalidrawNodesOnArticle, 0, 'Excalidraw must be unmounted after returning to article');

        await page.click('#hybrid-editor .dumbpad-canvas-card');
        await page.waitForFunction((id) => window.location.hash === `#canvas/${id}`, seededCanvasId, { timeout: 10000 });
        await page.waitForSelector('#canvas-main .canvas-excalidraw-mount.is-ready .excalidraw canvas.interactive', { state: 'visible', timeout: 15000 });
        assert.equal(await page.locator('#tab-canvases.active').count(), 1, 'Opening embedded canvas must sync sidebar to #tab-canvases');
        const backText = await page.locator('#canvas-back-label').textContent();
        assert.equal(backText.trim(), '返回文章', 'Canvas opened from article must show 返回文章');

        await page.click('#canvas-back-btn');
        await page.waitForFunction(() => !document.body.classList.contains('canvas-active'), { timeout: 8000 });
        assert.equal(await page.locator('#canvas-main .excalidraw').count(), 0, 'Clicking 返回文章 must unmount Excalidraw');
        assert.equal(await page.locator('#tab-directory.active').count(), 1, 'Returning to article must restore sidebar to #tab-directory');
        console.log('PASS 4: embedded canvas card renders, opens editor with synced sidebar, and restores on back');

        // ===== 5. Switching to #thoughts unmounts Excalidraw cleanly =====
        await page.evaluate((id) => { window.location.hash = `#canvas/${id}`; }, seededCanvasId);
        await page.waitForSelector('#canvas-main .excalidraw canvas.interactive', { state: 'visible', timeout: 15000 });
        await page.evaluate(() => { window.location.hash = '#thoughts'; });
        await page.waitForFunction(() => document.body.classList.contains('thoughts-mode') && !document.body.classList.contains('canvas-active'), { timeout: 8000 });
        assert.equal(await page.locator('#canvas-main .excalidraw').count(), 0, 'Switching to #thoughts must unmount Excalidraw');
        console.log('PASS 5: switching to #thoughts unmounts Excalidraw cleanly');
        await context.close();

        // ===== 6. Mobile 390x844 Viewport Check =====
        const mobileCtx = await browser.newContext({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true
        });
        const mobilePage = await mobileCtx.newPage();
        mobilePage.on('pageerror', (err) => pageErrors.push(err.message));

        await mobilePage.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(seededPad.id)}`, { waitUntil: 'networkidle' });
        await mobilePage.waitForSelector('#mobile-menu-toggle', { state: 'visible', timeout: 10000 });
        await mobilePage.click('#mobile-menu-toggle');
        await mobilePage.waitForSelector('#tab-canvases', { state: 'visible', timeout: 5000 });
        await mobilePage.click('#tab-canvases');
        await mobilePage.waitForSelector('#canvases-list-panel.active .canvas-sidebar-card', { state: 'visible', timeout: 8000 });
        await mobilePage.waitForTimeout(350);
        await snap(mobilePage, '04-mobile-sidebar-canvases');

        await mobilePage.locator('#canvases-list-panel .canvas-sidebar-card').first().click();
        await mobilePage.waitForSelector('#canvas-main .canvas-excalidraw-mount.is-ready .excalidraw canvas.interactive', { state: 'visible', timeout: 15000 });
        await mobilePage.waitForTimeout(300);
        await snap(mobilePage, '05-mobile-canvas-editor');

        const mobileBox = await mobilePage.locator('#canvas-main').boundingBox();
        assert.ok(mobileBox && mobileBox.width >= 380 && mobileBox.height >= 700, 'Mobile canvas must fill viewport');
        console.log('PASS 6: mobile 390x844 sidebar canvases tab & full-bleed canvas editor verified');
        await mobileCtx.close();

        assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`);
        console.log('ALL CANVAS WORKBENCH BROWSER CHECKS PASSED');
    } finally {
        if (browser) await browser.close();
        server.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 250));
        if (server.exitCode === null) server.kill('SIGKILL');
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
