// 即时草稿行尾复制按钮 + 长按菜单 + 失焦让路（click 保命）的 jsdom 回归：
// 1) 渲染器在可编辑行与历史只读行的展示态正文末尾都带复制按钮；
// 2) 点复制按钮 = 写剪贴板 + toast + 行高亮，且不得顺势进入行编辑；
//    clipboard API 不可用/被拒时降级 execCommand，失败要响亮报错；
// 3) 长按行唤出横向图标菜单（复制 / 转为 Thought / 转为文章 / 计划占位 / 删除），
//    移动超过容差即取消（把按压让回翻页），抬手不关、选动作才关；转为 Thought /
//    文章是复制语义，本机草稿必须保留；计划是占位、只提示不动数据；
// 4) 失焦清场必须让出当前任务：focusout 同步阶段不许重建列表（否则进行中的
//    click 目标被换掉——复选框点不上、空草稿失焦清除失效的真机根因）；
// 5) 翻页手势不认领复选框/复制按钮起笔（.today-draft-check / button 排除名单），
//    空白纸面起笔仍建手势（真机只在这里验证捕获时机，见 browser 回归）。
const assert = require('assert');
const { JSDOM } = require('jsdom');

function localDayKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function pointerEvent(dom, type, props = {}) {
    // jsdom 没有 PointerEvent：用普通 Event 挂属性，manager 只读这些字段。
    const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
    return Object.assign(event, {
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
        button: 0,
        clientX: 0,
        clientY: 0
    }, props);
}

async function run() {
    const dom = new JSDOM(`<!DOCTYPE html>
<html>
<body>
    <div id="today-drafts-view">
        <button id="today-drafts-toggle"></button>
        <span id="today-drafts-eyebrow"></span>
        <div id="today-drafts-day-pills">
            <button type="button" class="today-day-pill" data-today-day-tab="2d" aria-pressed="false">前天</button>
            <button type="button" class="today-day-pill" data-today-day-tab="yest" aria-pressed="false">昨天</button>
            <button type="button" class="today-day-pill is-active" data-today-day-tab="today" aria-pressed="true">今天</button>
        </div>
        <button type="button" id="today-drafts-archive-btn"><svg viewBox="0 0 1024 1024"></svg></button>
        <div id="today-drafts-writing-area">
            <div id="today-drafts-base">
                <ol id="today-drafts-list"></ol>
                <form id="today-drafts-form">
                    <textarea id="today-drafts-input"></textarea>
                    <button type="submit" id="today-drafts-submit" class="today-drafts-submit"></button>
                </form>
            </div>
        </div>
        <div id="today-drafts-archive-modal" hidden>
            <button type="button" data-today-archive-close></button>
            <input id="today-drafts-archive-search" type="search">
            <span id="today-drafts-archive-count"></span>
            <div id="today-drafts-archive-list"></div>
        </div>
    </div>
</body>
</html>`, { url: 'http://localhost/' });

    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    // Node 21+ 的 globalThis.navigator 是 getter-only，普通赋值会静默失败，
    // manager 读到的仍是 Node 内置 navigator（没有 clipboard）——必须 defineProperty。
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.Event = dom.window.Event;
    globalThis.KeyboardEvent = dom.window.KeyboardEvent;
    globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
    globalThis.cancelAnimationFrame = id => clearTimeout(id);
    globalThis.performance = dom.window.performance;
    if (!dom.window.CSS?.escape) {
        globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch}`) };
    } else {
        globalThis.CSS = dom.window.CSS;
    }

    const { InstantDraftsManager } = await import('../public/managers/today-drafts/today-drafts-manager.js');
    const { renderInstantDraftItem } = await import('../public/managers/today-drafts/today-drafts-renderer.js');

    // ---- 1. 渲染器：可编辑与只读行都有复制按钮，且长在展示态正文末尾 ----
    const editableHtml = renderInstantDraftItem({ id: 'row-1', text: '正文内容', completed: false, createdAt: Date.now() });
    const readonlyHtml = renderInstantDraftItem({ id: 'row-2', text: '历史内容', completed: true, createdAt: Date.now() }, { readonly: true });
    for (const [label, html] of [['editable', editableHtml], ['readonly', readonlyHtml]]) {
        const holder = document.createElement('div');
        holder.innerHTML = html;
        const row = holder.firstElementChild;
        const button = row.querySelector('[data-today-draft-copy]');
        assert(button, `${label} row must render a copy button`);
        assert.strictEqual(button.tagName, 'BUTTON', `${label} copy affordance must be a real button`);
        // 只读行的展示态只有 class 没有 data-today-draft-text-display 属性（可编辑行专属），按 class 断言。
        assert(button.closest('.today-draft-text-display'), `${label} copy button must sit inside the text tail`);
    }

    const clipboardWrites = [];
    Object.defineProperty(dom.window.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async value => { clipboardWrites.push(value); } }
    });

    const toastCalls = [];
    const toaster = { show: (message, type) => toastCalls.push([message, type]) };

    const storage = new Map();
    const initialItems = [
        { id: 'draft-1', text: '第一条要复制的内容', completed: false, day: localDayKey(), createdAt: Date.now() - 1000 },
        { id: 'draft-2', text: '第二条', completed: false, day: localDayKey(), createdAt: Date.now() }
    ];
    storage.set('items', JSON.stringify(initialItems));
    const fakeStore = {
        load: () => ({ day: localDayKey(), items: JSON.parse(storage.get('items') || '[]') }),
        save: ({ items }) => storage.set('items', JSON.stringify(items))
    };
    const fakeOutbox = {
        load: () => [],
        enqueueUpsert: () => {},
        enqueueDelete: () => {},
        retry: async () => ({ saved: [], failed: [] }),
        hasPending: () => false
    };
    let archiveFailOnce = true;
    const archiveItems = [
        { id: 'arch-1', text: '旧日记链接 https://example.org', completed: false, day: '2026-07-01', createdAt: 1000 },
        { id: 'arch-2', text: '已完成历史记录', completed: true, day: '2026-07-02', createdAt: 2000 }
    ];
    const fakeApi = {
        list: async () => ({ day: localDayKey(), items: [] }),
        listArchive: async () => {
            if (archiveFailOnce) {
                archiveFailOnce = false;
                throw new Error('network temporary error');
            }
            return { total: archiveItems.length, items: archiveItems };
        }
    };

    const thoughtCalls = [];
    const manager = new InstantDraftsManager({
        store: fakeStore,
        outbox: fakeOutbox,
        apiClient: fakeApi,
        toaster,
        // 转为 Thought / 文章必须只在应用层建目标，本机草稿不得被移走。
        onMoveToThought: async draft => { thoughtCalls.push(draft.id); return true; },
        onMoveToArticle: async () => true
    });

    // ---- 2. 点复制按钮：写剪贴板 + toast，不进编辑态 ----
    const row1 = manager.list.querySelector('[data-today-draft-id="draft-1"]');
    assert(row1, 'draft-1 must be rendered');
    const copyButton = row1.querySelector('[data-today-draft-copy]');
    assert(copyButton, 'rendered row must carry the copy button');
    copyButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(clipboardWrites, ['第一条要复制的内容'], 'copy button must write the draft text to the clipboard');
    assert(toastCalls.some(([message]) => message === '已复制到剪贴板'), 'copy must surface a success toast');
    assert(!row1.querySelector('[data-today-draft-text]'), 'copy must NOT open the inline editor');
    assert(row1.classList.contains('is-copied'), 'copy must flash the row');
    assert(copyButton.classList.contains('is-copy-success'), 'copy success must swap the icon to the checkmark');
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert(!copyButton.classList.contains('is-copy-success'), 'checkmark must revert after the feedback window');

    // ---- 2b. clipboard API 拒绝 → execCommand 降级成功 ----
    Object.defineProperty(dom.window.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new dom.window.DOMException('denied'); } }
    });
    const execCalls = [];
    dom.window.document.execCommand = command => {
        execCalls.push(command);
        return true;
    };
    const row2 = manager.list.querySelector('[data-today-draft-id="draft-2"]');
    row2.querySelector('[data-today-draft-copy]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(execCalls, ['copy'], 'clipboard failure must fall back to execCommand("copy")');
    assert(row2.classList.contains('is-copied'), 'fallback success must still flash the row');

    // ---- 2c. 两条路都失败 → 响亮报错，不假成功 ----
    Object.defineProperty(dom.window.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new dom.window.DOMException('denied'); } }
    });
    dom.window.document.execCommand = () => false;
    const toastCountBefore = toastCalls.length;
    row2.querySelector('[data-today-draft-copy]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(toastCalls.length > toastCountBefore, 'total copy failure must surface a toast');
    assert(toastCalls.at(-1)[1] === 'error', 'total copy failure must be reported as an error');

    // ---- 3. 长按行唤出操作菜单（替代原横滑手势），点动作后关闭 ----
    const longPressRow = manager.list.querySelector('[data-today-draft-id="draft-1"]');
    const longPressTarget = longPressRow.querySelector('[data-today-draft-text-display]');
    longPressTarget.dispatchEvent(pointerEvent(dom, 'pointerdown', { clientX: 200, clientY: 20 }));
    assert(!manager.menu.isOpen, 'the menu must wait for the long-press delay, not open on touch-down');
    await new Promise(resolve => setTimeout(resolve, 520));
    assert(manager.menu.isOpen, 'holding still past the delay must open the action menu');
    assert(longPressRow.classList.contains('is-menu-target'), 'the row under the menu must highlight');
    const menuActions = [...document.querySelectorAll('.today-draft-action-menu button[data-tdam-action]')].map(button => button.dataset.tdamAction);
    assert.deepStrictEqual(menuActions, ['copy', 'thought', 'article', 'plan', 'delete'],
        'the today menu offers copy, Thought, article, the plan placeholder and delete');
    document.getElementById('today-drafts-view').dispatchEvent(pointerEvent(dom, 'pointerup', { clientX: 200, clientY: 20 }));
    assert(manager.menu.isOpen, 'lifting the finger must not close the menu');
    // 2c 把 clipboard 与 execCommand 都打成了必败，这里先恢复一条可用路径再点菜单。
    Object.defineProperty(dom.window.navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async value => { clipboardWrites.push(value); } }
    });
    clipboardWrites.length = 0;
    document.querySelector('.today-draft-action-menu button[data-tdam-action="copy"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(clipboardWrites, ['第一条要复制的内容'], 'the menu copy action must write the draft text');
    assert(!manager.menu.isOpen, 'choosing an action must close the menu');
    assert(!longPressRow.classList.contains('is-menu-target'), 'closing the menu must clear the row highlight');

    // ---- 3b. 移动即取消：横拖不弹菜单（让位给翻页） ----
    longPressTarget.dispatchEvent(pointerEvent(dom, 'pointerdown', { clientX: 200, clientY: 20 }));
    document.getElementById('today-drafts-view').dispatchEvent(pointerEvent(dom, 'pointermove', { clientX: 260, clientY: 22 }));
    await new Promise(resolve => setTimeout(resolve, 520));
    assert(!manager.menu.isOpen, 'a pointer that moves past the tolerance must cancel the long-press');
    document.getElementById('today-drafts-view').dispatchEvent(pointerEvent(dom, 'pointerup', { clientX: 260, clientY: 22 }));

    // ---- 3c. 转为 Thought / 文章 = 复制：本机草稿必须保留 ----
    const pressRow = async () => {
        longPressTarget.dispatchEvent(pointerEvent(dom, 'pointerdown', { clientX: 200, clientY: 20 }));
        await new Promise(resolve => setTimeout(resolve, 520));
    };
    await pressRow();
    document.querySelector('.today-draft-action-menu button[data-tdam-action="thought"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(thoughtCalls, ['draft-1'], '转为 Thought must create the Thought through the app callback');
    assert(manager.items.some(item => item.id === 'draft-1'),
        '转为 Thought must KEEP the draft in the pad (copy semantics, not move)');
    assert(manager.list.querySelector('[data-today-draft-id="draft-1"]'), 'the kept draft must still be rendered');
    assert(toastCalls.some(([message]) => message === '已转为 Thought，草稿保留'), 'keeping the draft must be surfaced as a toast');

    await pressRow();
    document.querySelector('.today-draft-action-menu button[data-tdam-action="article"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(manager.items.some(item => item.id === 'draft-1'),
        '转为文章 must KEEP the draft in the pad (copy semantics, not move)');
    assert(toastCalls.some(([message]) => message === '已转为文章，草稿保留'), 'keeping the draft must be surfaced as a toast');

    // ---- 3d. 计划是占位：点了只提示开发中，不动数据 ----
    await pressRow();
    document.querySelector('.today-draft-action-menu button[data-tdam-action="plan"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(toastCalls.some(([message, type]) => message === '计划功能开发中' && type === 'info'),
        'the plan action must be a placeholder that only announces it is not built yet');
    assert(manager.items.length === 2, 'the plan placeholder must not touch the drafts');

    // ---- 4. 失焦清场让路：focusout 同步阶段不重建列表 ----
    const display = manager.list.querySelector('[data-today-draft-id="draft-1"] [data-today-draft-text-display]');
    display.click();
    const editor = manager.list.querySelector('[data-today-draft-id="draft-1"] [data-today-draft-text]');
    assert(editor, 'display click must open the inline editor');
    editor.value = '失焦前还在编辑';
    editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    const editorBeforeBlur = manager.list.querySelector('[data-today-draft-id="draft-1"] [data-today-draft-text]');
    // 真实浏览器里 focusout 之前焦点已经移走；jsdom 的合成事件不转焦点，手动 blur。
    editorBeforeBlur.blur();
    editorBeforeBlur.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    assert(
        manager.list.querySelector('[data-today-draft-id="draft-1"] [data-today-draft-text]') === editorBeforeBlur,
        'focusout must leave the editor node untouched in the same task'
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(!manager.list.querySelector('[data-today-draft-id="draft-1"] [data-today-draft-text]'), 'deferred cleanup must restore display mode');

    // ---- 4b. 空草稿失焦：同步阶段保留（click 保命），任务结束后删除 ----
    manager.addAfter('draft-2');
    // addAfter 走 rAF 才把空行切成编辑态（测试环境 rAF = setTimeout 0）。
    await new Promise(resolve => setTimeout(resolve, 0));
    const emptyRow = manager.list.querySelector('[data-today-draft-id]:last-child');
    assert(emptyRow, 'addAfter must append an empty draft row');
    const emptyEditor = emptyRow.querySelector('[data-today-draft-text]');
    assert(emptyEditor, 'empty draft must be in editing mode');
    const emptyId = emptyRow.dataset.todayDraftId;
    emptyEditor.blur();
    emptyEditor.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    assert(manager.items.some(item => item.id === emptyId), 'empty draft must survive the synchronous phase of focusout');
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(!manager.items.some(item => item.id === emptyId), 'empty draft must be removed once the task settles');
    assert(!manager.list.querySelector(`[data-today-draft-id="${emptyId}"]`), 'empty draft row must be gone after cleanup');

    // ---- 5. 翻页手势不认领复选框/复制按钮起笔；空白纸面仍建手势 ----
    const targetRow = manager.list.querySelector('[data-today-draft-id="draft-1"]');
    // jsdom 的 getBoundingClientRect 全零，桩成有宽度才能走到纸边热区判定。
    targetRow.getBoundingClientRect = () => ({ left: 100, right: 900, top: 0, bottom: 44, width: 800, height: 44 });
    const checkSpan = targetRow.querySelector('.today-draft-check span');
    checkSpan.dispatchEvent(pointerEvent(dom, 'pointerdown', { clientX: 110, clientY: 20 }));
    assert.strictEqual(manager.pagerInteraction, null, 'checkbox start must not be claimed by the pager gesture');
    document.getElementById('today-drafts-view').dispatchEvent(pointerEvent(dom, 'pointerup', { clientX: 110, clientY: 20 }));

    const copyTarget = targetRow.querySelector('[data-today-draft-copy]');
    copyTarget.dispatchEvent(pointerEvent(dom, 'pointerdown', { clientX: 700, clientY: 20 }));
    assert.strictEqual(manager.pagerInteraction, null, 'copy button start must not be claimed by the pager gesture');
    document.getElementById('today-drafts-view').dispatchEvent(pointerEvent(dom, 'pointerup', { clientX: 700, clientY: 20 }));

    document.getElementById('today-drafts-writing-area').dispatchEvent(pointerEvent(dom, 'pointerdown', { clientX: 500, clientY: 300 }));
    assert(manager.pagerInteraction, 'blank paper start must still arm the pager gesture');
    document.getElementById('today-drafts-view').dispatchEvent(pointerEvent(dom, 'pointerup', { clientX: 500, clientY: 300 }));

    // ---- 6. 桌面端 ··· 按钮：开关行菜单但不进入行编辑、不留下残余 click 抑制 ----
    const moreBtn = targetRow.querySelector('[data-today-draft-more]');
    assert(moreBtn, 'row must render desktop more button');
    assert(moreBtn.closest('.today-draft-text-display'), 'more button sits inline alongside tail copy action');
    moreBtn.click();
    assert.strictEqual(manager.menu.isOpen, true, 'clicking more button must open the row action menu');
    assert.strictEqual(manager.suppressDraftClick, false, 'opening via click must not arm long-press click suppression');
    moreBtn.click();
    assert.strictEqual(manager.menu.isOpen, false, 'clicking the same more button again must toggle menu closed');

    // ---- 7. 头部 3 天胶囊切换与状态同步 ----
    const yestPill = document.querySelector('[data-today-day-tab="yest"]');
    const todayPill = document.querySelector('[data-today-day-tab="today"]');
    const agoPill = document.querySelector('[data-today-day-tab="2d"]');
    yestPill.click();
    assert.strictEqual(yestPill.classList.contains('is-active') && yestPill.getAttribute('aria-pressed') === 'true', true);
    assert.strictEqual(todayPill.classList.contains('is-active'), false);
    assert.strictEqual(manager.viewDay, manager.pageDays[1], 'clicking yest pill switches viewDay to yesterday');
    agoPill.click();
    assert.strictEqual(manager.viewDay, manager.pageDays[0], 'clicking 2d pill switches viewDay to 2 days ago');
    todayPill.click();
    assert.strictEqual(manager.viewDay, manager.pageDays[2], 'clicking today pill returns to today');

    // ---- 8. 输入行内提交按钮：输入后高亮 .has-value，提交清空并新增 ----
    const form = document.getElementById('today-drafts-form');
    const input = document.getElementById('today-drafts-input');
    toastCalls.length = 0;
    input.value = '通过行内按钮提交的新草稿';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(form.classList.contains('has-value'), true, 'inputting text activates .has-value state');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    assert(manager.items.some(item => item.text === '通过行内按钮提交的新草稿'), 'submitting form creates the draft');
    assert.strictEqual(input.value, '', 'submitting clears the composer');
    assert.strictEqual(form.classList.contains('has-value'), false, 'submitting clears .has-value');
    assert(toastCalls.some(([message]) => message === '已保存草稿'), 'submitting form must surface a save toast');

    // ---- 8b. 行内编辑失焦保存与删除操作需触发 toast ----
    const createdItem = manager.items.find(item => item.text === '通过行内按钮提交的新草稿');
    const createdDisplay = manager.list.querySelector(`[data-today-draft-id="${createdItem.id}"] [data-today-draft-text-display]`);
    createdDisplay.click();
    const createdEditor = manager.list.querySelector(`[data-today-draft-id="${createdItem.id}"] [data-today-draft-text]`);
    createdEditor.value = '已修改的即时草稿正文';
    createdEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    toastCalls.length = 0;
    createdEditor.blur();
    createdEditor.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    assert(toastCalls.some(([message]) => message === '已保存修改'), 'blurring a modified draft must surface a save toast');

    toastCalls.length = 0;
    await manager.confirmRemoveDraft(createdItem.id);
    assert(!manager.items.some(item => item.id === createdItem.id), 'confirmRemoveDraft must delete the draft');
    assert(toastCalls.some(([message]) => message === '已删除草稿'), 'confirmRemoveDraft must surface a delete toast');

    // ---- 9. 历史只读归档抽屉：失败重试、检索筛选、复制与保留状态加入今日 ----
    const archBtn = document.getElementById('today-drafts-archive-btn');
    const archModal = document.getElementById('today-drafts-archive-modal');
    await manager.openArchiveModal();
    assert.strictEqual(archModal.hidden, false, 'archive button opens the history modal');
    const retryBtn = archModal.querySelector('[data-today-archive-retry]');
    assert(retryBtn, 'archive load failure must surface an explicit retry button');
    retryBtn.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.strictEqual(document.getElementById('today-drafts-archive-count').textContent, '共 2 条');
    assert.strictEqual(archModal.querySelectorAll('[data-today-archive-id]').length, 2);

    const searchInput = document.getElementById('today-drafts-archive-search');
    searchInput.value = '已完成';
    searchInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.strictEqual(archModal.querySelectorAll('[data-today-archive-id]').length, 1, 'archive search filters matching rows');
    assert.strictEqual(document.getElementById('today-drafts-archive-count').textContent, '匹配 1 / 2 条');

    clipboardWrites.length = 0;
    archModal.querySelector('[data-today-archive-copy="arch-2"]').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepStrictEqual(clipboardWrites, ['已完成历史记录'], 'archive copy action copies text cleanly');

    const countBeforeReadd = manager.items.length;
    archModal.querySelector('[data-today-archive-readd="arch-2"]').click();
    assert.strictEqual(manager.items.length, countBeforeReadd + 1, 're-adding archive item inserts a new draft for today');
    assert.strictEqual(manager.items.at(-1).text, '已完成历史记录');
    assert.strictEqual(manager.items.at(-1).completed, true, 're-adding preserves archive completed status');
    assert.strictEqual(archiveItems.length, 2, 'archive items remain untouched and read-only');

    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.strictEqual(archModal.hidden, true, 'pressing Escape closes the history modal');

    console.log('Instant drafts copy button and deferred blur checks passed');
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
