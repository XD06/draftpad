/**
 * Stage 0 思维导图与多结构图形引擎：支持 5 种布局（思维导图/逻辑图/组织架构图/树形图/时间轴）、
 * 6 套配色主题、Markdown 大纲双向映射、无重叠排版计算、Directional ⊕ 手柄与防遮挡上下文条定位。
 * 纯 ES module，零外部请求与 DOM 依赖，同时服务浏览器宿主与 Node 单元测试。
 */

export const MINDMAP_LAYOUT_KEYS = ['mindmap', 'logic', 'org', 'tree', 'timeline'];

export const MINDMAP_LAYOUTS = [
  {
    key: 'mindmap',
    name: '思维导图',
    shortName: '导图',
    description: '中心辐射左右均衡展开',
    previewSvg: '<svg viewBox="0 0 64 40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="22" y="15" width="20" height="10" rx="3" fill="currentColor" fill-opacity="0.14"/><rect x="47" y="5" width="14" height="7" rx="2"/><rect x="47" y="28" width="14" height="7" rx="2"/><rect x="3" y="5" width="14" height="7" rx="2"/><rect x="3" y="28" width="14" height="7" rx="2"/><path d="M42 20c3 0 2-11.5 5-11.5M42 20c3 0 2 11.5 5 11.5M22 20c-3 0-2-11.5-5-11.5M22 20c-3 0-2 11.5-5 11.5"/></svg>',
  },
  {
    key: 'logic',
    name: '逻辑图',
    shortName: '逻辑',
    description: '自左向右递进推理结构',
    previewSvg: '<svg viewBox="0 0 64 40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="3" y="14" width="18" height="12" rx="3" fill="currentColor" fill-opacity="0.14"/><rect x="31" y="4" width="13" height="7" rx="2"/><rect x="31" y="16.5" width="13" height="7" rx="2"/><rect x="31" y="29" width="13" height="7" rx="2"/><rect x="50" y="11" width="11" height="6" rx="1.5"/><rect x="50" y="23" width="11" height="6" rx="1.5"/><path d="M21 20c5 0 5-12.5 10-12.5M21 20h10M21 20c5 0 5 12.5 10 12.5M44 20h3v-6h3M47 20v6h3"/></svg>',
  },
  {
    key: 'org',
    name: '组织架构图',
    shortName: '组织',
    description: '自上而下层级汇报视图',
    previewSvg: '<svg viewBox="0 0 64 40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="22" y="3" width="20" height="9" rx="2.5" fill="currentColor" fill-opacity="0.14"/><rect x="4" y="25" width="15" height="9" rx="2"/><rect x="24.5" y="25" width="15" height="9" rx="2"/><rect x="45" y="25" width="15" height="9" rx="2"/><path d="M32 12v6M11.5 18h41M11.5 18v7M32 18v7M52.5 18v7"/></svg>',
  },
  {
    key: 'tree',
    name: '树形图',
    shortName: '树形',
    description: '纵轴侧挂折线大纲视图',
    previewSvg: '<svg viewBox="0 0 64 40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="22" y="3" width="20" height="8" rx="2.5" fill="currentColor" fill-opacity="0.14"/><rect x="38" y="15" width="20" height="7" rx="2"/><rect x="6" y="24" width="20" height="7" rx="2"/><rect x="38" y="31" width="20" height="7" rx="2"/><path d="M32 11v23.5M32 18.5h6M32 27.5h-6M32 34.5h6"/></svg>',
  },
  {
    key: 'timeline',
    name: '时间轴',
    shortName: '时间轴',
    description: '横向演进上下里程碑轴线',
    previewSvg: '<svg viewBox="0 0 64 40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><ellipse cx="10" cy="20" rx="7" ry="6" fill="currentColor" fill-opacity="0.14"/><path d="M17 20h43"/><rect x="21" y="5" width="14" height="7" rx="2"/><rect x="33" y="28" width="14" height="7" rx="2"/><rect x="46" y="5" width="14" height="7" rx="2"/><path d="M28 12v8M40 20v8M53 12v8"/></svg>',
  },
];

export const MINDMAP_THEMES = [
  {
    key: 'vibrant',
    name: '多彩清新',
    swatches: ['#364fc7', '#2f9e44', '#d9480f'],
    root: { stroke: '#364fc7', bg: '#dbe4ff', text: '#1e293b' },
    edgeColor: '#64748b',
    branches: [
      { stroke: '#1971c2', bg: '#e7f5ff', text: '#1864ab' },
      { stroke: '#2f9e44', bg: '#ebfbee', text: '#2b8a3e' },
      { stroke: '#d9480f', bg: '#fff4e6', text: '#d9480f' },
      { stroke: '#7048e8', bg: '#f3f0ff', text: '#5f3dc4' },
      { stroke: '#0c8599', bg: '#e3fafc', text: '#0b7285' },
    ],
  },
  {
    key: 'business',
    name: '商务靛蓝',
    swatches: ['#1e3a8a', '#2563eb', '#0284c7'],
    root: { stroke: '#1e3a8a', bg: '#dbeafe', text: '#1e3a8a' },
    edgeColor: '#3b82f6',
    branches: [
      { stroke: '#1d4ed8', bg: '#eff6ff', text: '#1e40af' },
      { stroke: '#0369a1', bg: '#e0f2fe', text: '#075985' },
      { stroke: '#4338ca', bg: '#eef2ff', text: '#3730a3' },
      { stroke: '#0f766e', bg: '#f0fdfa', text: '#115e59' },
    ],
  },
  {
    key: 'forest',
    name: '森系青翠',
    swatches: ['#1b4332', '#2d6a4f', '#52b788'],
    root: { stroke: '#1b4332', bg: '#d8f3dc', text: '#1b4332' },
    edgeColor: '#40916c',
    branches: [
      { stroke: '#2d6a4f', bg: '#ecfdf5', text: '#1b4332' },
      { stroke: '#0f766e', bg: '#e6fcf5', text: '#0b7285' },
      { stroke: '#65a30d', bg: '#f7fee7', text: '#3f6212' },
      { stroke: '#0d9488', bg: '#f0fdfa', text: '#115e59' },
    ],
  },
  {
    key: 'warm',
    name: '暖阳珊瑚',
    swatches: ['#c2410c', '#ea580c', '#d97706'],
    root: { stroke: '#9a3412', bg: '#ffedd5', text: '#7c2d12' },
    edgeColor: '#ea580c',
    branches: [
      { stroke: '#c2410c', bg: '#fff7ed', text: '#9a3412' },
      { stroke: '#be123c', bg: '#fff1f2', text: '#9f1239' },
      { stroke: '#b45309', bg: '#fefce8', text: '#92400e' },
      { stroke: '#db2777', bg: '#fdf2f8', text: '#9d174d' },
    ],
  },
  {
    key: 'morandi',
    name: '莫兰迪灰',
    swatches: ['#475569', '#64748b', '#94a3b8'],
    root: { stroke: '#334155', bg: '#e2e8f0', text: '#1e293b' },
    edgeColor: '#64748b',
    branches: [
      { stroke: '#475569', bg: '#f1f5f9', text: '#334155' },
      { stroke: '#57534e', bg: '#f5f5f4', text: '#44403c' },
      { stroke: '#4b5563', bg: '#f3f4f6', text: '#374151' },
      { stroke: '#6b7280', bg: '#f8fafc', text: '#475569' },
    ],
  },
  {
    key: 'minimal',
    name: '极简黑白',
    swatches: ['#18181b', '#52525b', '#a1a1aa'],
    root: { stroke: '#18181b', bg: '#f4f4f5', text: '#18181b' },
    edgeColor: '#52525b',
    branches: [
      { stroke: '#27272a', bg: '#ffffff', text: '#18181b' },
      { stroke: '#3f3f46', bg: '#fafafa', text: '#27272a' },
      { stroke: '#52525b', bg: '#f4f4f5', text: '#27272a' },
    ],
  },
];

let nodeSeq = 0;

export function generateMindmapId(prefix = 'mmn') {
  nodeSeq = (nodeSeq + 1) % 1e6;
  return `${prefix}_${Date.now().toString(36)}_${nodeSeq.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

export function normalizeMindmapLayout(layout) {
  return MINDMAP_LAYOUT_KEYS.includes(layout) ? layout : 'mindmap';
}

export function getMindmapTheme(themeKey) {
  return MINDMAP_THEMES.find((t) => t.key === themeKey) || MINDMAP_THEMES[0];
}

export function cloneTree(node) {
  if (!node) return null;
  return {
    id: node.id,
    text: node.text,
    ...(node.side ? { side: node.side } : {}),
    children: Array.isArray(node.children) ? node.children.map(cloneTree) : [],
  };
}

export function createDefaultMindmapTree(layout = 'mindmap') {
  const mode = normalizeMindmapLayout(layout);
  if (mode === 'org') {
    return {
      id: generateMindmapId('org'),
      text: '项目总负责人',
      children: [
        {
          id: generateMindmapId('org'),
          text: '产品与设计',
          children: [
            { id: generateMindmapId('org'), text: '需求分析', children: [] },
            { id: generateMindmapId('org'), text: '交互设计', children: [] },
          ],
        },
        {
          id: generateMindmapId('org'),
          text: '工程研发',
          children: [
            { id: generateMindmapId('org'), text: '核心实现', children: [] },
          ],
        },
      ],
    };
  }
  if (mode === 'timeline') {
    return {
      id: generateMindmapId('tl'),
      text: '阶段规划',
      children: [
        { id: generateMindmapId('tl'), text: 'Q1 启动调研', side: 'up', children: [] },
        { id: generateMindmapId('tl'), text: 'Q2 核心研发', side: 'down', children: [] },
        { id: generateMindmapId('tl'), text: 'Q3 联调验证', side: 'up', children: [] },
        { id: generateMindmapId('tl'), text: 'Q4 正式上线', side: 'down', children: [] },
      ],
    };
  }
  if (mode === 'logic') {
    return {
      id: generateMindmapId('lg'),
      text: '核心命题',
      children: [
        {
          id: generateMindmapId('lg'),
          text: '拆解依据 1',
          side: 'right',
          children: [
            { id: generateMindmapId('lg'), text: '支撑事实', side: 'right', children: [] },
          ],
        },
        {
          id: generateMindmapId('lg'),
          text: '拆解依据 2',
          side: 'right',
          children: [],
        },
      ],
    };
  }
  if (mode === 'tree') {
    return {
      id: generateMindmapId('tr'),
      text: '知识目录',
      children: [
        {
          id: generateMindmapId('tr'),
          text: '基础概念',
          side: 'right',
          children: [
            { id: generateMindmapId('tr'), text: '定义与边界', side: 'right', children: [] },
          ],
        },
        { id: generateMindmapId('tr'), text: '实践方法', side: 'left', children: [] },
        { id: generateMindmapId('tr'), text: '常见误区', side: 'right', children: [] },
      ],
    };
  }
  return {
    id: generateMindmapId('mm'),
    text: '中心主题',
    children: [
      { id: generateMindmapId('mm'), text: '分支主题 1', side: 'right', children: [] },
      { id: generateMindmapId('mm'), text: '分支主题 2', side: 'left', children: [] },
      { id: generateMindmapId('mm'), text: '分支主题 3', side: 'right', children: [] },
    ],
  };
}

export function findTreeNode(node, targetId, parent = null, depth = 0) {
  if (!node) return null;
  if (node.id === targetId) return { node, parent, depth };
  for (const child of node.children || []) {
    const found = findTreeNode(child, targetId, node, depth + 1);
    if (found) return found;
  }
  return null;
}

export function flattenMindmapTree(tree, depth = 0, parentId = null, branchIdx = 0, out = []) {
  if (!tree) return out;
  out.push({
    id: tree.id,
    text: tree.text,
    side: tree.side || null,
    depth,
    parentId,
    branchIdx,
    childCount: (tree.children || []).length,
  });
  (tree.children || []).forEach((child, idx) => {
    const nextBranch = depth === 0 ? idx : branchIdx;
    flattenMindmapTree(child, depth + 1, tree.id, nextBranch, out);
  });
  return out;
}

export function updateNodeText(tree, nodeId, text) {
  const next = cloneTree(tree);
  const found = findTreeNode(next, nodeId);
  if (!found) return next;
  found.node.text = String(text ?? '').trim() || (found.depth === 0 ? '中心主题' : '分支主题');
  return next;
}

export function addChildNode(tree, parentId, { text = '子主题', side = null, id = null } = {}) {
  const next = cloneTree(tree);
  const found = findTreeNode(next, parentId || next?.id);
  if (!found) return { tree: next, newNodeId: null };
  let resolvedSide = side || found.node.side;
  if (!resolvedSide && found.depth === 0) {
    const rightCount = (found.node.children || []).filter((c) => c.side !== 'left').length;
    const leftCount = (found.node.children || []).filter((c) => c.side === 'left').length;
    resolvedSide = rightCount <= leftCount ? 'right' : 'left';
  }
  const newNodeId = id || generateMindmapId('mmn');
  found.node.children.push({
    id: newNodeId,
    text: String(text || '子主题'),
    ...(resolvedSide ? { side: resolvedSide } : {}),
    children: [],
  });
  return { tree: next, newNodeId };
}

export function addSiblingNode(tree, nodeId, { text = '同级主题', position = 'after', side = null, id = null } = {}) {
  const next = cloneTree(tree);
  const found = findTreeNode(next, nodeId);
  if (!found) return { tree: next, newNodeId: null };
  if (!found.parent) {
    return addChildNode(next, next.id, { text, side, id });
  }
  const siblings = found.parent.children;
  const idx = siblings.findIndex((c) => c.id === nodeId);
  const insertAt = position === 'before' ? Math.max(0, idx) : idx + 1;
  const newNodeId = id || generateMindmapId('mmn');
  const resolvedSide = side || found.node.side;
  siblings.splice(insertAt, 0, {
    id: newNodeId,
    text: String(text || '同级主题'),
    ...(resolvedSide ? { side: resolvedSide } : {}),
    children: [],
  });
  return { tree: next, newNodeId };
}

export function indentTreeNode(tree, nodeId) {
  const next = cloneTree(tree);
  const found = findTreeNode(next, nodeId);
  if (!found || !found.parent) return next;
  const siblings = found.parent.children;
  const idx = siblings.findIndex((c) => c.id === nodeId);
  if (idx <= 0) return next;
  const [moved] = siblings.splice(idx, 1);
  const newParent = siblings[idx - 1];
  if (newParent.side) moved.side = newParent.side;
  newParent.children.push(moved);
  return next;
}

export function outdentTreeNode(tree, nodeId) {
  const next = cloneTree(tree);
  const found = findTreeNode(next, nodeId);
  if (!found || !found.parent || found.depth < 2) return next;
  const grand = findTreeNode(next, found.parent.id)?.parent;
  if (!grand) return next;
  const idx = found.parent.children.findIndex((c) => c.id === nodeId);
  const [moved] = found.parent.children.splice(idx, 1);
  const parentIdx = grand.children.findIndex((c) => c.id === found.parent.id);
  grand.children.splice(parentIdx + 1, 0, moved);
  return next;
}

export function deleteTreeNode(tree, nodeId) {
  const next = cloneTree(tree);
  if (!next || next.id === nodeId) return next;
  const found = findTreeNode(next, nodeId);
  if (!found || !found.parent) return next;
  found.parent.children = found.parent.children.filter((c) => c.id !== nodeId);
  return next;
}

export function treeToOutlineMarkdown(tree) {
  if (!tree) return '';
  const lines = [`# ${String(tree.text || '中心主题').replace(/\r?\n/g, ' ')}`];
  const walk = (node, depth) => {
    for (const child of node.children || []) {
      const indent = '  '.repeat(Math.max(0, depth - 1));
      lines.push(`${indent}- ${String(child.text || '分支').replace(/\r?\n/g, ' ')}`);
      walk(child, depth + 1);
    }
  };
  walk(tree, 1);
  return lines.join('\n');
}

export function parseOutlineMarkdown(markdown, existingTree = null) {
  const rawLines = String(markdown || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\t/g, '  '))
    .filter((line) => line.trim().length > 0);
  if (!rawLines.length) return cloneTree(existingTree) || createDefaultMindmapTree('mindmap');

  const existingFlat = existingTree ? flattenMindmapTree(existingTree) : [];
  let flatCursor = 1;
  const reuseId = () => existingFlat[flatCursor++]?.id || generateMindmapId('mmn');

  let firstIdx = 0;
  let rootText = '中心主题';
  if (rawLines[0].trim().startsWith('#')) {
    rootText = rawLines[0].trim().replace(/^#+\s*/, '') || '中心主题';
    firstIdx = 1;
  } else {
    rootText = rawLines[0].trim().replace(/^[-*+]\s+/, '') || '中心主题';
    firstIdx = 1;
  }
  const root = {
    id: existingTree?.id || generateMindmapId('mm'),
    text: rootText,
    children: [],
  };

  const stack = [{ indent: -1, node: root }];
  for (let i = firstIdx; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const match = line.match(/^(\s*)(?:[-*+]\s+|#+\s+)?(.*)$/);
    if (!match) continue;
    const indent = match[1].length;
    const text = match[2].trim();
    if (!text) continue;
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].node;
    const child = {
      id: reuseId(),
      text,
      children: [],
    };
    parent.children.push(child);
    stack.push({ indent, node: child });
  }
  return root;
}

export function extractMindmapTree(elements = []) {
  const live = (Array.isArray(elements) ? elements : []).filter((el) => el && !el.isDeleted);
  const mmNodes = live.filter((el) => el.customData?.dumbpad?.role === 'mindmap-node');
  if (!mmNodes.length) return null;

  const rootEl = mmNodes.find((el) => !el.customData?.dumbpad?.parentId)
    || mmNodes.slice().sort((a, b) => (a.customData?.dumbpad?.level ?? 99) - (b.customData?.dumbpad?.level ?? 99))[0];
  const rootMeta = rootEl.customData?.dumbpad || {};
  const mapId = rootMeta.mapId || 'legacy_mm';
  const scopedNodes = rootMeta.mapId
    ? mmNodes.filter((el) => el.customData?.dumbpad?.mapId === rootMeta.mapId)
    : mmNodes;
  const nodeIdSet = new Set(scopedNodes.map((n) => n.id));

  const textByContainer = new Map();
  const mindmapElementIds = new Set(nodeIdSet);
  for (const el of live) {
    if (el.type === 'text' && el.containerId && nodeIdSet.has(el.containerId)) {
      textByContainer.set(el.containerId, el.originalText ?? el.text ?? '');
      mindmapElementIds.add(el.id);
    } else if (el.type === 'arrow') {
      const edgeMeta = el.customData?.dumbpad;
      const isTaggedEdge = edgeMeta?.role === 'mindmap-edge' && (!rootMeta.mapId || edgeMeta.mapId === rootMeta.mapId);
      const isBoundEdge = nodeIdSet.has(el.startBinding?.elementId) && nodeIdSet.has(el.endBinding?.elementId);
      if (isTaggedEdge || isBoundEdge) {
        mindmapElementIds.add(el.id);
      }
    }
  }

  const recordById = new Map();
  for (const el of scopedNodes) {
    const meta = el.customData?.dumbpad || {};
    recordById.set(el.id, {
      id: el.id,
      text: textByContainer.get(el.id) ?? meta.labelText ?? (el.id === rootEl.id ? '中心主题' : '分支主题'),
      side: meta.branch || meta.side || null,
      order: typeof meta.order === 'number' ? meta.order : null,
      parentId: el.id === rootEl.id ? null : (meta.parentId || rootEl.id),
      y: el.y || 0,
      x: el.x || 0,
      children: [],
    });
  }

  for (const rec of recordById.values()) {
    if (rec.id === rootEl.id) continue;
    const parent = recordById.get(rec.parentId) || recordById.get(rootEl.id);
    parent.children.push(rec);
  }

  const sortChildren = (rec) => {
    rec.children.sort((a, b) => {
      if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
      if (a.y !== b.y) return a.y - b.y;
      return a.x - b.x;
    });
    for (const c of rec.children) sortChildren(c);
  };
  const rootRec = recordById.get(rootEl.id);
  sortChildren(rootRec);

  const toCleanNode = (rec, isRoot = false) => ({
    id: rec.id,
    text: rec.text,
    ...(!isRoot && rec.side ? { side: rec.side } : {}),
    children: rec.children.map((c) => toCleanNode(c, false)),
  });

  return {
    tree: toCleanNode(rootRec, true),
    mapId,
    layout: normalizeMindmapLayout(rootMeta.layout || 'mindmap'),
    theme: rootMeta.theme || 'vibrant',
    style: (rootEl.roughness ?? 0) === 0 ? 'standard' : 'sketch',
    origin: { x: Math.round(rootEl.x || 160), y: Math.round(rootEl.y || 220) },
    mindmapElementIds,
  };
}

function measureNodeSize(text, depth, layout) {
  const lines = String(text || '主题').split(/\r?\n/);
  let maxLinePx = 0;
  for (const line of lines) {
    let w = 0;
    for (const ch of line) {
      w += /[\u3400-\u9fff\uff00-\uffef]/.test(ch) ? (depth === 0 ? 15.5 : 14) : (depth === 0 ? 9 : 8.2);
    }
    if (w > maxLinePx) maxLinePx = w;
  }
  const isEllipseRoot = depth === 0 && layout === 'timeline';
  const minW = isEllipseRoot ? 140 : (depth === 0 ? 124 : 98);
  const maxW = isEllipseRoot ? 260 : 220;
  const rawNeedW = isEllipseRoot ? Math.ceil((maxLinePx + 36) / 0.707) : (maxLinePx + (depth === 0 ? 40 : 32));
  const width = Math.round(Math.max(minW, Math.min(maxW, rawNeedW)));
  const usableW = isEllipseRoot ? Math.max(80, width * 0.707 - 20) : Math.max(80, width - 20);
  const estimatedLines = Math.max(lines.length, Math.ceil(Math.max(1, maxLinePx) / usableW));
  const minH = isEllipseRoot ? 54 : (depth === 0 ? 44 : 36);
  const height = Math.round(Math.max(minH, (isEllipseRoot ? 22 : 16) + estimatedLines * 20));
  return { width, height };
}

function makeConnectorGeometry(parentPos, childPos, { connectorKind, parentFp, childFp }) {
  const startX = parentPos.x + parentPos.w * parentFp[0];
  const startY = parentPos.y + parentPos.h * parentFp[1];
  const endX = childPos.x + childPos.w * childFp[0];
  const endY = childPos.y + childPos.h * childFp[1];
  const dx = Math.round(endX - startX);
  const dy = Math.round(endY - startY);
  let points;
  let roundness = null;
  if (connectorKind === 'curve') {
    roundness = { type: 2 };
    points = [[0, 0], [Math.round(dx * 0.48), Math.round(dy * 0.08)], [dx, dy]];
  } else if (connectorKind === 'elbow-v') {
    const midY = Math.round(dy * 0.5);
    points = Math.abs(dx) <= 2 ? [[0, 0], [dx, dy]] : [[0, 0], [0, midY], [dx, midY], [dx, dy]];
  } else if (connectorKind === 'hv') {
    points = [[0, 0], [dx, 0], [dx, dy]];
  } else {
    // 'vh': vertical first, horizontal second (tree chart)
    points = [[0, 0], [0, dy], [dx, dy]];
  }
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return {
    x: Math.round(startX),
    y: Math.round(startY),
    width: Math.max(0, Math.max(...xs) - Math.min(...xs)),
    height: Math.max(0, Math.max(...ys) - Math.min(...ys)),
    points,
    roundness,
    startFp: parentFp,
    endFp: childFp,
  };
}

export function computeMindmapLayout(tree, layout = 'mindmap', { origin = { x: 240, y: 240 } } = {}) {
  const mode = normalizeMindmapLayout(layout);
  const cleanRoot = cloneTree(tree) || createDefaultMindmapTree(mode);
  const positions = new Map();
  const edges = [];
  const metaMap = new Map();

  const sizeMap = new Map();
  const collectSizes = (node, depth = 0) => {
    sizeMap.set(node.id, measureNodeSize(node.text, depth, mode));
    for (const c of node.children || []) collectSizes(c, depth + 1);
  };
  collectSizes(cleanRoot, 0);

  const recordNode = (node, x, y, depth, parentId, branchIdx, order, side) => {
    const sz = sizeMap.get(node.id);
    positions.set(node.id, { x: Math.round(x), y: Math.round(y), w: sz.width, h: sz.height, shape: (depth === 0 && mode === 'timeline') ? 'ellipse' : 'rectangle' });
    metaMap.set(node.id, { depth, parentId, branchIdx, order, side });
  };

  if (mode === 'mindmap' || mode === 'logic') {
    const gapX = mode === 'logic' ? 60 : 56;
    const gapY = 18;
    const subHeightCache = new Map();
    const getSubH = (node) => {
      const own = sizeMap.get(node.id).height;
      const children = node.children || [];
      if (!children.length) {
        subHeightCache.set(node.id, own);
        return own;
      }
      const sum = children.reduce((acc, c) => acc + getSubH(c), 0) + (children.length - 1) * gapY;
      const val = Math.max(own, sum);
      subHeightCache.set(node.id, val);
      return val;
    };

    const rootSz = sizeMap.get(cleanRoot.id);
    const rootX = Math.round(origin.x);
    const rootY = Math.round(origin.y);
    recordNode(cleanRoot, rootX, rootY, 0, null, 0, 0, 'root');
    const rootPos = positions.get(cleanRoot.id);
    const rootCy = rootPos.y + rootPos.h / 2;

    const rightKids = [];
    const leftKids = [];
    (cleanRoot.children || []).forEach((c, idx) => {
      const assignedSide = mode === 'logic'
        ? 'right'
        : (c.side === 'left' || c.side === 'right' ? c.side : (idx % 2 === 0 ? 'right' : 'left'));
      const entry = { node: c, branchIdx: idx, order: idx, side: assignedSide };
      if (assignedSide === 'left') leftKids.push(entry);
      else rightKids.push(entry);
      getSubH(c);
    });

    const placeHorizontalBranch = (node, parentPos, depth, parentId, branchIdx, order, side, bandTop) => {
      const sz = sizeMap.get(node.id);
      const subH = subHeightCache.get(node.id) || sz.height;
      const nodeY = bandTop + (subH - sz.height) / 2;
      const nodeX = side === 'left'
        ? parentPos.x - gapX - sz.width
        : parentPos.x + parentPos.w + gapX;
      recordNode(node, nodeX, nodeY, depth, parentId, branchIdx, order, side);
      const curPos = positions.get(node.id);
      edges.push({
        parentId,
        childId: node.id,
        branchIdx,
        ...makeConnectorGeometry(parentPos, curPos, {
          connectorKind: 'curve',
          parentFp: side === 'left' ? [0, 0.5] : [1, 0.5],
          childFp: side === 'left' ? [1, 0.5] : [0, 0.5],
        }),
      });
      const kids = node.children || [];
      if (kids.length) {
        const kidsTotalH = kids.reduce((acc, k) => acc + (subHeightCache.get(k.id) || sizeMap.get(k.id).height), 0) + (kids.length - 1) * gapY;
        let childY = bandTop + (subH - kidsTotalH) / 2;
        kids.forEach((k, kIdx) => {
          const kh = subHeightCache.get(k.id) || sizeMap.get(k.id).height;
          placeHorizontalBranch(k, curPos, depth + 1, node.id, branchIdx, kIdx, side, childY);
          childY += kh + gapY;
        });
      }
    };

    const placeGroup = (items) => {
      if (!items.length) return;
      const totalH = items.reduce((acc, it) => acc + subHeightCache.get(it.node.id), 0) + (items.length - 1) * gapY;
      let cursorY = rootCy - totalH / 2;
      for (const it of items) {
        const sh = subHeightCache.get(it.node.id);
        placeHorizontalBranch(it.node, rootPos, 1, cleanRoot.id, it.branchIdx, it.order, it.side, cursorY);
        cursorY += sh + gapY;
      }
    };
    placeGroup(rightKids);
    placeGroup(leftKids);
    return { tree: cleanRoot, layout: mode, positions, edges, metaMap };
  }

  if (mode === 'org') {
    const gapX = 24;
    const gapY = 52;
    const subWidthCache = new Map();
    const getSubW = (node) => {
      const own = sizeMap.get(node.id).width;
      const kids = node.children || [];
      if (!kids.length) {
        subWidthCache.set(node.id, own);
        return own;
      }
      const sum = kids.reduce((acc, c) => acc + getSubW(c), 0) + (kids.length - 1) * gapX;
      const val = Math.max(own, sum);
      subWidthCache.set(node.id, val);
      return val;
    };
    getSubW(cleanRoot);

    const placeOrg = (node, bandLeft, topY, depth, parentId, branchIdx, order) => {
      const sz = sizeMap.get(node.id);
      const subW = subWidthCache.get(node.id) || sz.width;
      const nodeX = bandLeft + (subW - sz.width) / 2;
      recordNode(node, nodeX, topY, depth, parentId, branchIdx, order, 'down');
      const curPos = positions.get(node.id);
      if (parentId) {
        edges.push({
          parentId,
          childId: node.id,
          branchIdx,
          ...makeConnectorGeometry(positions.get(parentId), curPos, {
            connectorKind: 'elbow-v',
            parentFp: [0.5, 1],
            childFp: [0.5, 0],
          }),
        });
      }
      const kids = node.children || [];
      if (kids.length) {
        const kidsW = kids.reduce((acc, k) => acc + subWidthCache.get(k.id), 0) + (kids.length - 1) * gapX;
        let childX = bandLeft + (subW - kidsW) / 2;
        const nextY = topY + sz.height + gapY;
        kids.forEach((k, kIdx) => {
          const kw = subWidthCache.get(k.id);
          placeOrg(k, childX, nextY, depth + 1, node.id, depth === 0 ? kIdx : branchIdx, kIdx);
          childX += kw + gapX;
        });
      }
    };
    const rootSubW = subWidthCache.get(cleanRoot.id);
    const rootOwnW = sizeMap.get(cleanRoot.id).width;
    const bandLeft = Math.round(origin.x - (rootSubW - rootOwnW) / 2);
    placeOrg(cleanRoot, bandLeft, Math.round(origin.y), 0, null, 0, 0);
    return { tree: cleanRoot, layout: mode, positions, edges, metaMap };
  }

  if (mode === 'tree') {
    const spineOffsetX = 36;
    const indentX = 28;
    const rowGap = 16;
    const branchGap = 20;
    const rootSz = sizeMap.get(cleanRoot.id);
    const rootX = Math.round(origin.x);
    const rootY = Math.round(origin.y);
    recordNode(cleanRoot, rootX, rootY, 0, null, 0, 0, 'root');
    const rootPos = positions.get(cleanRoot.id);
    const spineX = rootPos.x + rootPos.w / 2;
    let cursorY = rootPos.y + rootPos.h + 26;

    const placeTreeSubtree = (node, depth, parentId, branchIdx, order, side, anchorLeftOrRight) => {
      const sz = sizeMap.get(node.id);
      const nodeY = cursorY;
      const nodeX = side === 'left'
        ? anchorLeftOrRight - sz.width
        : anchorLeftOrRight;
      recordNode(node, nodeX, nodeY, depth, parentId, branchIdx, order, side);
      const curPos = positions.get(node.id);
      cursorY += sz.height + rowGap;

      const parentPos = positions.get(parentId);
      const parentFp = depth === 1
        ? [0.5, 1]
        : (side === 'left' ? [0.82, 1] : [0.18, 1]);
      const childFp = side === 'left' ? [1, 0.5] : [0, 0.5];
      edges.push({
        parentId,
        childId: node.id,
        branchIdx,
        ...makeConnectorGeometry(parentPos, curPos, {
          connectorKind: 'vh',
          parentFp,
          childFp,
        }),
      });

      const kids = node.children || [];
      kids.forEach((child, kIdx) => {
        const nextAnchor = side === 'left'
          ? curPos.x + curPos.w - indentX
          : curPos.x + indentX;
        placeTreeSubtree(child, depth + 1, node.id, branchIdx, kIdx, side, nextAnchor);
      });
    };

    (cleanRoot.children || []).forEach((child, idx) => {
      const side = child.side === 'left' || child.side === 'right' ? child.side : (idx % 2 === 0 ? 'right' : 'left');
      const anchor = side === 'left' ? spineX - spineOffsetX : spineX + spineOffsetX;
      placeTreeSubtree(child, 1, cleanRoot.id, idx, idx, side, anchor);
      cursorY += branchGap - rowGap;
    });
    return { tree: cleanRoot, layout: mode, positions, edges, metaMap };
  }

  // 'timeline': left pill root + central horizontal axis + alternating up/down milestone slots
  const axisGapX = 30;
  const stemH = 38;
  const subStepY = 16;
  const subGapX = 16;
  const rootSz = sizeMap.get(cleanRoot.id);
  const rootX = Math.round(origin.x);
  const rootY = Math.round(origin.y);
  recordNode(cleanRoot, rootX, rootY, 0, null, 0, 0, 'root');
  const rootPos = positions.get(cleanRoot.id);
  const axisY = rootPos.y + rootPos.h / 2;

  const getSlotW = (node) => {
    const own = sizeMap.get(node.id).width;
    const kids = node.children || [];
    if (!kids.length) return own;
    const kidsW = kids.reduce((acc, k) => acc + getSlotW(k), 0) + (kids.length - 1) * subGapX;
    return Math.max(own, kidsW);
  };

  let cursorX = rootPos.x + rootPos.w + 46;
  const placeOutwardChildren = (parent, parentPos, slotLeft, slotW, dirSign, branchIdx) => {
    const kids = parent.children || [];
    if (!kids.length) return;
    const kidWidths = kids.map((k) => getSlotW(k));
    const totalW = kidWidths.reduce((a, b) => a + b, 0) + (kids.length - 1) * subGapX;
    let kx = slotLeft + (slotW - totalW) / 2;
    kids.forEach((child, kIdx) => {
      const kSlotW = kidWidths[kIdx];
      const sz = sizeMap.get(child.id);
      const childX = kx + (kSlotW - sz.width) / 2;
      const childY = dirSign < 0
        ? parentPos.y - 26 - sz.height
        : parentPos.y + parentPos.h + 26;
      recordNode(child, childX, childY, 2, parent.id, branchIdx, kIdx, dirSign < 0 ? 'up' : 'down');
      const curPos = positions.get(child.id);
      edges.push({
        parentId: parent.id,
        childId: child.id,
        branchIdx,
        ...makeConnectorGeometry(parentPos, curPos, {
          connectorKind: 'elbow-v',
          parentFp: dirSign < 0 ? [0.5, 0] : [0.5, 1],
          childFp: dirSign < 0 ? [0.5, 1] : [0.5, 0],
        }),
      });
      if ((child.children || []).length) {
        // Recursive outer row if depth >= 3 inside exclusive horizontal slot
        const subDir = dirSign;
        let deepY = subDir < 0 ? curPos.y - 24 : curPos.y + curPos.h + 24;
        const walkDeep = (cParent, cPos, d) => {
          for (let i = 0; i < (cParent.children || []).length; i += 1) {
            const dc = cParent.children[i];
            const dsz = sizeMap.get(dc.id);
            const dxPos = cPos.x + (cPos.w - dsz.width) / 2 + i * (dsz.width + 12);
            const dyPos = subDir < 0 ? deepY - dsz.height : deepY;
            recordNode(dc, dxPos, dyPos, d, cParent.id, branchIdx, i, subDir < 0 ? 'up' : 'down');
            const dcPos = positions.get(dc.id);
            edges.push({
              parentId: cParent.id,
              childId: dc.id,
              branchIdx,
              ...makeConnectorGeometry(cPos, dcPos, {
                connectorKind: 'elbow-v',
                parentFp: subDir < 0 ? [0.5, 0] : [0.5, 1],
                childFp: subDir < 0 ? [0.5, 1] : [0.5, 0],
              }),
            });
            deepY = subDir < 0 ? dcPos.y - subStepY : dcPos.y + dcPos.h + subStepY;
            if (dc.children?.length) walkDeep(dc, dcPos, d + 1);
          }
        };
        walkDeep(child, curPos, 3);
      }
      kx += kSlotW + subGapX;
    });
  };

  (cleanRoot.children || []).forEach((milestone, idx) => {
    const side = milestone.side === 'up' || milestone.side === 'down'
      ? milestone.side
      : (idx % 2 === 0 ? 'up' : 'down');
    const dirSign = side === 'up' ? -1 : 1;
    const sz = sizeMap.get(milestone.id);
    const slotW = getSlotW(milestone);
    const nodeX = cursorX + (slotW - sz.width) / 2;
    const nodeY = dirSign < 0
      ? axisY - stemH - sz.height
      : axisY + stemH;
    recordNode(milestone, nodeX, nodeY, 1, cleanRoot.id, idx, idx, side);
    const curPos = positions.get(milestone.id);
    edges.push({
      parentId: cleanRoot.id,
      childId: milestone.id,
      branchIdx: idx,
      ...makeConnectorGeometry(rootPos, curPos, {
        connectorKind: 'hv',
        parentFp: [1, 0.5],
        childFp: dirSign < 0 ? [0.5, 1] : [0.5, 0],
      }),
    });
    placeOutwardChildren(milestone, curPos, cursorX, slotW, dirSign, idx);
    cursorX += slotW + axisGapX;
  });

  return { tree: cleanRoot, layout: mode, positions, edges, metaMap };
}

function fallbackConvertSkeletons(skeletons) {
  const result = [];
  for (const sk of skeletons) {
    if (sk.type === 'arrow' || sk.type === 'line') {
      result.push({
        id: sk.id || generateMindmapId('arr'),
        type: sk.type,
        x: sk.x || 0,
        y: sk.y || 0,
        width: sk.width || 0,
        height: sk.height || 0,
        points: sk.points || [[0, 0], [10, 10]],
        strokeColor: sk.strokeColor || '#1e1e1e',
        backgroundColor: sk.backgroundColor || 'transparent',
        fillStyle: sk.fillStyle || 'solid',
        strokeWidth: sk.strokeWidth || 1,
        roughness: sk.roughness ?? 0,
        roundness: sk.roundness ?? null,
        endArrowhead: sk.endArrowhead ?? null,
        boundElements: sk.boundElements || [],
        customData: sk.customData,
        isDeleted: false,
        version: 1,
        versionNonce: 1,
      });
    } else {
      const nodeId = sk.id || generateMindmapId('shp');
      const textId = sk.label ? `${nodeId}_lbl` : null;
      result.push({
        id: nodeId,
        type: sk.type || 'rectangle',
        x: sk.x || 0,
        y: sk.y || 0,
        width: sk.width || 112,
        height: sk.height || 36,
        strokeColor: sk.strokeColor || '#1971c2',
        backgroundColor: sk.backgroundColor || '#e7f5ff',
        fillStyle: sk.fillStyle || 'solid',
        strokeWidth: sk.strokeWidth || 1,
        roughness: sk.roughness ?? 0,
        roundness: sk.roundness ?? null,
        boundElements: textId ? [{ id: textId, type: 'text' }] : [],
        customData: sk.customData,
        isDeleted: false,
        version: 1,
        versionNonce: 1,
      });
      if (textId && sk.label) {
        result.push({
          id: textId,
          type: 'text',
          containerId: nodeId,
          text: sk.label.text || '',
          fontFamily: sk.label.fontFamily || 6,
          fontSize: sk.label.fontSize || 13,
          strokeColor: sk.label.strokeColor || sk.strokeColor || '#1e1e1e',
          x: (sk.x || 0) + 8,
          y: (sk.y || 0) + 8,
          width: Math.max(20, (sk.width || 112) - 16),
          height: Math.max(18, (sk.height || 36) - 16),
          isDeleted: false,
          version: 1,
          versionNonce: 1,
        });
      }
    }
  }
  return result;
}

function appendBindingEntry(boundElements, arrowId) {
  const prev = Array.isArray(boundElements) ? boundElements : [];
  if (prev.some((item) => item && item.id === arrowId)) return prev;
  return [...prev, { id: arrowId, type: 'arrow' }];
}

export function buildMindmapSceneElements(tree, {
  layout = 'mindmap',
  theme = 'vibrant',
  style = 'standard',
  mapId = generateMindmapId('map'),
  origin = { x: 200, y: 200 },
  convertToExcalidrawElements = null,
} = {}) {
  const mode = normalizeMindmapLayout(layout);
  const palette = getMindmapTheme(theme);
  const isStandard = style !== 'sketch';
  const roughness = isStandard ? 0 : 1;
  const strokeWidth = isStandard ? 1 : 2;
  const fontFamily = isStandard ? 6 : 5;
  const computed = computeMindmapLayout(tree, mode, { origin });

  const skeletons = [];
  const edgeSpecs = [];
  const flat = flattenMindmapTree(computed.tree);

  for (const row of flat) {
    const pos = computed.positions.get(row.id);
    const meta = computed.metaMap.get(row.id);
    const branchColor = row.depth === 0
      ? palette.root
      : palette.branches[row.branchIdx % palette.branches.length];
    const strokeColor = isStandard ? branchColor.stroke : palette.root.stroke;
    const backgroundColor = isStandard ? branchColor.bg : 'transparent';
    const textColor = isStandard ? (branchColor.text || strokeColor) : '#1e1e1e';

    skeletons.push({
      id: row.id,
      type: pos.shape,
      x: pos.x,
      y: pos.y,
      width: pos.w,
      height: pos.h,
      roundness: pos.shape === 'ellipse' ? { type: 2 } : { type: 3 },
      roughness,
      strokeWidth: row.depth === 0 ? strokeWidth : strokeWidth,
      strokeColor,
      backgroundColor,
      fillStyle: 'solid',
      label: {
        text: row.text,
        fontFamily,
        fontSize: row.depth === 0 ? (isStandard ? 15 : 16) : (isStandard ? 13 : 14),
        strokeColor: textColor,
      },
      customData: {
        dumbpad: {
          role: 'mindmap-node',
          mapId,
          layout: mode,
          theme: palette.key,
          parentId: meta.parentId,
          level: meta.depth,
          order: meta.order,
          branch: meta.side,
          style: isStandard ? 'standard' : 'sketch',
          labelText: row.text,
        },
      },
    });
  }

  for (const edge of computed.edges) {
    const edgeId = `${mapId}_e_${edge.parentId}_${edge.childId}`;
    const branchColor = palette.branches[edge.branchIdx % palette.branches.length];
    const edgeStroke = isStandard ? branchColor.stroke : palette.edgeColor;
    skeletons.push({
      id: edgeId,
      type: 'arrow',
      x: edge.x,
      y: edge.y,
      width: edge.width,
      height: edge.height,
      points: edge.points,
      roughness,
      strokeWidth,
      strokeColor: edgeStroke,
      roundness: edge.roundness,
      endArrowhead: null,
      customData: {
        dumbpad: {
          role: 'mindmap-edge',
          mapId,
          parentId: edge.parentId,
          childId: edge.childId,
        },
      },
    });
    edgeSpecs.push({ edgeId, ...edge });
  }

  const raw = typeof convertToExcalidrawElements === 'function'
    ? convertToExcalidrawElements(skeletons, { regenerateIds: false })
    : fallbackConvertSkeletons(skeletons);

  const arrowsByShape = new Map();
  const edgeById = new Map();
  for (const spec of edgeSpecs) {
    edgeById.set(spec.edgeId, spec);
    if (!arrowsByShape.has(spec.parentId)) arrowsByShape.set(spec.parentId, []);
    arrowsByShape.get(spec.parentId).push(spec.edgeId);
    if (!arrowsByShape.has(spec.childId)) arrowsByShape.set(spec.childId, []);
    arrowsByShape.get(spec.childId).push(spec.edgeId);
  }

  return raw.map((el) => {
    const arrowIds = arrowsByShape.get(el.id);
    if (arrowIds) {
      let boundElements = Array.isArray(el.boundElements) ? [...el.boundElements] : [];
      for (const aId of arrowIds) {
        boundElements = appendBindingEntry(boundElements, aId);
      }
      return { ...el, boundElements };
    }
    const spec = edgeById.get(el.id);
    if (spec) {
      return {
        ...el,
        x: spec.x,
        y: spec.y,
        width: spec.width,
        height: spec.height,
        points: spec.points,
        roundness: spec.roundness,
        endArrowhead: null,
        startBinding: { elementId: spec.parentId, fixedPoint: spec.startFp, mode: 'orbit' },
        endBinding: { elementId: spec.childId, fixedPoint: spec.endFp, mode: 'orbit' },
      };
    }
    return el;
  });
}

export function relayoutMindmapScene(elements = [], {
  tree = null,
  layout = null,
  theme = null,
  style = null,
  origin = null,
  convertToExcalidrawElements = null,
} = {}) {
  const live = (Array.isArray(elements) ? elements : []).filter((el) => el && !el.isDeleted);
  const extracted = extractMindmapTree(live);
  const targetTree = tree || extracted?.tree;
  if (!targetTree) return { elements: live, extracted: null, createdElements: [] };

  const targetLayout = normalizeMindmapLayout(layout || extracted?.layout || 'mindmap');
  const targetTheme = theme || extracted?.theme || 'vibrant';
  const targetStyle = style || extracted?.style || 'standard';
  const targetOrigin = origin || extracted?.origin || { x: 200, y: 200 };
  const mapId = extracted?.mapId || generateMindmapId('map');

  const built = buildMindmapSceneElements(targetTree, {
    layout: targetLayout,
    theme: targetTheme,
    style: targetStyle,
    mapId,
    origin: targetOrigin,
    convertToExcalidrawElements,
  });

  const removeIds = extracted?.mindmapElementIds || new Set();
  const kept = live.filter((el) => !removeIds.has(el.id));
  return {
    elements: [...kept, ...built],
    createdElements: built,
    mapId,
    layout: targetLayout,
    theme: targetTheme,
    style: targetStyle,
    tree: targetTree,
  };
}

export function applyMindmapThemeToScene(elements = [], themeKey, opts = {}) {
  return relayoutMindmapScene(elements, { ...opts, theme: themeKey });
}

export function getMindmapDirectionalHandles(node, tree, layout = 'mindmap') {
  if (!node || !tree) return [];
  const mode = normalizeMindmapLayout(layout);
  const found = findTreeNode(tree, node.id);
  const depth = found ? found.depth : (node.id === tree.id ? 0 : 1);
  const side = node.side || found?.node?.side || node.customData?.dumbpad?.branch || 'right';

  if (depth === 0) {
    if (mode === 'mindmap') {
      return [
        { dir: 'right', action: 'child', side: 'right', label: '向右添加分支主题' },
        { dir: 'left', action: 'child', side: 'left', label: '向左添加分支主题' },
      ];
    }
    if (mode === 'org') {
      return [{ dir: 'down', action: 'child', side: 'down', label: '添加下级节点' }];
    }
    if (mode === 'tree') {
      return [{ dir: 'down', action: 'child', side: 'right', label: '添加树形分支' }];
    }
    if (mode === 'timeline') {
      return [{ dir: 'right', action: 'child', side: 'right', label: '添加时间里程碑' }];
    }
    return [{ dir: 'right', action: 'child', side: 'right', label: '添加分支主题' }];
  }

  if (mode === 'org') {
    return [
      { dir: 'down', action: 'child', side: 'down', label: '添加下级节点' },
      { dir: 'right', action: 'sibling', side: 'down', label: '添加同级节点' },
    ];
  }
  if (mode === 'timeline') {
    const outward = side === 'up' ? 'up' : 'down';
    return [
      { dir: outward, action: 'child', side: outward, label: '添加子事项' },
      { dir: 'right', action: 'sibling', side: side === 'up' ? 'down' : 'up', label: '添加下一时间节点' },
    ];
  }
  if (mode === 'tree') {
    const childDir = side === 'left' ? 'left' : 'right';
    return [
      { dir: childDir, action: 'child', side: childDir, label: '添加子主题' },
      { dir: 'down', action: 'sibling', side: childDir, label: '添加同级主题' },
    ];
  }
  const childDir = (mode === 'mindmap' && side === 'left') ? 'left' : 'right';
  return [
    { dir: childDir, action: 'child', side: childDir, label: '添加子主题' },
    { dir: 'down', action: 'sibling', side: childDir, label: '添加同级主题' },
  ];
}

function rectOverlapArea(a, b, margin = 0) {
  const ax1 = a.left - margin;
  const ay1 = a.top - margin;
  const ax2 = a.right + margin;
  const ay2 = a.bottom + margin;
  const bx1 = b.left;
  const by1 = b.top;
  const bx2 = b.right;
  const by2 = b.bottom;
  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
  return ix * iy;
}

export function computeSmartSelectionBarPosition({
  selBounds,
  barWidth = 240,
  barHeight = 46,
  viewport = { width: 412, height: 850 },
  topSafe = 60,
  bottomSafe = 760,
  obstacleRects = [],
  studioRect = null,
  handleRects = [],
  hasTopHandle = false,
  hasBottomHandle = false,
} = {}) {
  const vw = viewport.width || 412;
  const minAllowedTop = Math.max(topSafe, 12);
  const maxAllowedTop = Math.max(minAllowedTop, bottomSafe - barHeight);

  const gapAbove = hasTopHandle ? 46 : 12;
  const gapBelow = hasBottomHandle ? 46 : 12;

  const baseLeft = Math.max(8, Math.min(selBounds.cx - barWidth / 2, vw - barWidth - 8));
  const altLeft = Math.max(8, Math.min(selBounds.right - barWidth, vw - barWidth - 8));
  const altRight = Math.max(8, Math.min(selBounds.left, vw - barWidth - 8));
  const xCandidates = [baseLeft];
  if (Math.abs(altLeft - baseLeft) > 12) xCandidates.push(altLeft);
  if (Math.abs(altRight - baseLeft) > 12) xCandidates.push(altRight);

  const yCandidates = [
    { top: selBounds.top - barHeight - gapAbove, preference: 0 },
    { top: selBounds.bottom + gapBelow, preference: 1 },
    { top: selBounds.bottom + gapBelow + 24, preference: 2 },
    { top: selBounds.top - barHeight - gapAbove - 24, preference: 3 },
  ];

  let best = null;
  for (const yc of yCandidates) {
    if (yc.top < minAllowedTop || yc.top > maxAllowedTop) continue;
    for (let xi = 0; xi < xCandidates.length; xi += 1) {
      const left = xCandidates[xi];
      const rect = { left, top: yc.top, right: left + barWidth, bottom: yc.top + barHeight };
      let hardPenalty = 0;
      if (studioRect) {
        const sArea = rectOverlapArea(rect, studioRect, 6);
        if (sArea > 0) hardPenalty += 1e7 + sArea * 100;
      }
      for (const hr of handleRects || []) {
        const hArea = rectOverlapArea(rect, hr, 4);
        if (hArea > 0) hardPenalty += 1e6 + hArea * 50;
      }
      // Do not overlap the selected shape itself
      const selfArea = rectOverlapArea(rect, selBounds, 2);
      if (selfArea > 0) hardPenalty += 1e7 + selfArea * 100;

      let obstacleArea = 0;
      for (const obs of obstacleRects || []) {
        obstacleArea += rectOverlapArea(rect, obs, 4);
      }
      const score = hardPenalty + obstacleArea * 20 + yc.preference * 150 + xi * 80;
      if (!best || score < best.score) {
        best = { left: Math.round(left), top: Math.round(yc.top), score, obstacleArea };
      }
    }
  }

  if (best) {
    return { left: best.left, top: best.top };
  }

  // Fallback clamped inside safe vertical band, nudged past studioBar if needed
  let fallbackTop = Math.max(minAllowedTop, Math.min(selBounds.bottom + gapBelow, maxAllowedTop));
  const candidate = { left: baseLeft, top: fallbackTop, right: baseLeft + barWidth, bottom: fallbackTop + barHeight };
  if (studioRect && rectOverlapArea(candidate, studioRect, 6) > 0) {
    const pushedDown = Math.round(studioRect.bottom + 8);
    if (pushedDown <= maxAllowedTop) fallbackTop = pushedDown;
  }
  return { left: Math.round(baseLeft), top: Math.round(fallbackTop) };
}
