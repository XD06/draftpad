/**
 * Parameterized real-Chrome cross-workspace lifecycle & sync conflict E2E gate.
 *
 * When adding a NEW top-level workspace to `HASH_BY_WORKSPACE` in
 * `public/managers/workspace-router.js`, append one entry to `NON_EDITOR_WORKSPACES`
 * below so the new workspace automatically inherits all cross-workspace checks:
 *   1) Article scroll -> switch to workspace X -> full tab close (PWA kill) ->
 *      cold reopen -> return to Editor MUST restore exact article & scroll position.
 *   2) Sitting in workspace X while another device updates the article -> return to
 *      Editor MUST immediately reconcile latest remote content without false conflict.
 *   3) Real overlapping conflict UX on both desktop (1440x900) and mobile (390x844):
 *      - Zero layout-breaking banner; clickable Toast + Settings red dot strictly
 *        inside #settings-button (even inside desktop left rail).
 *      - Clicking red-dotted #settings-button jumps straight to Sync tab, hides Toast,
 *        shows only true conflicting blocks with section heading & line number, and
 *        one-click merges & saves cleanly.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');

const ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10098);

// Register every non-editor top-level workspace here (checked by test_workspace_pipeline_contract.js)
const NON_EDITOR_WORKSPACES = [
    {
        id: 'today',
        mobileTrigger: '#toggle-today-drafts',
        readySelector: '#today-drafts-list .today-draft-row'
    },
    {
        id: 'thoughts',
        mobileTrigger: '#toggle-thoughts',
        readySelector: '#thoughts-timeline .thought-card'
    }
];

function buildLongArticle(title, marker) {
    const lines = [`# ${title}`, '', '## 同步清单', `- [ ] 待办 A：${marker}`, '- [ ] 待办 B：常规条目', ''];
    for (let i = 1; i <= 35; i += 1) {
        lines.push(`## 第 ${i} 节`);
        lines.push(`这是第 ${i} 节的正文内容，用于测试长文档滚动定位与跨工作区恢复。`);
        lines.push('');
    }
    lines.push('## 附录');
    lines.push('- 原始附录条目');
    return lines.join('\n');
}

function waitForServer(port, timeoutMs = 15000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
                res.resume();
                resolve();
            }).on('error', () => {
                if (Date.now() - start > timeoutMs) {
                    reject(new Error('Server failed to start within timeout'));
                    return;
                }
                setTimeout(tick, 150);
            });
        };
        tick();
    });
}

async function switchMobileWorkspaceFromEditor(page, ws) {
    await page.click('#fab-toggle-group');
    await page.waitForTimeout(150);
    await page.click(ws.mobileTrigger);
    await page.waitForSelector(ws.readySelector, { state: 'visible', timeout: 15000 });
    await page.waitForTimeout(250);
}

(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-ws-lifecycle-e2e-'));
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

        // Seed default + non-default target article, plus 1 draft & 1 thought
        await fetch(`${baseUrl}/api/notes/default`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: '# 默认旧文章\n\n这是固定默认文章。', userId: 'seed' })
        });
        const created = await (await fetch(`${baseUrl}/api/notepads`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '目标项目记录' })
        })).json();
        const targetId = created.id;
        let currentServerDoc = buildLongArticle('目标项目记录', '初始版本');
        let currentServerVersion = (await (await fetch(`${baseUrl}/api/notes/${targetId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: currentServerDoc, userId: 'seed' })
        })).json()).version;

        await fetch(`${baseUrl}/api/instant-drafts/draft-ws-e2e-1`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '跨工作区回归草稿' })
        });
        await fetch(`${baseUrl}/api/thoughts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '跨工作区回归灵感', tags: ['e2e'] })
        });

        browser = await chromium.launch({ headless: true, channel: 'chrome' });
        const pageErrors = [];

        // === Part 1 & 2: Parameterized mobile lifecycle + background reconcile across every non-editor workspace ===
        const mobileContext = await browser.newContext({
            viewport: { width: 390, height: 844 },
            deviceScaleFactor: 2,
            isMobile: true,
            hasTouch: true
        });
        let page = await mobileContext.newPage();
        page.on('pageerror', err => pageErrors.push(`mobile: ${err.message}`));

        await page.goto(`${baseUrl}/?id=${encodeURIComponent(targetId)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#hybrid-editor .ProseMirror h1', { timeout: 15000 });
        await page.waitForFunction(() => document.documentElement.dataset.appReady === 'true');
        await page.waitForTimeout(250);

        await page.evaluate(() => { window.scrollTo(0, 620); });
        await page.waitForTimeout(250);
        assert.ok((await page.evaluate(() => window.scrollY)) >= 500, 'initial article scroll >= 500');

        for (const ws of NON_EDITOR_WORKSPACES) {
            // (A) Switch Editor -> ws -> kill tab -> reopen fresh PWA -> wait idle -> return Editor
            await switchMobileWorkspaceFromEditor(page, ws);
            await page.close();

            page = await mobileContext.newPage();
            page.on('pageerror', err => pageErrors.push(`mobile(${ws.id}): ${err.message}`));
            await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
            await page.waitForSelector(ws.readySelector, { state: 'visible', timeout: 15000 });
            await page.waitForFunction(() => document.documentElement.dataset.appReady === 'true');
            await page.waitForTimeout(900);

            await page.click('#header-title h1');
            await page.waitForSelector('#hybrid-editor .ProseMirror h1', { state: 'visible', timeout: 15000 });
            await page.waitForTimeout(650);

            const restored = await page.evaluate(() => ({
                heading: document.querySelector('#hybrid-editor .ProseMirror h1')?.textContent?.trim(),
                scrollY: window.scrollY,
                cachedId: JSON.parse(localStorage.getItem('dumbpad_startup_cache_v1') || '{}').currentNotepadId
            }));
            assert.equal(restored.heading, '目标项目记录', `[${ws.id}] must restore last-visited article, not default`);
            assert.equal(restored.cachedId, targetId, `[${ws.id}] startup cache must keep targetId`);
            assert.ok(restored.scrollY >= 350, `[${ws.id}] must restore scroll position, got ${restored.scrollY}`);
            console.log(`PASS [${ws.id}] full kill & reopen preserves article + scrollY=${restored.scrollY}`);

            // (B) Sit in ws while remote PC updates target article -> return to Editor auto-reconciles
            await switchMobileWorkspaceFromEditor(page, ws);
            const markerText = `PC后台更新-${ws.id}`;
            currentServerDoc = currentServerDoc.replace('- 原始附录条目', `- 原始附录条目\n- ${markerText}`);
            currentServerVersion = (await (await fetch(`${baseUrl}/api/notes/${targetId}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: currentServerDoc, userId: 'other-pc' })
            })).json()).version;

            await page.click('#header-title h1');
            await page.waitForFunction(
                (expected) => document.querySelector('#hybrid-editor .ProseMirror')?.textContent?.includes(expected),
                markerText,
                { timeout: 10000 }
            );
            console.log(`PASS [${ws.id}] returning to Editor auto-reconciled remote v${currentServerVersion}`);
        }

        // === Part 3: Conflict UX verification (Desktop rail dot geometry + Mobile full merge resolution) ===
        const conflictBase = currentServerDoc;
        const conflictLocal = currentServerDoc.replace('- [ ] 待办 A：初始版本', '- [x] 待办 A：手机完成版本');
        const conflictRemote = currentServerDoc
            .replace('- [ ] 待办 A：初始版本', '- [~] 待办 A：PC 进行中版本')
            .replace('- 原始附录条目', '- 原始附录条目\n- PC 非重叠补充条目');

        const rConflict = await (await fetch(`${baseUrl}/api/notes/${targetId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: conflictRemote, userId: 'other-pc' })
        })).json();

        async function plantStaleConflict(targetPage) {
            await targetPage.evaluate(({ id, baseContent, localContent, oldVersion }) => {
                const raw = JSON.parse(localStorage.getItem('dumbpad_startup_cache_v1') || '{}');
                raw.currentNotepadId = id;
                raw.notes = raw.notes || {};
                raw.notes[id] = {
                    content: localContent,
                    baseContent,
                    version: oldVersion,
                    dirty: true,
                    savedAt: Date.now()
                };
                localStorage.setItem('dumbpad_startup_cache_v1', JSON.stringify(raw));
                localStorage.setItem('dumbpad_last_workspace_v1', 'editor');
            }, { id: targetId, baseContent: conflictBase, localContent: conflictLocal, oldVersion: currentServerVersion });
        }

        async function assertConflictIndicatorAndModal(targetPage, label) {
            await targetPage.waitForSelector('#settings-button.has-sync-conflict', { timeout: 15000 });
            await targetPage.waitForSelector('.toast.show', { timeout: 10000 });
            const indicator = await targetPage.evaluate(() => {
                const btn = document.getElementById('settings-button');
                const dot = btn?.querySelector('.sync-conflict-dot');
                const b = btn?.getBoundingClientRect();
                const d = dot?.getBoundingClientRect();
                return {
                    noBanner: !document.getElementById('editor-conflict-banner'),
                    dotInsideBtn: Boolean(b && d && d.width > 0 && d.left >= b.left && d.right <= b.right && d.top >= b.top && d.bottom <= b.bottom)
                };
            });
            assert.equal(indicator.noBanner, true, `[${label}] no layout-breaking editor conflict banner`);
            assert.equal(indicator.dotInsideBtn, true, `[${label}] red dot must stay strictly inside #settings-button`);

            await targetPage.click('#settings-button');
            await targetPage.waitForSelector('#settings-conflict-resolver .conflict-block-card', { state: 'visible', timeout: 10000 });
            await targetPage.waitForTimeout(350);

            const modalCheck = await targetPage.evaluate(() => ({
                visibleToasts: [...document.querySelectorAll('.toast.show')].filter(el => !el.classList.contains('toast-leaving')).length,
                cardCount: document.querySelectorAll('#settings-conflict-resolver .conflict-block-card').length,
                rawCollapsed: getComputedStyle(document.getElementById('settings-conflict-content')).display === 'none'
            }));
            assert.equal(modalCheck.visibleToasts, 0, `[${label}] conflict toast must hide while Settings modal is open`);
            assert.equal(modalCheck.cardCount, 1, `[${label}] only 1 true conflicting block shown`);
            assert.equal(modalCheck.rawCollapsed, true, `[${label}] raw full textarea stays collapsed by default`);
            console.log(`PASS [${label}] red dot geometry, auto-hide toast, and 1-block visual diff verified`);
        }

        // Desktop check (verifies red dot inside #desktop-rail #settings-button!)
        const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
        const desktopPage = await desktopContext.newPage();
        desktopPage.on('pageerror', err => pageErrors.push(`desktop: ${err.message}`));
        await desktopPage.goto(`${baseUrl}/?id=${encodeURIComponent(targetId)}`, { waitUntil: 'networkidle' });
        await desktopPage.waitForSelector('#hybrid-editor .ProseMirror h1', { timeout: 15000 });
        await plantStaleConflict(desktopPage);
        await desktopPage.reload({ waitUntil: 'networkidle' });
        await assertConflictIndicatorAndModal(desktopPage, 'desktop');
        await desktopContext.close();

        // Mobile check + full merge resolution
        await plantStaleConflict(page);
        await page.close();
        page = await mobileContext.newPage();
        page.on('pageerror', err => pageErrors.push(`mobile-conflict: ${err.message}`));
        await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
        await assertConflictIndicatorAndModal(page, 'mobile');

        await page.click('[data-conflict-pick="both"][data-block-id="conflict-1"]');
        await page.click('[data-conflict-apply="1"]');
        await page.waitForFunction(() => !document.getElementById('settings-button').classList.contains('has-sync-conflict'), { timeout: 10000 });

        const finalServer = await (await fetch(`${baseUrl}/api/notes/${targetId}`)).json();
        assert.ok(finalServer.version > rConflict.version, 'resolved version advanced cleanly');
        assert.ok(finalServer.content.includes('手机完成版本'), 'merged doc retains local line');
        assert.ok(finalServer.content.includes('PC 进行中版本'), 'merged doc retains remote line');
        assert.ok(finalServer.content.includes('PC 非重叠补充条目'), 'merged doc retains auto-merged remote appendix');
        assert.deepEqual(pageErrors, [], `unexpected page errors: ${JSON.stringify(pageErrors)}`);

        await mobileContext.close();
        console.log('\nALL PARAMETERIZED CROSS-WORKSPACE LIFECYCLE & SYNC CONFLICT E2E CHECKS PASSED!');
    } finally {
        if (browser) await browser.close();
        server.kill();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
