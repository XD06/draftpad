/**
 * 长文首屏渲染与渐进水合性能门禁（JSDOM 单元测试）：
 * 1) 验证视口窗口化 HTML 快照（<= 120KB + .boot-preview-spacer + blockOffset，超长单块仍返回 null）；
 * 2) 验证代码高亮插件单实例（dumbpadLowlight$）及禁止 plain/无语言块触发 highlightAuto；
 * 3) 验证直接 DOM 解析通道（parser.parse(..., { asElement: true })）完整保留高亮/时间/任务/链接/居中规范化与 spy 计数；
 * 4) 验证超 90 块渐进式分块水合的分块推进、getValue 同步补全与 TrailingNode 末尾结构零差异。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

function setupDom() {
    const dom = new JSDOM('<!doctype html><html><body><div id="editor-host"></div></body></html>', {
        url: 'http://127.0.0.1:3000/',
    });
    const { window } = dom;
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.navigator = window.navigator;
    globalThis.HTMLElement = window.HTMLElement;
    globalThis.Element = window.Element;
    globalThis.Node = window.Node;
    globalThis.NodeFilter = window.NodeFilter;
    globalThis.DocumentFragment = window.DocumentFragment;
    globalThis.MutationObserver = window.MutationObserver;
    globalThis.CustomEvent = window.CustomEvent;
    globalThis.DOMParser = window.DOMParser;
    globalThis.localStorage = window.localStorage;
    globalThis.CSS = window.CSS || { escape: (s) => String(s) };
    globalThis.getComputedStyle = window.getComputedStyle.bind(window);
    globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    return dom;
}

function buildLongArticle(sectionCount = 30, { endWithCodeBlock = false } = {}) {
    const sections = [];
    for (let i = 1; i <= sectionCount; i += 1) {
        sections.push(
            `## 第 ${i} 节性能测试标题`,
            '',
            `第 ${i} 节正文包含 ==高亮片段 ${i}== 与行内代码 \`fn_${i}()\`，以及 [[time:2026-12-05 10:00:00]] 和链接 https://example.com/s/${i} 。`,
            '',
            '- [~] 进行中任务',
            '',
            '```js',
            `const item${i} = ${i};`,
            '```',
            ''
        );
    }
    if (endWithCodeBlock) {
        sections.push('```js', 'const tailMarker = "end";', '```');
    } else {
        sections.push('结尾普通段落，用于验证渐进水合结束后的末尾收敛。');
    }
    return sections.join('\n');
}

async function testWindowedSnapshot(doc) {
    const {
        serializeEditorRenderedSnapshot,
        saveRenderedSnapshot,
        loadRenderedSnapshot,
    } = await import('../public/managers/rendered-snapshot-cache.js');

    const root = doc.createElement('div');
    root.className = 'tiptap ProseMirror vditor-reset';
    const scroller = doc.createElement('div');
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800, left: 0, right: 800, width: 800 });
    root.getBoundingClientRect = () => ({ top: -4800, bottom: 5200, height: 10000, left: 0, right: 800, width: 800 });

    const blockHeights = [];
    for (let i = 0; i < 250; i += 1) {
        const block = doc.createElement(i % 5 === 0 ? 'h2' : 'p');
        block.textContent = `Block #${i} - ` + 'x'.repeat(180);
        const top = -4800 + i * 40;
        block.getBoundingClientRect = () => ({
            top,
            bottom: top + 36,
            height: 36,
            left: 0,
            right: 800,
            width: 800,
        });
        blockHeights.push(top);
        root.appendChild(block);
    }

    const snap = serializeEditorRenderedSnapshot(root, { scroller });
    assert(snap && typeof snap.html === 'string', 'windowed snapshot should serialize 250-block DOM');
    assert(snap.html.length < 120000, `expected <120KB snapshot, got ${snap.html.length}`);
    assert(snap.html.includes('boot-preview-spacer'), 'windowed snapshot must contain boot-preview-spacer');
    assert(snap.html.includes('data-boot-spacer="top"'), 'scrolled mid-doc snapshot should include top spacer');
    assert(snap.html.includes('data-boot-spacer="bottom"'), 'scrolled mid-doc snapshot should include bottom spacer');
    assert(snap.blockOffset > 50 && snap.blockOffset < 160, `unexpected blockOffset: ${snap.blockOffset}`);

    const md = blockHeights.map((_, i) => `p${i}`).join('\n');
    const saved = saveRenderedSnapshot('long-note', md, root, globalThis.localStorage, { scroller });
    assert.equal(saved, true, 'saveRenderedSnapshot must succeed for windowed snapshot');
    const loaded = loadRenderedSnapshot('long-note', md, globalThis.localStorage);
    assert(loaded, 'loadRenderedSnapshot must return saved windowed snapshot');
    assert.equal(loaded.blockOffset, snap.blockOffset, 'loadRenderedSnapshot must preserve blockOffset');

    const singleGiantRoot = doc.createElement('div');
    const giantBlock = doc.createElement('p');
    giantBlock.textContent = 'z'.repeat(260000);
    singleGiantRoot.appendChild(giantBlock);
    const oversized = serializeEditorRenderedSnapshot(singleGiantRoot);
    assert.equal(oversized, null, 'single block exceeding MAX_SINGLE_HTML_CHARS must return null');
    console.log('PASS 1. windowed snapshot slicing, blockOffset & single-block limit');
}

async function testLowlightDeduplication(HybridMarkdownEditor, lowlight) {
    const host = document.createElement('div');
    document.body.appendChild(host);

    const origHighlightAuto = lowlight.highlightAuto;
    let highlightAutoCalls = 0;
    if (typeof origHighlightAuto === 'function') {
        lowlight.highlightAuto = (...args) => {
            highlightAutoCalls += 1;
            return origHighlightAuto.apply(lowlight, args);
        };
    }

    const ed = new HybridMarkdownEditor(host);
    await ed.whenReady();
    try {
        const pluginKeys = ed.editor.state.plugins.map((p) => String(p?.key || ''));
        const legacyLowlight = pluginKeys.filter((k) => /^lowlight\$\d*$/.test(k));
        assert.equal(legacyLowlight.length, 0, `unexpected duplicate lowlight plugins: ${legacyLowlight.join(',')}`);
        assert(pluginKeys.includes('dumbpadLowlight$'), 'dumbpadLowlight$ plugin must be active');

        ed.setValue([
            '```plain',
            'const ignoredPlain = 1;',
            '```',
            '',
            '```',
            'const ignoredBare = 2;',
            '```',
            '',
            '```js',
            'const activeJs = 3;',
            '```',
        ].join('\n'), false);

        assert.equal(highlightAutoCalls, 0, 'highlightAuto must never be called');
        const plugin = ed.editor.state.plugins.find((p) => p?.key === 'dumbpadLowlight$');
        const decosBefore = plugin.getState(ed.editor.state)?.set?.find?.() || [];
        assert(decosBefore.length > 0, 'js block must receive syntax highlight decorations');

        let plainNodeFrom = 0;
        let plainNodeTo = 0;
        let jsPos = -1;
        ed.editor.state.doc.descendants((node, pos) => {
            if (node.type.name === 'codeBlock') {
                if (node.attrs.language === 'js') jsPos = pos;
                else if (!plainNodeTo) {
                    plainNodeFrom = pos;
                    plainNodeTo = pos + node.nodeSize;
                }
            }
        });
        assert(
            decosBefore.every((d) => d.from > plainNodeTo || d.to < plainNodeFrom),
            'plain/bare code blocks must not carry highlight decorations'
        );

        ed.editor.commands.insertContentAt(jsPos + 1, 'let extra = 4; ');
        const decosAfter = plugin.getState(ed.editor.state)?.set?.find?.() || [];
        assert(decosAfter.length > decosBefore.length, 'editing js block must incrementally update highlight decorations');
        console.log('PASS 2. single dumbpadLowlight$ plugin & zero highlightAuto');
    } finally {
        if (typeof origHighlightAuto === 'function') {
            lowlight.highlightAuto = origHighlightAuto;
        }
        ed.destroy();
        host.remove();
    }
}

async function testDirectElementParseAndSpies(HybridMarkdownEditor) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const ed = new HybridMarkdownEditor(host);
    await ed.whenReady();
    try {
        const md = [
            '# <center>居中标题</center>',
            '',
            '这里有 ==黄色高亮==，时间 [[time:2026-12-05 10:00:00]]，链接 https://example.com/a 与邮箱 user@example.com。',
            '',
            '- [~] 进行中的条目',
        ].join('\n');

        const mdParser = ed.editor.storage.markdown.parser;
        const origParse = mdParser.parse;
        let parseCalls = 0;
        mdParser.parse = function wrappedParse(...args) {
            parseCalls += 1;
            return origParse.apply(this, args);
        };

        const el = mdParser.parse(md, { asElement: true });
        assert(el && el.nodeType === 1, 'parser.parse(..., { asElement: true }) must return a DOM Element');
        assert.equal(el.querySelector('h1')?.getAttribute('data-align'), 'center', 'centered heading normalized');
        assert(el.querySelector('mark'), 'highlight mark created');
        assert(el.querySelector('[data-time-marker="true"]'), 'time marker created');
        assert.equal(el.querySelector('li[data-doing="true"]') !== null, true, 'doing task item stamped');
        assert.equal(el.querySelector('a[href="https://example.com/a"]') !== null, true, 'bare URL linkified');
        assert.equal(el.querySelector('a[href^="mailto:"]'), null, 'bare email mailto unwrapped');

        parseCalls = 0;
        ed.setValue(md, false);
        assert.equal(parseCalls, 1, 'cold setValue invokes wrapped parser.parse once');
        ed.setValue(md, false);
        assert.equal(parseCalls, 1, 'cached identical setValue skips parser.parse');
        console.log('PASS 3. direct-DOM parser.parse & spy compatibility');
    } finally {
        ed.destroy();
        host.remove();
    }
}

async function testProgressiveChunkHydration(HybridMarkdownEditor) {
    for (const endWithCodeBlock of [false, true]) {
        const host = document.createElement('div');
        document.body.appendChild(host);

        const longMd = buildLongArticle(20, { endWithCodeBlock });
        const ed = new HybridMarkdownEditor(host);
        await ed.whenReady();

        try {
            ed.setValue(longMd, false, { forceChunked: false });
            const monoDoc = ed.editor.state.doc;
            const monoMd = ed.getValue();
            assert(monoDoc.childCount > 75, `expected >75 blocks in test fixture, got ${monoDoc.childCount}`);

            // Reset editor to empty doc and clear cache so chunked setValue exercises full parse + chunking
            ed.setValue('', false, { forceChunked: false });
            ed._parsedDocuments.clear();

            // A) Mid-hydration flush via getValue()
            ed.setValue(longMd, false, {
                forceChunked: true,
                chunkThreshold: 20,
                initialChunkBlocks: 10,
                chunkBlocks: 15,
            });
            assert.equal(ed.hasPendingHydration(), true, 'hasPendingHydration must be true immediately after chunked setValue');
            assert(ed.editor.state.doc.childCount < 30, `initial chunk should be small (<30), got ${ed.editor.state.doc.childCount}`);
            assert.notEqual(ed.scroller.querySelector('.tiptap-hydrate-spacer'), null, 'hydrate spacer should exist in scroller');
            assert.equal(ed.editor.view.dom.querySelector('.tiptap-hydrate-spacer'), null, 'hydrate spacer must stay outside .tiptap');

            const flushedValue = ed.getValue();
            assert.equal(ed.hasPendingHydration(), false, 'getValue() must flush pending hydration synchronously');
            assert.equal(flushedValue, monoMd, 'getValue() after sync flush must equal monolithic markdown');
            assert.equal(ed.scroller.querySelector('.tiptap-hydrate-spacer'), null, 'spacer must be removed after flush');
            assert.equal(ed.editor.state.doc.eq(monoDoc), true, 'flushed doc must match monolithic doc (including TrailingNode)');

            // B) Async chunk completion via whenHydrated()
            const longMdB = longMd + '\n';
            ed.setValue(longMdB, false, { forceChunked: false });
            const monoDocB = ed.editor.state.doc;
            const monoMdB = ed.getValue();
            ed.setValue('', false, { forceChunked: false });
            ed._parsedDocuments.clear();

            ed.setValue(longMdB, false, {
                forceChunked: true,
                chunkThreshold: 20,
                initialChunkBlocks: 10,
                chunkBlocks: 15,
            });
            assert.equal(ed.hasPendingHydration(), true, 'second chunked load should enter progressive hydration');
            await ed.whenHydrated();
            assert.equal(ed.hasPendingHydration(), false, 'whenHydrated() resolves only once hydration completes');
            assert.equal(ed.scroller.querySelector('.tiptap-hydrate-spacer'), null, 'spacer removed on async completion');
            assert.equal(
                ed.editor.state.doc.eq(monoDocB),
                true,
                `async hydrated doc (endWithCodeBlock=${endWithCodeBlock}) must equal monolithic doc`
            );
            assert.equal(ed.getValue(), monoMdB, 'final roundtrip value must be lossless');
        } finally {
            ed.destroy();
            host.remove();
        }
    }
    console.log('PASS 4. progressive chunk hydration, getValue sync flush & TrailingNode parity');
}

async function testTableStackMemoization(HybridMarkdownEditor) {
    const { tableStackKey, buildTableStackDecorations } = await import('../public/managers/tiptap-table-stack.js');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const ed = new HybridMarkdownEditor(host);
    await ed.whenReady();
    try {
        const plugin = ed.editor.state.plugins.find((p) => p?.key === 'dumbpadTableStack$');
        assert(plugin, 'dumbpadTableStack$ plugin must be registered');
        ed.setValue([
            '| Col A | Col B |',
            '| --- | --- |',
            '| val 1 | val 2 |',
        ].join('\n'), false);

        let tablePos = -1;
        ed.editor.state.doc.descendants((node, pos) => {
            if (node.type.name === 'table') {
                tablePos = pos;
                return false;
            }
            return true;
        });
        assert(tablePos >= 0, 'table node must exist');
        ed.editor.view.dispatch(ed.editor.state.tr.setMeta(tableStackKey, new Set([tablePos])));

        const decoHelper = buildTableStackDecorations(ed.editor.state);
        assert((decoHelper.find() || []).length > 0, 'buildTableStackDecorations must produce stacked cell decorations');

        const decoFn = plugin.props?.decorations;
        assert.equal(typeof decoFn, 'function', 'tableStack plugin must expose props.decorations');
        const set1 = decoFn(ed.editor.state);
        const set2 = decoFn(ed.editor.state);
        assert.equal(set1, set2, 'tableStack props.decorations must memoize identical (doc, stacked) state');
        console.log('PASS 5. dumbpadTableStack registration & decoration memoization');
    } finally {
        ed.destroy();
        host.remove();
    }
}

async function main() {
    const dom = setupDom();
    vm.runInThisContext(fs.readFileSync(path.join(__dirname, '../public/vendor/tiptap/tiptap.bundle.js'), 'utf8'));
    const { lowlight } = await import('../public/managers/tiptap-runtime.js');
    const { HybridMarkdownEditor } = await import('../public/tiptap-editor.js');

    await testWindowedSnapshot(dom.window.document);
    await testLowlightDeduplication(HybridMarkdownEditor, lowlight);
    await testDirectElementParseAndSpies(HybridMarkdownEditor);
    await testProgressiveChunkHydration(HybridMarkdownEditor);
    await testTableStackMemoization(HybridMarkdownEditor);
    console.log('\nAll long article render perf tests passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
