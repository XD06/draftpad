/**
 * Tiptap 适配器光标与导航黑盒测试：setValuePreservingCaret 不乱跳（issue #5）、
 * 持久化光标快照契约（mode/offset/visibleOffset/scrollTop）、目录 id 同步、
 * 关键词跳转与源码模式往返。
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
global.window = dom.window;
global.document = dom.window.document;
global.Node = dom.window.Node;
global.NodeFilter = dom.window.NodeFilter;
global.Element = dom.window.Element;
global.HTMLElement = dom.window.HTMLElement;
global.Range = dom.window.Range;
global.getSelection = dom.window.getSelection.bind(dom.window);
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
if (!dom.window.requestAnimationFrame) dom.window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
global.requestAnimationFrame = dom.window.requestAnimationFrame;
if (!dom.window.Element.prototype.scrollIntoView) {
    dom.window.Element.prototype.scrollIntoView = () => {};
}
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'public/vendor/tiptap/tiptap.bundle.js'), 'utf8'));

let failures = 0;

function check(name, condition, detail) {
    if (condition) {
        console.log(`PASS ${name}`);
    } else {
        failures += 1;
        console.error(`FAIL ${name}${detail !== undefined ? `\n  ${JSON.stringify(detail)}` : ''}`);
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
    const { HybridMarkdownEditor } = await import('../public/tiptap-editor.js');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const editor = new HybridMarkdownEditor(container, {});
    await editor.whenReady();
    const TextSelection = globalThis.DumbPadTiptap.PM.state.TextSelection;
    // jsdom 无布局 API，prosemirror 的 focus/scrollIntoView 会抛错；用纯事务选区。
    const placeCaret = (pos) => {
        const doc = editor.editor.state.doc;
        const clamped = Math.max(0, Math.min(pos, doc.content.size));
        editor.editor.view.dispatch(
            editor.editor.state.tr.setSelection(TextSelection.create(doc, clamped))
        );
    };

    // 1. 快照契约：doc 尾部光标 → { mode, offset, visibleOffset, scrollTop }
    editor.setValue('# 标题\n\n第一段内容', false);
    placeCaret(editor.editor.state.doc.content.size);
    const snapshot = editor.getPersistentCaretSnapshot();
    check(
        'snapshot: wysiwyg shape',
        Boolean(snapshot)
            && snapshot.mode === 'wysiwyg'
            && snapshot.visibleOffset === snapshot.offset
            && Number.isFinite(snapshot.offset),
        snapshot
    );

    // 2. 远端更新保光标：光标在文档尾部，更新后仍应在尾部（而非回到 0）
    editor.setValuePreservingCaret('# 标题\n\n第一段内容\n\n远端新增段落', false);
    await sleep(30);
    const snapshotAfter = editor.getPersistentCaretSnapshot();
    check(
        'setValuePreservingCaret: caret stays at tail',
        snapshotAfter && snapshotAfter.visibleOffset >= (snapshot ? snapshot.visibleOffset : 0),
        { before: snapshot && snapshot.visibleOffset, after: snapshotAfter && snapshotAfter.visibleOffset }
    );

    // 3. 光标映射：光标在"第一段内容"中间，visibleOffset 对应可见文本偏移
    editor.setValue('第一段内容', false);
    placeCaret(3);
    const mid = editor.getPersistentCaretSnapshot();
    check('caret mapping: mid offset', mid.visibleOffset > 0 && mid.visibleOffset <= '第一段内容'.length, mid);

    // 4. 源码模式往返与快照
    editor.setValue('# 标题\n\n正文', false);
    editor.setSourceMode(true);
    check('source mode: textarea exposed', Boolean(editor.getSourceTextarea()), null);
    check('source mode: value passthrough', editor.getValue() === '# 标题\n\n正文', editor.getValue());
    check('source snapshot: mode=source', editor.getPersistentCaretSnapshot()?.mode === 'source', editor.getPersistentCaretSnapshot());
    editor.setSourceMode(false);
    check('source mode: roundtrip on exit', editor.getValue() === '# 标题\n\n正文', editor.getValue());

    // 5. 源码模式的视线存档 / 恢复必须落在真正承载滚动的容器上
    //    （getScrollContainer()：桌面 .vditor-wysiwyg，移动端整页 document.scrollingElement）。
    //    旧实现快照读 this.scroller、恢复写 textarea.scrollTop（textarea 不自滚，
    //    等于没恢复），切文 / 刷新后源码模式的阅读位置永远回到顶部。
    editor.setValue('# 标题\n\n正文', false);
    editor.setSourceMode(true);
    const sourceTextarea = editor.getSourceTextarea();
    const pageScroller = editor.getScrollContainer();
    sourceTextarea.setSelectionRange(4, 4);
    pageScroller.scrollTop = 4200;
    const sourceSnap = editor.getPersistentCaretSnapshot();
    check('source snapshot: scrollTop 取自真正滚动的容器',
        sourceSnap?.mode === 'source' && sourceSnap.scrollTop === 4200, sourceSnap);

    pageScroller.scrollTop = 0;   // 模拟切文 / 载入把视线清掉
    editor.restorePersistentCaret({ mode: 'source', offset: 4, scrollTop: 2600 });
    await sleep(30);
    check('source restore: 视线写回真正滚动的容器',
        pageScroller.scrollTop === 2600, pageScroller.scrollTop);
    check('source restore: 光标偏移恢复',
        sourceTextarea.selectionStart === 4, sourceTextarea.selectionStart);
    check('source restore: 不再写 textarea 自身的 scrollTop',
        sourceTextarea.scrollTop === 0, sourceTextarea.scrollTop);

    // 6. 远端更新 / 409 合并走 setValuePreservingCaret：源码模式没有 PM 光标快照，
    //    但视线必须留在原处。jsdom 无布局，用「读 scrollHeight 即钳制」模拟浏览器
    //    在 autosize 归零帧把外层滚动位置清零。
    Object.defineProperty(sourceTextarea, 'scrollHeight', {
        configurable: true,
        get() { pageScroller.scrollTop = 0; return 5000; },
    });
    try {
        pageScroller.scrollTop = 3100;
        editor.setValuePreservingCaret('# 标题\n\n正文\n\n远端追加', false);
        check('setValuePreservingCaret: 源码模式视线不被拉到顶部',
            pageScroller.scrollTop === 3100, pageScroller.scrollTop);
    } finally {
        delete sourceTextarea.scrollHeight;
    }
    editor.setSourceMode(false);

    // 渲染模式不接管视线：由 PM 的 setCaretAtVisibleOffset / scrollIntoView 单独负责。
    // 收窄前这里会无条件读一次滚动容器，两条机制叠加且没有真机验证；钉住「零接管」。
    await sleep(50);   // 等 setSourceMode(false) 的比例恢复循环落定
    const realGetScrollContainer = editor.getScrollContainer.bind(editor);
    let scrollContainerReads = 0;
    editor.getScrollContainer = () => {
        scrollContainerReads += 1;
        return realGetScrollContainer();
    };
    try {
        editor.setValuePreservingCaret('# 标题\n\n正文\n\n远端追加二', false);
        check('setValuePreservingCaret: 渲染模式不接管滚动容器',
            scrollContainerReads === 0, scrollContainerReads);
    } finally {
        delete editor.getScrollContainer;
    }

    // 7. 增量远端合并：前段新增内容时不偏移光标/非空选区；IME 组合输入期间延迟应用
    editor.setValue('# 开头段落\n\n目标段落甲乙丙', false);
    {
        const { state, view } = editor.editor;
        let targetPos = null;
        state.doc.descendants((node, pos) => {
            if (targetPos === null && node.isText && node.text.includes('目标段落甲乙丙')) {
                targetPos = pos + '目标段落'.length;
            }
            return targetPos === null;
        });
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, targetPos, targetPos + 2)));
        editor.setValuePreservingCaret('# 开头段落\n\n远端插入一段\n\n目标段落甲乙丙', false);
        const sel = editor.editor.state.selection;
        const selected = editor.editor.state.doc.textBetween(sel.from, sel.to);
        check('setValuePreservingCaret: 远端在前面插段时非空选区仍锁在原文字上',
            selected === '甲乙', { selected, from: sel.from, to: sel.to });
    }

    // IME 组合保护：composing 期间不立刻打断，compositionend 后自动落盘
    editor.setValue('原段文字', false);
    {
        const { view } = editor.editor;
        view.input.composing = true;
        editor.isComposing = true;
        editor.setValuePreservingCaret('原段文字\n\n远端补充段落', false);
        check('setValuePreservingCaret: 组合输入期间延后替换文档（不打断 IME）',
            !editor.getValue().includes('远端补充段落'), editor.getValue());
        view.input.composing = false;
        editor.isComposing = false;
        view.dom.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }));
        await sleep(30);
        check('setValuePreservingCaret: compositionend 后自动应用被延后的远端更新',
            editor.getValue().includes('远端补充段落'), editor.getValue());
    }

    // 8. setSelectionRange(start, end) 真实定位 Markdown 偏移（bootEditor 交接场景）
    editor.setValue('# 一级标题\n\n第二段目标词在这里', false);
    const md = editor.getValue();
    const targetOffset = md.indexOf('目标词');
    editor.setSelectionRange(targetOffset, targetOffset);
    const selAfterBoot = editor.editor.state.selection;
    const endProbe = Math.min(editor.editor.state.doc.content.size, selAfterBoot.from + 3);
    const textAround = editor.editor.state.doc.textBetween(selAfterBoot.from, endProbe);
    check('setSelectionRange(offset) 按 Markdown 偏移精确定位（不再忽略参数跳回开头）',
        textAround === '目标词', { textAround, targetOffset, from: selAfterBoot.from });

    // 9. 阅读模式与非空选区下也必须持久保存/恢复滚动位置，且显式 scrollTop=0 时禁止 scrollIntoView 把视线拽回文中
    editor.setValue('# 一级标题\n\n第一段\n\n第二段目标词在这里\n\n第三段', false);
    {
        const { state, view } = editor.editor;
        let targetPos = null;
        state.doc.descendants((node, pos) => {
            if (targetPos === null && node.isText && node.text.includes('目标词')) {
                targetPos = pos + node.text.indexOf('目标词');
            }
            return targetPos === null;
        });
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, targetPos, targetPos + 3)));
        pageScroller.scrollTop = 480;
        const nonEmptySnap = editor.getPersistentCaretSnapshot();
        check('non-empty selection: snapshot retains current scrollTop & offset',
            nonEmptySnap && nonEmptySnap.mode === 'wysiwyg' && nonEmptySnap.scrollTop === 480 && nonEmptySnap.offset > 0,
            nonEmptySnap);

        editor.setReadingMode(true);
        pageScroller.scrollTop = 0;
        const readingTopSnap = editor.getPersistentCaretSnapshot();
        check('reading mode: snapshot retains scrollTop=0 (never returns null)',
            readingTopSnap && readingTopSnap.mode === 'wysiwyg' && readingTopSnap.scrollTop === 0,
            readingTopSnap);

        pageScroller.scrollTop = 360;
        editor.restorePersistentCaret({ mode: 'wysiwyg', offset: 0, visibleOffset: 0, scrollTop: 220 });
        await sleep(30);
        check('reading mode: restorePersistentCaret applies saved scrollTop',
            pageScroller.scrollTop === 220, pageScroller.scrollTop);
        editor.setReadingMode(false);

        const origDispatch = view.dispatch.bind(view);
        let sawScrollIntoView = false;
        view.dispatch = (tr) => {
            if (tr?.scrolledIntoView) sawScrollIntoView = true;
            return origDispatch(tr);
        };
        try {
            pageScroller.scrollTop = 340;
            const targetVisOffset = nonEmptySnap.visibleOffset;
            editor.restorePersistentCaret({
                mode: 'wysiwyg',
                offset: targetVisOffset,
                visibleOffset: targetVisOffset,
                scrollTop: 0,
            });
            await sleep(30);
            check('restorePersistentCaret with scrollTop=0 restores caret without scrollIntoView spike',
                pageScroller.scrollTop === 0 && !sawScrollIntoView,
                { scrollTop: pageScroller.scrollTop, sawScrollIntoView });
        } finally {
            view.dispatch = origDispatch;
        }
    }

    // 10. 移动端软键盘唤出期间的 Notion 式光标舒适区（防压紧键盘 + 末尾粘贴回拉底部灰区）
    {
        const view = editor.editor.view;
        const origMatchMedia = dom.window.matchMedia;
        const origInnerHeightDesc = Object.getOwnPropertyDescriptor(dom.window, 'innerHeight');
        const origVvDesc = Object.getOwnPropertyDescriptor(dom.window, 'visualViewport');
        const origCoordsAtPos = view.coordsAtPos.bind(view);
        const origDomRect = view.dom.getBoundingClientRect.bind(view.dom);
        const mockHeader = document.createElement('header');
        mockHeader.getBoundingClientRect = () => ({ top: 0, bottom: 56, height: 56, left: 0, right: 390, width: 390 });
        Object.defineProperty(mockHeader, 'offsetParent', { value: document.body, configurable: true });
        document.body.appendChild(mockHeader);

        let mockedVvHeight = 480;
        let mockedVvOffsetTop = 0;
        let mockedCoords = { top: 452, bottom: 478 };
        let mockedCardBottom = 600;
        const origScrollIntoView = dom.window.HTMLElement.prototype.scrollIntoView;
        const probeCalls = [];
        try {
            dom.window.matchMedia = (q) => ({
                matches: q === '(max-width: 980px)' || q === '(pointer: coarse)' || q === '(hover: none)',
                media: q,
                addListener() {},
                removeListener() {},
            });
            Object.defineProperty(dom.window, 'innerHeight', { value: 844, configurable: true });
            Object.defineProperty(dom.window, 'visualViewport', {
                value: {
                    width: 390,
                    get height() { return mockedVvHeight; },
                    get offsetTop() { return mockedVvOffsetTop; },
                    offsetLeft: 0,
                    addEventListener() {},
                    removeEventListener() {},
                },
                configurable: true,
            });
            dom.window.HTMLElement.prototype.scrollIntoView = function (opts) {
                probeCalls.push({
                    top: parseFloat(this.style.top),
                    block: opts?.block,
                    inline: opts?.inline,
                    ariaHidden: this.getAttribute('aria-hidden'),
                });
            };
            view.coordsAtPos = () => mockedCoords;
            view.dom.getBoundingClientRect = () => ({
                top: 60,
                bottom: mockedCardBottom,
                height: Math.max(0, mockedCardBottom - 60),
                left: 0,
                right: 390,
                width: 390,
            });
            view.dom.focus();
            view.dispatch(editor.editor.state.tr.setSelection(TextSelection.near(editor.editor.state.doc.resolve(2))));

            // 10a) 输入行紧压在键盘顶缘（bottom=478, visibleBottom=480）：下滚留出舒适呼吸区
            pageScroller.scrollTop = 500;
            mockedCoords = { top: 452, bottom: 478 };
            const lifted = editor.ensureMobileKeyboardCaretComfort({ reason: 'edit' });
            check('mobile keyboard comfort lifts cramped caret away from keyboard edge',
                lifted === true && pageScroller.scrollTop > 550 && pageScroller.scrollTop <= 590,
                { lifted, scrollTop: pageScroller.scrollTop });

            // 10b) 光标本就在舒适带内（top=200, bottom=228）：零滚动
            pageScroller.scrollTop = 500;
            mockedCoords = { top: 200, bottom: 228 };
            const stayed = editor.ensureMobileKeyboardCaretComfort({ reason: 'tap' });
            check('mobile keyboard comfort is a no-op when caret is already in comfort zone',
                stayed === false && pageScroller.scrollTop === 500,
                { stayed, scrollTop: pageScroller.scrollTop });

            // 10c) 光标被顶栏遮挡（top=40 < safeTop=56）：上滚让出顶栏
            pageScroller.scrollTop = 500;
            mockedCoords = { top: 40, bottom: 68 };
            const clearedHeader = editor.ensureMobileKeyboardCaretComfort({ reason: 'tap' });
            check('mobile keyboard comfort pushes caret clear of fixed header',
                clearedHeader === true && pageScroller.scrollTop < 450,
                { clearedHeader, scrollTop: pageScroller.scrollTop });

            // 10d) 末尾粘贴过度滚入底部灰区（cardBottom=320 < visibleBottom=480）：拉回消除灰区且保留光标呼吸区
            pageScroller.scrollTop = 900;
            mockedCoords = { top: 220, bottom: 248 };
            mockedCardBottom = 312;
            const pulledBack = editor.ensureMobileKeyboardCaretComfort({ reason: 'paste', alignEndVoid: true });
            check('mobile end-paste pulls back over-scrolled bottom void while keeping caret cushion',
                pulledBack === true && pageScroller.scrollTop < 760 && pageScroller.scrollTop >= 730,
                { pulledBack, scrollTop: pageScroller.scrollTop });

            // 10e) 非空划词或键盘未唤出时不干涉视口
            pageScroller.scrollTop = 500;
            mockedCoords = { top: 452, bottom: 478 };
            view.dispatch(editor.editor.state.tr.setSelection(TextSelection.create(editor.editor.state.doc, 1, 4)));
            check('mobile keyboard comfort skips when range selection is active',
                editor.ensureMobileKeyboardCaretComfort({ reason: 'edit' }) === false && pageScroller.scrollTop === 500);
            view.dispatch(editor.editor.state.tr.setSelection(TextSelection.near(editor.editor.state.doc.resolve(2))));

            // 10f) resizes-visual 下 layout scrollTop 已触底时，通过 1px 探针平移 visualViewport.offsetTop
            const origScrollTopDesc = Object.getOwnPropertyDescriptor(pageScroller, 'scrollTop');
            const origScrollHeightDesc = Object.getOwnPropertyDescriptor(pageScroller, 'scrollHeight');
            let clampedScrollTop = 1600;
            Object.defineProperty(pageScroller, 'scrollTop', {
                configurable: true,
                get: () => clampedScrollTop,
                set: (v) => { clampedScrollTop = Math.max(0, Math.min(1600, Number(v) || 0)); },
            });
            Object.defineProperty(pageScroller, 'scrollHeight', { configurable: true, get: () => 2444 });
            try {
                probeCalls.length = 0;
                mockedVvHeight = 480;
                mockedVvOffsetTop = 200; // visibleBottom = 680, maxVvOffset = 364
                mockedCoords = { top: 646, bottom: 672 }; // 仅距键盘 8px，需下移约 68px
                const pannedDown = editor.ensureMobileKeyboardCaretComfort({ reason: 'edit' });
                check('mobile comfort pans visualViewport via probe when layout scrollTop is clamped at bottom',
                    pannedDown === true
                    && probeCalls.length === 1
                    && probeCalls[0].block === 'nearest'
                    && probeCalls[0].top > 2280 && probeCalls[0].top <= 2443
                    && document.querySelectorAll('body > div[aria-hidden="true"]').length === 0,
                    { pannedDown, probeCalls });

                // 10g) 短/中文档 scroller.scrollTop===0 但 vv.offsetTop>0 露出卡片下灰区时，用探针上拉 visualViewport
                probeCalls.length = 0;
                clampedScrollTop = 0;
                mockedVvOffsetTop = 300; // visibleTop = 300, visibleBottom = 780
                mockedCoords = { top: 520, bottom: 548 };
                mockedCardBottom = 620; // voidBelowCard = 160
                const pannedUp = editor.ensureMobileKeyboardCaretComfort({ reason: 'paste', alignEndVoid: true });
                check('mobile end-paste pulls visualViewport back up even when layout scrollTop is 0',
                    pannedUp === true
                    && probeCalls.length === 1
                    && probeCalls[0].top < 200 && probeCalls[0].top >= 120
                    && document.querySelectorAll('body > div[aria-hidden="true"]').length === 0,
                    { pannedUp, probeCalls });
            } finally {
                if (origScrollTopDesc) Object.defineProperty(pageScroller, 'scrollTop', origScrollTopDesc);
                else delete pageScroller.scrollTop;
                if (origScrollHeightDesc) Object.defineProperty(pageScroller, 'scrollHeight', origScrollHeightDesc);
                else delete pageScroller.scrollHeight;
            }

            mockedVvOffsetTop = 0;
            mockedVvHeight = 844;
            pageScroller.scrollTop = 500;
            check('mobile keyboard comfort skips when soft keyboard is closed',
                editor.ensureMobileKeyboardCaretComfort({ reason: 'edit' }) === false && pageScroller.scrollTop === 500);
        } finally {
            dom.window.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
            mockHeader.remove();
            view.coordsAtPos = origCoordsAtPos;
            view.dom.getBoundingClientRect = origDomRect;
            dom.window.matchMedia = origMatchMedia;
            if (origInnerHeightDesc) Object.defineProperty(dom.window, 'innerHeight', origInnerHeightDesc);
            if (origVvDesc) Object.defineProperty(dom.window, 'visualViewport', origVvDesc);
            else delete dom.window.visualViewport;
        }
    }

    // 11. 块锚点滚动记忆：restorePersistentCaret 不误触发 onCaretChange，且块上方内容增高后仍锁定同一段落位置
    {
        const { captureScrollAnchor, resolveAnchoredScrollTop } = await import(
            pathToFileURL(path.join(ROOT, 'public/managers/heading-index.js')).href
        );
        const mockRoot = document.createElement('div');
        const h1 = document.createElement('h1');
        h1.textContent = '引言';
        const mermaidDiv = document.createElement('div');
        mermaidDiv.textContent = 'diagram';
        const h2 = document.createElement('h2');
        h2.textContent = '目标章节锚点';
        mockRoot.append(h1, mermaidDiv, h2);

        let topShift = 0; // 模拟上方 Mermaid 图表异步渲染增高 +450px
        const mockScroller = {
            ownerDocument: document,
            scrollTop: 520,
            scrollHeight: 2600,
            clientHeight: 800,
            getBoundingClientRect: () => ({ top: 44, bottom: 844, height: 800, width: 820 }),
        };
        mockRoot.getBoundingClientRect = () => ({ top: 44 - mockScroller.scrollTop, height: 2200 + topShift, width: 820 });
        h1.getBoundingClientRect = () => ({ top: 64 - mockScroller.scrollTop, bottom: 110 - mockScroller.scrollTop, height: 46, width: 740 });
        mermaidDiv.getBoundingClientRect = () => ({ top: 120 - mockScroller.scrollTop, bottom: 260 + topShift - mockScroller.scrollTop, height: 140 + topShift, width: 740 });
        h2.getBoundingClientRect = () => ({ top: 280 + topShift - mockScroller.scrollTop, bottom: 320 + topShift - mockScroller.scrollTop, height: 40, width: 740 });

        // 滚到目标章节 h2 顶部下方 15px 处：280 - scrollTop = 44 - 15 => scrollTop = 251
        mockScroller.scrollTop = 251;
        const captured = captureScrollAnchor(mockRoot, mockScroller);
        check('captureScrollAnchor records block index, tag, sample, and offsetInBlockPx',
            captured.anchor && captured.anchor.tag === 'H2' && captured.anchor.textSample.includes('目标章节锚点') && Math.abs(captured.anchor.offsetInBlockPx - 15) <= 0.1,
            captured);

        // 现在模拟切回后上方 Mermaid 增高 +450px 且 scroller 初始仍在 251
        topShift = 450;
        mockScroller.scrollHeight = 3050;
        const resolved = resolveAnchoredScrollTop(mockRoot, mockScroller, captured);
        check('resolveAnchoredScrollTop compensates +450px above-fold growth back to exact block offset (701)',
            resolved === 701,
            { resolved, expected: 701 });

        let caretCallbacks = 0;
        const origOnCaretChange = editor.onCaretChange;
        editor.onCaretChange = () => { caretCallbacks += 1; };
        try {
            editor.setValue('# 一级标题\n\n目标段落内容', false);
            editor.restorePersistentCaret({ mode: 'wysiwyg', offset: 6, visibleOffset: 6, scrollTop: 0 });
            await sleep(30);
            check('restorePersistentCaret suppresses onCaretChange while setting saved offset',
                caretCallbacks === 0,
                { caretCallbacks });
            editor.resetScrollPosition();
            check('resetScrollPosition clears settle state and resets scrollTop to 0',
                pageScroller.scrollTop === 0 && editor.isRestoringScroll() === false);
        } finally {
            editor.onCaretChange = origOnCaretChange;
        }
    }

    if (failures) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\ntiptap caret/navigation checks passed');
    process.exit(0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
