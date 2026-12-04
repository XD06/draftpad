/**
 * Excalidraw Stage 0 模块 B 单元测试：
 * 校验 5 种导图布局无重叠排版与 FixedPointBinding、6 套配色主题、无损切换保留文本与外部图元、
 * Markdown 大纲双向转换、缩进/提升/删改树操作、Directional ⊕ 手柄与防遮挡上下文条定位。
 */

import assert from 'node:assert/strict';
import {
  MINDMAP_LAYOUTS,
  MINDMAP_THEMES,
  MINDMAP_LAYOUT_KEYS,
  createDefaultMindmapTree,
  extractMindmapTree,
  flattenMindmapTree,
  updateNodeText,
  addChildNode,
  addSiblingNode,
  indentTreeNode,
  outdentTreeNode,
  deleteTreeNode,
  treeToOutlineMarkdown,
  parseOutlineMarkdown,
  computeMindmapLayout,
  buildMindmapSceneElements,
  relayoutMindmapScene,
  applyMindmapThemeToScene,
  getMindmapDirectionalHandles,
  computeSmartSelectionBarPosition,
} from '../scripts/excalidraw/mindmap-suite.js';

function assertNoNodeOverlap(positionsMap, label) {
  const boxes = [...positionsMap.entries()].map(([id, p]) => ({ id, ...p }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const separated = (
        a.x + a.w + 4 <= b.x
        || b.x + b.w + 4 <= a.x
        || a.y + a.h + 4 <= b.y
        || b.y + b.h + 4 <= a.y
      );
      assert.equal(
        separated,
        true,
        `${label}: nodes ${a.id} and ${b.id} overlap: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
      );
    }
  }
}

function testAllFiveLayoutsNoOverlapAndBindings() {
  assert.equal(MINDMAP_LAYOUTS.length, 5);
  assert.equal(MINDMAP_THEMES.length, 6);

  for (const layoutKey of MINDMAP_LAYOUT_KEYS) {
    let tree = createDefaultMindmapTree(layoutKey);
    // Grow extra nodes to stress overlap avoidance on every layout
    const firstChild = tree.children[0];
    const c1 = addChildNode(tree, firstChild.id, { text: '细分节点 Alpha' });
    tree = c1.tree;
    const c2 = addSiblingNode(tree, c1.newNodeId, { text: '细分节点 Beta 较长文本测试' });
    tree = c2.tree;
    const c3 = addSiblingNode(tree, firstChild.id, { text: '新增分支 Gamma' });
    tree = c3.tree;

    const layoutRes = computeMindmapLayout(tree, layoutKey, { origin: { x: 240, y: 240 } });
    assertNoNodeOverlap(layoutRes.positions, `layout=${layoutKey}`);

    const els = buildMindmapSceneElements(tree, { layout: layoutKey, theme: 'vibrant', style: 'standard' });
    const shapes = els.filter((e) => e.customData?.dumbpad?.role === 'mindmap-node');
    const edges = els.filter((e) => e.customData?.dumbpad?.role === 'mindmap-edge');
    assert.equal(shapes.length, flattenMindmapTree(tree).length, `${layoutKey}: shape count mismatch`);
    assert.equal(edges.length, shapes.length - 1, `${layoutKey}: edge count mismatch`);

    for (const edge of edges) {
      assert.equal(edge.startBinding?.mode, 'orbit');
      assert.equal(edge.endBinding?.mode, 'orbit');
      const src = shapes.find((s) => s.id === edge.startBinding?.elementId);
      const dst = shapes.find((s) => s.id === edge.endBinding?.elementId);
      assert.ok(src?.boundElements?.some((b) => b.id === edge.id), `${layoutKey}: start boundElements missing arrow`);
      assert.ok(dst?.boundElements?.some((b) => b.id === edge.id), `${layoutKey}: end boundElements missing arrow`);
      // Text binding must still be preserved inside boundElements
      assert.ok(src?.boundElements?.some((b) => b.type === 'text'), `${layoutKey}: shape text binding lost`);
    }
  }
}

function testLosslessSwitchThemesAndPreserveUnrelated() {
  let tree = createDefaultMindmapTree('mindmap');
  tree = updateNodeText(tree, tree.id, '核心规划 2026');
  const added = addChildNode(tree, tree.children[0].id, { text: '关键交付物' });
  tree = added.tree;

  const mmEls = buildMindmapSceneElements(tree, { layout: 'mindmap', theme: 'vibrant', style: 'standard' });
  const unrelatedRect = {
    id: 'unrelated_note_1',
    type: 'rectangle',
    x: 40,
    y: 40,
    width: 90,
    height: 50,
    strokeColor: '#1e1e1e',
    backgroundColor: '#fff3bf',
    isDeleted: false,
  };
  let scene = [unrelatedRect, ...mmEls];

  for (const layoutKey of ['logic', 'org', 'tree', 'timeline', 'mindmap']) {
    const res = relayoutMindmapScene(scene, { layout: layoutKey });
    scene = res.elements;
    assert.ok(scene.some((e) => e.id === 'unrelated_note_1'), `unrelated element lost on switch to ${layoutKey}`);
    const extracted = extractMindmapTree(scene);
    assert.equal(extracted.layout, layoutKey);
    assert.equal(extracted.tree.text, '核心规划 2026');
    const flat = flattenMindmapTree(extracted.tree);
    assert.ok(flat.some((n) => n.text === '关键交付物'), `child node lost on switch to ${layoutKey}`);

    // Verify computed positions remain non-overlapping after live relayout
    const shapes = scene.filter((e) => e.customData?.dumbpad?.role === 'mindmap-node');
    const posMap = new Map(shapes.map((s) => [s.id, { x: s.x, y: s.y, w: s.width, h: s.height }]));
    assertNoNodeOverlap(posMap, `relayout=${layoutKey}`);
  }

  // Test switching across all 6 themes
  const rootStrokes = new Set();
  for (const theme of MINDMAP_THEMES) {
    const themed = applyMindmapThemeToScene(scene, theme.key);
    scene = themed.elements;
    const extracted = extractMindmapTree(scene);
    assert.equal(extracted.theme, theme.key);
    const rootEl = scene.find((e) => e.id === extracted.tree.id);
    rootStrokes.add(rootEl.strokeColor);
  }
  assert.ok(rootStrokes.size >= 5, 'themes must visibly restyle node colors');
}

function testTreeAndOutlineBidirectionalMutations() {
  let tree = createDefaultMindmapTree('mindmap');
  const rootId = tree.id;
  const c1 = addChildNode(tree, rootId, { text: '子主题 A', side: 'right' });
  tree = c1.tree;
  const sib = addSiblingNode(tree, c1.newNodeId, { text: '同级 B' });
  tree = sib.tree;

  // Indent '同级 B' under its preceding sibling '子主题 A'
  tree = indentTreeNode(tree, sib.newNodeId);
  let flat = flattenMindmapTree(tree);
  const movedRow = flat.find((r) => r.id === sib.newNodeId);
  assert.equal(movedRow.parentId, c1.newNodeId);
  assert.equal(movedRow.depth, 2);

  // Outdent back to depth 1
  tree = outdentTreeNode(tree, sib.newNodeId);
  flat = flattenMindmapTree(tree);
  assert.equal(flat.find((r) => r.id === sib.newNodeId).depth, 1);

  // Markdown roundtrip
  const md = treeToOutlineMarkdown(tree);
  assert.match(md, /^# 中心主题/);
  assert.match(md, /- 子主题 A/);
  const reparsed = parseOutlineMarkdown('# 新中心\n- 第一层\n  - 第二层\n- 并列项', tree);
  assert.equal(reparsed.id, tree.id);
  assert.equal(reparsed.text, '新中心');
  assert.equal(reparsed.children.length, 2);
  assert.equal(reparsed.children[0].children[0].text, '第二层');

  // Cannot delete root; can delete non-root
  const afterRootDel = deleteTreeNode(reparsed, reparsed.id);
  assert.equal(afterRootDel.id, reparsed.id);
  const childId = reparsed.children[1].id;
  const afterChildDel = deleteTreeNode(reparsed, childId);
  assert.equal(afterChildDel.children.length, 1);
}

function testDirectionalHandlesAndDeOverlapBar() {
  const tree = createDefaultMindmapTree('mindmap');
  const rootHandles = getMindmapDirectionalHandles(tree, tree, 'mindmap');
  assert.deepEqual(rootHandles.map((h) => h.dir), ['right', 'left']);

  const rightChild = tree.children.find((c) => c.side === 'right');
  const leftChild = tree.children.find((c) => c.side === 'left');
  assert.deepEqual(getMindmapDirectionalHandles(rightChild, tree, 'mindmap').map((h) => h.dir), ['right', 'down']);
  assert.deepEqual(getMindmapDirectionalHandles(leftChild, tree, 'mindmap').map((h) => h.dir), ['left', 'down']);

  const orgTree = createDefaultMindmapTree('org');
  assert.deepEqual(getMindmapDirectionalHandles(orgTree, orgTree, 'org').map((h) => h.dir), ['down']);
  assert.deepEqual(getMindmapDirectionalHandles(orgTree.children[0], orgTree, 'org').map((h) => h.dir), ['down', 'right']);

  const tlTree = createDefaultMindmapTree('timeline');
  assert.deepEqual(getMindmapDirectionalHandles(tlTree, tlTree, 'timeline').map((h) => h.dir), ['right']);
  assert.deepEqual(getMindmapDirectionalHandles(tlTree.children[0], tlTree, 'timeline').map((h) => h.dir), ['up', 'right']);

  // Obstacle directly ABOVE selected shape (like 中心主题 sitting above 分支主题 2) -> selection bar moves BELOW!
  const placed = computeSmartSelectionBarPosition({
    selBounds: { left: 160, top: 270, right: 272, bottom: 306, cx: 216, cy: 288 },
    barWidth: 230,
    barHeight: 46,
    viewport: { width: 412, height: 850 },
    topSafe: 60,
    bottomSafe: 760,
    obstacleRects: [
      { left: 60, top: 205, right: 190, bottom: 252 }, // parent sitting above-left
      { left: 160, top: 185, right: 272, bottom: 222 }, // sibling sitting right above
    ],
    studioRect: { left: 210, top: 12, right: 356, bottom: 52 },
    handleRects: [
      { left: 280, top: 273, right: 310, bottom: 303 }, // right child handle
      { left: 201, top: 311, right: 231, bottom: 341 }, // down sibling handle
    ],
    hasBottomHandle: true,
  });
  assert.ok(placed.top >= 345, `expected bar placed below shape & down handle, got top=${placed.top}`);
}

function main() {
  testAllFiveLayoutsNoOverlapAndBindings();
  testLosslessSwitchThemesAndPreserveUnrelated();
  testTreeAndOutlineBidirectionalMutations();
  testDirectionalHandlesAndDeOverlapBar();
  console.log('Excalidraw mindmap suite (5 layouts, 6 themes, outline, handles, de-overlap) unit tests passed.');
}

main();
