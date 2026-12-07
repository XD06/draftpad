/**
 * Stage 3B 回归测试：Mermaid 单向转 Excalidraw 可编辑画布。
 * 覆盖：元数据推断（flowchart/mindmap/architecture/自定义标题）、离线 mermaid-bridge.js
 * 解析产出的可编辑图元、以及前端 NodeView/CSS/SW 契约。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

async function run() {
    // 1. Metadata inference
    const helperUrl = pathToFileURL(path.join(ROOT, 'public', 'managers', 'mermaid-to-canvas.js')).href;
    const { inferMermaidCanvasMeta } = await import(helperUrl);

    const flow = inferMermaidCanvasMeta('flowchart TD\n  A[开始] --> B[结束]', '发布 SOP');
    assert.strictEqual(flow.kind, 'flowchart');
    assert.strictEqual(flow.suggestedName, '发布 SOP · 流程图');

    const seq = inferMermaidCanvasMeta('%% title: 鉴权时序\nsequenceDiagram\n  A->>B: login', '文档');
    assert.strictEqual(seq.kind, 'architecture');
    assert.strictEqual(seq.suggestedName, '鉴权时序');

    const mm = inferMermaidCanvasMeta('mindmap\n  root((核心))', '');
    assert.strictEqual(mm.kind, 'mindmap');
    assert.strictEqual(mm.suggestedName, '思维导图');

    // 2. Offline bundled mermaid-bridge.js has zero esm.sh leaks and converts flowchart -> editable shapes
    const bridgePath = path.join(ROOT, 'public', 'vendor', 'excalidraw', 'mermaid-bridge.js');
    assert.ok(fs.existsSync(bridgePath), 'public/vendor/excalidraw/mermaid-bridge.js must exist');
    const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
    assert.ok(!bridgeSrc.includes('esm.sh'), 'mermaid-bridge.js must not reference esm.sh');

    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDOMParser = globalThis.DOMParser;
    const prevDocument = globalThis.document;
    globalThis.DOMParser = dom.window.DOMParser;
    globalThis.document = dom.window.document;
    try {
        const { parseMermaidToExcalidraw } = await import(pathToFileURL(bridgePath).href);
        assert.strictEqual(typeof parseMermaidToExcalidraw, 'function');
        const parsed = await parseMermaidToExcalidraw(
            'flowchart TD\n  A[用户输入] --> B{审核}\n  B -->|通过| C[发布]\n  B -->|驳回| D[修改]',
            { themeVariables: { fontSize: '16px' } }
        );
        assert.ok(Array.isArray(parsed.elements) && parsed.elements.length >= 5,
            `expected editable vector elements, got ${parsed.elements?.length}`);
        const types = new Set(parsed.elements.map(e => e.type));
        assert.ok(types.has('rectangle') || types.has('diamond'), 'flowchart nodes should become vector shapes');
        assert.ok(types.has('arrow'), 'flowchart edges should become arrows');
    } finally {
        if (prevDOMParser === undefined) delete globalThis.DOMParser;
        else globalThis.DOMParser = prevDOMParser;
        if (prevDocument === undefined) delete globalThis.document;
        else globalThis.document = prevDocument;
    }

    // 3. UI & SW contracts
    const viewSrc = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'tiptap-code-block-view.js'), 'utf8');
    assert.ok(viewSrc.includes('dumbpad-mermaid-to-canvas'), 'NodeView must expose convert-to-canvas button');
    assert.ok(viewSrc.includes("closest?.('.dumbpad-mermaid-to-canvas')"), 'mousedown handler must ignore convert button');

    const cssSrc = fs.readFileSync(path.join(ROOT, 'public', 'Assets', 'styles.css'), 'utf8');
    assert.ok(cssSrc.includes('.dumbpad-mermaid-to-canvas'), 'styles.css must style convert-to-canvas button');

    const swSrc = fs.readFileSync(path.join(ROOT, 'public', 'service-worker.js'), 'utf8');
    assert.ok(swSrc.includes('/managers/mermaid-to-canvas.js'), 'SW CORE_ASSETS must include mermaid-to-canvas.js');

    console.log('test_mermaid_to_canvas: PASS');
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
