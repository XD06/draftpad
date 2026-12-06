const assert = require('assert');
const {
    MAX_CANVAS_SCENE_BYTES,
    MAX_CANVAS_FILE_BYTES,
    sanitizeCanvasScene,
    buildStarterCanvasScene,
    projectCanvasToTopology,
    buildPlaceholderPreviewSvg
} = require('../scripts/canvas-projection');

function run() {
    // 1. Starter templates
    const blank = buildStarterCanvasScene('blank', '空白');
    assert.strictEqual(blank.type, 'excalidraw');
    assert.strictEqual(blank.version, 2);
    assert.strictEqual(blank.elements.length, 0);

    const flow = buildStarterCanvasScene('flowchart', '发布流程');
    const flowTopo = projectCanvasToTopology(flow);
    assert.strictEqual(flowTopo.nodes.length, 3, 'flowchart should project 3 shape nodes');
    assert.strictEqual(flowTopo.edges.length, 2, 'flowchart should project 2 arrow edges');
    assert.ok(flowTopo.searchableText.includes('开始') && flowTopo.searchableText.includes('结果输出'));

    const mindmap = buildStarterCanvasScene('mindmap', '年度规划');
    const mmTopo = projectCanvasToTopology(mindmap);
    assert.strictEqual(mmTopo.nodes.length, 3);
    assert.strictEqual(mmTopo.edges.length, 2);
    assert.ok(mmTopo.searchableText.includes('年度规划'));

    // 2. Topology projection merges bound text, captures arrow labels, standalone notes, freedraw, ignores deleted
    const complexScene = {
        type: 'excalidraw',
        version: 2,
        elements: [
            { id: 'n1', type: 'rectangle', isDeleted: false },
            { id: 't1', type: 'text', containerId: 'n1', text: 'API Gateway', isDeleted: false },
            { id: 'n2', type: 'diamond', isDeleted: false, customData: { dumbpadShape: 'cloud' } },
            { id: 't2', type: 'text', containerId: 'n2', text: 'Auth Check', isDeleted: false },
            {
                id: 'e1',
                type: 'arrow',
                isDeleted: false,
                startBinding: { elementId: 'n1' },
                endBinding: { elementId: 'n2' }
            },
            { id: 'et1', type: 'text', containerId: 'e1', text: 'HTTPS', isDeleted: false },
            { id: 'note1', type: 'text', containerId: null, text: '延迟目标 < 50ms', x: 10, y: 20, isDeleted: false },
            { id: 'fd1', type: 'freedraw', isDeleted: false },
            { id: 'del1', type: 'rectangle', isDeleted: true },
            { id: 'delt1', type: 'text', containerId: null, text: '已删除文本', isDeleted: true }
        ],
        appState: { viewBackgroundColor: '#ffffff', selectedElementIds: { n1: true }, toast: { message: 'hi' } },
        files: {}
    };

    const { scene: sanitized } = sanitizeCanvasScene(complexScene);
    assert.strictEqual(sanitized.appState.selectedElementIds, undefined, 'transient appState must be stripped');
    assert.strictEqual(sanitized.appState.toast, undefined, 'toast appState must be stripped');
    assert.strictEqual(sanitized.appState.viewBackgroundColor, '#ffffff');

    const topo = projectCanvasToTopology(sanitized);
    assert.strictEqual(topo.nodes.length, 2);
    assert.strictEqual(topo.nodes[0].label, 'API Gateway');
    assert.strictEqual(topo.nodes[1].type, 'cloud');
    assert.strictEqual(topo.edges.length, 1);
    assert.strictEqual(topo.edges[0].from, 'n1');
    assert.strictEqual(topo.edges[0].to, 'n2');
    assert.strictEqual(topo.edges[0].label, 'HTTPS');
    assert.deepStrictEqual(topo.notes, ['延迟目标 < 50ms']);
    assert.strictEqual(topo.freedrawCount, 1);
    assert.strictEqual(topo.hasHandwriting, true);
    assert.ok(!topo.searchableText.includes('已删除文本'));

    // 3. Per-file 512KB limit & existing-file bypass
    const bigFileData = 'data:image/png;base64,' + 'A'.repeat(MAX_CANVAS_FILE_BYTES + 10);
    assert.throws(() => {
        sanitizeCanvasScene({
            type: 'excalidraw',
            version: 2,
            elements: [],
            files: { f1: { id: 'f1', dataURL: bigFileData } }
        });
    }, err => err.code === 'CANVAS_FILE_TOO_LARGE' && err.statusCode === 413);

    const allowed = sanitizeCanvasScene({
        type: 'excalidraw',
        version: 2,
        elements: [],
        files: { f1: { id: 'f1', dataURL: bigFileData } }
    }, { allowOversizedExistingFileIds: new Set(['f1']) });
    assert.ok(allowed.scene.files.f1);

    // 4. Total 4MB scene limit
    const hugeElementText = 'X'.repeat(MAX_CANVAS_SCENE_BYTES + 64);
    assert.throws(() => {
        sanitizeCanvasScene({
            type: 'excalidraw',
            version: 2,
            elements: [{ id: 'huge', type: 'text', text: hugeElementText }]
        });
    }, err => err.code === 'CANVAS_SCENE_TOO_LARGE' && err.statusCode === 413);

    // 5. Invalid scene rejected with 400
    assert.throws(() => sanitizeCanvasScene({ type: 'wrong', elements: [] }), err => err.statusCode === 400);
    assert.throws(() => sanitizeCanvasScene({ type: 'excalidraw', elements: 'not-array' }), err => err.statusCode === 400);

    // 6. Placeholder preview SVG escapes XML
    const svg = buildPlaceholderPreviewSvg('架构 <A & B>');
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('架构 &lt;A &amp; B&gt;'));

    console.log('test_canvas_projection: PASS');
}

run();
