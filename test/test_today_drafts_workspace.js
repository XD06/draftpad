const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function loadModule(relativePath, names) {
    const filename = path.join(ROOT, relativePath);
    const source = fs.readFileSync(filename, 'utf8')
        .replace(/export class /g, 'class ')
        .replace(/export function /g, 'function ')
        .replace(/export const /g, 'const ')
        .replace(/export \{[^}]+\};?\s*/g, '')
        + `\nmodule.exports = { ${names.join(', ')} };\n`;
    const context = {
        module: { exports: {} },
        exports: {},
        Date,
        Math,
        URLSearchParams,
        globalThis: { crypto: null }
    };
    vm.runInNewContext(source, context, { filename });
    return context.module.exports;
}

function run() {
    const { InstantDraftsStore, createInstantDraft, localDayKey, dayWindowKeys } = loadModule(
        'public/managers/today-drafts/today-drafts-store.js',
        ['InstantDraftsStore', 'createInstantDraft', 'localDayKey', 'dayWindowKeys']
    );
    const { formatInstantDraftTime, renderInstantDrafts, renderInstantDraftItem } = loadModule(
        'public/managers/today-drafts/today-drafts-renderer.js',
        ['formatInstantDraftTime', 'renderInstantDrafts', 'renderInstantDraftItem']
    );
    const { isInstantDraftPagerEdge, INSTANT_DRAFT_PAGER_EDGE, INSTANT_DRAFT_PAGER_EDGE_RATIO, INSTANT_DRAFT_PAGER_MIN_EDGE } = loadModule(
        'public/managers/today-drafts/today-drafts-swipe.js',
        ['isInstantDraftPagerEdge', 'INSTANT_DRAFT_PAGER_EDGE', 'INSTANT_DRAFT_PAGER_EDGE_RATIO', 'INSTANT_DRAFT_PAGER_MIN_EDGE']
    );
    const { ImportTargetRegistry } = loadModule(
        'public/managers/import-target-registry.js',
        ['ImportTargetRegistry']
    );
    const { readLastWorkspace, persistLastWorkspace, resolveWorkspace } = loadModule(
        'public/managers/workspace-router.js',
        ['readLastWorkspace', 'persistLastWorkspace', 'resolveWorkspace']
    );

    const storage = new Map();
    const localStorage = {
        getItem: key => storage.get(key) || null,
        setItem: (key, value) => storage.set(key, value)
    };
    const monday = new Date('2026-08-03T10:00:00');
    const store = new InstantDraftsStore({ storage: localStorage, now: () => monday });
    // 时间戳用 monday：createInstantDraft 的 day 由 createdAt 推出，合法 day 视为权威
    // （滑出窗口即过期淘汰），不能再依赖旧缓存救援把远古 day 改写成标记日。
    const draft = createInstantDraft('立即处理', monday.getTime());
    assert(draft.text === '立即处理' && draft.completed === false, 'new instant drafts should be simple incomplete text rows');
    store.save({ day: localDayKey(monday), items: [draft] });
    assert(store.load().items.length === 1, 'instant drafts should survive within the same day');

    const tomorrowStore = new InstantDraftsStore({ storage: localStorage, now: () => new Date('2026-08-04T09:00:00') });
    assert(tomorrowStore.load().items.length === 1, 'drafts should survive into the next day inside the 3-day window');

    const lastWeekStore = new InstantDraftsStore({ storage: localStorage, now: () => new Date('2026-08-10T09:00:00') });
    assert(lastWeekStore.load().items.length === 0, 'drafts older than the 3-day window should be dropped on load');

    // 过期草稿不得被缓存标记日「救回」：只有缺失/非法 day 的旧格式条目才继承标记日。
    // 若用窗口成员判断兜底，标记日随每次 persist 刷新、永远比最老条目新鲜，过期草稿
    // 会被改写成标记日而永不过期，还会经 merge 当 local-only 重新上传复活。
    let rollingNow = new Date('2026-10-01T10:00:00');
    const rollingStorage = new Map();
    const rollingStore = new InstantDraftsStore({
        storage: {
            getItem: key => rollingStorage.get(key) || null,
            setItem: (key, value) => rollingStorage.set(key, value)
        },
        now: () => rollingNow
    });
    rollingStore.save({ items: [{ id: 'aged-out', text: '三天前的草稿', completed: false, day: localDayKey(rollingNow), version: 3, createdAt: 1, updatedAt: 1 }] });
    let rollingItems = rollingStore.load().items;
    assert(rollingItems.length === 1, 'a draft is kept while its day stays inside the window');
    rollingNow = new Date('2026-10-03T10:00:00');
    rollingItems = rollingStore.load().items;
    assert(rollingItems.length === 1, 'the cache marker may be fresher than the oldest draft without hiding expiry');
    rollingStore.save({ items: rollingItems });
    rollingNow = new Date('2026-10-04T10:00:00');
    rollingItems = rollingStore.load().items;
    assert(rollingItems.length === 0 && rollingItems.length !== 1,
        'a draft whose day slid out of the window must be dropped, never re-dated onto the cache marker');
    rollingStore.save({ items: [{ id: 'legacy-no-day', text: '旧格式草稿', completed: false, version: 1, createdAt: 1, updatedAt: 1 }] });
    rollingItems = rollingStore.load().items;
    assert(rollingItems.length === 1 && rollingItems[0].day === localDayKey(rollingNow),
        'a legacy draft without a day still inherits the cache marker day');

    assert(JSON.stringify(dayWindowKeys(monday)) === JSON.stringify(['2026-08-01', '2026-08-02', '2026-08-03']),
        'the retention window should list today plus the two previous days from oldest to newest');
    const stamped = createInstantDraft('带日期的草稿', monday.getTime());
    assert(stamped.day === '2026-08-03', 'a new draft should carry the local day it was created on');

    const rendered = renderInstantDrafts([{ id: 'draft-1', text: '<unsafe>', completed: true }]);
    assert(rendered.includes('&lt;unsafe&gt;'), 'instant draft rendering should escape user text');
    assert(rendered.includes('checked'), 'completed instant drafts should render a checked control');
    const linkedDraft = renderInstantDraftItem({ id: 'draft-link', text: '打开 https://example.com/path?q=1, 或 www.example.org' });
    assert(linkedDraft.includes('data-today-draft-text-display'), 'instant drafts should render a non-editing display state');
    assert(linkedDraft.includes('class="today-draft-link"'), 'instant drafts should identify links independently from editable text');
    assert(linkedDraft.includes('href="https://example.com/path?q=1"'), 'https links should preserve their destination');
    assert(linkedDraft.includes('href="https://www.example.org"'), 'www links should receive an https scheme');
    assert(linkedDraft.includes('target="_blank"') && linkedDraft.includes('rel="noopener noreferrer"'), 'instant draft links should open safely in a new tab');
    assert(renderInstantDrafts([]) === '', 'an empty instant draft page should leave the writing surface available instead of rendering an empty-state message');
    const morning = new Date(2026, 7, 3, 9, 5).getTime();
    assert(formatInstantDraftTime(morning) === '09:05', 'instant draft timestamps should use a compact local HH:mm format');
    assert(renderInstantDraftItem({ id: 'draft-time', text: '有时间的草稿', createdAt: morning }).includes('<time'), 'each instant draft should render its creation time');
    // 纸边翻页热区：行两端各占约 22% 宽度（至少 72px）起笔归翻页手势认领，
    // 中间约 56% 不认领，保住「点正文进编辑」的原生 click。行操作已改长按菜单，
    // 所以这里只剩「该不该认领翻页」一条判据。
    const rowRect = { left: 100, right: 460, width: 360 };
    assert(INSTANT_DRAFT_PAGER_EDGE === 72, 'the pager edge band should be a single shared constant');
    assert(INSTANT_DRAFT_PAGER_EDGE_RATIO === 0.22, 'the edge ratio covers comfortable thumb reach from both screen sides');
    assert(isInstantDraftPagerEdge({ clientX: 110, rect: rowRect }), 'a drag starting on the left edge of a row belongs to the pager');
    assert(isInstantDraftPagerEdge({ clientX: 450, rect: rowRect }), 'a drag starting on the right edge of a row belongs to the pager');
    assert(isInstantDraftPagerEdge({ clientX: 179, rect: rowRect }), 'the edge band includes boundary reach (79px on 360px row)');
    assert(!isInstantDraftPagerEdge({ clientX: 181, rect: rowRect }), 'moving into the central region goes back to the row');
    assert(!isInstantDraftPagerEdge({ clientX: 280, rect: rowRect }), 'the middle of a row is not claimed, so tapping text still edits it');
    assert(!isInstantDraftPagerEdge({ clientX: 90, rect: rowRect }) && !isInstantDraftPagerEdge({ clientX: 470, rect: rowRect }),
        'a pointer outside the row is not claimed by that row');
    assert(isInstantDraftPagerEdge({ clientX: 120, rect: { left: 100, right: 130 } }),
        'a row narrower than two bands is fully pager-owned instead of leaving a dead middle');
    assert(!isInstantDraftPagerEdge({ clientX: 120, rect: { left: 0, right: 0 } }) && !isInstantDraftPagerEdge({ clientX: NaN, rect: rowRect })
        && !isInstantDraftPagerEdge({}) && !isInstantDraftPagerEdge({ clientX: 120 }),
        'an unmeasurable rect or pointer must not hijack the row');
    const readonlyRendered = renderInstantDrafts([{ id: 'draft-old', text: '昨天的记录', day: '2026-08-02' }], { readonly: true });
    assert(readonlyRendered.includes('is-readonly'), 'historical-day rows should render read-only');
    assert(!readonlyRendered.includes('today-draft-swipe-action'), 'historical-day rows no longer render swipe action layers');
    assert(readonlyRendered.includes('disabled'), 'historical-day completion controls should not be togglable');
    assert(readonlyRendered.includes('data-today-draft-text-display') === false, 'historical-day text should not enter the editing affordance');

    const registry = new ImportTargetRegistry();
    const received = [];
    registry.register({ id: 'today', importText: text => received.push(text) });
    registry.importText('today', '来自剪贴板');
    assert(received[0] === '来自剪贴板', 'import targets should receive the edited clipboard text through a shared registry');
    assert.throws(() => registry.register({ id: 'invalid' }), /requires/, 'invalid import targets should fail fast');

    const workspaceStorage = new Map();
    const workspacePreferences = {
        getItem: key => workspaceStorage.get(key) || null,
        setItem: (key, value) => workspaceStorage.set(key, value)
    };
    assert(readLastWorkspace(workspacePreferences) === 'editor', 'a first visit should retain the editor as the workspace fallback');
    assert(persistLastWorkspace(workspacePreferences, 'today'), 'a valid workspace should be persisted');
    assert(resolveWorkspace({ storage: workspacePreferences }) === 'today', 'a return visit without a route should resume the last workspace');
    assert(resolveWorkspace({ hash: '#thoughts', storage: workspacePreferences }) === 'thoughts', 'an explicit workspace route must override the persisted workspace');
    assert(resolveWorkspace({ search: '?id=article-42', storage: workspacePreferences }) === 'editor', 'an explicit article URL must override the persisted workspace');
    assert(!persistLastWorkspace(workspacePreferences, 'unknown'), 'invalid workspace values must never be stored');

    const appSource = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const indexSource = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const styles = fs.readFileSync(path.join(ROOT, 'public', 'Assets', 'styles.css'), 'utf8');
    const swSource = fs.readFileSync(path.join(ROOT, 'public', 'service-worker.js'), 'utf8');
    const todayStyles = fs.readFileSync(path.join(ROOT, 'public', 'Assets', 'today-drafts.css'), 'utf8');
    const todayManagerSource = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'today-drafts', 'today-drafts-manager.js'), 'utf8');
    const todayRendererSource = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'today-drafts', 'today-drafts-renderer.js'), 'utf8');
    const todayMenuSource = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'today-drafts', 'today-draft-action-menu.js'), 'utf8');
    assert(appSource.includes('new WorkspaceRouter'), 'top-level view routing should be centrally coordinated');
    const routerSource = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'workspace-router.js'), 'utf8');
    assert(routerSource.includes("editorView.style.display = isEditor ? 'flex' : 'none'"), 'returning to the editor must restore the existing three-column flex layout');
    assert(routerSource.includes("todayView.style.display = isToday ? '' : 'none'"), 'instant drafts should let responsive CSS choose the mobile and desktop layout mode');
    assert(routerSource.includes("this.todayToggle?.addEventListener('click'"), 'the instant drafts entry must work before its lazy manager has loaded');
    assert(!todayManagerSource.includes("this.toggleButton?.addEventListener('click'"), 'the instant drafts manager must not own the global workspace entry listener');
    assert(appSource.includes('new ImportTargetRegistry'), 'clipboard destinations should use a registry');
    assert(indexSource.includes('id="today-drafts-view"'), 'the isolated instant drafts view should be present in the app shell');
    assert(indexSource.includes('dumbpad_last_workspace_v1'), 'the document should resolve the last workspace before the app bundle starts');
    assert(indexSource.includes('id="thoughts-stylesheet"'), 'Thought styles should have a dedicated first-paint stylesheet handle');
    assert(indexSource.indexOf('dumbpad_last_workspace_v1') < indexSource.indexOf('id="thoughts-stylesheet"'), 'the first-paint workspace must resolve before Thought stylesheet priority is selected');
    assert(indexSource.includes("dataset.initialWorkspace === 'thoughts'"), 'Thought refreshes should promote their stylesheet before the view becomes visible');
    assert(indexSource.includes("dataset.thoughtsStylesReady='true'"), 'Thought stylesheet completion should explicitly release the protected view');
    assert(styles.includes('html[data-initial-workspace="today"] main.three-column-layout'), 'the first paint should hide the editor for the today workspace');
    assert(styles.includes('html[data-initial-workspace="thoughts"] #thoughts-view'), 'the first paint should show the thoughts workspace');
    assert(styles.includes('html:not([data-thoughts-styles-ready]) #thoughts-view'), 'unstyled Thought controls should stay hidden until their stylesheet is ready');
    assert(appSource.includes('router.applyShellState(initialWorkspace)'), 'the app should apply the workspace shell before remote data loads');
    assert(appSource.includes('registerServiceWorker().catch(() => {})'), 'service worker registration should not block workspace startup');
    assert(indexSource.includes('class="today-drafts-writing-area"'), 'instant drafts should use a dedicated continuous writing surface');
    assert(indexSource.includes('<textarea id="today-drafts-input"'), 'the new-draft composer should be a wrapping textarea, not a single-line input');
    assert(todayManagerSource.includes("document.createElement('textarea')"), 'row editing should swap the display for a wrapping textarea');
    assert(todayManagerSource.includes('scrollHeight'), 'both composers should auto-grow with their content');
    assert(todayManagerSource.includes('event.isComposing'), 'IME confirm Enter must not submit or split drafts');
    assert(indexSource.includes('<p class="today-drafts-subtitle">近 3 天 · 滑页/长按操作</p>'), 'instant drafts should explain the 3-day window, paging and the long-press menu concisely under the title');
    assert(todayManagerSource.includes('<p class="today-drafts-subtitle">近 3 天 · 滑页/长按操作</p>'), 'the flip card mirror must repeat the same subtitle as the live page');
    assert(indexSource.includes('id="today-drafts-pager"') && indexSource.includes('id="today-drafts-flip-static"') && indexSource.includes('id="today-drafts-flip-flap"'),
        'the flip pager should own the whole paper card plus the static and mirrored curl copies');
    const pagerIndex = indexSource.indexOf('id="today-drafts-pager"');
    const baseCardIndex = indexSource.indexOf('<div id="today-drafts-base" class="today-drafts-sheet today-drafts-page">');
    const headerIndex = indexSource.indexOf('class="today-drafts-header"');
    const writingIndex = indexSource.indexOf('id="today-drafts-writing-area"');
    assert(baseCardIndex > pagerIndex && headerIndex > baseCardIndex && writingIndex > headerIndex,
        'the flip pager must wrap the entire paper card so the title turns together with the page');
    assert(indexSource.includes('<h2>即时草稿<button type="button" class="today-drafts-eyebrow" id="today-drafts-eyebrow">'),
        'the page counter beside the title is the tap-to-turn-page control, so it must be a real button');
    assert(/button\.today-drafts-eyebrow\s*\{[^}]*margin:\s*-10px -8px -10px -1px;/.test(todayStyles),
        'the button grows its touch target with padding paid back by negative margins, leaving the title row pixel-identical');
    assert(/button\.today-drafts-eyebrow:not\(\[disabled\]\)\s*\{[^}]*cursor:\s*pointer;/.test(todayStyles),
        'a single-page day must not look pressable');
    assert(todayManagerSource.includes("'2d ago', 'yest', 'today'"), 'day labels should use compact English abbreviations');
    assert(/\.today-drafts-eyebrow\s*\{[^}]*vertical-align:\s*-0\.22em/.test(todayStyles), 'the date subscript should hang at the title baseline');
    assert(!indexSource.includes('<footer class="today-drafts-footer">'), 'instant drafts should not repeat the lifetime hint at the bottom of the page');
    assert(!indexSource.includes('today-drafts-add'), 'instant drafts should submit through Enter without a separate add button');
    assert(!indexSource.includes('today-drafts-clear-completed'), 'instant drafts should not retain a global clear-completed action now that rows expose their own action menu');
    assert(indexSource.includes('id="clipboard-import-dialog"'), 'the clipboard import dialog should be present in the app shell');
    assert(indexSource.includes('<div class="clipboard-import-header">'), 'the clipboard dialog heading must be isolated from global app-header styles');
    assert(swSource.includes('/managers/today-drafts/today-drafts-manager.js'), 'the PWA should cache the instant drafts manager');
    assert(swSource.includes('/managers/today-drafts/today-drafts-api-client.js'), 'the PWA should cache the instant draft API client');
    assert(swSource.includes('/managers/today-drafts/today-drafts-outbox.js'), 'the PWA should cache the instant draft sync outbox');
    assert(swSource.includes('/managers/today-drafts/today-drafts-paging.js'), 'the PWA should cache the instant draft paging helper');
    assert(swSource.includes('/managers/today-drafts/today-drafts-swipe.js'), 'the PWA should cache the instant draft swipe helper');
    assert(swSource.includes('/managers/today-drafts/today-draft-action-menu.js'), 'the PWA should cache the instant draft action menu');
    assert(swSource.includes('/managers/clipboard-import-coordinator.js'), 'the PWA should cache the clipboard import coordinator');
    assert(todayStyles.includes('@media (min-width: 981px)'), 'desktop instant drafts must define their own safe inset below the fixed app header');
    assert(todayStyles.includes('height: calc(100dvh - 24px);'), 'desktop instant drafts should fill the available application height');
    assert(todayStyles.includes('width: min(100%, 820px);'), 'desktop instant drafts should retain a readable notebook width');
    assert(todayStyles.includes('padding: 65px 0 0;'), 'desktop instant drafts must clear the fixed app header without reintroducing empty space');
    assert(todayStyles.includes('flex: 1 1 auto;'), 'desktop instant draft paper should extend to the bottom of the workspace');
    assert(todayStyles.includes('padding: 26px 48px 28px;'), 'desktop instant drafts should keep the footer close to the notebook edge');
    assert(todayStyles.includes('.today-drafts-writing-area'), 'the draft page should reserve a visible writing area when no items exist');
    assert(todayStyles.includes('.today-drafts-subtitle'), 'the disposable lifetime hint should have a dedicated subtitle style');
    assert(/\.today-draft-text-display\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/.test(todayStyles), 'displayed instant drafts should wrap onto the ruled rhythm instead of truncating');
    assert(/\.today-draft-text-display\s*\{[^}]*line-height:\s*44px;/.test(todayStyles), 'each wrapped text line should sit on one 44px ruled band');
    assert(/\.today-draft-text-display\s*\{[^}]*text-indent:\s*36px;[^}]*white-space:\s*pre-wrap;/.test(todayStyles), 'the first line keeps the checkbox indent while wrapped lines start flush at the paper edge');
    assert(/\.today-draft-check\s*\{[^}]*z-index:\s*1;/.test(todayStyles), 'the checkbox must stay clickable above the flush text box');
    assert(todayStyles.includes('.selection-menu.typora-selection-menu.today-draft-action-menu') &&
        todayStyles.includes('.selection-menu.typora-selection-menu.today-draft-action-menu[hidden]') &&
        !todayStyles.includes('.tdam__bar') && !todayStyles.includes('.tdam__btn') && !todayStyles.includes('.tdam__tail') &&
        styles.includes('.selection-menu.typora-selection-menu.sm-below::after'),
        'the long-press action menu must reuse the shared iOS icon bar (classes, tail and sm-below) instead of shipping its own glass bar');
    assert(!todayStyles.includes('.today-draft-swipe-action'), 'the removed swipe action layer must not linger in the stylesheet');
    assert(todayManagerSource.includes('copyDraftToThought'), 'historical rows should expose the copy-to-thought action');
    assert(/\.today-drafts-header\s*\{[\s\S]*?margin:\s*0;[\s\S]*?padding:\s*0 0 4px;/.test(todayStyles), 'the title group should connect to the writing paper without the former footer-sized gap');
    assert(todayStyles.includes('repeating-linear-gradient'), 'the empty writing area should retain subtle ruled-paper lines');
    assert(todayManagerSource.includes("this.writingArea?.classList.toggle('is-empty', todayItems.length === 0);"), 'the composer should move between the first and next available line as today items change');
    assert(todayManagerSource.includes('bindPagerFlipActions') && todayManagerSource.includes('this.viewDay'), 'the manager should own the day paging state and flip gesture');
    assert(todayManagerSource.includes('paginateInstantDraftRows') && todayManagerSource.includes('flattenInstantDraftPages'),
        'a day longer than one sheet is cut into pages that the existing flip gesture walks');
    assert(/\.map\(node => node\.offsetHeight\)/.test(todayManagerSource), 'a draft\'s ruled-line count is measured in real layout, never guessed from the text');
    assert(/\.today-drafts-sizer\s*\{[^}]*visibility:\s*hidden;/.test(todayStyles), 'the row-height probe must lay out without ever painting');
    assert(/\.today-drafts-writing-area\.is-overflowing\s*\{[^}]*overflow-y:\s*auto;/.test(todayStyles),
        'a single draft taller than a sheet keeps its tail reachable by scrolling');
    assert(todayManagerSource.includes('this.goToDraft(draft.id)'), 'adding a draft jumps to the page that received it');
    assert(todayManagerSource.includes('page.pageCount > 1'), 'a multi-page day shows which sheet of the day is open');
    assert(todayManagerSource.includes('isInstantDraftPagerEdge('),
        'the pager claims the paper-edge band through the shared predicate so mid-row taps keep native editing');
    assert(!todayManagerSource.includes("closest('[data-today-draft-id], input, textarea"),
        'the pager may no longer hand every row drag to the row owner');
    assert(todayManagerSource.includes('flipToAdjacentPage()') && todayManagerSource.includes("this.eyebrow?.addEventListener('click'"),
        'tapping the page counter turns the sheet through the same flip the gesture uses');
    assert(!todayManagerSource.includes('handOffRowSwipeToFlip'),
        'mid-drag handoff is removed: gestures are strictly isolated to prevent animation corruption');
    assert(!todayManagerSource.includes('isInstantDraftFlipHandoff'),
        'a held press stays a row action and never morphs into a page turn mid-flight');
    assert(todayManagerSource.includes('startDraftLongPress') && todayManagerSource.includes('DRAFT_LONG_PRESS_MS'),
        'row actions open through a long-press timer instead of a competing horizontal swipe');
    assert(todayManagerSource.includes('cancelDraftLongPress'),
        'moving or lifting the pointer must cancel the long-press so it never competes with page turning');
    assert(!todayManagerSource.includes('is-swiping') && !todayManagerSource.includes('is-swipe-ready') && !todayManagerSource.includes('today-draft-swipe-x'),
        'the removed swipe gesture leaves no action-class or custom-property residue behind');
    assert(todayManagerSource.includes('openDraftMenu') && todayManagerSource.includes('this.menu.open('),
        'the manager should delegate row actions to the shared action menu component');
    assert(todayManagerSource.includes("['copy', 'thought', 'article', 'plan', 'delete']"),
        'the today menu offers copy, Thought, article, the placeholder plan action and delete');
    assert(todayManagerSource.includes("['today', 'copy', 'thought', 'article']"),
        'the historical menu swaps delete for 加入今日');
    assert(todayManagerSource.includes("'计划功能开发中'"), 'the plan action is a placeholder, mirroring the 反思 placeholder');
    assert(!todayManagerSource.includes('moveDraftToThought') && !todayManagerSource.includes('moveDraftToArticle'),
        'converting to Thought/article must copy, never move the draft out of the pad');
    assert(todayManagerSource.includes('已转为 Thought，草稿保留') && todayManagerSource.includes('已转为文章，草稿保留'),
        'converting must tell the user the draft was kept');
    assert(todayManagerSource.includes('this.onMoveToArticle'), 'turning a draft into an article should stay behind an application-level callback');
    assert(todayManagerSource.includes('contextmenu'),
        'desktop right-click opens the same action menu as the touch long-press');
    assert(todayMenuSource.includes("root.className = 'selection-menu typora-selection-menu today-draft-action-menu'") &&
        todayMenuSource.includes('ensureSelectionMenuSprite') && todayMenuSource.includes('createSelectionMenuIcon') &&
        todayMenuSource.includes("classList.toggle('sm-below'") && todayMenuSource.includes("setProperty('--sm-tail-x'") &&
        !todayMenuSource.includes('SPRITE_HTML') && !todayMenuSource.includes('tdam-idea'),
        'the action menu must reuse the shared sprite and icon bar classes instead of a private sprite');
    const iconsSource = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'selection-menu-icons.js'), 'utf8');
    assert(['sm-thought', 'sm-drafts', 'sm-article', 'sm-plan'].every(id => iconsSource.includes(`id: '${id}'`)),
        'the shared sprite must own the four draft-only icons so only one sprite is mounted');
    assert(!todayRendererSource.includes('today-draft-swipe-action'),
        'the row renderer no longer emits swipe action layers');
    assert(!todayManagerSource.includes('const pagerBox ='), 'the pager geometry has a single definition shared by gestures');
    assert(todayManagerSource.includes('copyDraftToToday'), 'historical rows should expose the copy-to-today action');
    assert(todayManagerSource.includes('completed: item.completed === true'), 'copying a historical draft into today should preserve its completion state');
    assert(todayManagerSource.includes('toaster?.show'), 're-adding a historical draft into today should surface a toast confirmation');
    assert(todayManagerSource.includes('setHeaderStats(this.viewDay)'), 'the status line should describe the day being viewed, not always today');
    assert(todayManagerSource.includes('setHeaderStats(targetDay)'), 'the pre-laid target page should carry the target day stats before the flip commits');
    assert(todayManagerSource.includes('dayWindowKeys'), 'the manager should scope rendering and sync to the 3-day window');
    assert(!todayStyles.includes('perspective:'), 'the page turn is a 2D clip + mirror curl, never a door-panel 3D rotation');
    assert(/#today-drafts-flip-flap\s*\{[^}]*transform-origin:\s*0\s*0;/.test(todayStyles), 'the mirrored back face must hinge at the left edge so the crease reflection math holds');
    assert(todayStyles.includes('.today-drafts-flip-layer'), 'the turning copies are dedicated absolutely-positioned layers');
    assert(/#today-drafts-flip-crease\s*\{/.test(todayStyles) && /#today-drafts-flip-shadow\s*\{/.test(todayStyles), 'the fold line and its feathered drop shadows are dedicated overlay layers');
    assert(todayStyles.includes('@media (prefers-reduced-motion: reduce)'), 'reduced motion must be able to still the paper immediately');
    assert(todayManagerSource.includes('applyFlipFrame') && todayManagerSource.includes('scaleX(-1)'), 'the turning page renders its back face by mirroring the sheet around the moving crease');
    assert(todayManagerSource.includes('animateFlipRelease'), 'the release should tween the crease to its landing or bounce');
    assert(todayManagerSource.includes('FLIP_COMMIT_RATIO = 0.25'), 'release commits past a quarter of the page width');
    assert(!todayManagerSource.includes("current.mode = 'corner'") && !todayManagerSource.includes('clipRectHalfPlane'),
        'corner fold mode is removed: every drag uses the single vertical-crease flip');
    assert(!todayManagerSource.includes('FLIP_CORNER_TRAVEL_RATIO') && !todayManagerSource.includes('FLIP_CORNER_GRAB_RATIO'),
        'no corner grab zone or travel threshold may remain');
    assert(indexSource.includes('id="today-drafts-flip-flap-clip"') && todayStyles.includes('.today-drafts-flip-clip'),
        'the mirrored flap must live inside an overflow-hidden clip so no fold frame escapes the paper card');
    assert(!todayManagerSource.includes('rotateY'), 'the page must not swing like a rigid door');
    // 纸背拷贝复用卡片类 .today-drafts-sheet 是有意的（它们就是整页纸面的镜像），
    // 但卡片规则本身绝不能自带 position:absolute——绝对定位只属于 .today-drafts-flip-layer。
    assert(!/\.today-drafts-sheet\s*\{[^}]*position:\s*absolute/.test(todayStyles), 'the card class must never be absolutely positioned');
    assert(/\.today-drafts-sheet\s*\{[^}]*padding:\s*26px 36px 20px;/.test(todayStyles), 'the paper card keeps its own geometry');
    assert(todayStyles.includes('.today-draft-row.is-copied'), 'a copied historical row should flash a confirmation tint');
    assert(todayManagerSource.includes("if (!input.value.trim()) return;"), 'Enter on an empty draft line should not create accidental blank records');
    assert(!rendered.includes('data-today-draft-remove'), 'instant drafts should not render a per-row delete action');
    assert(!todayRendererSource.includes('data-today-draft-remove'), 'single-draft deletion should remain outside the paper row renderer');
    assert(!todayManagerSource.includes('data-today-draft-remove'), 'the manager should not restore removed row-level delete controls');
    assert(todayManagerSource.includes('this.menu.open('), 'instant draft rows should open the shared long-press action menu');
    assert(todayManagerSource.includes('this.onMoveToThought'), 'moving a draft into Thought should stay behind an application-level callback');
    assert(todayManagerSource.includes('this.confirmationManager'), 'instant drafts deletion should be guarded by the universal confirmation manager');
    assert(todayManagerSource.includes('this.movingDraftIds'), 'a draft being moved into Thought should not be transferred twice');
    assert(todayManagerSource.includes('mergeRemoteItems') && todayManagerSource.includes('retryOutbox'), 'instant drafts should merge server state and retry local pending writes');
    assert(todayManagerSource.includes('this.scheduleSync(this.syncBackoffMs)'), 'a fully failed sync round must schedule its own follow-up so offline edits are not stranded until the next keystroke or reconnect');
    assert(todayManagerSource.includes('if (this.form?.requestSubmit)'), 'Enter submits through the form once instead of the always-falsy requestSubmit() || add() double path');
    assert(appSource.includes('createInstantDraftThought(draft.text)'), 'the application should transfer a left-swiped instant draft into Thought');
    assert(todayStyles.includes('grid-template-columns: 36px minmax(0, 1fr);'), 'instant draft rows carry no timestamp track: wrapped text must reach both ends of the ruled line');
    assert(/\.today-draft-text-display::before\s*\{[^}]*float:\s*right;[^}]*width:\s*var\(--today-draft-time-gutter\)/.test(todayStyles), 'only the first line yields room for the timestamp, through a right float');
    assert(/\.today-draft-time\s*\{[^}]*position:\s*absolute;[^}]*right:\s*0(px)?;/.test(todayStyles), 'the timestamp is a paper-edge annotation, not a grid column that shortens every line');
    assert(/\.today-draft-row:has\(textarea\) \.today-draft-time\s*\{[^}]*opacity:\s*0;/.test(todayStyles), 'inline editing cannot reserve a first line, so the timestamp must step aside');
    assert(todayStyles.includes('min-height: 44px;'), 'text rows should align with the notebook ruling');
    assert(todayStyles.includes('transparent 43px,'), 'the ruled-paper background must match the 44px draft row rhythm');
    assert(todayStyles.includes('var(--muted-text) 38%'), 'empty notebook lines should remain clearly visible through the final paper line');
    assert(!todayStyles.includes('var(--muted-text) 28%'), 'empty notebook lines should not use the former too-faint rule contrast');
    assert(todayStyles.includes('radial-gradient('), 'the writing surface should retain a subtle paper-grain texture');
    assert(todayStyles.includes('background-size: 100% 44px, 9px 9px, 13px 13px;'), 'paper grain should remain fine and independent from the writing-line rhythm');
    assert(!todayStyles.includes('border-bottom: 1px solid color-mix(in srgb, var(--muted-text) 28%, transparent);'), 'the writing surface should not add an off-rhythm closing rule now that the footer has moved into the title');
    assert(!todayStyles.includes('border-bottom: 1px solid color-mix(in srgb, var(--border-color) 72%, transparent);'), 'the title area must not stack a second divider above the ruled paper');
    assert(!todayStyles.includes('background-color: color-mix(in srgb, var(--header-bg) 94%, var(--bg-color));'), 'the writing texture should not create a second surface edge beneath the title');
    assert(!todayStyles.includes('left: 36px;'), 'the writing surface must not cut through content with a full-height margin line');
    assert(!todayStyles.includes('box-shadow: inset 2px 0'), 'editing a row must not add a competing vertical focus stripe');
    assert(todayStyles.includes('border-radius: 2px;'), 'instant draft completion controls should use a square checkbox');
    assert(todayStyles.includes('touch-action: pan-y;'), 'instant draft rows should preserve vertical page scrolling for the long-press gesture');
    assert(todayStyles.includes('.today-draft-row.is-menu-target'), 'the row under the open action menu should highlight while the menu is open');
    assert(todayStyles.includes('-webkit-touch-callout: none'), 'long-press must not trigger the native iOS text-selection callout');
    assert(todayStyles.includes('transform: translate(-50%, -65%) rotate(-45deg);'), 'the completion mark should be centered within the square rather than positioned with fixed offsets');
    assert(!todayStyles.includes('.today-draft-text:focus-visible,'), 'row editing should avoid a detached input outline');
    assert(todayManagerSource.includes('hasActiveDraftInput'), 'instant drafts manager should detect active draft input to protect editing');
    assert(todayManagerSource.includes('this.isRendering'), 'instant drafts manager should guard against reentrant renders');
    assert(todayManagerSource.includes('if (this.isRendering) return;'), 'focusout during DOM replacement must be ignored');
    assert(!todayManagerSource.includes('if (this.pendingRender) this.render();'), 'compositionend must not teardown inline editor');
    assert(/\.today-draft-link:not\(:empty\)::before\s*\{[^}]*mask-image:\s*url\("data:image\/svg\+xml/.test(todayStyles) &&
        /\.today-draft-link:not\(:empty\)::before\s*\{[^}]*text-indent:\s*0;/.test(todayStyles),
        'instant draft links should render the shared vector link glyph without inheriting the row text-indent');
    assert(/\.today-draft-text-display\s*\{[^}]*padding:\s*9px\s+6px\s+0;[^}]*margin:\s*0\s+0\s+-9px;/.test(todayStyles) &&
        /textarea\.today-draft-text\s*\{[^}]*padding:\s*9px\s+6px\s+0;[^}]*margin:\s*0\s+0\s+-9px;/.test(todayStyles) &&
        /\.today-drafts-input-row textarea\s*\{[^}]*padding:\s*9px\s+0\s+0;[^}]*margin-bottom:\s*-9px;/.test(todayStyles),
        'instant draft text and composers should sit closer to the ruled baseline while preserving exact 44px row steps');
    assert(/\.today-draft-copy\s*\{[^}]*margin-right:\s*-24px;/.test(todayStyles) &&
        /@media \(hover: none\), \(pointer: coarse\)\s*\{\s*\.today-draft-copy\s*\{\s*display:\s*none;\s*\}\s*\}/.test(todayStyles),
        'the tail copy button must take zero net inline width and hide on touch devices so full lines never wrap a blank line');

    // 新增 5 项体验优化与样式系统契约校验
    assert(indexSource.includes('id="today-drafts-day-pills"') &&
        ['2d', 'yest', 'today'].every(tab => indexSource.includes(`data-today-day-tab="${tab}"`)),
        'instant drafts header must expose 3-day capsule tabs');
    assert(indexSource.includes('id="today-drafts-submit"'), 'instant drafts composer must expose the inline submit button');
    assert(indexSource.includes('id="today-drafts-archive-btn"') && indexSource.includes('id="today-drafts-archive-modal"'),
        'instant drafts must provide the icon-only history button and read-only modal');
    const archStart = indexSource.indexOf('<button type="button" class="today-drafts-archive-btn"');
    const archBlock = indexSource.slice(archStart, indexSource.indexOf('</button>', archStart));
    assert(archBlock.includes('<svg') && !archBlock.includes('归档'),
        'the history vault trigger button must be pure SVG icon without visible "归档" label text');
    assert(rendered.includes('data-today-draft-more') && readonlyRendered.includes('data-today-draft-more'),
        'rendered rows must expose the desktop hover more button alongside the tail copy action');
    assert(/data-draft-line="dashed"/.test(todayStyles) &&
        /data-draft-line="dot"/.test(todayStyles) &&
        /data-draft-line="grid"/.test(todayStyles) &&
        /data-draft-line="blank"/.test(todayStyles) &&
        /data-draft-paper="cream"/.test(todayStyles) &&
        /data-draft-paper="sage"/.test(todayStyles) &&
        /data-draft-paper="legal"/.test(todayStyles),
        'today-drafts.css must support all 5 text line types and 4 paper styles');

    console.log('Instant drafts workspace checks passed');
}

run();
