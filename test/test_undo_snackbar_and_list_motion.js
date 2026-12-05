/**
 * Unit & JSDOM contract tests for:
 * - public/managers/undo-snackbar.js (immediate show, same-scope batching, undo callback,
 *   timer cleanup, scope switch commit)
 * - public/managers/list-delete-motion.js (exact timing constants, stagger cap, box-collapse
 *   with min-height reset, mid-exit cancel returning { cancelled: true } + fromState reversal,
 *   >=80 row FLIP switch, reduced-motion skip, viewport-aware scrollIntoView)
 * - InstantDraftsManager reversible delete via UndoSnackbar (zero modal confirm, instant state
 *   commit, undo cancels pending outbox delete and restores original index)
 */
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

function createFakeAnimate(recordedCalls) {
    return function animate(keyframes, options) {
        let resolveFinished;
        let settled = false;
        const finished = new Promise(resolve => { resolveFinished = resolve; });
        const anim = {
            keyframes,
            options,
            cancelled: false,
            finished,
            finish() {
                if (settled) return;
                settled = true;
                resolveFinished();
            },
            cancel() {
                this.cancelled = true;
                if (!settled) {
                    settled = true;
                    resolveFinished();
                }
            }
        };
        recordedCalls.push({ el: this, keyframes, options, anim });
        return anim;
    };
}

async function run() {
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="today-drafts-view">
            <span id="today-drafts-eyebrow"></span>
            <span id="today-drafts-count"></span>
            <div id="today-drafts-day-pills">
                <button type="button" class="today-day-pill" data-today-day-tab="2d" aria-pressed="false">前天</button>
                <button type="button" class="today-day-pill" data-today-day-tab="yest" aria-pressed="false">昨天</button>
                <button type="button" class="today-day-pill is-active" data-today-day-tab="today" aria-pressed="true">今天</button>
            </div>
            <div id="today-drafts-writing-area">
                <div id="today-drafts-base">
                    <ol id="today-drafts-list"></ol>
                    <form id="today-drafts-form">
                        <textarea id="today-drafts-input"></textarea>
                        <button type="submit" id="today-drafts-submit"></button>
                    </form>
                </div>
            </div>
        </div>
        <ul id="motion-list"></ul>
    </body></html>`, { url: 'http://localhost/' });

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Element = dom.window.Element;
    globalThis.Event = dom.window.Event;
    globalThis.KeyboardEvent = dom.window.KeyboardEvent;
    globalThis.CustomEvent = dom.window.CustomEvent;
    globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`) };

    let reducedMotion = false;
    dom.window.matchMedia = (query) => ({
        matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
        media: query,
        addListener() {},
        removeListener() {}
    });

    const motion = await import('../public/managers/list-delete-motion.js');
    const { UndoSnackbarManager } = await import('../public/managers/undo-snackbar.js');
    const { InstantDraftsManager } = await import('../public/managers/today-drafts/today-drafts-manager.js');
    const { default: InstantDraftsOutbox } = await import('../public/managers/today-drafts/today-drafts-outbox.js');

    // 1. Timing constants & stagger cap
    assert.equal(motion.LIST_MOTION_TIMING.CONTENT_OUT_MS, 170);
    assert.equal(motion.LIST_MOTION_TIMING.BOX_OUT_MS, 230);
    assert.equal(motion.LIST_MOTION_TIMING.BOX_OUT_DELAY_MS, 110);
    assert.equal(motion.LIST_MOTION_TIMING.BOX_IN_MS, 250);
    assert.equal(motion.LIST_MOTION_TIMING.CONTENT_IN_MS, 210);
    assert.equal(motion.LIST_MOTION_TIMING.CONTENT_IN_DELAY_MS, 70);
    assert.equal(motion.LIST_MOTION_TIMING.FLASH_MS, 900);
    assert.equal(motion.LIST_MOTION_TIMING.FLASH_DELAY_MS, 140);
    assert.equal(motion.batchDelay(0), 0);
    assert.equal(motion.batchDelay(3), 120);
    assert.equal(motion.batchDelay(5), 200);
    assert.equal(motion.batchDelay(9), 200, 'stagger caps at index 5 (200ms)');
    console.log('PASS timing constants and stagger cap');

    // 2. UndoSnackbarManager batching, immediate visibility, undo callback, and scope commit
    const snackbar = new UndoSnackbarManager({ durationMs: 5000 });
    let undoneItems = null;
    let committedItems = null;
    for (let i = 1; i <= 5; i += 1) {
        snackbar.show({
            scope: 'today-drafts',
            item: { id: `d-${i}` },
            formatMessage: (count) => count > 1 ? `已删除 ${count} 条草稿` : '已删除草稿',
            onUndo: (items) => { undoneItems = items; },
            onCommit: (items) => { committedItems = items; }
        });
    }
    assert.equal(snackbar.isVisible(), true);
    assert.equal(snackbar.getActiveCount(), 5, '5 consecutive deletes merge into one batch');
    assert.equal(document.querySelector('.undo-snackbar-text').textContent, '已删除 5 条草稿');
    document.querySelector('[data-undo-snackbar-action="undo"]').click();
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(undoneItems.map(x => x.id), ['d-1', 'd-2', 'd-3', 'd-4', 'd-5']);
    assert.equal(committedItems, null, 'undo must not trigger onCommit');
    assert.equal(snackbar.isVisible(), false);

    // Scope switch commits previous batch
    snackbar.show({
        scope: 'thoughts',
        item: { id: 't-1' },
        message: '已移入垃圾桶',
        onCommit: (items) => { committedItems = items; }
    });
    snackbar.show({
        scope: 'notepads',
        item: { id: 'n-1' },
        message: '已移入垃圾桶'
    });
    assert.deepEqual(committedItems.map(x => x.id), ['t-1'], 'switching scope commits previous batch');
    snackbar.dismiss({ commit: false, immediate: true });
    console.log('PASS UndoSnackbar batching, undo, and scope commit');

    // 3. animateOut box collapse + mid-exit cancellation + fromState reversal without 0px snap
    const animCalls = [];
    dom.window.Element.prototype.animate = createFakeAnimate(animCalls);
    const listEl = document.getElementById('motion-list');
    const row = document.createElement('li');
    row.style.height = '44px';
    row.style.paddingTop = '4px';
    row.style.paddingBottom = '4px';
    Object.defineProperty(row, 'offsetHeight', { configurable: true, get: () => 44 });
    listEl.appendChild(row);

    const outCtl = motion.animateOut(row, { delay: 40, listContainer: listEl });
    assert.equal(outCtl.mode, 'box');
    assert.equal(row.style.minHeight, '0px', 'box collapse resets min-height so 44px rows collapse to 0px');
    assert.equal(animCalls.length, 2, 'content slide + box collapse');
    assert.equal(animCalls[0].options.duration, 170);
    assert.equal(animCalls[0].options.delay, 40);
    assert.equal(animCalls[1].options.duration, 230);
    assert.equal(animCalls[1].options.delay, 150);

    // Mid-exit undo interruption
    const midState = outCtl.captureVisualState();
    assert.equal(midState.mode, 'box');
    assert.ok(midState.height > 0, 'mid-exit state captures non-zero current height');
    outCtl.cancel();
    const outResult = await outCtl.finished;
    assert.equal(outResult.cancelled, true, 'cancelled exit resolves { cancelled: true } so ghost is not removed');
    assert.equal(row.style.overflow, '');
    assert.equal(row.style.minHeight, '');

    animCalls.length = 0;
    const inCtl = motion.animateIn(row, { fromState: midState, scrollIntoView: false });
    assert.equal(animCalls.length, 3, 'box reverse + content reverse + accent flash');
    assert.equal(animCalls[0].keyframes[0].height, `${midState.height}px`, 'mid-exit undo starts from captured height, NOT 0px');
    assert.equal(animCalls[2].options.duration, 900);
    animCalls.forEach(c => c.anim.finish());
    await inCtl.finished;
    console.log('PASS box collapse, mid-exit cancel, and zero-flicker fromState reversal');

    // 4. Long list (>= 80 rows) automatically switches to FLIP mode (no height animation)
    listEl.innerHTML = '';
    for (let i = 0; i < 82; i += 1) {
        const li = document.createElement('li');
        li.textContent = `row ${i}`;
        listEl.appendChild(li);
    }
    animCalls.length = 0;
    const flipCtl = motion.animateOut(listEl.children[10], { listContainer: listEl });
    assert.equal(flipCtl.mode, 'flip', 'list >= 80 rows must switch to FLIP mode');
    assert.equal(animCalls.length, 1, 'FLIP mode slides content without animating height');
    assert.equal(animCalls[0].keyframes[1].height, undefined, 'FLIP mode must never animate height');
    flipCtl.cancel();
    console.log('PASS >= 80 row automatic FLIP mode');

    // 5. Reduced motion skips all WAAPI animations
    reducedMotion = true;
    animCalls.length = 0;
    const rmOut = motion.animateOut(listEl.children[0], { listContainer: listEl });
    assert.equal(rmOut.mode, 'instant');
    assert.equal(animCalls.length, 0, 'reduced-motion skips exit animations');
    await rmOut.finished;
    const rmIn = motion.animateIn(listEl.children[0], { scrollIntoView: false });
    assert.equal(animCalls.length, 0, 'reduced-motion skips restore animations');
    await rmIn.finished;
    reducedMotion = false;
    console.log('PASS prefers-reduced-motion skips all animations');

    // 6. Viewport-aware scrollIntoView (in-view does not scroll, out-of-view scrolls smooth nearest)
    let scrollCalls = [];
    const scrollRow = document.createElement('div');
    scrollRow.scrollIntoView = (opts) => scrollCalls.push(opts);
    scrollRow.getBoundingClientRect = () => ({ top: 100, bottom: 144, width: 300, height: 44 });
    assert.equal(motion.scrollRowIntoViewIfNeeded(scrollRow), false);
    assert.equal(scrollCalls.length, 0, 'row inside viewport must NOT trigger scrollIntoView');
    scrollRow.getBoundingClientRect = () => ({ top: -120, bottom: -76, width: 300, height: 44 });
    assert.equal(motion.scrollRowIntoViewIfNeeded(scrollRow), true);
    assert.deepEqual(scrollCalls, [{ block: 'nearest', behavior: 'smooth' }]);
    console.log('PASS viewport-aware scrollIntoView');

    // 7. InstantDraftsManager delete + Undo via UndoSnackbar (zero confirmation modal!)
    reducedMotion = true;
    const today = (() => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const mem = new Map();
    const store = {
        load: () => ({ day: today, items: JSON.parse(mem.get('items') || '[]') }),
        save: ({ items }) => mem.set('items', JSON.stringify(items))
    };
    mem.set('items', JSON.stringify([
        { id: 'd1', text: '草稿一', completed: false, day: today, version: 1, createdAt: 1000, updatedAt: 1000 },
        { id: 'd2', text: '草稿二', completed: false, day: today, version: 1, createdAt: 2000, updatedAt: 2000 },
        { id: 'd3', text: '草稿三', completed: false, day: today, version: 1, createdAt: 3000, updatedAt: 3000 }
    ]));
    const outboxStorage = {
        data: {},
        getItem(k) { return this.data[k] ?? null; },
        setItem(k, v) { this.data[k] = String(v); }
    };
    const outbox = new InstantDraftsOutbox({ storage: outboxStorage });
    let confirmCalls = 0;
    const manager = new InstantDraftsManager({
        store,
        outbox,
        apiClient: {
            list: async () => ({ day: today, items: [] }),
            put: async (_id, body) => ({ draft: { id: _id, ...body, version: 1 } }),
            delete: async () => ({ success: true })
        },
        confirmationManager: { show: async () => { confirmCalls += 1; return true; } },
        undoSnackbar: snackbar
    });

    await manager.confirmRemoveDraft('d2');
    assert.equal(confirmCalls, 0, 'confirmRemoveDraft must NOT open confirmation modal');
    assert.deepEqual(manager.items.map(x => x.id), ['d1', 'd3'], 'business state removes d2 immediately');
    assert.equal(snackbar.isVisible(), true, 'Undo Snackbar is immediately visible');
    assert.equal(outbox.load().some(o => o.kind === 'delete' && o.draftId === 'd2'), true);

    // Click Undo -> restores d2 at exact index 1 and cancels pending outbox delete!
    document.querySelector('[data-undo-snackbar-action="undo"]').click();
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(manager.items.map(x => x.id), ['d1', 'd2', 'd3'], 'Undo restores d2 at exact original index 1');
    assert.equal(outbox.load().some(o => o.kind === 'delete' && o.draftId === 'd2'), false, 'pending outbox delete cancelled cleanly');
    snackbar.dismiss({ commit: false, immediate: true });
    console.log('PASS InstantDraftsManager Undo Snackbar delete & restore integration');

    console.log('\nAll Undo Snackbar & list delete/restore motion checks passed');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
