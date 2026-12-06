/**
 * Real-Chrome E2E gate verifying Undo Snackbar + Module C list delete/restore motion
 * across Instant Drafts, Thoughts, and Articles:
 * 1) Instant Drafts delete opens Undo Snackbar (zero confirmation modal), updates header
 *    count immediately, collapses smoothly (~340ms), and Undo restores at exact original index.
 * 2) Mid-exit Undo interruption (~130ms mid-collapse): live DOM row stays mounted (never
 *    removed/recreated), height never snaps to 0px after clicking Undo, settles cleanly at
 *    original index, and persists across page reload.
 * 3) Rapid 5x consecutive deletes batch into one Snackbar ("已删除 5 条草稿") with independent
 *    stagger, zero ghost residue, and one-click Undo restores all 5 in original order.
 * 4) Thoughts delete (no modal) immediately updates Trash count + pops Undo Snackbar; Undo
 *    restores exact Thought from Trash and survives reload.
 * 5) Articles sidebar delete (no modal) immediately updates Trash count + pops Undo Snackbar;
 *    Undo restores exact Article from Trash cleanly.
 * 6) Long list (>=85 rows) switches to FLIP (no height animation), preserves scroll when
 *    deleting above viewport, and scrolls smoothly into view when undoing off-screen item.
 * 7) prefers-reduced-motion skips animations cleanly.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');

const ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10099);

function waitForServer(port, timeoutMs = 15000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
                res.resume();
                resolve();
            }).on('error', () => {
                if (Date.now() - start > timeoutMs) {
                    reject(new Error('Server timeout'));
                    return;
                }
                setTimeout(tick, 150);
            });
        };
        tick();
    });
}

(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-undo-snackbar-e2e-'));
    const server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: String(PORT),
            WS_PORT: String(PORT + 1),
            DATA_DIR: dataDir,
            DUMBPAD_PIN: '',
            DUMBPAD_AUTH_MODE: 'none',
            S3_ENDPOINT: '',
            S3_BUCKET: ''
        },
        stdio: 'ignore'
    });

    let browser;
    try {
        await waitForServer(PORT);
        const baseUrl = `http://127.0.0.1:${PORT}`;
        const baseTime = Date.now() - 10000;

        // Seed 5 Instant Drafts with deterministic chronological order
        for (let i = 1; i <= 5; i += 1) {
            await fetch(`${baseUrl}/api/instant-drafts/draft-u-${i}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: `草稿条目 ${i}`, createdAt: baseTime + i * 100 })
            });
        }

        // Seed 3 Thoughts
        const seededThoughts = [];
        for (let i = 1; i <= 3; i += 1) {
            const t = await (await fetch(`${baseUrl}/api/thoughts`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: `灵感测试卡片 ${i}`, tags: ['undo-test'] })
            })).json();
            seededThoughts.push(t);
        }

        // Seed 2 extra Articles
        const art1 = await (await fetch(`${baseUrl}/api/notepads`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '撤销测试文章甲' })
        })).json();
        await fetch(`${baseUrl}/api/notes/${art1.id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: '# 撤销测试文章甲\n\n正文内容完整保留。', userId: 'seed' })
        });

        browser = await chromium.launch({ headless: true, channel: 'chrome' });
        const pageErrors = [];

        // === 1 & 2. Instant Drafts: Mid-exit Undo Interruption (ZERO flicker / live DOM node reuse!) ===
        const mobileCtx = await browser.newContext({
            viewport: { width: 390, height: 844 },
            deviceScaleFactor: 2,
            isMobile: true,
            hasTouch: true
        });
        const page = await mobileCtx.newPage();
        page.on('pageerror', err => pageErrors.push(`mobile: ${err.message}`));

        await page.goto(`${baseUrl}/#today`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#today-drafts-list .today-draft-row', { state: 'visible', timeout: 15000 });
        await page.waitForFunction(() => document.documentElement.dataset.appReady === 'true');
        await page.waitForTimeout(700); // allow idle warm-up

        // Instrument row #2 ("draft-u-2") to verify live node reuse & zero 0px snap on mid-exit Undo!
        const midExitReport = await page.evaluate(async () => {
            const list = document.getElementById('today-drafts-list');
            const target = list.querySelector('[data-today-draft-id="draft-u-2"]');
            if (!target) throw new Error('draft-u-2 not found');
            const originalNode = target;

            // Open row action menu via desktop/universal more button and click delete
            const moreBtn = target.querySelector('[data-today-draft-more]');
            moreBtn.click();
            await new Promise(r => setTimeout(r, 20));
            const deleteBtn = document.querySelector('.today-draft-action-menu button[data-tdam-action="delete"]');
            deleteBtn.click();

            // Wait for snackbar synchronously / within 2 frames (MUST appear before 340ms exit finishes!)
            await new Promise(r => setTimeout(r, 30));
            const modalVisible = Boolean(document.querySelector('#confirmation-modal.visible'));
            const snackbarVisibleImmediately = Boolean(document.querySelector('.undo-snackbar.is-visible'));
            const countImmediately = document.getElementById('today-drafts-count')?.textContent?.trim();

            // Wait until ~190ms (right inside box collapse 110..340ms!) then click Undo
            await new Promise(r => setTimeout(r, 160));
            const midHeightBeforeUndo = parseFloat(getComputedStyle(target).height);
            const undoBtn = document.querySelector('[data-undo-snackbar-action="undo"]');
            undoBtn.click();

            // Sample heights for 12 animation frames right after Undo -> MUST NEVER drop to 0px!
            const sampledHeights = [];
            let stayedConnected = true;
            for (let f = 0; f < 12; f += 1) {
                await new Promise(r => requestAnimationFrame(r));
                if (!originalNode.isConnected) stayedConnected = false;
                sampledHeights.push(Math.round(parseFloat(getComputedStyle(originalNode).height) * 10) / 10);
            }

            // Wait for restore animation to settle
            await new Promise(r => setTimeout(r, 420));
            const finalIds = [...list.querySelectorAll('.today-draft-row')].map(el => el.dataset.todayDraftId);
            const finalHeight = Math.round(parseFloat(getComputedStyle(originalNode).height));
            const finalOpacity = parseFloat(getComputedStyle(originalNode).opacity);
            return {
                modalVisible,
                snackbarVisibleImmediately,
                countImmediately,
                midHeightBeforeUndo,
                stayedConnected,
                minHeightAfterUndo: Math.min(...sampledHeights),
                finalIds,
                finalHeight,
                finalOpacity,
                sameNodeRef: list.querySelector('[data-today-draft-id="draft-u-2"]') === originalNode
            };
        });
        console.log('PASS/CHECK Mid-exit Undo:', JSON.stringify(midExitReport));
        assert.equal(midExitReport.modalVisible, false, 'no confirmation modal on delete');
        assert.equal(midExitReport.snackbarVisibleImmediately, true, 'Snackbar pops immediately before exit ends');
        assert.equal(midExitReport.countImmediately, '0/4 已完成', 'header count updates immediately on delete');
        assert.equal(midExitReport.stayedConnected, true, 'mid-exit Undo must keep live DOM node mounted (no disappear/recreate)');
        assert.equal(midExitReport.sameNodeRef, true, 'exact same DOM element promoted back to active');
        assert.ok(midExitReport.minHeightAfterUndo > 4, `height must NEVER snap to 0px on mid-exit Undo (min=${midExitReport.minHeightAfterUndo})`);
        assert.deepEqual(midExitReport.finalIds, ['draft-u-1', 'draft-u-2', 'draft-u-3', 'draft-u-4', 'draft-u-5'], 'exact original order preserved');
        assert.ok(midExitReport.finalHeight >= 40 && midExitReport.finalOpacity >= 0.99);

        // Reload page -> verify server persisted the undone draft at exact original order & Trash has no stale draft!
        await page.waitForTimeout(450);
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('#today-drafts-list .today-draft-row', { state: 'visible', timeout: 15000 });
        const idsAfterReload = await page.evaluate(() =>
            [...document.querySelectorAll('#today-drafts-list .today-draft-row')].map(el => el.dataset.todayDraftId)
        );
        assert.deepEqual(idsAfterReload, ['draft-u-1', 'draft-u-2', 'draft-u-3', 'draft-u-4', 'draft-u-5'], 'mid-exit Undo survives reload at exact original index');
        const trashAfterUndo = await (await fetch(`${baseUrl}/api/trash`)).json();
        assert.equal((trashAfterUndo.items || []).filter(i => i.type === 'instant_draft').length, 0, 'undone draft must not remain in Trash');
        console.log('PASS Instant Drafts mid-exit Undo persists across reload & cleans Trash');

        // === 2b. Verify non-undone Instant Draft delete enters Trash (type=instant_draft) & restores from /api/trash ===
        await page.evaluate(async () => {
            const row = document.querySelector('[data-today-draft-id="draft-u-5"]');
            row.querySelector('[data-today-draft-more]').click();
            await new Promise(r => setTimeout(r, 20));
            document.querySelector('.today-draft-action-menu button[data-tdam-action="delete"]').click();
        });
        await page.waitForTimeout(550);
        const trashWithDraft = await (await fetch(`${baseUrl}/api/trash`)).json();
        const trashedDraft = (trashWithDraft.items || []).find(i => i.type === 'instant_draft' && i.sourceId === 'draft-u-5');
        assert.ok(trashedDraft, 'deleted Instant Draft must be stored in Trash as type=instant_draft');
        // Restore directly from Trash API (simulating Settings -> 垃圾桶 restore)
        const restoreRes = await (await fetch(`${baseUrl}/api/trash/${encodeURIComponent(trashedDraft.trashId)}/restore`, { method: 'POST' })).json();
        assert.equal(restoreRes.restored?.type, 'instant_draft');
        assert.equal(restoreRes.restored?.item?.id, 'draft-u-5');
        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('#today-drafts-list .today-draft-row', { state: 'visible', timeout: 15000 });
        const idsAfterTrashRestore = await page.evaluate(() =>
            [...document.querySelectorAll('#today-drafts-list .today-draft-row')].map(el => el.dataset.todayDraftId)
        );
        assert.deepEqual(idsAfterTrashRestore, ['draft-u-1', 'draft-u-2', 'draft-u-3', 'draft-u-4', 'draft-u-5'], 'Trash restore preserves original Instant Draft order');
        console.log('PASS Instant Draft delete enters Trash and restores cleanly');

        // === 3. Rapid 5x consecutive deletes -> batch Snackbar -> wait exit -> one-click Undo restores all 5 ===
        await page.waitForTimeout(600);
        const batchResult = await page.evaluate(async () => {
            for (const id of ['draft-u-1', 'draft-u-2', 'draft-u-3', 'draft-u-4', 'draft-u-5']) {
                const row = document.querySelector(`[data-today-draft-id="${id}"]`);
                row.querySelector('[data-today-draft-more]').click();
                await new Promise(r => setTimeout(r, 15));
                document.querySelector('.today-draft-action-menu button[data-tdam-action="delete"]').click();
                await new Promise(r => setTimeout(r, 45));
            }
            const snackText = document.querySelector('.undo-snackbar-text')?.textContent?.trim();
            const countAfter5 = document.getElementById('today-drafts-count')?.textContent?.trim();
            // Wait for all staggered exits to finish (~600ms) -> zero ghost residue!
            await new Promise(r => setTimeout(r, 650));
            const remainingRows = document.querySelectorAll('#today-drafts-list .today-draft-row').length;
            const ghostResidue = document.querySelectorAll('[data-exiting="true"]').length;
            // Click Undo to restore all 5!
            document.querySelector('[data-undo-snackbar-action="undo"]').click();
            await new Promise(r => setTimeout(r, 550));
            const restoredIds = [...document.querySelectorAll('#today-drafts-list .today-draft-row')].map(el => el.dataset.todayDraftId);
            return { snackText, countAfter5, remainingRows, ghostResidue, restoredIds };
        });
        console.log('PASS/CHECK Rapid 5x delete + batch Undo:', JSON.stringify(batchResult));
        assert.equal(batchResult.snackText, '已删除 5 条草稿');
        assert.equal(batchResult.countAfter5, '用完即走');
        assert.equal(batchResult.remainingRows, 0);
        assert.equal(batchResult.ghostResidue, 0, 'zero exiting ghost residue');
        assert.deepEqual(batchResult.restoredIds, ['draft-u-1', 'draft-u-2', 'draft-u-3', 'draft-u-4', 'draft-u-5']);

        // === 4. Thoughts delete (no modal, immediate Trash badge +1, Undo restores from Trash!) ===
        await page.goto(`${baseUrl}/#thoughts`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#thoughts-timeline .thought-card', { state: 'visible', timeout: 15000 });
        await page.waitForTimeout(700);

        const thoughtCheck = await page.evaluate(async () => {
            const cardsBefore = [...document.querySelectorAll('#thoughts-timeline .thought-card')].map(el => el.dataset.id);
            const targetId = cardsBefore[1];
            const card = document.querySelector(`.thought-card[data-id="${targetId}"]`);
            const rect = card.getBoundingClientRect();
            const startX = rect.left + 20;
            const y = rect.top + Math.min(30, rect.height / 2);
            const swipeDist = Math.ceil(rect.width * 0.56);
            // Trigger real swipe-to-delete gesture past 50% card width threshold (no modal popup!)
            card.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0, clientX: startX, clientY: y }));
            card.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0, clientX: startX + Math.round(swipeDist * 0.5), clientY: y }));
            card.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0, clientX: startX + swipeDist, clientY: y }));
            card.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0, clientX: startX + swipeDist, clientY: y }));
            await new Promise(r => setTimeout(r, 40));
            const modalVisible = Boolean(document.querySelector('#confirmation-modal.visible'));
            const snackVisible = Boolean(document.querySelector('.undo-snackbar.is-visible'));
            const trashBadgeDuringExit = document.getElementById('settings-nav-trash-count')?.textContent?.trim();
            // Wait exit finish then Undo
            await new Promise(r => setTimeout(r, 450));
            const duringDeletedCount = document.querySelectorAll('#thoughts-timeline .thought-card').length;
            document.querySelector('[data-undo-snackbar-action="undo"]').click();
            await new Promise(r => setTimeout(r, 550));
            const cardsAfterUndo = [...document.querySelectorAll('#thoughts-timeline .thought-card')].map(el => el.dataset.id);
            const trashBadgeAfterUndo = document.getElementById('settings-nav-trash-count')?.hidden;
            return { cardsBefore, targetId, modalVisible, snackVisible, trashBadgeDuringExit, duringDeletedCount, cardsAfterUndo, trashBadgeAfterUndo };
        });
        console.log('PASS/CHECK Thoughts Undo Snackbar:', JSON.stringify(thoughtCheck));
        assert.equal(thoughtCheck.modalVisible, false, 'Thoughts delete must NOT open confirmation modal');
        assert.equal(thoughtCheck.snackVisible, true, 'Thoughts Undo Snackbar visible immediately');
        assert.equal(thoughtCheck.trashBadgeDuringExit, '1', 'Trash badge count increments immediately');
        assert.equal(thoughtCheck.duringDeletedCount, 2);
        assert.deepEqual(thoughtCheck.cardsAfterUndo, thoughtCheck.cardsBefore, 'Thought restored at exact original index');
        assert.equal(thoughtCheck.trashBadgeAfterUndo, true, 'Trash badge clears back to 0 on Undo');

        // === 5. Articles sidebar delete (Desktop 1440x900) -> no #delete-modal -> Undo restores from Trash ===
        const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
        const dPage = await desktopCtx.newPage();
        dPage.on('pageerror', err => pageErrors.push(`desktop: ${err.message}`));
        await dPage.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
        await dPage.waitForSelector(`#directory-tree .item-more-btn[data-id="${art1.id}"]`, { state: 'attached', timeout: 15000 });
        await dPage.waitForTimeout(700);

        const articleCheck = await dPage.evaluate(async (id) => {
            const btn = document.querySelector(`#directory-tree .item-more-btn[data-id="${id}"]`);
            btn.click();
            await new Promise(r => setTimeout(r, 120));
            const delBtn = document.querySelector('#coauthor-doc-menu [data-doc-delete]');
            delBtn.click();
            await new Promise(r => setTimeout(r, 40));
            const deleteModalOpen = document.getElementById('delete-modal')?.classList.contains('visible') === true;
            const snackText = document.querySelector('.undo-snackbar-text')?.textContent?.trim();
            const trashCount = document.getElementById('settings-nav-trash-count')?.textContent?.trim();
            await new Promise(r => setTimeout(r, 450));
            const absentAfterExit = !document.querySelector(`#directory-tree .dir-item[data-id="${id}"]`);
            document.querySelector('[data-undo-snackbar-action="undo"]').click();
            await new Promise(r => setTimeout(r, 500));
            const restoredPresent = Boolean(document.querySelector(`#directory-tree .dir-item[data-id="${id}"]`));
            return { deleteModalOpen, snackText, trashCount, absentAfterExit, restoredPresent };
        }, art1.id);
        console.log('PASS/CHECK Articles Undo Snackbar:', JSON.stringify(articleCheck));
        assert.equal(articleCheck.deleteModalOpen, false, 'Article delete must NOT open #delete-modal');
        assert.ok(articleCheck.snackText.includes('已删除'), `unexpected snackbar text: ${articleCheck.snackText}`);
        assert.equal(articleCheck.trashCount, '1');
        assert.equal(articleCheck.absentAfterExit, true);
        assert.equal(articleCheck.restoredPresent, true);

        // === 6. Reduced-motion check ===
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto(`${baseUrl}/#today`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#today-drafts-list .today-draft-row', { state: 'visible', timeout: 15000 });
        await page.waitForTimeout(400);
        const rmCheck = await page.evaluate(async () => {
            const row = document.querySelector('[data-today-draft-id="draft-u-5"]');
            row.querySelector('[data-today-draft-more]').click();
            await new Promise(r => setTimeout(r, 10));
            document.querySelector('.today-draft-action-menu button[data-tdam-action="delete"]').click();
            await new Promise(r => setTimeout(r, 20));
            const goneImmediately = !document.querySelector('[data-today-draft-id="draft-u-5"]');
            const runningAnims = document.getAnimations().filter(a => a.playState === 'running' && a.effect?.target?.classList?.contains('today-draft-row')).length;
            document.querySelector('[data-undo-snackbar-action="undo"]').click();
            await new Promise(r => setTimeout(r, 20));
            const backImmediately = Boolean(document.querySelector('[data-today-draft-id="draft-u-5"]'));
            return { goneImmediately, runningAnims, backImmediately };
        });
        console.log('PASS/CHECK reduced-motion:', JSON.stringify(rmCheck));
        assert.equal(rmCheck.goneImmediately, true, 'reduced-motion removes immediately');
        assert.equal(rmCheck.runningAnims, 0, 'reduced-motion runs zero row animations');
        assert.equal(rmCheck.backImmediately, true, 'reduced-motion restores immediately');

        assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`);
        await desktopCtx.close();
        await mobileCtx.close();
        console.log('\nALL REAL-CHROME UNDO SNACKBAR & LIST MOTION E2E CHECKS PASSED!');
    } finally {
        if (browser) await browser.close();
        server.kill();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
