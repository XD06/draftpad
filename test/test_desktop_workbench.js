/**
 * 桌面与平板工作台布局协调器回归测试：
 * - 断点档位解析、尺寸上下限收敛、窄屏中栏最小宽度保护；
 * - JSDOM 全周期节点重排（PC 1440 / 窄桌 1060 / 平板抽屉 820 / 手机 390 无损回位）；
 * - 左右栏折叠状态持久化与跨工作区（文章 / 即时草稿 / Thoughts）状态隔离。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

function loadHtmlDom() {
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    return new JSDOM(html, { url: 'http://127.0.0.1:3000/' });
}

function createMemoryStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem(k) { return map.has(k) ? map.get(k) : null; },
        setItem(k, v) { map.set(k, String(v)); },
        removeItem(k) { map.delete(k); }
    };
}

async function run() {
    const mod = await import('../public/managers/desktop-workbench.js');
    const {
        DESKTOP_LAYOUT_STORAGE_KEY,
        resolveViewportTier,
        normalizeDesktopLayout,
        computeEffectivePaneWidths,
        DesktopWorkbenchCoordinator
    } = mod;

    // 1. 纯函数与断点档位断言
    assert.strictEqual(resolveViewportTier(390), 'mobile');
    assert.strictEqual(resolveViewportTier(767), 'mobile');
    assert.strictEqual(resolveViewportTier(768), 'tablet-drawer');
    assert.strictEqual(resolveViewportTier(980), 'tablet-drawer');
    assert.strictEqual(resolveViewportTier(981), 'desktop');
    assert.strictEqual(resolveViewportTier(1440), 'desktop');

    assert.deepStrictEqual(
        normalizeDesktopLayout({ leftWidth: 50, rightWidth: 999, leftCollapsed: 1 }),
        { leftCollapsed: true, rightCollapsed: false, leftWidth: 180, rightWidth: 420 }
    );

    const tight = computeEffectivePaneWidths({
        viewportWidth: 990,
        leftWidth: 380,
        rightWidth: 380,
        leftCollapsed: false,
        rightCollapsed: false
    });
    assert(44 + tight.leftWidth + tight.rightWidth + 380 <= 990 + 1,
        `effective widths must protect min center width, got ${JSON.stringify(tight)}`);

    // 2. 静态 HTML 与 CSS 契约断言
    const htmlSource = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    assert(htmlSource.includes('Assets/desktop-workbench.css'), 'index.html must load desktop-workbench.css');
    assert(htmlSource.includes(DESKTOP_LAYOUT_STORAGE_KEY), 'index.html head FOUC script must read storage key');

    const cssSource = fs.readFileSync(path.join(ROOT, 'public', 'Assets', 'desktop-workbench.css'), 'utf8');
    assert(cssSource.includes('@media (min-width: 768px)'), 'desktop workbench CSS must be strictly scoped >= 768px');
    assert(!/thoughts-timeline[^}]*grid-template-columns:\s*repeat\(2/.test(cssSource),
        'Thoughts feed should use centered single column instead of 2-column grid');
    assert(cssSource.includes('max-width: 760px !important'),
        'Thoughts composer and single-column feed must center at max-width 760px');
    assert(!/\.editor-main\s*\{[^}]*display:\s*flex\s*!important/.test(cssSource),
        '.editor-main must not use display: flex !important so WorkspaceRouter can hide it in Drafts/Thoughts');

    // 3. JSDOM 全周期节点重排 & 无损恢复
    const dom = loadHtmlDom();
    const { window } = dom;
    const { document } = window;
    const storage = createMemoryStorage();

    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1440 });
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 900 });

    const originalFabOrder = [...document.querySelectorAll('.floating-actions .floating-btn')].map(b => b.id);
    const originalHeaderIds = [...document.querySelectorAll('header [id]')].map(el => el.id);

    const coordinator = new DesktopWorkbenchCoordinator({
        document,
        window,
        storage,
        onRightSidebarOpen: () => { rightOpenCalls += 1; },
        onViewportTierChange: (next, prev) => tierChanges.push(`${prev}->${next}`)
    });
    let rightOpenCalls = 0;
    const tierChanges = [];
    coordinator.init();

    assert(document.getElementById('workbench-thoughts-inspector'), 'Inspector section exists in right sidebar');
    assert(document.getElementById('workbench-inspector-ai-slot'), 'Inspector AI slot exists');
    assert(document.getElementById('workbench-inspector-relations-slot'), 'Inspector relations slot exists');

    assert(document.body.classList.contains('desktop-workbench-active'), '1440px activates desktop workbench');
    assert.strictEqual(document.getElementById('desktop-rail').hidden, false);
    assert.strictEqual(document.getElementById('desktop-center-topbar').hidden, false);
    assert.strictEqual(document.getElementById('new-notepad-header').parentElement.id, 'desktop-left-header-actions');
    assert.strictEqual(document.getElementById('header-title').parentElement.id, 'desktop-topbar-title-slot');
    assert.strictEqual(document.getElementById('toggle-source-mode').parentElement.id, 'desktop-topbar-doc-actions');
    assert.strictEqual(document.getElementById('toggle-thoughts').parentElement.id, 'desktop-rail-top');
    assert.strictEqual(document.getElementById('settings-button').parentElement.id, 'desktop-rail-bottom');
    assert.strictEqual(document.getElementById('scroll-helper').parentElement.id, 'desktop-scroll-slot');
    assert.strictEqual(document.getElementById('thoughts-view').parentElement.id, 'desktop-center-column');
    assert.strictEqual(document.getElementById('today-drafts-view').parentElement.id, 'desktop-center-column');
    assert.strictEqual(document.getElementById('thoughts-header-actions').parentElement.id, 'workbench-thoughts-left-panel');
    assert.strictEqual(document.getElementById('quick-add-bar').parentElement.id, 'desktop-thoughts-composer-slot');

    // 左右栏折叠态 & 存储持久
    assert.strictEqual(coordinator.toggleLeftSidebar(), false, 'toggling open left collapses it');
    assert(document.getElementById('sidebar-left').classList.contains('is-desktop-collapsed'));
    assert.strictEqual(JSON.parse(storage.getItem(DESKTOP_LAYOUT_STORAGE_KEY)).leftCollapsed, true);
    assert.strictEqual(coordinator.toggleRightSidebar(), false, 'toggling open right collapses it');
    assert(document.getElementById('sidebar-right').classList.contains('is-desktop-collapsed'));
    assert.strictEqual(coordinator.toggleRightSidebar(), true, 'reopening right works');
    assert.strictEqual(rightOpenCalls, 1, 'reopening right invokes onRightSidebarOpen callback');

    // 窄屏 (< 1140) 自动收起右栏但不覆盖宽屏配置
    window.innerWidth = 1060;
    coordinator.syncViewport(false);
    assert.strictEqual(coordinator.getEffectiveCollapsedState().rightCollapsed, true,
        '1060px auto-collapses right sidebar');
    assert.strictEqual(JSON.parse(storage.getItem(DESKTOP_LAYOUT_STORAGE_KEY)).rightCollapsed, false,
        'narrow auto-collapse must not clobber stored wide preference');

    // 切回宽屏 1280px 恢复用户宽屏设定
    window.innerWidth = 1280;
    coordinator.syncViewport(false);
    assert.strictEqual(coordinator.getEffectiveCollapsedState().rightCollapsed, false,
        'restoring >= 1140px restores wide right sidebar preference');

    // 工作区切换不污染文章偏好；草稿/Thoughts 默认右栏收起
    coordinator.syncWorkspace('today');
    assert.strictEqual(coordinator.getEffectiveCollapsedState().rightCollapsed, true,
        'Drafts defaults right panel collapsed');
    assert.strictEqual(document.getElementById('workbench-drafts-left-panel').hidden, false);
    assert.strictEqual(document.getElementById('workbench-drafts-right-panel').hidden, false);
    coordinator.toggleRightSidebar(true);
    assert.strictEqual(coordinator.getEffectiveCollapsedState().rightCollapsed, false);
    coordinator.syncWorkspace('editor');
    assert.strictEqual(coordinator.getEffectiveCollapsedState().rightCollapsed, false);

    // 平板竖屏抽屉档位 (820px)
    window.innerWidth = 820;
    coordinator.syncViewport(false);
    assert(document.body.classList.contains('desktop-workbench-drawer'));
    coordinator.toggleLeftSidebar(true);
    assert(document.getElementById('sidebar-left').classList.contains('visible'));
    assert(document.getElementById('sidebar-overlay').classList.contains('visible'));
    coordinator.toggleRightSidebar(true);
    assert(!document.getElementById('sidebar-left').classList.contains('visible'), 'right drawer replaces left drawer');
    assert(document.getElementById('sidebar-right').classList.contains('visible'));

    // 从平板抽屉带遮罩状态直接拖宽到桌面分栏 (>= 981px)，必须清掉遮罩防止全屏残留模糊
    window.innerWidth = 1280;
    coordinator.syncViewport(false);
    assert(!document.getElementById('sidebar-overlay').classList.contains('visible'),
        'upgrading from open tablet drawer to desktop split must clear #sidebar-overlay');
    assert(!document.getElementById('sidebar-right').classList.contains('visible'));
    assert(!document.body.classList.contains('mobile-sidebar-open'));

    window.innerWidth = 820;
    coordinator.syncViewport(false);
    coordinator.closeDrawers();
    assert(!document.getElementById('sidebar-overlay').classList.contains('visible'));

    // 手机断点 (<= 767px) 彻底退让并 100% 无损归位
    window.innerWidth = 390;
    coordinator.syncViewport(false);
    assert(!document.body.classList.contains('desktop-workbench-active'));
    assert.strictEqual(document.getElementById('desktop-rail').hidden, true);
    assert.strictEqual(document.getElementById('desktop-center-topbar').hidden, true);
    const restoredFabOrder = [...document.querySelectorAll('.floating-actions .floating-btn')].map(b => b.id);
    assert.deepStrictEqual(restoredFabOrder, originalFabOrder,
        'returning to <= 767px must restore .floating-actions buttons in exact DOM order');
    const restoredHeaderIds = [...document.querySelectorAll('header [id]')].map(el => el.id);
    assert.deepStrictEqual(restoredHeaderIds, originalHeaderIds,
        'returning to <= 767px must restore <header> elements in exact DOM order');
    assert.strictEqual(document.getElementById('thoughts-view').parentElement.className, 'container');
    assert.strictEqual(document.getElementById('today-drafts-view').parentElement.className, 'container');
    assert.strictEqual(document.getElementById('thoughts-header-actions').parentElement.id, 'thoughts-view');
    assert.strictEqual(document.getElementById('quick-add-bar').parentElement.id, 'thoughts-view');
    assert(tierChanges.includes('tablet-drawer->mobile'), 'shrinking below 768px emits onViewportTierChange');

    coordinator.destroy();
    console.log('Desktop workbench coordinator checks passed');
}

run().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
