const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

function localDayKey(offsetDays = 0) {
    const date = new Date();
    date.setDate(date.getDate() - offsetDays);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function pointerEvent(dom, type, props = {}) {
    const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
    return Object.assign(event, {
        pointerId: 1,
        isPrimary: true,
        pointerType: 'touch',
        button: 0,
        clientX: 0,
        clientY: 0
    }, props);
}

async function run() {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const todayCss = fs.readFileSync(path.join(ROOT, 'public', 'Assets', 'today-drafts.css'), 'utf8');

    // Static checks for cold-start modulepreload & scoped motion language
    assert(
        indexHtml.includes("managers/today-drafts/today-drafts-manager.js")
        && indexHtml.includes("preload.rel = 'modulepreload'"),
        'index.html should dynamically modulepreload instant-drafts modules when initialWorkspace is today'
    );
    assert(
        todayCss.includes('--draft-ease-out:')
        && todayCss.includes('--draft-ease-snappy:')
        && todayCss.includes('--draft-ease-spring:'),
        'today-drafts.css should define unified motion tokens'
    );
    assert(
        todayCss.includes('transform-origin: calc(var(--sm-tail-x, 50%) + 6px) 100%;')
        && todayCss.includes('transform-origin: calc(var(--sm-tail-x, 50%) + 6px) 0%;'),
        'action menu should scale from its pointer tail origin'
    );
    assert(
        todayCss.includes('.today-day-pill-thumb')
        && todayCss.includes('today-archive-panel-in')
        && todayCss.includes('today-archive-sheet-in')
        && todayCss.includes('.today-drafts-archive-skeleton'),
        'today-drafts.css should style segmented thumb glide, modal animations, and archive skeletons'
    );

    const dom = new JSDOM(`<!DOCTYPE html>
<html>
<body>
    <div id="today-drafts-view">
        <button id="toggle-today-drafts"></button>
        <div id="today-drafts-pager">
            <div id="today-drafts-base">
                <span id="today-drafts-count"></span>
                <button type="button" id="today-drafts-eyebrow"></button>
                <div id="today-drafts-day-pills">
                    <button type="button" class="today-day-pill" data-today-day-tab="2d">前天</button>
                    <button type="button" class="today-day-pill" data-today-day-tab="yest">昨天</button>
                    <button type="button" class="today-day-pill is-active" data-today-day-tab="today">今天</button>
                </div>
                <button type="button" id="today-drafts-archive-btn"><svg viewBox="0 0 24 24"></svg></button>
                <div id="today-drafts-writing-area">
                    <ol id="today-drafts-list"></ol>
                    <form id="today-drafts-form">
                        <textarea id="today-drafts-input"></textarea>
                        <button type="submit" id="today-drafts-submit" class="today-drafts-submit"></button>
                    </form>
                </div>
            </div>
            <div id="today-drafts-flip-static" hidden></div>
            <div id="today-drafts-flip-flap" hidden></div>
            <div id="today-drafts-flip-curl" hidden></div>
            <div id="today-drafts-flip-shadow" hidden></div>
            <div id="today-drafts-flip-crease" hidden></div>
        </div>
        <div id="today-drafts-archive-modal" hidden>
            <div class="today-drafts-archive-panel">
                <button type="button" data-today-archive-close></button>
                <input id="today-drafts-archive-search" type="search">
                <span id="today-drafts-archive-count"></span>
                <div id="today-drafts-archive-list"></div>
            </div>
        </div>
    </div>
</body>
</html>`, { url: 'http://localhost/' });

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Event = dom.window.Event;
    globalThis.KeyboardEvent = dom.window.KeyboardEvent;
    globalThis.sessionStorage = dom.window.sessionStorage;
    globalThis.requestAnimationFrame = fn => setTimeout(fn, 16);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    if (!dom.window.CSS?.escape) {
        globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`) };
    } else {
        globalThis.CSS = dom.window.CSS;
    }

    let nowMs = 1000;
    const origDateNow = Date.now;
    globalThis.performance = { now: () => nowMs };

    const { InstantDraftsManager } = await import('../public/managers/today-drafts/today-drafts-manager.js');

    const today = localDayKey(0);
    const yesterday = localDayKey(1);
    const baseTime = Date.now();
    const initialItems = [
        { id: 'y1', text: '昨天的草稿', completed: false, day: yesterday, version: 1, createdAt: baseTime - 86400000, updatedAt: baseTime - 86400000 },
        { id: 'd1', text: '今天第一条', completed: false, day: today, version: 1, createdAt: baseTime - 2000, updatedAt: baseTime - 2000 },
        { id: 'd2', text: '今天第二条', completed: false, day: today, version: 1, createdAt: baseTime - 1000, updatedAt: baseTime - 1000 }
    ];

    let storeSaveCount = 0;
    let storedItems = initialItems.map(item => ({ ...item }));
    const fakeStore = {
        load: () => ({ day: today, items: storedItems.map(item => ({ ...item })) }),
        save: ({ items }) => {
            storeSaveCount += 1;
            storedItems = items.map(item => ({ ...item }));
        }
    };

    let outboxQueue = [];
    let nextPutResponse = null;
    const fakeOutbox = {
        load: () => outboxQueue.slice(),
        save: next => { outboxQueue = next.slice(); },
        hasPending: id => outboxQueue.some(entry => entry.draftId === id),
        enqueueUpsert: draft => {
            outboxQueue = outboxQueue.filter(entry => entry.draftId !== draft.id);
            outboxQueue.push({ id: `ob-${draft.id}`, kind: 'upsert', draftId: draft.id, draft: { ...draft } });
        },
        enqueueDelete: () => {},
        retry: async () => {
            if (!outboxQueue.length) return { saved: [], remaining: [] };
            const item = outboxQueue.shift();
            const remote = nextPutResponse || { ...item.draft, version: (item.draft.version || 0) + 1, updatedAt: item.draft.updatedAt + 10 };
            nextPutResponse = null;
            return { saved: [{ item, result: { draft: remote } }], remaining: [] };
        }
    };

    let archiveFail = true;
    const archiveRemoteItems = [
        { id: 'arch-1', text: '归档一条记录', completed: false, day: localDayKey(5), createdAt: baseTime - 5 * 86400000, updatedAt: baseTime - 5 * 86400000 }
    ];
    const fakeApi = {
        list: async () => ({ day: today, items: initialItems.map(item => ({ ...item })) }),
        listArchive: async () => {
            if (archiveFail) {
                archiveFail = false;
                throw new Error('offline');
            }
            return { total: archiveRemoteItems.length, items: archiveRemoteItems.map(item => ({ ...item })) };
        }
    };

    // Give layout elements measurable dimensions in jsdom
    const listEl = document.getElementById('today-drafts-list');
    const areaEl = document.getElementById('today-drafts-writing-area');
    const baseEl = document.getElementById('today-drafts-base');
    const pagerEl = document.getElementById('today-drafts-pager');
    Object.defineProperty(listEl, 'clientWidth', { value: 340, configurable: true });
    Object.defineProperty(areaEl, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(pagerEl, 'clientWidth', { value: 360, configurable: true });
    Object.defineProperty(pagerEl, 'clientHeight', { value: 680, configurable: true });

    let sizerCount = 0;
    const origAppendChild = baseEl.appendChild.bind(baseEl);
    baseEl.appendChild = node => {
        if (node?.classList?.contains('today-drafts-sizer')) {
            sizerCount += 1;
            for (const child of node.children) {
                Object.defineProperty(child, 'offsetHeight', { value: 44, configurable: true });
            }
        }
        return origAppendChild(node);
    };

    const manager = new InstantDraftsManager({
        store: fakeStore,
        outbox: fakeOutbox,
        apiClient: fakeApi
    });

    let applyCalls = 0;
    const origApplyPageToBase = manager.applyPageToBase.bind(manager);
    manager.applyPageToBase = page => {
        applyCalls += 1;
        return origApplyPageToBase(page);
    };

    // 1. Identical mergeRemoteItems must avoid persist, sizer, and render
    storeSaveCount = 0;
    sizerCount = 0;
    applyCalls = 0;
    manager.mergeRemoteItems(initialItems.map(item => ({ ...item })));
    assert.strictEqual(storeSaveCount, 0, 'identical mergeRemoteItems must not rewrite localStorage');
    assert.strictEqual(sizerCount, 0, 'identical mergeRemoteItems must not trigger sizer measurement');
    assert.strictEqual(applyCalls, 0, 'identical mergeRemoteItems must not rebuild list DOM');

    // 2. Own WebSocket echo with identical or metadata-only fields must avoid DOM rebuild
    manager.handleSocketUpdate({ action: 'update', payload: { ...initialItems[1] } });
    assert.strictEqual(applyCalls, 0, 'identical WS echo must not rebuild DOM');
    manager.handleSocketUpdate({
        action: 'update',
        payload: { ...initialItems[1], version: 2, updatedAt: initialItems[1].updatedAt + 50 }
    });
    assert.strictEqual(applyCalls, 0, 'metadata-only WS update must not rebuild DOM');
    assert.strictEqual(manager.items.find(i => i.id === 'd1').version, 2, 'metadata-only WS update must advance version');

    // 3. Checkbox toggle updates DOM in-place without rebuilding list, and retryOutbox preserves DOM node
    const rowBefore = manager.list.querySelector('[data-today-draft-id="d1"]');
    const checkboxBefore = rowBefore.querySelector('[data-today-draft-complete]');
    checkboxBefore.checked = true;
    checkboxBefore.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    assert.strictEqual(applyCalls, 0, 'checkbox toggle must update DOM in-place without list rebuild');
    assert.strictEqual(
        manager.list.querySelector('[data-today-draft-id="d1"] [data-today-draft-complete]'),
        checkboxBefore,
        'checkbox toggle must preserve the exact <input> element reference'
    );
    assert.strictEqual(rowBefore.classList.contains('is-completed'), true, 'row must gain is-completed class in-place');
    assert.strictEqual(document.getElementById('today-drafts-count').textContent, '1/2 已完成', 'header count must update in-place');

    nextPutResponse = {
        ...manager.items.find(i => i.id === 'd1'),
        version: 3,
        updatedAt: Date.now() + 500
    };
    await manager.retryOutbox();
    assert.strictEqual(applyCalls, 0, 'metadata-only retryOutbox response must not rebuild list DOM');
    assert.strictEqual(
        manager.list.querySelector('[data-today-draft-id="d1"] [data-today-draft-complete]'),
        checkboxBefore,
        'retryOutbox metadata sync must keep the same DOM node intact'
    );

    // 4. Per-item line cache prevents re-measuring unchanged items when adding/removing 1 item
    const sizersBeforeAdd = sizerCount;
    manager.add('新增一条测试缓存');
    const sizersAfterAdd = sizerCount;
    assert.strictEqual(sizersAfterAdd - sizersBeforeAdd, 1, 'adding one draft should run sizer once for the single uncached item');
    const createdId = manager.items.find(i => i.text === '新增一条测试缓存').id;
    manager.remove(createdId);
    assert.strictEqual(sizerCount, sizersAfterAdd, 'removing an item whose siblings are cached must create 0 sizers');

    // 5. Flick velocity commits flip under 25% distance, while stationary partial drag rebounds
    const viewEl = document.getElementById('today-drafts-view');
    const startDrag = (startX, deltaX, holdMs) => {
        Date.now = () => nowMs;
        try {
            nowMs = 1000;
            viewEl.dispatchEvent(pointerEvent(dom, 'pointerdown', { pointerId: 9, clientX: startX, clientY: 300 }));
            nowMs = 1020;
            viewEl.dispatchEvent(pointerEvent(dom, 'pointermove', { pointerId: 9, clientX: startX + deltaX * 0.5, clientY: 300 }));
            nowMs = 1040;
            viewEl.dispatchEvent(pointerEvent(dom, 'pointermove', { pointerId: 9, clientX: startX + deltaX, clientY: 300 }));
            nowMs = 1040 + holdMs;
            viewEl.dispatchEvent(pointerEvent(dom, 'pointerup', { pointerId: 9, clientX: startX + deltaX, clientY: 300 }));
        } finally {
            Date.now = origDateNow;
        }
    };

    // Stationary partial drag (<25% of 360px = 45px, held 120ms before release) -> must NOT commit
    startDrag(40, 45, 120);
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.strictEqual(manager.viewDay, today, 'stationary partial drag under 25% must rebound to today');

    // Fast flick (<25% of 360px = 50px, fast velocity >0.45 px/ms, immediate release) -> must commit to yesterday
    startDrag(40, 50, 5);
    // Interrupt the in-flight release animation immediately by tapping view / starting next gesture
    assert.ok(manager.flipAnim, 'release animation should be running immediately after flick');
    assert.strictEqual(manager.activeFlipCurrent?.ready, true, 'fast flick should mark flip as ready');
    manager.settleActiveFlip();
    assert.strictEqual(manager.viewDay, yesterday, 'interrupting a committed flip must preserve targetPage instead of dropping it');

    // 6. Archive modal SWR cache & error/retry path
    const archModal = document.getElementById('today-drafts-archive-modal');
    await manager.openArchiveModal();
    assert.strictEqual(archModal.hidden, false, 'archive modal must open');
    assert.ok(document.querySelector('[data-today-archive-retry]'), 'first load failure without cache must still surface retry');
    await manager.loadArchive({ force: true });
    assert.strictEqual(document.querySelectorAll('[data-today-archive-id]').length, 1, 'retry succeeds and renders archive item');
    manager.closeArchiveModal();
    assert.strictEqual(archModal.hidden, true, 'closeArchiveModal hides modal synchronously in jsdom');

    // Simulate fresh manager in same session reading sessionStorage SWR cache immediately
    archiveFail = true;
    const manager2 = new InstantDraftsManager({
        store: fakeStore,
        outbox: fakeOutbox,
        apiClient: fakeApi
    });
    const openPromise = manager2.openArchiveModal();
    assert.strictEqual(document.querySelectorAll('[data-today-archive-id]').length, 1, 'SWR cache must hydrate archive list synchronously before fetch finishes');
    await openPromise;
    assert.strictEqual(document.querySelectorAll('[data-today-archive-id]').length, 1, 'cached archive stays visible even if background revalidation fails');

    console.log('Instant drafts perf, caching and motion checks passed');
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
