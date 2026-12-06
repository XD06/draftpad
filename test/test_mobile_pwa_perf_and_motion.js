/**
 * Mobile PWA cold-start performance, cache/sync optimization, and unified motion
 * regression checks (Node + JSDOM).
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { JSDOM } = require('jsdom');
const { createAssetVersioning } = require('../scripts/asset-versioning');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

let failures = 0;
function check(name, ok, detail) {
    if (ok) {
        console.log(`PASS ${name}`);
    } else {
        failures += 1;
        console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
    }
}

function testBootCriticalPathAndPreloads() {
    const av = createAssetVersioning({
        publicDir: PUBLIC_DIR,
        nodeModulesDir: path.join(ROOT, 'node_modules'),
        nodeEnv: 'production'
    });
    const appStaticGraph = av.collectStaticModuleGraph(['/app.js']);
    const forbiddenAtBoot = [
        '/managers/desktop-workbench.js',
        '/managers/attachment-viewer-modal.js',
        '/managers/preview.js',
        '/managers/settings-data-panel.js',
        '/managers/command-search/command-search-manager.js',
        '/managers/confirmation.js',
        '/managers/clipboard-import-coordinator.js',
        '/managers/mobile-drawer-gestures.js',
        '/managers/note-conflict-diff.js',
        '/managers/thoughts.js',
        '/managers/today-drafts/today-drafts-manager.js',
        '/tiptap-editor.js'
    ];
    for (const mod of forbiddenAtBoot) {
        check(`boot static graph excludes lazy module ${mod}`, !appStaticGraph.includes(mod), { count: appStaticGraph.length });
    }
    check('boot static graph stays lean (<= 22 modules)', appStaticGraph.length <= 22, { count: appStaticGraph.length, modules: appStaticGraph });

    const html = av.renderIndexHtml();
    check('desktop-workbench.css is media-gated to >=768px so mobile never blocks on it',
        /<link\s+rel="stylesheet"\s+href="[^"]*desktop-workbench\.css[^"]*"\s+media="\(min-width:\s*768px\)"/.test(html));
    check('preview-styles.css and github.min.css load non-blocking with media="print"',
        /preview-styles\.css[^"]*"[^>]*media="print"/.test(html) &&
        /github\.min\.css[^"]*"[^>]*media="print"/.test(html));
    check('head issues early workspace-scoped API boot fetches (__dumbpadBootFetches)',
        html.includes('window.__dumbpadBootFetches') &&
        html.includes('/api/instant-drafts') &&
        html.includes('/api/thoughts?status=all&sort=timeline&limit=30&light=1&format=page') &&
        html.includes('/api/notepads'));
    check('tiptap.bundle.js is NOT unconditionally preloaded for non-editor workspaces',
        !/<link\s+rel="preload"\s+href="[^"]*tiptap\.bundle\.js[^"]*"/.test(html) &&
        html.includes(av.versionedUrl('/vendor/tiptap/tiptap.bundle.js')));

    const sw = fs.readFileSync(path.join(PUBLIC_DIR, 'service-worker.js'), 'utf8');
    check('service-worker caches mobile-drawer-gestures.js in CORE_ASSETS',
        sw.includes('"/managers/mobile-drawer-gestures.js"'));
    check('service-worker uses cached active bucket handle + bounded precache concurrency + unchanged-shell skip',
        sw.includes('PRECACHE_CONCURRENCY') &&
        sw.includes('matchCurrentFirst') &&
        sw.includes('cachedText === freshText'));
}

async function testSidebarDelegationAndLazyGroups() {
    const dom = new JSDOM(`<!doctype html><html><body>
        <div id="directory-tree"></div>
        <div id="recent-files-panel"></div>
    </body></html>`, { url: 'http://localhost/' });
    global.window = dom.window;
    global.document = dom.window.document;
    global.Element = dom.window.Element;
    global.localStorage = dom.window.localStorage;

    const sidebar = await import(pathToFileURL(path.join(PUBLIC_DIR, 'sidebar.js')).href);
    const now = Date.now();
    const oldDay = now - 5 * 86400000;
    const notepads = [
        { id: 'today-1', name: 'Today Active', updatedAt: now, createdAt: now, pinned: false },
        { id: 'old-1', name: 'Older Alpha', updatedAt: oldDay, createdAt: oldDay, pinned: false },
        { id: 'old-2', name: 'Older Beta', updatedAt: oldDay - 1000, createdAt: oldDay - 1000, pinned: false }
    ];

    const selected = [];
    const pinned = [];
    const callbacks = [
        (id) => selected.push(id),
        () => {},
        () => {},
        (id, nextPin) => pinned.push([id, nextPin])
    ];

    sidebar.renderSidebar(notepads, 'today-1', ...callbacks, '');
    const tree = document.getElementById('directory-tree');
    const oldGroup = [...tree.querySelectorAll('.dir-group')].find(g => g.dataset.group !== '今天');
    check('collapsed old date group renders lazily with data-lazy="true" and zero item DOM initially',
        Boolean(oldGroup && oldGroup.classList.contains('is-collapsed') &&
            oldGroup.querySelector('.dir-items')?.dataset.lazy === 'true' &&
            oldGroup.querySelectorAll('.dir-item').length === 0));

    // Clicking the group title hydrates its items immediately and delegated click works
    oldGroup.querySelector('.dir-group-title').click();
    check('expanding collapsed group hydrates items on demand',
        !oldGroup.classList.contains('is-collapsed') &&
        !oldGroup.querySelector('.dir-items')?.dataset.lazy &&
        oldGroup.querySelectorAll('.dir-item').length === 2);

    const openedMenus = [];
    global.CustomEvent = dom.window.CustomEvent;
    window.addEventListener('dumbpad:open-doc-menu', (ev) => openedMenus.push(ev.detail?.noteId));

    oldGroup.querySelector('.dir-item[data-id="old-1"]').click();
    oldGroup.querySelector('.item-more-btn[data-id="old-2"]').click();
    check('delegated click handlers dispatch select and doc-menu actions on lazily hydrated items',
        selected[0] === 'old-1' && openedMenus[0] === 'old-2',
        { selected, openedMenus });

    // Fingerprint skip preserves DOM identity when list/selection/query unchanged
    const firstGroupNode = tree.firstElementChild;
    sidebar.renderSidebar(notepads, 'today-1', ...callbacks, '');
    check('identical renderSidebar call skips DOM rebuild via fingerprint',
        tree.firstElementChild === firstGroupNode);

    // Search query auto-expands matching old group
    sidebar.renderSidebar(notepads, 'today-1', ...callbacks, 'alpha');
    check('title search expands collapsed groups and filters matches',
        tree.querySelectorAll('.dir-item').length === 1 &&
        tree.querySelector('.dir-item')?.getAttribute('data-id') === 'old-1');
}

async function testCommandSearchImeAndAbort() {
    const dom = new JSDOM(`<!doctype html><html><body>
        <div id="command-palette-overlay" class="command-palette-overlay">
            <div class="command-palette">
                <input type="text" id="command-input" class="command-input">
                <div id="command-results" class="command-results"></div>
            </div>
        </div>
    </body></html>`, { url: 'http://localhost/' });
    global.window = dom.window;
    global.document = dom.window.document;
    dom.window.Element.prototype.scrollIntoView = function () {};

    const { createCommandSearchManager } = await import(
        pathToFileURL(path.join(PUBLIC_DIR, 'managers/command-search/command-search-manager.js')).href
    );

    const signals = [];
    const manager = createCommandSearchManager({
        fetchJson: (url, opts = {}) => {
            signals.push({ url, signal: opts?.signal || null });
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    resolve({ json: async () => ({ results: [], keywords: [] }) });
                }, 80);
                opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(timer);
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    reject(err);
                });
            });
        },
        getCurrentNotepadId: () => null,
        isCurrentArticleVisible: () => false
    });
    manager.init();
    manager.open();

    const input = document.getElementById('command-input');
    input.dispatchEvent(new dom.window.Event('compositionstart'));
    input.value = 'zhong';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 260));
    check('IME composition suppresses intermediate command search fetches', signals.length === 0, { count: signals.length });

    input.value = '中文';
    input.dispatchEvent(new dom.window.Event('compositionend'));
    await new Promise(r => setTimeout(r, 240));
    check('compositionend triggers a single search request with AbortSignal',
        signals.length === 1 && Boolean(signals[0].signal));

    // Closing the palette aborts the in-flight request without surfacing an error
    manager.close();
    check('closing command palette aborts in-flight search request', signals[0].signal.aborted === true);
}

async function testUnifiedMotionAndDrawerGestures() {
    const styles = fs.readFileSync(path.join(PUBLIC_DIR, 'Assets', 'styles.css'), 'utf8');
    const ios = fs.readFileSync(path.join(PUBLIC_DIR, 'Assets', 'ios-theme.css'), 'utf8');
    const thoughtsCss = fs.readFileSync(path.join(PUBLIC_DIR, 'Assets', 'thoughts.css'), 'utf8');

    check('styles.css defines unified motion tokens (--motion-ease-open/close, --motion-dur-open/close)',
        styles.includes('--motion-ease-open:') &&
        styles.includes('--motion-ease-close:') &&
        styles.includes('--motion-dur-open: 260ms;') &&
        styles.includes('--motion-dur-close: 210ms;'));
    check('modals, command palette, confirmation modal, and overlay use opacity+visibility instead of snapping display:none',
        /\.modal\s*\{[^}]*display:\s*flex;[^}]*visibility:\s*hidden;/s.test(styles) &&
        /\.command-palette-overlay\s*\{[^}]*display:\s*flex;[^}]*visibility:\s*hidden;/s.test(styles) &&
        /\.sidebar-overlay\s*\{[^}]*display:\s*block;[^}]*visibility:\s*hidden;/s.test(styles) &&
        /\.confirmation-modal-overlay\s*\{[^}]*display:\s*flex;[^}]*visibility:\s*hidden;/s.test(styles));
    check('ios-theme.css removes full-screen animated backdrop-filter on mobile drawer scrim and unifies left+right drawer sheets',
        /\.sidebar-overlay\s*\{[^}]*backdrop-filter:\s*none\s*!important;/s.test(ios) &&
        ios.includes('.sidebar.sidebar-left,\n    .sidebar.sidebar-right {') ||
        ios.includes('.sidebar.sidebar-left,\r\n    .sidebar.sidebar-right {'));
    check('thoughts.css animates quick-add sheet open and close with shared motion tokens',
        thoughtsCss.includes('.quick-add-bar.is-open .quick-add-inner') &&
        thoughtsCss.includes('--motion-dur-open'));

    const gestures = await import(pathToFileURL(path.join(PUBLIC_DIR, 'managers/mobile-drawer-gestures.js')).href);
    const leftHalf = gestures.computeDrawerDragState({ dx: -160, width: 320, side: 'left', velocityX: -0.1 });
    check('left drawer dragged 50% commits close with proportional scrim opacity',
        leftHalf.offsetPx === -160 && leftHalf.progress === 0.5 && leftHalf.scrimOpacity === 0.5 && leftHalf.shouldClose === true,
        leftHalf);

    const leftRubber = gestures.computeDrawerDragState({ dx: 64, width: 320, side: 'left', velocityX: 0.2 });
    check('left drawer dragged past open edge applies damped rubber-band resistance',
        leftRubber.offsetPx > 0 && leftRubber.offsetPx <= 24 && leftRubber.progress === 0 && leftRubber.shouldClose === false,
        leftRubber);

    const rightFlick = gestures.computeDrawerDragState({ dx: 45, width: 320, side: 'right', velocityX: 0.6 });
    check('right drawer fast flick commits close even under distance threshold',
        rightFlick.offsetPx === 45 && rightFlick.shouldClose === true,
        rightFlick);

    const rightShortSlow = gestures.computeDrawerDragState({ dx: 40, width: 320, side: 'right', velocityX: 0.05 });
    check('right drawer short slow drag snaps back open',
        rightShortSlow.shouldClose === false && rightShortSlow.scrimOpacity > 0.8,
        rightShortSlow);
}

(async () => {
    try {
        testBootCriticalPathAndPreloads();
        await testSidebarDelegationAndLazyGroups();
        await testCommandSearchImeAndAbort();
        await testUnifiedMotionAndDrawerGestures();
    } catch (error) {
        failures += 1;
        console.error('Unhandled test failure:', error);
    }
    if (failures > 0) {
        console.error(`\n${failures} mobile PWA perf/motion check(s) failed`);
        process.exit(1);
    }
    console.log('\nAll mobile PWA perf & unified motion checks passed');
})();
