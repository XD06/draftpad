/**
 * 桌面与平板全工作区（文章 / 即时草稿 / Thoughts）及移动端未受侵扰真机回归（Chrome + playwright）。
 * 验证 PC 1440 / 窄桌面 1060 / 平板横屏 1024 / 平板竖屏 820 / 手机 390 全部档位与主题切换。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10481);

function waitForServer(port, timeoutMs = 20000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
                res.resume();
                if (res.statusCode && res.statusCode < 500) resolve();
                else retry();
            }).on('error', retry);
        };
        const retry = () => {
            if (Date.now() - start > timeoutMs) {
                reject(new Error('Timed out waiting for test server'));
                return;
            }
            setTimeout(tick, 200);
        };
        tick();
    });
}

async function run() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-workbench-'));
    const server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            WS_PORT: String(PORT + 1),
            DATA_DIR: dataDir,
            DUMBPAD_PIN: '',
            NODE_ENV: 'test'
        },
        stdio: 'ignore'
    });

    const screenshotDir = process.env.DUMBPAD_WORKBENCH_SHOTS || '';
    const snap = async (page, name) => {
        if (!screenshotDir) return;
        fs.mkdirSync(screenshotDir, { recursive: true });
        await page.screenshot({ path: path.join(screenshotDir, `${name}.png`), fullPage: false });
    };

    let browser;
    const errors = [];
    try {
        await waitForServer(PORT);
        browser = await chromium.launch({ channel: 'chrome', headless: true });

        // Seed articles + drafts + thoughts via API cleanly
        const seedRes = await fetch(`http://127.0.0.1:${PORT}/api/notepads`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '工作台架构验证文档',
                content: '# 工作台架构验证\n\n## 一、核心设计\n\n- 极窄左竖轨 44px\n- 左右栏可折叠与拖拽调宽\n- 边到边通栏画布\n\n> 引用块与清单对齐检查\n\n## 二、跨工作区整合\n\n即时草稿与 Thoughts 共用一致导航体验。'
            })
        });
        const seededPad = await seedRes.json();

        await fetch(`http://127.0.0.1:${PORT}/api/instant-drafts/draft-wb-1`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '桌面端即时草稿测试条目 1', completed: false })
        });
        await fetch(`http://127.0.0.1:${PORT}/api/thoughts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                text: '桌面端单列 Thoughts 检视器主卡：验证 Inspector 与标签折叠',
                tags: ['Work', 'UI', 'Tag01', 'Tag02', 'Tag03', 'Tag04', 'Tag05', 'Tag06', 'Tag07', 'Tag08', 'Tag09', 'Tag10']
            })
        });
        await fetch(`http://127.0.0.1:${PORT}/api/thoughts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '桌面端单列 Thoughts 次卡：用于验证右侧关联检视', tags: ['Note'] })
        });

        // 1. Desktop Wide (1440x900)
        const ctx1440 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx1440.newPage();
        page.on('pageerror', (e) => errors.push(`[1440 pageerror] ${e.message}`));

        await page.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(seededPad.id)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('.tiptap');
        await page.waitForTimeout(300);

        const wideGeom = await page.evaluate(() => {
            const rail = document.getElementById('desktop-rail').getBoundingClientRect();
            const left = document.getElementById('sidebar-left').getBoundingClientRect();
            const center = document.getElementById('desktop-center-column').getBoundingClientRect();
            const right = document.getElementById('sidebar-right').getBoundingClientRect();
            const topbar = document.getElementById('desktop-center-topbar').getBoundingClientRect();
            const editorMain = document.getElementById('editor-main');
            const editorRect = editorMain.getBoundingClientRect();
            const card = document.querySelector('.tiptap');
            const tocHeading = document.querySelector('.sidebar-right .article-toc-heading').getBoundingClientRect();
            const dirSearch = document.getElementById('directory-search-toggle').getBoundingClientRect();
            const newNoteBtn = document.getElementById('new-notepad-header').getBoundingClientRect();
            const headerButtons = [...document.querySelectorAll('#desktop-center-topbar button:not([hidden])')]
                .map(b => {
                    const r = b.getBoundingClientRect();
                    return { id: b.id, x: r.x, y: r.y, right: r.right, width: r.width, height: r.height };
                })
                .filter(b => b.width > 0 && b.height > 0);
            let maxRight = 0;
            let overlap = false;
            for (const b of headerButtons) {
                if (b.x < maxRight - 1) overlap = true;
                maxRight = Math.max(maxRight, b.right);
            }
            return {
                overflowX: document.documentElement.scrollWidth > window.innerWidth,
                railW: Math.round(rail.width),
                leftW: Math.round(left.width),
                centerW: Math.round(center.width),
                rightW: Math.round(right.width),
                topbarH: Math.round(topbar.height),
                editorTop: Math.round(editorRect.top),
                editorBottom: Math.round(editorRect.bottom),
                winH: window.innerHeight,
                editorBg: getComputedStyle(editorMain).backgroundColor,
                cardBorderTopWidth: parseFloat(getComputedStyle(card).borderTopWidth),
                cardShadow: getComputedStyle(card).boxShadow,
                tocHeadingHeight: Math.round(tocHeading.height),
                leftHeaderActionsAligned: dirSearch.right <= newNoteBtn.left + 1 && newNoteBtn.right >= left.right - 20,
                overlap,
                floatingHidden: getComputedStyle(document.querySelector('.floating-actions')).display === 'none',
                headerHidden: getComputedStyle(document.querySelector('header')).display === 'none'
            };
        });

        assert.equal(wideGeom.overflowX, false, '1440px has no horizontal overflow');
        assert.equal(wideGeom.railW, 44, 'desktop rail must be 44px');
        assert(wideGeom.leftW >= 240 && wideGeom.leftW <= 270, `left pane width unexpected: ${wideGeom.leftW}`);
        assert(wideGeom.rightW >= 240 && wideGeom.rightW <= 270, `right pane width unexpected: ${wideGeom.rightW}`);
        assert.equal(wideGeom.topbarH, 44, 'center topbar must be 44px');
        assert.equal(wideGeom.editorTop, 44, 'edge-to-edge canvas begins directly at y=44px');
        assert(Math.abs(wideGeom.editorBottom - wideGeom.winH) <= 2,
            `desktop editor canvas must reach full viewport bottom (${wideGeom.editorBottom} vs ${wideGeom.winH})`);
        assert.equal(wideGeom.cardBorderTopWidth, 0, 'edge-to-edge card removes outer box border');
        assert.equal(wideGeom.cardShadow, 'none', 'edge-to-edge card removes box-shadow');
        assert(wideGeom.tocHeadingHeight <= 24, `TOC heading must not wrap vertically, got ${wideGeom.tocHeadingHeight}px`);
        assert.equal(wideGeom.leftHeaderActionsAligned, true, 'left sidebar actions should align right with search left and new-note right');
        assert.equal(wideGeom.overlap, false, 'topbar buttons must never overlap');
        assert.equal(wideGeom.floatingHidden, true, 'mobile floating pill stays hidden on desktop');
        assert.equal(wideGeom.headerHidden, true, 'mobile header stays hidden on desktop');
        await snap(page, 'pc-1440-articles-light');

        // Drag resize left pane + collapse + persist across reload
        const resizerBox = await page.locator('#desktop-resizer-left').boundingBox();
        await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + 120);
        await page.mouse.down();
        await page.mouse.move(resizerBox.x + 60, resizerBox.y + 120, { steps: 6 });
        await page.mouse.up();
        await page.waitForTimeout(150);
        const draggedLeftW = Math.round((await page.locator('#sidebar-left').boundingBox()).width);
        assert(draggedLeftW >= 300, `dragged left pane should grow ~60px, got ${draggedLeftW}`);

        await page.click('#toggle-sidebar-right');
        await page.waitForTimeout(260);
        assert(Math.round((await page.locator('#sidebar-right').boundingBox()).width) <= 1, 'right pane collapses');

        await page.reload({ waitUntil: 'networkidle' });
        await page.waitForSelector('.tiptap');
        const reloadedLeftW = Math.round((await page.locator('#sidebar-left').boundingBox()).width);
        const reloadedRightW = Math.round((await page.locator('#sidebar-right').boundingBox()).width);
        assert(Math.abs(reloadedLeftW - draggedLeftW) <= 2, `dragged width should persist: ${reloadedLeftW} vs ${draggedLeftW}`);
        assert(reloadedRightW <= 1, 'collapsed right pane state must persist');

        // Re-open right sidebar & double-click resizer back to default
        await page.click('#toggle-sidebar-right');
        await page.waitForTimeout(240);
        await page.locator('#desktop-resizer-left').dblclick();
        await page.waitForTimeout(240);

        // Dark theme contrast check
        await page.evaluate(() => {
            document.documentElement.setAttribute('data-theme', 'dark');
            document.documentElement.setAttribute('data-accent', 'sage');
        });
        await page.waitForTimeout(150);
        await snap(page, 'pc-1440-articles-dark');
        await page.evaluate(() => {
            document.documentElement.setAttribute('data-theme', 'light');
        });

        // Workspace switch: Instant Drafts
        await page.click('#toggle-today-drafts');
        await page.waitForFunction(() => document.body.classList.contains('today-drafts-mode'));
        await page.waitForFunction(() => document.querySelectorAll('#today-drafts-list [data-today-draft-id]').length >= 1);
        const draftsState = await page.evaluate(() => ({
            title: document.querySelector('#header-title h1')?.textContent,
            sourceBtnHidden: getComputedStyle(document.getElementById('toggle-source-mode')).display === 'none',
            leftPanelVisible: !document.getElementById('workbench-drafts-left-panel').hidden,
            todayNavCount: document.querySelector('[data-wb-day-count="today"]')?.textContent?.trim(),
            rightCollapsed: document.getElementById('sidebar-right').classList.contains('is-desktop-collapsed'),
            pagerVisible: getComputedStyle(document.getElementById('today-drafts-pager')).display !== 'none'
        }));
        assert.equal(draftsState.title, '即时草稿', 'Drafts workspace shows clean title instead of stale article name');
        assert.equal(draftsState.sourceBtnHidden, true, 'editor doc actions hide cleanly in Drafts');
        assert.equal(draftsState.leftPanelVisible, true, 'Drafts shows synced 3-day navigation in left pane');
        assert.equal(draftsState.todayNavCount, '1', 'Drafts left sidebar shows live item count for today');
        assert.equal(draftsState.rightCollapsed, true, 'Drafts defaults right summary panel collapsed');
        assert.equal(draftsState.pagerVisible, true, 'Drafts paper sheet renders cleanly inside center column');
        await snap(page, 'pc-1440-drafts');

        // Workspace switch: Thoughts (centered <= 760px single column + slim composer + top-10 sidebar tags + Right Inspector)
        await page.click('#toggle-thoughts');
        await page.waitForFunction(() => document.body.classList.contains('thoughts-mode'));
        await page.waitForFunction(() => document.querySelectorAll('#thoughts-timeline .thought-card').length >= 2);
        await page.waitForTimeout(300);
        const thoughtsState = await page.evaluate(() => {
            const timelineEl = document.getElementById('thoughts-timeline');
            const timelineStyle = getComputedStyle(timelineEl);
            const timelineRect = timelineEl.getBoundingClientRect();
            const composerRect = document.getElementById('desktop-thoughts-composer-slot').getBoundingClientRect();
            const sidebarTagCount = document.querySelectorAll('#thoughts-tags-filter .thoughts-tag-filter').length;
            const sidebarToggleText = document.querySelector('#thoughts-tags-filter [data-tag-filter-toggle]')?.textContent?.trim() || '';
            const composerUnselectedChips = document.querySelectorAll('#quick-add-tags-list .quick-add-tag-chip').length;
            const composerPickerText = document.querySelector('#quick-add-tags-list [data-quick-tags-toggle]')?.textContent?.trim() || '';
            const firstCardHeightBefore = Math.round(document.querySelector('#thoughts-timeline .thought-card').getBoundingClientRect().height);
            const viewportRect = document.querySelector('#thoughts-view .thoughts-scroll-viewport').getBoundingClientRect();
            const afterOverlay = getComputedStyle(document.querySelector('#thoughts-view .thoughts-scroll-viewport'), '::after');
            return {
                title: document.querySelector('#header-title h1')?.textContent,
                composerDisplay: getComputedStyle(document.getElementById('quick-add-bar')).display,
                filterInsideLeft: Boolean(document.getElementById('workbench-thoughts-left-panel')?.contains(document.getElementById('thoughts-header-actions'))),
                display: timelineStyle.display,
                flexDirection: timelineStyle.flexDirection,
                timelineW: Math.round(timelineRect.width),
                composerW: Math.round(composerRect.width),
                viewportBottom: Math.round(viewportRect.bottom),
                winH: window.innerHeight,
                afterDisplay: afterOverlay.display,
                afterHeight: parseFloat(afterOverlay.height),
                afterBackdrop: afterOverlay.backdropFilter || afterOverlay.webkitBackdropFilter || '',
                sidebarTagCount,
                sidebarToggleText,
                composerUnselectedChips,
                composerPickerText,
                firstCardHeightBefore
            };
        });
        assert.equal(thoughtsState.title, 'Thoughts', 'Thoughts workspace shows clean title');
        assert.equal(thoughtsState.composerDisplay, 'flex', 'inline quick-add composer is visible by default on PC');
        assert.equal(thoughtsState.filterInsideLeft, true, 'Thoughts filters live in left sidebar on PC');
        assert.equal(thoughtsState.display, 'flex', 'Thoughts uses single-column flex stack');
        assert.equal(thoughtsState.flexDirection, 'column', 'Thoughts stacks vertically');
        assert(thoughtsState.timelineW <= 762, `Thoughts column width should cap at 760px, got ${thoughtsState.timelineW}`);
        assert(thoughtsState.composerW <= 762, `Composer width should match 760px feed, got ${thoughtsState.composerW}`);
        assert(Math.abs(thoughtsState.viewportBottom - thoughtsState.winH) <= 2,
            `Thoughts scroll viewport must extend all the way to bottom (${thoughtsState.viewportBottom} vs ${thoughtsState.winH})`);
        assert.notEqual(thoughtsState.afterDisplay, 'none', 'Desktop Thoughts bottom fade/blur overlay must be active');
        assert(thoughtsState.afterHeight >= 40, `Bottom progressive fade height must be >= 40px, got ${thoughtsState.afterHeight}`);
        assert(thoughtsState.afterBackdrop.includes('blur'), `Bottom edge veil should apply backdrop blur, got ${thoughtsState.afterBackdrop}`);
        assert.equal(thoughtsState.sidebarTagCount, 10, 'Left sidebar collapses to top 10 tags by default');
        assert(thoughtsState.sidebarToggleText.includes('展开全部'), `Expected expand tag button, got ${thoughtsState.sidebarToggleText}`);
        assert.equal(thoughtsState.composerUnselectedChips, 0, 'Inline composer collapses unselected tag chips by default');
        assert(thoughtsState.composerPickerText.includes('+ 标签'), `Expected compact composer tag picker, got ${thoughtsState.composerPickerText}`);

        // Expand composer tag picker, pick Work, collapse back -> only Work stays visible
        await page.click('#quick-add-tags-list [data-quick-tags-toggle]');
        assert(await page.locator('#quick-add-tags-list .quick-add-tag-chip').count() >= 12);
        await page.click('#quick-add-tags-list [data-quick-tag-choice="Work"]');
        await page.click('#quick-add-tags-list [data-quick-tags-toggle]');
        assert.equal(await page.locator('#quick-add-tags-list .quick-add-tag-chip').count(), 1, 'collapsed composer keeps selected tag');

        // Expand left sidebar tags -> all 13 tags render
        await page.click('#thoughts-tags-filter [data-tag-filter-toggle]');
        assert(await page.locator('#thoughts-tags-filter .thoughts-tag-filter').count() >= 12);
        await page.click('#thoughts-tags-filter [data-tag-filter-toggle]');

        // Open card AI Inspector in Right Sidebar -> card does not inflate, right sidebar opens cleanly
        await page.click('#thoughts-timeline .thought-card:first-child .thought-ai-status');
        await page.waitForFunction(() => !document.getElementById('workbench-thoughts-inspector')?.hidden);
        await page.waitForTimeout(250);
        const inspectorState = await page.evaluate(() => {
            const card = document.querySelector('#thoughts-timeline .thought-card:first-child');
            const inspector = document.getElementById('workbench-thoughts-inspector');
            const sidebarRight = document.getElementById('sidebar-right');
            return {
                sidebarOpen: !sidebarRight.classList.contains('is-desktop-collapsed'),
                inspectorVisible: !inspector.hidden,
                cardInspected: card.classList.contains('is-inspected'),
                cardHasInlinePanel: Boolean(card.querySelector('.thought-ai-detail-panel, .thought-relations-panel')),
                inspectorHasAiPanel: Boolean(document.querySelector('#workbench-inspector-ai-slot .thought-ai-detail-panel')),
                cardHeightAfter: Math.round(card.getBoundingClientRect().height),
                overflowX: document.documentElement.scrollWidth > window.innerWidth
            };
        });
        assert.equal(inspectorState.sidebarOpen, true, 'Clicking card AI button opens right sidebar on desktop');
        assert.equal(inspectorState.inspectorVisible, true, 'Right sidebar mounts Thought Inspector');
        assert.equal(inspectorState.cardInspected, true, 'Active card gets .is-inspected highlight');
        assert.equal(inspectorState.cardHasInlinePanel, false, 'Card stays compact without inline panel on desktop');
        assert.equal(inspectorState.inspectorHasAiPanel, true, 'AI detail panel renders inside right Inspector slot');
        assert(Math.abs(inspectorState.cardHeightAfter - thoughtsState.firstCardHeightBefore) <= 2,
            `Card height must not inflate when Inspector opens (${thoughtsState.firstCardHeightBefore} -> ${inspectorState.cardHeightAfter})`);
        assert.equal(inspectorState.overflowX, false, 'Right Inspector produces zero horizontal overflow');
        await snap(page, 'pc-1440-thoughts');

        // Switch Inspector tab to Relations
        await page.click('#workbench-thoughts-inspector [data-inspector-tab="relations"]');
        await page.waitForFunction(() => Boolean(document.querySelector('#workbench-inspector-relations-slot .thought-relations-panel')));
        await page.waitForTimeout(180);
        await snap(page, 'pc-1440-thoughts-relations');

        // Close Inspector cleanly
        await page.click('#workbench-inspector-close');
        await page.waitForFunction(() => document.getElementById('workbench-thoughts-inspector')?.hidden === true);
        assert.equal(await page.locator('#thoughts-timeline .thought-card.is-inspected').count(), 0);

        // Back to Article via #rail-workspace-editor
        await page.click('#rail-workspace-editor');
        await page.waitForFunction(() => document.body.getAttribute('data-desktop-workspace') === 'editor');
        await page.waitForTimeout(200);
        assert.equal(await page.locator('#header-title h1').textContent(), '工作台架构验证文档');

        // 2. Narrow Desktop / Windowed PC (1060x760 < 1140px auto-collapses right panel)
        await page.setViewportSize({ width: 1060, height: 760 });
        await page.waitForTimeout(280);
        const narrowState = await page.evaluate(() => ({
            rightCollapsed: document.getElementById('sidebar-right').classList.contains('is-desktop-collapsed'),
            centerW: Math.round(document.getElementById('desktop-center-column').getBoundingClientRect().width),
            overflowX: document.documentElement.scrollWidth > window.innerWidth
        }));
        assert.equal(narrowState.rightCollapsed, true, '1060px auto-collapses right sidebar');
        assert(narrowState.centerW >= 700, `1060px leaves generous center canvas (${narrowState.centerW}px)`);
        assert.equal(narrowState.overflowX, false);
        await snap(page, 'pc-1060-windowed');

        // 3. Tablet Landscape (1024x768)
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.waitForTimeout(250);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        await snap(page, 'tablet-1024-landscape');

        // 4. Tablet Portrait Drawer Mode (820x1100)
        await page.setViewportSize({ width: 820, height: 1100 });
        await page.waitForTimeout(300);
        const tabletPortBefore = await page.evaluate(() => ({
            drawerClass: document.body.classList.contains('desktop-workbench-drawer'),
            leftVis: document.getElementById('sidebar-left').classList.contains('visible'),
            toggleW: Math.round(document.getElementById('toggle-sidebar-left').getBoundingClientRect().width),
            overflowX: document.documentElement.scrollWidth > window.innerWidth
        }));
        assert.equal(tabletPortBefore.drawerClass, true, '820px enters tablet drawer tier');
        assert.equal(tabletPortBefore.leftVis, false);
        assert.equal(tabletPortBefore.toggleW, 36, 'tablet drawer tier enlarges touch target to 36px');
        assert.equal(tabletPortBefore.overflowX, false);
        await snap(page, 'tablet-820-portrait');

        await page.click('#toggle-sidebar-left');
        await page.waitForTimeout(260);
        const drawerOpen = await page.evaluate(() => {
            const leftRect = document.getElementById('sidebar-left').getBoundingClientRect();
            const railRect = document.getElementById('desktop-rail').getBoundingClientRect();
            return {
                leftVis: document.getElementById('sidebar-left').classList.contains('visible'),
                leftX: Math.round(leftRect.x),
                railRight: Math.round(railRect.right)
            };
        });
        assert.equal(drawerOpen.leftVis, true);
        assert(drawerOpen.leftX >= drawerOpen.railRight - 1, `left drawer (x=${drawerOpen.leftX}) must not cover rail (right=${drawerOpen.railRight})`);
        await snap(page, 'tablet-820-drawer-open');
        await page.click('#close-sidebar-left');
        await page.waitForTimeout(240);

        // 5. Mobile PWA Untouched (390x844)
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(300);
        const mobileState = await page.evaluate(() => ({
            workbenchActive: document.body.classList.contains('desktop-workbench-active'),
            railHidden: getComputedStyle(document.getElementById('desktop-rail')).display === 'none',
            headerVisible: getComputedStyle(document.querySelector('header')).display !== 'none',
            fabVisible: getComputedStyle(document.querySelector('.floating-actions')).display !== 'none',
            overflowX: document.documentElement.scrollWidth > window.innerWidth
        }));
        assert.equal(mobileState.workbenchActive, false, 'Mobile <= 767px disables desktop workbench');
        assert.equal(mobileState.railHidden, true, 'Mobile hides desktop rail');
        assert.equal(mobileState.headerVisible, true, 'Mobile preserves original <header>');
        assert.equal(mobileState.fabVisible, true, 'Mobile preserves original .floating-actions pill');
        assert.equal(mobileState.overflowX, false);
        await snap(page, 'mobile-390-pwa');

        // Mobile Thoughts inline panel fallback (390x844)
        await page.click('#fab-toggle-group');
        await page.waitForSelector('#toggle-thoughts', { state: 'visible' });
        await page.click('#toggle-thoughts');
        await page.waitForFunction(() => document.body.classList.contains('thoughts-mode'));
        await page.waitForTimeout(260);
        await page.click('#thoughts-timeline .thought-card:first-child .thought-ai-status');
        await page.waitForFunction(() => Boolean(document.querySelector('#thoughts-timeline .thought-card:first-child .thought-ai-detail-panel')));
        const mobileThoughts = await page.evaluate(() => ({
            inspectorHidden: document.getElementById('workbench-thoughts-inspector').hidden,
            inlineAiInsideCard: Boolean(document.querySelector('#thoughts-timeline .thought-card:first-child .thought-ai-detail-panel')),
            mobileTagCount: document.querySelectorAll('#thoughts-tags-filter .thoughts-tag-filter').length,
            mobileExpandToggle: Boolean(document.querySelector('#thoughts-tags-filter [data-tag-filter-toggle]'))
        }));
        assert.equal(mobileThoughts.inspectorHidden, true, 'Mobile keeps desktop Inspector hidden');
        assert.equal(mobileThoughts.inlineAiInsideCard, true, 'Mobile still renders AI panel inline inside card');
        assert(mobileThoughts.mobileTagCount >= 12, 'Mobile renders full tag filter list without desktop collapse toggle');
        assert.equal(mobileThoughts.mobileExpandToggle, false, 'Mobile hides desktop top-10 tag toggle');
        await snap(page, 'mobile-390-thoughts');

        await ctx1440.close();
        assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`);
        console.log('Desktop workbench real-browser checks passed across PC / Tablet / Mobile tiers');
    } finally {
        if (browser) await browser.close();
        server.kill();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

run().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
