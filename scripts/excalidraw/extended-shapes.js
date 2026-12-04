/**
 * DumbPad Stage 0 扩展几何图形定义与原生 Autoshape 手绘转形状识别器（纯 JS、零运行时依赖）：
 * 生成符合 Excalidraw v2 闭环多边形/编组图元与离线模板库项，并在原生预览管线中补充三角/多边形/星形/平行四边形/梯形识别。
 */

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function buildClosedPolygonSkeleton(absPoints, style = {}) {
  if (!Array.isArray(absPoints) || absPoints.length < 3) {
    throw new Error('Closed polygon requires at least 3 vertices');
  }
  const first = absPoints[0];
  const last = absPoints[absPoints.length - 1];
  const closed = (Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.01 && absPoints.length >= 4)
    ? absPoints.slice(0, -1)
    : absPoints.slice();

  const originX = round2(closed[0][0]);
  const originY = round2(closed[0][1]);
  let minX = originX;
  let minY = originY;
  let maxX = originX;
  let maxY = originY;

  const relPoints = [];
  for (let i = 0; i < closed.length; i += 1) {
    const px = round2(closed[i][0]);
    const py = round2(closed[i][1]);
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
    relPoints.push(i === 0 ? [0, 0] : [round2(px - originX), round2(py - originY)]);
  }
  relPoints.push([0, 0]);

  return {
    type: 'line',
    polygon: true,
    x: originX,
    y: originY,
    width: Math.max(1, round2(maxX - minX)),
    height: Math.max(1, round2(maxY - minY)),
    points: relPoints,
    roundness: null,
    roughness: style.roughness ?? 1,
    strokeWidth: style.strokeWidth ?? 2,
    strokeColor: style.strokeColor || '#1e1e1e',
    backgroundColor: style.backgroundColor || 'transparent',
    fillStyle: style.fillStyle || 'solid',
    strokeStyle: style.strokeStyle || 'solid',
    opacity: style.opacity ?? 100,
    ...(Array.isArray(style.groupIds) && style.groupIds.length ? { groupIds: [...style.groupIds] } : {}),
  };
}

function buildOpenPolylineSkeleton(absPoints, style = {}) {
  const originX = round2(absPoints[0][0]);
  const originY = round2(absPoints[0][1]);
  let minX = originX;
  let minY = originY;
  let maxX = originX;
  let maxY = originY;

  const relPoints = absPoints.map(([rawX, rawY], idx) => {
    const px = round2(rawX);
    const py = round2(rawY);
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
    return idx === 0 ? [0, 0] : [round2(px - originX), round2(py - originY)];
  });

  return {
    type: 'line',
    polygon: false,
    x: originX,
    y: originY,
    width: Math.max(1, round2(maxX - minX)),
    height: Math.max(1, round2(maxY - minY)),
    points: relPoints,
    roundness: null,
    roughness: style.roughness ?? 1,
    strokeWidth: style.strokeWidth ?? 2,
    strokeColor: style.strokeColor || '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: style.fillStyle || 'solid',
    strokeStyle: style.strokeStyle || 'solid',
    opacity: style.opacity ?? 100,
    ...(Array.isArray(style.groupIds) && style.groupIds.length ? { groupIds: [...style.groupIds] } : {}),
  };
}

function regularPolygonPoints(cx, cy, rx, ry, sides, startAngleRad = -Math.PI / 2) {
  const pts = [];
  for (let i = 0; i < sides; i += 1) {
    const angle = startAngleRad + (i * 2 * Math.PI) / sides;
    pts.push([cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)]);
  }
  return fitPointsToBox(pts, cx - rx, cy - ry, rx * 2, ry * 2);
}

function fitPointsToBox(pts, targetX, targetY, targetW, targetH) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of pts) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const srcW = Math.max(1e-6, maxX - minX);
  const srcH = Math.max(1e-6, maxY - minY);
  return pts.map(([px, py]) => [
    targetX + ((px - minX) / srcW) * targetW,
    targetY + ((py - minY) / srcH) * targetH,
  ]);
}

function starPolygonPoints(x, y, w, h, pointsCount = 5, innerRatio = 0.42, inverted = false) {
  const raw = [];
  const total = pointsCount * 2;
  const startAngle = inverted ? Math.PI / 2 : -Math.PI / 2;
  for (let i = 0; i < total; i += 1) {
    const r = i % 2 === 0 ? 1 : innerRatio;
    const a = startAngle + (i * Math.PI) / pointsCount;
    raw.push([Math.cos(a) * r, Math.sin(a) * r]);
  }
  return fitPointsToBox(raw, x, y, w, h);
}

function cubicBezierSegment(p0, c1, c2, p1, steps = 6) {
  const res = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const u = 1 - t;
    res.push([
      u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p1[0],
      u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p1[1],
    ]);
  }
  return res;
}

function cloudPolygonPoints(x, y, w, h) {
  // Smooth 5-puff Bezier cloud outline guaranteed free of self-intersections
  const pts = [
    [0.24, 0.86],
    ...cubicBezierSegment([0.24, 0.86], [0.02, 0.86], [0.00, 0.56], [0.16, 0.50], 6),
    ...cubicBezierSegment([0.16, 0.50], [0.12, 0.28], [0.28, 0.22], [0.36, 0.28], 6),
    ...cubicBezierSegment([0.36, 0.28], [0.44, 0.08], [0.66, 0.12], [0.70, 0.34], 6),
    ...cubicBezierSegment([0.70, 0.34], [0.88, 0.32], [0.96, 0.48], [0.88, 0.62], 6),
    ...cubicBezierSegment([0.88, 0.62], [0.96, 0.76], [0.88, 0.86], [0.76, 0.86], 5),
  ];
  return fitPointsToBox(pts, x, y, w, h);
}

function documentPolygonPoints(x, y, w, h) {
  const pts = [
    [x, y],
    [x + w, y],
    [x + w, y + h * 0.84],
  ];
  const steps = 14;
  for (let i = steps; i >= 0; i -= 1) {
    const t = i / steps;
    const waveY = y + h * 0.86 - Math.sin(t * Math.PI * 2) * (h * 0.10);
    pts.push([x + w * t, waveY]);
  }
  return fitPointsToBox(pts, x, y, w, h);
}

function calloutPolygonPoints(x, y, w, h) {
  const bodyBottom = y + h * 0.78;
  const r = Math.min(w, h) * 0.08;
  return [
    [x + r, y],
    [x + w - r, y],
    [x + w, y + r],
    [x + w, bodyBottom - r],
    [x + w - r, bodyBottom],
    [x + w * 0.42, bodyBottom],
    [x + w * 0.22, y + h],
    [x + w * 0.25, bodyBottom],
    [x + r, bodyBottom],
    [x, bodyBottom - r],
    [x, y + r],
  ];
}

export const EXTENDED_SHAPES_CATALOG = [
  {
    key: 'triangle',
    name: '三角形',
    category: 'geometry',
    defaultWidth: 120,
    defaultHeight: 104,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M12 4 21 20H3Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton([[x + width / 2, y], [x + width, y + height], [x, y + height]], style),
    ],
  },
  {
    key: 'triangleDown',
    name: '倒三角',
    category: 'geometry',
    defaultWidth: 120,
    defaultHeight: 104,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M3 4h18L12 20Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton([[x, y], [x + width, y], [x + width / 2, y + height]], style),
    ],
  },
  {
    key: 'rightTriangle',
    name: '直角三角',
    category: 'geometry',
    defaultWidth: 112,
    defaultHeight: 112,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M4 4v16h16Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton([[x, y], [x + width, y + height], [x, y + height]], style),
    ],
  },
  {
    key: 'pentagon',
    name: '五边形',
    category: 'geometry',
    defaultWidth: 120,
    defaultHeight: 114,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M12 3 21 9.8 17.5 20.5h-11L3 9.8Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton(regularPolygonPoints(x + width / 2, y + height / 2, width / 2, height / 2, 5, -Math.PI / 2), style),
    ],
  },
  {
    key: 'hexagon',
    name: '六边形',
    category: 'geometry',
    defaultWidth: 128,
    defaultHeight: 110,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M7 4h10l4.5 8L17 20H7L2.5 12Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton(regularPolygonPoints(x + width / 2, y + height / 2, width / 2, height / 2, 6, 0), style),
    ],
  },
  {
    key: 'star',
    name: '五角星',
    category: 'geometry',
    defaultWidth: 124,
    defaultHeight: 118,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="m12 3 2.7 5.7 6.3.9-4.5 4.4 1.1 6.2L12 17.2 6.4 20.2l1.1-6.2L3 9.6l6.3-.9Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton(starPolygonPoints(x, y, width, height, 5, 0.42), style),
    ],
  },
  {
    key: 'parallelogram',
    name: '平行四边形',
    category: 'flowchart',
    defaultWidth: 140,
    defaultHeight: 84,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M7 5h14l-4 14H3Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => {
      const slant = width * 0.20;
      return [
        buildClosedPolygonSkeleton([
          [x + slant, y],
          [x + width, y],
          [x + width - slant, y + height],
          [x, y + height],
        ], style),
      ];
    },
  },
  {
    key: 'trapezoid',
    name: '梯形',
    category: 'flowchart',
    defaultWidth: 136,
    defaultHeight: 84,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M6.5 5h11L21 19H3Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => {
      const inset = width * 0.18;
      return [
        buildClosedPolygonSkeleton([
          [x + inset, y],
          [x + width - inset, y],
          [x + width, y + height],
          [x, y + height],
        ], style),
      ];
    },
  },
  {
    key: 'blockArrowRight',
    name: '块状箭头',
    category: 'flowchart',
    defaultWidth: 144,
    defaultHeight: 88,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M3 9h10V5l8 7-8 7v-4H3Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => {
      const shaftTop = y + height * 0.26;
      const shaftBot = y + height * 0.74;
      const headX = x + width * 0.62;
      return [
        buildClosedPolygonSkeleton([
          [x, shaftTop],
          [headX, shaftTop],
          [headX, y],
          [x + width, y + height / 2],
          [headX, y + height],
          [headX, shaftBot],
          [x, shaftBot],
        ], style),
      ];
    },
  },
  {
    key: 'callout',
    name: '对话气泡',
    category: 'annotation',
    defaultWidth: 144,
    defaultHeight: 108,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M4 5h16a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 17H9l-4 4v-4H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 5Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton(calloutPolygonPoints(x, y, width, height), style),
    ],
  },
  {
    key: 'document',
    name: '流程文档',
    category: 'flowchart',
    defaultWidth: 132,
    defaultHeight: 104,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M4 4h16v13.5c-4 3-8-3-16 0Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton(documentPolygonPoints(x, y, width, height), style),
    ],
  },
  {
    key: 'cloud',
    name: '云朵',
    category: 'diagram',
    defaultWidth: 152,
    defaultHeight: 102,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><path d="M7 19h10.5a4 4 0 0 0 .8-7.9A5.2 5.2 0 0 0 8 9a4.5 4.5 0 0 0-1 8.9Z"/></svg>',
    buildSkeletons: ({ x, y, width, height, style }) => [
      buildClosedPolygonSkeleton(cloudPolygonPoints(x, y, width, height), style),
    ],
  },
  {
    key: 'cylinder',
    name: '数据库',
    category: 'flowchart',
    defaultWidth: 104,
    defaultHeight: 132,
    svgIcon: '<svg class="dp-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"><ellipse cx="12" cy="6.5" rx="7.5" ry="3"/><path d="M4.5 6.5v11c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-11"/></svg>',
    buildSkeletons: ({ x, y, width, height, style, groupId }) => {
      const gid = groupId || `dpgrp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const rx = width / 2;
      const ry = Math.min(height * 0.16, 22);
      const cx = x + rx;
      const topCy = y + ry;
      const botCy = y + height - ry;
      const outer = [];
      const arcSteps = 10;
      for (let i = 0; i <= arcSteps; i += 1) {
        const a = Math.PI + (Math.PI * i) / arcSteps;
        outer.push([cx + rx * Math.cos(a), topCy + ry * Math.sin(a)]);
      }
      for (let i = 0; i <= arcSteps; i += 1) {
        const a = (Math.PI * i) / arcSteps;
        outer.push([cx + rx * Math.cos(a), botCy + ry * Math.sin(a)]);
      }
      const frontRim = [];
      for (let i = 0; i <= arcSteps; i += 1) {
        const a = Math.PI - (Math.PI * i) / arcSteps;
        frontRim.push([cx + rx * Math.cos(a), topCy + ry * Math.sin(a)]);
      }
      const groupedStyle = { ...style, groupIds: [gid] };
      return [
        buildClosedPolygonSkeleton(outer, groupedStyle),
        buildOpenPolylineSkeleton(frontRim, groupedStyle),
      ];
    },
  },
];

export function getExtendedShapeSpec(shapeKey) {
  return EXTENDED_SHAPES_CATALOG.find((item) => item.key === shapeKey) || null;
}

export function buildExtendedShapeSkeletons(shapeKey, opts = {}) {
  const spec = getExtendedShapeSpec(shapeKey);
  if (!spec) return [];
  const width = opts.width || spec.defaultWidth;
  const height = opts.height || spec.defaultHeight;
  const x = typeof opts.x === 'number'
    ? opts.x
    : (typeof opts.centerX === 'number' ? opts.centerX - width / 2 : 0);
  const y = typeof opts.y === 'number'
    ? opts.y
    : (typeof opts.centerY === 'number' ? opts.centerY - height / 2 : 0);
  return spec.buildSkeletons({
    x,
    y,
    width,
    height,
    style: opts.style || {},
    groupId: opts.groupId || null,
  });
}

export function buildExtendedLibraryItems(convertToExcalidrawElements) {
  if (typeof convertToExcalidrawElements !== 'function') {
    throw new Error('buildExtendedLibraryItems requires convertToExcalidrawElements');
  }
  return EXTENDED_SHAPES_CATALOG.map((spec, idx) => {
    const skeletons = spec.buildSkeletons({
      x: 0,
      y: 0,
      width: spec.defaultWidth,
      height: spec.defaultHeight,
      groupId: `dumbpad-ext-grp-${spec.key}`,
      style: {
        roughness: 0,
        strokeWidth: 2,
        strokeColor: '#1e1e1e',
        backgroundColor: 'transparent',
        fillStyle: 'solid',
        opacity: 100,
      },
    }).map((el, elIdx) => ({
      ...el,
      id: `dumbpad-ext-el-${spec.key}-${elIdx}`,
    }));
    return {
      id: `dumbpad-ext-shape-${spec.key}`,
      status: 'unpublished',
      created: 1700000000000 + idx,
      name: spec.name,
      elements: convertToExcalidrawElements(skeletons, { regenerateIds: false }),
    };
  });
}

// ============================================================================
// Geometric Autoshape Recognizer (triangle / pentagon / hexagon / star /
// parallelogram / trapezoid). Returns null so Excalidraw keeps native handling
// for rectangle, diamond, ellipse, line, arrow, and freedraw.
// ============================================================================

function computeBBox(pts) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function pathLength(pts, closed = false) {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  if (closed && pts.length > 2) {
    total += Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]);
  }
  return total;
}

function completeMissingCorner(effPoints, rdpPts, effBBox, effDiag, effGap) {
  if (!Array.isArray(rdpPts) || rdpPts.length < 4 || effGap < 6) return null;
  const start = rdpPts[0];
  let nextStart = null;
  for (let i = 1; i < rdpPts.length; i += 1) {
    if (Math.hypot(rdpPts[i][0] - start[0], rdpPts[i][1] - start[1]) >= 0.08 * effDiag) {
      nextStart = rdpPts[i];
      break;
    }
  }
  const end = rdpPts[rdpPts.length - 1];
  let prevEnd = null;
  for (let i = rdpPts.length - 2; i >= 0; i -= 1) {
    if (Math.hypot(rdpPts[i][0] - end[0], rdpPts[i][1] - end[1]) >= 0.08 * effDiag) {
      prevEnd = rdpPts[i];
      break;
    }
  }
  if (!nextStart || !prevEnd) return null;

  const firstLegLen = Math.hypot(nextStart[0] - start[0], nextStart[1] - start[1]);
  const lastLegLen = Math.hypot(end[0] - prevEnd[0], end[1] - prevEnd[1]);
  // Require straightish opening/closing legs so smooth arcs (circles) are left rounded
  if (firstLegLen < 0.10 * effDiag || lastLegLen < 0.10 * effDiag) return null;

  const bx = (start[0] - nextStart[0]) / firstLegLen;
  const by = (start[1] - nextStart[1]) / firstLegLen;
  const fx = (end[0] - prevEnd[0]) / lastLegLen;
  const fy = (end[1] - prevEnd[1]) / lastLegLen;

  const cosAng = Math.max(-1, Math.min(1, (-fx) * (-bx) + (-fy) * (-by)));
  const intDeg = (Math.acos(cosAng) * 180) / Math.PI;
  if (intDeg < 28 || intDeg > 148) return null;

  const denom = fx * by - fy * bx;
  if (Math.abs(denom) <= 1e-6) return null;
  const rx = start[0] - end[0];
  const ry = start[1] - end[1];
  const tEnd = (rx * by - ry * bx) / denom;
  const tStart = (rx * fy - ry * fx) / denom;
  if (tEnd <= 0 || tStart <= 0) return null;
  if (tEnd > 0.45 * effDiag || tStart > 0.45 * effDiag) return null;
  const maxCornerSum = Math.min(2.65, 1.15 / Math.max(0.25, Math.sin((intDeg * Math.PI) / 360))) * effGap;
  if (tEnd + tStart > maxCornerSum) return null;

  const cx = end[0] + tEnd * fx;
  const cy = end[1] + tEnd * fy;
  const [bMinX, bMinY, bMaxX, bMaxY] = effBBox;
  const dxOut = Math.max(0, bMinX - cx, cx - bMaxX);
  const dyOut = Math.max(0, bMinY - cy, cy - bMaxY);
  if (dxOut > 0.25 * effDiag || dyOut > 0.25 * effDiag) return null;

  return [...effPoints, [cx, cy]];
}

function computeLoopTrimAndClosure(rawPoints, diag, totalLen, gapRatio) {
  let startClosestDist = Infinity;
  let cutStart = 0;
  let cutEnd = rawPoints.length - 1;
  let seamPt = null;
  const maxStartIdx = Math.floor((rawPoints.length - 1) * 0.30);
  const minEndIdx = Math.ceil((rawPoints.length - 1) * 0.66);

  if (maxStartIdx >= 1 && minEndIdx < rawPoints.length - 1 && minEndIdx > maxStartIdx + 2) {
    // 1. Prefer exact segment crossing between early prefix and late suffix (overshot tail)
    outer:
    for (let i = maxStartIdx; i >= 0; i -= 1) {
      for (let j = minEndIdx; j < rawPoints.length - 1; j += 1) {
        const a = rawPoints[i];
        const b = rawPoints[i + 1];
        const c = rawPoints[j];
        const d = rawPoints[j + 1];
        const denom = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
        if (Math.abs(denom) <= 1e-9) continue;
        const rx = c[0] - a[0];
        const ry = c[1] - a[1];
        const t = (rx * (d[1] - c[1]) - ry * (d[0] - c[0])) / denom;
        const u = (rx * (b[1] - a[1]) - ry * (b[0] - a[0])) / denom;
        if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
          const ix = a[0] + t * (b[0] - a[0]);
          const iy = a[1] + t * (b[1] - a[1]);
          const innerLen = pathLength([[ix, iy], ...rawPoints.slice(i + 1, j + 1), [ix, iy]], false);
          if (innerLen >= 0.70 * totalLen) {
            cutStart = i;
            cutEnd = j + 1;
            seamPt = [ix, iy];
            break outer;
          }
        }
      }
    }

    // 2. Fallback: closest vertex approach between prefix & suffix tails (small overshoot seam without exact crossing)
    if (!seamPt && gapRatio <= 0.22) {
      for (let i = 0; i <= maxStartIdx; i += 1) {
        for (let j = minEndIdx; j < rawPoints.length; j += 1) {
          const d = Math.hypot(rawPoints[i][0] - rawPoints[j][0], rawPoints[i][1] - rawPoints[j][1]);
          if (d < startClosestDist) {
            const innerLen = pathLength(rawPoints.slice(i, j + 1), false);
            if (innerLen >= 0.70 * totalLen && totalLen - innerLen <= 0.24 * totalLen) {
              startClosestDist = d;
              if (d <= 0.10 * diag && !(i === 0 && j === rawPoints.length - 1)) {
                cutStart = i;
                cutEnd = j;
                seamPt = [(rawPoints[i][0] + rawPoints[j][0]) / 2, (rawPoints[i][1] + rawPoints[j][1]) / 2];
              }
            }
          }
        }
      }
    }
  }

  let effPoints = rawPoints.slice();
  let wasTrimmed = false;
  if (seamPt) {
    const middle = rawPoints.slice(cutStart + 1, cutEnd);
    const tailLen = totalLen - pathLength([seamPt, ...middle, seamPt], false);
    if (middle.length >= 4 && tailLen >= 0 && tailLen <= 0.24 * totalLen) {
      effPoints = [seamPt, ...middle, seamPt];
      wasTrimmed = true;
    }
  }

  let effBBox = computeBBox(effPoints);
  const effW = Math.max(1, effBBox[2] - effBBox[0]);
  const effH = Math.max(1, effBBox[3] - effBBox[1]);
  const effDiag = Math.hypot(effW, effH);
  const effLen = pathLength(effPoints, false);
  const effGap = effPoints.length >= 2
    ? Math.hypot(effPoints[effPoints.length - 1][0] - effPoints[0][0], effPoints[effPoints.length - 1][1] - effPoints[0][1])
    : 0;
  const effGapRatio = effLen > 0 ? effGap / effLen : 1;

  const rdpPts = rdpOpen(effPoints, Math.max(2, 0.028 * effDiag));
  let netTurnDeg = 0;
  let absTurnDeg = 0;
  for (let i = 1; i < rdpPts.length - 1; i += 1) {
    const a = rdpPts[i - 1];
    const b = rdpPts[i];
    const c = rdpPts[i + 1];
    const v1x = b[0] - a[0];
    const v1y = b[1] - a[1];
    const v2x = c[0] - b[0];
    const v2y = c[1] - b[1];
    if (Math.hypot(v1x, v1y) < 1e-4 || Math.hypot(v2x, v2y) < 1e-4) continue;
    const ang = (Math.atan2(v1x * v2y - v1y * v2x, v1x * v2x + v1y * v2y) * 180) / Math.PI;
    netTurnDeg += ang;
    absTurnDeg += Math.abs(ang);
  }
  const hullArea = rdpPts.length >= 3 ? Math.abs(signedPolygonArea(rdpPts)) : 0;
  const isNearClosed = effGapRatio <= 0.22 && (
    effGapRatio <= 0.12
    || (
      absTurnDeg >= 225
      && Math.abs(netTurnDeg) >= 215
      && effGap / Math.max(1, effDiag) <= 0.45
      && hullArea >= 0.14 * effW * effH
    )
  );

  let cornerCompleted = false;
  if (isNearClosed && effGap >= 6 && effGapRatio <= 0.22) {
    const cx = effBBox[0] + effW / 2;
    const cy = effBBox[1] + effH / 2;
    const rx = Math.max(1e-6, effW / 2);
    const ry = Math.max(1e-6, effH / 2);
    let sumEllipseSq = 0;
    for (const p of effPoints) {
      const err = Math.hypot((p[0] - cx) / rx, (p[1] - cy) / ry) - 1;
      sumEllipseSq += err * err;
    }
    const rawEllipseRms = effPoints.length ? Math.sqrt(sumEllipseSq / effPoints.length) : 0;
    const rdpStrict = rdpOpen(effPoints, Math.max(4, 0.048 * effDiag));
    let maxSharpTurn = 0;
    for (let i = 1; i + 1 < rdpStrict.length; i += 1) {
      const turn = Math.abs(exteriorTurnAngleDeg(rdpStrict[i - 1], rdpStrict[i], rdpStrict[i + 1]));
      if (turn > maxSharpTurn) maxSharpTurn = turn;
    }
    if (rawEllipseRms > 0.048 && rdpStrict.length >= 4 && rdpStrict.length <= 7 && maxSharpTurn >= 52) {
      const completed = completeMissingCorner(effPoints, rdpStrict, effBBox, effDiag, effGap);
      if (completed) {
        effPoints = completed;
        effBBox = computeBBox(effPoints);
        cornerCompleted = true;
      }
    }
  }

  return {
    points: effPoints,
    wasTrimmed,
    cornerCompleted,
    isNearClosed,
    gapRatio: effGapRatio,
    absTurnDeg,
    netTurnDeg,
    bbox: effBBox,
  };
}

export function normalizeAutoshapeLoop(rawPoints) {
  if (!Array.isArray(rawPoints) || rawPoints.length < 6) {
    return {
      points: Array.isArray(rawPoints) ? rawPoints.slice() : [],
      wasTrimmed: false,
      isNearClosed: false,
      gapRatio: 1,
      absTurnDeg: 0,
      netTurnDeg: 0,
      bbox: rawPoints?.length ? computeBBox(rawPoints) : [0, 0, 0, 0],
    };
  }
  const [minX, minY, maxX, maxY] = computeBBox(rawPoints);
  const diag = Math.hypot(maxX - minX, maxY - minY);
  const totalLen = pathLength(rawPoints, false);
  const gap = Math.hypot(rawPoints[rawPoints.length - 1][0] - rawPoints[0][0], rawPoints[rawPoints.length - 1][1] - rawPoints[0][1]);
  const gapRatio = totalLen > 0 ? gap / totalLen : 1;
  if (totalLen <= 1e-6 || diag < 12) {
    return {
      points: rawPoints.slice(),
      wasTrimmed: false,
      isNearClosed: false,
      gapRatio,
      absTurnDeg: 0,
      netTurnDeg: 0,
      bbox: [minX, minY, maxX, maxY],
    };
  }
  return computeLoopTrimAndClosure(rawPoints, diag, totalLen, gapRatio);
}

function pointToSegmentDistance(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq));
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

function rdpOpen(pts, eps) {
  if (pts.length <= 2) return pts.slice();
  let maxDist = -1;
  let splitIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = pointToSegmentDistance(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist > eps) {
    const left = rdpOpen(pts.slice(0, splitIdx + 1), eps);
    const right = rdpOpen(pts.slice(splitIdx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [first, last];
}

function resampleClosedLoop(pts, count = 72) {
  const closed = pts.slice();
  const gap = Math.hypot(closed[0][0] - closed[closed.length - 1][0], closed[0][1] - closed[closed.length - 1][1]);
  if (gap > 0.5) closed.push(closed[0]);
  const totalLen = pathLength(closed, false);
  if (totalLen <= 1e-6) return pts.slice();
  const step = totalLen / count;
  const out = [closed[0]];
  let accum = 0;
  let i = 1;
  let prev = closed[0];
  while (i < closed.length && out.length < count) {
    const cur = closed[i];
    const segLen = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
    if (accum + segLen >= step) {
      const t = (step - accum) / Math.max(1e-9, segLen);
      const nx = prev[0] + t * (cur[0] - prev[0]);
      const ny = prev[1] + t * (cur[1] - prev[1]);
      const np = [nx, ny];
      out.push(np);
      prev = np;
      accum = 0;
    } else {
      accum += segLen;
      prev = cur;
      i += 1;
    }
  }
  return out;
}

function rotateToFarthestFromCentroid(pts) {
  let sx = 0;
  let sy = 0;
  for (const [x, y] of pts) {
    sx += x;
    sy += y;
  }
  const cx = sx / pts.length;
  const cy = sy / pts.length;
  let bestIdx = 0;
  let bestDist = -1;
  for (let i = 0; i < pts.length; i += 1) {
    const d = Math.hypot(pts[i][0] - cx, pts[i][1] - cy);
    if (d > bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return pts.slice(bestIdx).concat(pts.slice(0, bestIdx));
}

function exteriorTurnAngleDeg(prev, curr, next) {
  const v1x = curr[0] - prev[0];
  const v1y = curr[1] - prev[1];
  const v2x = next[0] - curr[0];
  const v2y = next[1] - curr[1];
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 < 1e-6 || l2 < 1e-6) return 0;
  const dot = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
  return (Math.acos(dot) * 180) / Math.PI;
}

function signedPolygonArea(poly) {
  let area = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

function ensureCounterClockwise(poly) {
  return signedPolygonArea(poly) < 0 ? poly.slice().reverse() : poly.slice();
}

function simplifyClosedCorners(loop, eps, minEdgeDist, minTurnDeg = 24) {
  if (loop.length < 6) return loop.slice();
  const rotated = rotateToFarthestFromCentroid(loop);
  const closed = rotated.concat([rotated[0]]);
  let simplified = rdpOpen(closed, eps);
  if (simplified.length > 1) simplified.pop();

  // Merge overly close adjacent vertices
  let changed = true;
  while (changed && simplified.length > 3) {
    changed = false;
    for (let i = 0; i < simplified.length; i += 1) {
      const next = (i + 1) % simplified.length;
      const d = Math.hypot(simplified[next][0] - simplified[i][0], simplified[next][1] - simplified[i][1]);
      if (d < minEdgeDist) {
        const merged = [
          (simplified[i][0] + simplified[next][0]) / 2,
          (simplified[i][1] + simplified[next][1]) / 2,
        ];
        if (next === 0) {
          simplified[0] = merged;
          simplified.pop();
        } else {
          simplified.splice(i, 2, merged);
        }
        changed = true;
        break;
      }
    }
  }

  // Prune shallow collinear vertices iteratively (smallest turn first)
  while (simplified.length > 3) {
    let minTurn = Infinity;
    let minIdx = -1;
    for (let i = 0; i < simplified.length; i += 1) {
      const prev = simplified[(i - 1 + simplified.length) % simplified.length];
      const curr = simplified[i];
      const next = simplified[(i + 1) % simplified.length];
      const turn = exteriorTurnAngleDeg(prev, curr, next);
      if (turn < minTurn) {
        minTurn = turn;
        minIdx = i;
      }
    }
    if (minIdx >= 0 && minTurn < minTurnDeg) {
      simplified.splice(minIdx, 1);
    } else {
      break;
    }
  }

  return simplified;
}

function polygonFitMetrics(rawPoints, poly, minX, minY, w, h, diag) {
  const n = rawPoints.length;
  let sumPolySq = 0;
  let maxPolyDist = 0;
  let sumEllipseSq = 0;
  const cx = minX + w / 2;
  const cy = minY + h / 2;
  const rx = Math.max(1e-6, w / 2);
  const ry = Math.max(1e-6, h / 2);

  for (const p of rawPoints) {
    let best = Infinity;
    for (let i = 0; i < poly.length; i += 1) {
      const d = pointToSegmentDistance(p, poly[i], poly[(i + 1) % poly.length]);
      if (d < best) best = d;
    }
    sumPolySq += best * best;
    if (best > maxPolyDist) maxPolyDist = best;

    const u = (p[0] - cx) / rx;
    const v = (p[1] - cy) / ry;
    const err = Math.hypot(u, v) - 1;
    sumEllipseSq += err * err;
  }

  return {
    polyRmsRatio: Math.sqrt(sumPolySq / n) / diag,
    polyMaxRatio: maxPolyDist / diag,
    ellipseRms: Math.sqrt(sumEllipseSq / n),
  };
}

function segmentsProperlyIntersect(a, b, c, d) {
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function hasFiveSpreadPeaks(peaks, cx, cy) {
  if (peaks.length !== 5) return false;
  const angles = peaks.map(([px, py]) => Math.atan2(py - cy, px - cx)).sort((a, b) => a - b);
  for (let i = 0; i < 5; i += 1) {
    const next = i === 4 ? angles[0] + 2 * Math.PI : angles[i + 1];
    const gapDeg = ((next - angles[i]) * 180) / Math.PI;
    if (gapDeg < 34 || gapDeg > 118) return false;
  }
  // Check majority orientation (apex up vs inverted apex down)
  let topCount = 0;
  let topY = Infinity;
  let botY = -Infinity;
  for (const [, py] of peaks) {
    if (py < topY) topY = py;
    if (py > botY) botY = py;
  }
  const h = Math.max(1, botY - topY);
  for (const [, py] of peaks) {
    if (py < topY + 0.22 * h) topCount += 1;
  }
  return topCount === 2 ? 'inverted' : 'upright';
}

function detectStarPolygon(rawPoints, totalLen, minX, minY, w, h, diag) {
  const cx = minX + w / 2;
  const cy = minY + h / 2;

  // Case A: Classic single-stroke 5-point pentagram (self-crossing)
  if (totalLen / diag >= 2.3 && totalLen / diag <= 6.2) {
    const open = rdpOpen(rawPoints, Math.max(3, 0.032 * diag));
    // Collapse close endpoint seam if user overshot slightly
    if (open.length >= 6 && open.length <= 10) {
      let intersections = 0;
      const segCount = open.length - 1;
      for (let i = 0; i < segCount; i += 1) {
        for (let j = i + 2; j < segCount; j += 1) {
          if (i === 0 && j === segCount - 1) continue;
          if (segmentsProperlyIntersect(open[i], open[i + 1], open[j], open[j + 1])) {
            intersections += 1;
          }
        }
      }
      if (intersections >= 4 && intersections <= 10) {
        const verts = open.slice();
        if (Math.hypot(verts[0][0] - verts[verts.length - 1][0], verts[0][1] - verts[verts.length - 1][1]) < 0.20 * diag) {
          verts[0] = [(verts[0][0] + verts[verts.length - 1][0]) / 2, (verts[0][1] + verts[verts.length - 1][1]) / 2];
          verts.pop();
        }
        // Keep distinct outer peaks around centroid
        const candidatePeaks = verts.filter((p) => Math.hypot(p[0] - cx, p[1] - cy) >= 0.30 * diag);
        const deduped = [];
        for (const p of candidatePeaks) {
          const dup = deduped.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.16 * diag);
          if (!dup) deduped.push(p);
        }
        const orient = hasFiveSpreadPeaks(deduped, cx, cy);
        if (orient) {
          return { kind: 'star', absPoints: starPolygonPoints(minX, minY, w, h, 5, 0.42, orient === 'inverted') };
        }
      }
    }
  }

  // Case B: Hollow 10-vertex star outline (no self-crossings, 5 outer peaks + 5 deep valleys)
  const loop = resampleClosedLoop(rawPoints, 72);
  const corners = simplifyClosedCorners(loop, Math.max(3, 0.028 * diag), 0.06 * diag, 22);
  if (corners.length >= 9 && corners.length <= 12) {
    const ccw = ensureCounterClockwise(corners);
    let alternations = 0;
    const convexPts = [];
    const concavePts = [];
    for (let i = 0; i < ccw.length; i += 1) {
      const prev = ccw[(i - 1 + ccw.length) % ccw.length];
      const curr = ccw[i];
      const next = ccw[(i + 1) % ccw.length];
      const cross = (curr[0] - prev[0]) * (next[1] - curr[1]) - (curr[1] - prev[1]) * (next[0] - curr[0]);
      if (cross > 0) convexPts.push(curr);
      else concavePts.push(curr);
      const nextCurr = next;
      const nextNext = ccw[(i + 2) % ccw.length];
      const nextCross = (nextCurr[0] - curr[0]) * (nextNext[1] - nextCurr[1]) - (nextCurr[1] - curr[1]) * (nextNext[0] - nextCurr[0]);
      if ((cross > 0 && nextCross < 0) || (cross < 0 && nextCross > 0)) {
        alternations += 1;
      }
    }
    if (convexPts.length === 5 && concavePts.length === 5 && alternations >= 8) {
      const meanPeakR = convexPts.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / 5;
      const meanValleyR = concavePts.reduce((s, p) => s + Math.hypot(p[0] - cx, p[1] - cy), 0) / 5;
      const orient = hasFiveSpreadPeaks(convexPts, cx, cy);
      if (orient && meanPeakR > 0 && meanValleyR / meanPeakR <= 0.72) {
        return { kind: 'star', absPoints: starPolygonPoints(minX, minY, w, h, 5, 0.42, orient === 'inverted') };
      }
    }
  }
  return null;
}

function isConvexAndRegularish(ccw, minEdgeRatio = 0.30, minInteriorDeg = 55, maxInteriorDeg = 160) {
  let sign = 0;
  let minEdge = Infinity;
  let maxEdge = 0;
  for (let i = 0; i < ccw.length; i += 1) {
    const prev = ccw[(i - 1 + ccw.length) % ccw.length];
    const curr = ccw[i];
    const next = ccw[(i + 1) % ccw.length];
    const v1x = curr[0] - prev[0];
    const v1y = curr[1] - prev[1];
    const v2x = next[0] - curr[0];
    const v2y = next[1] - curr[1];
    const cross = v1x * v2y - v1y * v2x;
    if (Math.abs(cross) < 1e-6) return false;
    const curSign = cross > 0 ? 1 : -1;
    if (sign === 0) sign = curSign;
    else if (sign !== curSign) return false;

    const edgeLen = Math.hypot(v2x, v2y);
    if (edgeLen < minEdge) minEdge = edgeLen;
    if (edgeLen > maxEdge) maxEdge = edgeLen;

    const extDeg = exteriorTurnAngleDeg(prev, curr, next);
    const intDeg = 180 - extDeg;
    if (intDeg < minInteriorDeg || intDeg > maxInteriorDeg) return false;
  }
  return maxEdge > 0 && minEdge / maxEdge >= minEdgeRatio;
}

function snapTriangle(ccw, minX, minY, w, h) {
  const maxX = minX + w;
  const maxY = minY + h;
  const cx = minX + w / 2;
  const cy = minY + h / 2;
  const sortedY = ccw.slice().sort((a, b) => a[1] - b[1]);

  // One top apex, two bottom vertices
  if (sortedY[0][1] <= minY + 0.22 * h && sortedY[1][1] >= maxY - 0.25 * h && sortedY[2][1] >= maxY - 0.25 * h) {
    const apex = sortedY[0];
    if (Math.abs(apex[0] - cx) <= 0.22 * w) {
      return [[cx, minY], [maxX, maxY], [minX, maxY]];
    }
    if (apex[0] <= minX + 0.22 * w) {
      return [[minX, minY], [maxX, maxY], [minX, maxY]];
    }
    if (apex[0] >= maxX - 0.22 * w) {
      return [[maxX, minY], [maxX, maxY], [minX, maxY]];
    }
    return [[apex[0], minY], [maxX, maxY], [minX, maxY]];
  }

  // Two top vertices, one bottom apex (inverted triangle)
  if (sortedY[2][1] >= maxY - 0.22 * h && sortedY[0][1] <= minY + 0.25 * h && sortedY[1][1] <= minY + 0.25 * h) {
    const apex = sortedY[2];
    if (Math.abs(apex[0] - cx) <= 0.22 * w) {
      return [[minX, minY], [maxX, minY], [cx, maxY]];
    }
    if (apex[0] <= minX + 0.22 * w) {
      return [[minX, minY], [maxX, minY], [minX, maxY]];
    }
    if (apex[0] >= maxX - 0.22 * w) {
      return [[minX, minY], [maxX, minY], [maxX, maxY]];
    }
    return [[minX, minY], [maxX, minY], [apex[0], maxY]];
  }

  // Sideways triangle (1 left apex + 2 right, or 2 left + 1 right) -> preserve fitted orientation cleanly
  const sortedX = ccw.slice().sort((a, b) => a[0] - b[0]);
  if (sortedX[0][0] <= minX + 0.22 * w && sortedX[1][0] >= maxX - 0.25 * w && sortedX[2][0] >= maxX - 0.25 * w && Math.abs(sortedX[0][1] - cy) <= 0.24 * h) {
    return [[minX, cy], [maxX, minY], [maxX, maxY]];
  }
  if (sortedX[2][0] >= maxX - 0.22 * w && sortedX[0][0] <= minX + 0.25 * w && sortedX[1][0] <= minX + 0.25 * w && Math.abs(sortedX[2][1] - cy) <= 0.24 * h) {
    return [[minX, minY], [maxX, cy], [minX, maxY]];
  }
  return fitPointsToBox(ccw, minX, minY, w, h);
}

function classifyQuadExtended(ccw, minX, minY, w, h) {
  if (!isConvexAndRegularish(ccw, 0.24, 30, 155)) return null;
  const maxX = minX + w;
  const maxY = minY + h;
  const cy = minY + h / 2;

  // 1. Reject diamond (4 vertices near edge midpoints OR diagonals nearly horizontal/vertical)
  const sortedY = ccw.slice().sort((a, b) => a[1] - b[1]);
  const areaRatio = Math.abs(signedPolygonArea(ccw)) / (w * h);
  const topBottomSpreadY = Math.abs(sortedY[1][1] - sortedY[0][1]) + Math.abs(sortedY[3][1] - sortedY[2][1]);
  if (topBottomSpreadY > 0.35 * h && areaRatio <= 0.64) {
    return null;
  }

  // 2. Reject axis-aligned rectangle (interior angles near 90 & horizontal/vertical edges)
  let maxRightAngleDiff = 0;
  let maxAxisEdgeDiff = 0;
  for (let i = 0; i < 4; i += 1) {
    const prev = ccw[(i + 3) % 4];
    const curr = ccw[i];
    const next = ccw[(i + 1) % 4];
    const intDeg = 180 - exteriorTurnAngleDeg(prev, curr, next);
    maxRightAngleDiff = Math.max(maxRightAngleDiff, Math.abs(intDeg - 90));
    const dx = Math.abs(next[0] - curr[0]);
    const dy = Math.abs(next[1] - curr[1]);
    const edgeAxisDeg = (Math.atan2(Math.min(dx, dy), Math.max(dx, dy)) * 180) / Math.PI;
    maxAxisEdgeDiff = Math.max(maxAxisEdgeDiff, edgeAxisDeg);
  }
  if (maxRightAngleDiff <= 17 && maxAxisEdgeDiff <= 14) {
    return null;
  }

  // 3. Identify top pair & bottom pair
  const topPair = ccw.filter((p) => p[1] <= cy).sort((a, b) => a[0] - b[0]);
  const botPair = ccw.filter((p) => p[1] > cy).sort((a, b) => a[0] - b[0]);
  if (topPair.length !== 2 || botPair.length !== 2) return null;

  const [tl, tr] = topPair;
  const [bl, br] = botPair;
  const topSlopeDeg = (Math.atan2(Math.abs(tr[1] - tl[1]), Math.max(1, tr[0] - tl[0])) * 180) / Math.PI;
  const botSlopeDeg = (Math.atan2(Math.abs(br[1] - bl[1]), Math.max(1, br[0] - bl[0])) * 180) / Math.PI;
  if (topSlopeDeg > 17 || botSlopeDeg > 17) return null;

  const topW = tr[0] - tl[0];
  const botW = br[0] - bl[0];
  if (topW < 8 || botW < 8) return null;

  const dxL = bl[0] - tl[0];
  const dxR = br[0] - tr[0];

  // Parallelogram: both sides slant in the SAME horizontal direction with clear slant
  if (
    Math.min(topW, botW) / Math.max(topW, botW) >= 0.68
    && dxL * dxR > 0
    && Math.abs(dxL) >= 0.11 * w
    && Math.abs(dxR) >= 0.11 * w
    && Math.abs(dxL - dxR) <= 0.25 * w
  ) {
    const slant = Math.max(0.14 * w, Math.min(0.35 * w, (Math.abs(dxL) + Math.abs(dxR)) / 2));
    if (dxL < 0) {
      // Top shifted right, bottom shifted left (classic flowchart I/O)
      return {
        kind: 'parallelogram',
        absPoints: [[minX + slant, minY], [maxX, minY], [maxX - slant, maxY], [minX, maxY]],
      };
    }
    return {
      kind: 'parallelogram',
      absPoints: [[minX, minY], [maxX - slant, minY], [maxX, maxY], [minX + slant, maxY]],
    };
  }

  // Trapezoid: top edge clearly narrower/wider than bottom, opposite side slants
  const shortRatio = Math.min(topW, botW) / Math.max(topW, botW);
  if (shortRatio >= 0.24 && shortRatio <= 0.80 && dxL * dxR < 0 && Math.abs(dxL) >= 0.07 * w && Math.abs(dxR) >= 0.07 * w) {
    const inset = Math.max(0.10 * w, Math.min(0.32 * w, ((Math.max(topW, botW) - Math.min(topW, botW)) / 2) * (w / Math.max(topW, botW))));
    if (topW < botW) {
      return {
        kind: 'trapezoid',
        absPoints: [[minX + inset, minY], [maxX - inset, minY], [maxX, maxY], [minX, maxY]],
      };
    }
    return {
      kind: 'trapezoid',
      absPoints: [[minX, minY], [maxX, minY], [maxX - inset, maxY], [minX + inset, maxY]],
    };
  }

  return null;
}

function refinePolygonCorners(loop, corners) {
  if (!Array.isArray(loop) || loop.length < 12 || !Array.isArray(corners) || corners.length < 3) {
    return corners;
  }
  const L = loop.length;
  const kTurn = 3;
  const idxForCorner = corners.map((c) => {
    let bestI = 0;
    let bestD = Infinity;
    for (let i = 0; i < L; i += 1) {
      const d = Math.hypot(loop[i][0] - c[0], loop[i][1] - c[1]);
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    return bestI;
  });

  const refined = corners.map((c, ci) => {
    const baseIdx = idxForCorner[ci];
    const turnAt = (j) => exteriorTurnAngleDeg(
      loop[(j - kTurn + L) % L],
      loop[(j + L) % L],
      loop[(j + kTurn) % L],
    );
    let bestIdx = baseIdx;
    let bestTurn = turnAt(baseIdx);
    for (let off = -3; off <= 3; off += 1) {
      const cand = (baseIdx + off + L) % L;
      const t = turnAt(cand);
      if (t > bestTurn + 4) {
        bestTurn = t;
        bestIdx = cand;
      }
    }
    return bestIdx === baseIdx ? c : loop[bestIdx];
  });
  return refined;
}

function estimatePolygonStartAngle(ccw, minX, minY, w, h, sides, canonicalAngles) {
  const cx = minX + w / 2;
  const cy = minY + h / 2;
  const rx = Math.max(1e-6, w / 2);
  const ry = Math.max(1e-6, h / 2);
  const period = (2 * Math.PI) / sides;
  let sinSum = 0;
  let cosSum = 0;
  for (const [px, py] of ccw) {
    const a = Math.atan2((py - cy) / ry, (px - cx) / rx);
    const folded = ((a * sides) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
    sinSum += Math.sin(folded);
    cosSum += Math.cos(folded);
  }
  const baseAngle = Math.atan2(sinSum, cosSum) / sides;
  const deg = (180 / Math.PI);
  for (const canon of canonicalAngles) {
    let diff = baseAngle - canon;
    while (diff > period / 2) diff -= period;
    while (diff < -period / 2) diff += period;
    if (Math.abs(diff * deg) <= 16) {
      return canon;
    }
  }
  return baseAngle;
}

function classifyByCorners(corners, rawPoints, minX, minY, w, h, diag, loop) {
  const n = corners.length;
  if (n < 3 || n > 6) return null;
  const ccw = ensureCounterClockwise(corners);
  const area = Math.abs(signedPolygonArea(ccw));
  if (area < 0.16 * w * h) return null;

  const fit = polygonFitMetrics(rawPoints, ccw, minX, minY, w, h, diag);
  if (fit.polyMaxRatio > 0.15) return null;
  if (fit.ellipseRms < 0.042 && fit.polyRmsRatio > 0.036) return null;

  if (n === 3) {
    if (!isConvexAndRegularish(ccw, 0.28, 22, 138)) return null;
    const areaRatio = area / (w * h);
    if (areaRatio < 0.22 || areaRatio > 0.72) return null;
    return { kind: 'triangle', absPoints: snapTriangle(ccw, minX, minY, w, h) };
  }

  if (n === 4) {
    return classifyQuadExtended(ccw, minX, minY, w, h);
  }

  // Pentagon (5) & Hexagon (6): strictly reject hand-drawn circles / ellipses!
  if (fit.polyRmsRatio > 0.048) return null;
  if (fit.ellipseRms < 0.052 && fit.polyRmsRatio * 2.0 >= fit.ellipseRms) return null;

  // Also check raw stroke has sharp corners, not uniform ellipse curvature
  let sharpCorners = 0;
  const kStep = Math.max(2, Math.floor(loop.length / 24));
  const rawTurns = [];
  for (let i = 0; i < loop.length; i += 1) {
    const prev = loop[(i - kStep + loop.length) % loop.length];
    const curr = loop[i];
    const next = loop[(i + kStep) % loop.length];
    rawTurns.push(exteriorTurnAngleDeg(prev, curr, next));
  }
  const thresholdDeg = n === 6 ? 34 : 38;
  let inPeak = false;
  for (let i = 0; i < rawTurns.length; i += 1) {
    if (rawTurns[i] >= thresholdDeg && !inPeak) {
      sharpCorners += 1;
      inPeak = true;
    } else if (rawTurns[i] < thresholdDeg * 0.7) {
      inPeak = false;
    }
  }
  if (sharpCorners < n - 1 && fit.ellipseRms < 0.075) return null;

  if (n === 5) {
    if (!isConvexAndRegularish(ccw, 0.34, 65, 150)) return null;
    const startAngle = estimatePolygonStartAngle(ccw, minX, minY, w, h, 5, [-Math.PI / 2, Math.PI / 2]);
    return {
      kind: 'pentagon',
      absPoints: regularPolygonPoints(minX + w / 2, minY + h / 2, w / 2, h / 2, 5, startAngle),
    };
  }

  if (n === 6) {
    if (!isConvexAndRegularish(ccw, 0.34, 75, 152)) return null;
    const startAngle = estimatePolygonStartAngle(ccw, minX, minY, w, h, 6, [0, -Math.PI / 2]);
    return {
      kind: 'hexagon',
      absPoints: regularPolygonPoints(minX + w / 2, minY + h / 2, w / 2, h / 2, 6, startAngle),
    };
  }

  return null;
}

function classifyNativeRecovery(effPoints, corners, minX, minY, w, h, diag, loop) {
  let sharpPolyFit = null;
  if (corners && corners.length >= 3 && corners.length <= 6) {
    const ccwAny = ensureCounterClockwise(corners);
    sharpPolyFit = polygonFitMetrics(effPoints, ccwAny, minX, minY, w, h, diag);
  }

  if (corners && corners.length === 4) {
    const ccw = ensureCounterClockwise(corners);
    if (isConvexAndRegularish(ccw, 0.24, 30, 155)) {
      const fit = sharpPolyFit;
      const areaRatio = Math.abs(signedPolygonArea(ccw)) / Math.max(1, w * h);
      let maxRightAngleDiff = 0;
      let maxAxisEdgeDiff = 0;
      for (let i = 0; i < 4; i += 1) {
        const prev = ccw[(i + 3) % 4];
        const curr = ccw[i];
        const next = ccw[(i + 1) % 4];
        const intDeg = 180 - exteriorTurnAngleDeg(prev, curr, next);
        maxRightAngleDiff = Math.max(maxRightAngleDiff, Math.abs(intDeg - 90));
        const dx = Math.abs(next[0] - curr[0]);
        const dy = Math.abs(next[1] - curr[1]);
        const edgeAxisDeg = (Math.atan2(Math.min(dx, dy), Math.max(dx, dy)) * 180) / Math.PI;
        maxAxisEdgeDiff = Math.max(maxAxisEdgeDiff, edgeAxisDeg);
      }
      if (
        !(fit.ellipseRms < 0.042 && fit.polyRmsRatio > 0.036)
        && fit.polyRmsRatio <= 0.06
        && maxRightAngleDiff <= 20
        && maxAxisEdgeDiff <= 16
        && areaRatio >= 0.72
      ) {
        let rx = minX;
        let ry = minY;
        let rw = w;
        let rh = h;
        if (Math.abs(w - h) / Math.max(w, h) <= 0.10) {
          const side = (w + h) / 2;
          rx = minX + (w - side) / 2;
          ry = minY + (h - side) / 2;
          rw = side;
          rh = side;
        }
        return {
          kind: 'native-rectangle',
          nativeType: 'rectangle',
          x: round2(rx),
          y: round2(ry),
          width: Math.max(1, round2(rw)),
          height: Math.max(1, round2(rh)),
        };
      }
      const sortedY = ccw.slice().sort((a, b) => a[1] - b[1]);
      const topBottomSpreadY = Math.abs(sortedY[1][1] - sortedY[0][1]) + Math.abs(sortedY[3][1] - sortedY[2][1]);
      if (
        !(fit.ellipseRms < 0.042 && fit.polyRmsRatio > 0.036)
        && fit.polyRmsRatio <= 0.065
        && topBottomSpreadY > 0.35 * h
        && areaRatio >= 0.36
        && areaRatio <= 0.66
      ) {
        return {
          kind: 'native-diamond',
          nativeType: 'diamond',
          x: round2(minX),
          y: round2(minY),
          width: Math.max(1, round2(w)),
          height: Math.max(1, round2(h)),
        };
      }
    }
  }

  const loopMetrics = polygonFitMetrics(effPoints, loop, minX, minY, w, h, diag);
  const hullFillRatio = Math.abs(signedPolygonArea(loop)) / Math.max(1, w * h);
  if (
    sharpPolyFit
    && sharpPolyFit.polyRmsRatio <= 0.038
    && sharpPolyFit.polyRmsRatio * 1.4 < loopMetrics.ellipseRms
  ) {
    return null;
  }
  if (loopMetrics.ellipseRms <= 0.056 && hullFillRatio >= 0.68 && hullFillRatio <= 0.87) {
    let ex = minX;
    let ey = minY;
    let ew = w;
    let eh = h;
    if (Math.abs(w - h) / Math.max(w, h) <= 0.10) {
      const side = (w + h) / 2;
      ex = minX + (w - side) / 2;
      ey = minY + (h - side) / 2;
      ew = side;
      eh = side;
    }
    return {
      kind: 'native-ellipse',
      nativeType: 'ellipse',
      x: round2(ex),
      y: round2(ey),
      width: Math.max(1, round2(ew)),
      height: Math.max(1, round2(eh)),
    };
  }
  return null;
}

/**
 * 在原生 autoshape 预览/落笔链路中识别扩展多边形（三角形/五边形/六边形/五角星/平行四边形/梯形），
 * 并对略有缺口或收笔过冲导致原生退回 freedraw 的闭合手绘补充矩形/菱形/椭圆自闭合恢复。
 */
export function recognizeExtendedPolygon(rawPoints, zoom = 1, nativePreliminary = null) {
  if (!Array.isArray(rawPoints) || rawPoints.length < 6) return null;
  if (nativePreliminary?.type === 'arrow' || nativePreliminary?.type === 'line') return null;

  const [rawMinX, rawMinY, rawMaxX, rawMaxY] = computeBBox(rawPoints);
  const rawW = rawMaxX - rawMinX;
  const rawH = rawMaxY - rawMinY;
  const rawDiag = Math.hypot(rawW, rawH);
  if (Math.max(rawW, rawH) * (zoom || 1) < 28 || rawW < 12 || rawH < 12 || rawDiag < 18) return null;

  const rawLen = pathLength(rawPoints, false);
  const rawGap = Math.hypot(rawPoints[rawPoints.length - 1][0] - rawPoints[0][0], rawPoints[rawPoints.length - 1][1] - rawPoints[0][1]);
  if (rawLen <= 0) return null;

  if (rawGap / rawLen <= 0.22) {
    const starMatch = detectStarPolygon(rawPoints, rawLen, rawMinX, rawMinY, rawW, rawH, rawDiag);
    if (starMatch) {
      const skel = buildClosedPolygonSkeleton(starMatch.absPoints);
      return { kind: starMatch.kind, x: skel.x, y: skel.y, width: skel.width, height: skel.height, points: skel.points };
    }
  }

  const norm = normalizeAutoshapeLoop(rawPoints);
  if (!norm.isNearClosed) return null;

  const effPoints = norm.points;
  const [minX, minY, maxX, maxY] = norm.bbox;
  const w = maxX - minX;
  const h = maxY - minY;
  const diag = Math.hypot(w, h);
  if (Math.max(w, h) * (zoom || 1) < 28 || w < 12 || h < 12 || diag < 18) return null;

  const loop = resampleClosedLoop(effPoints, 72);
  const epsPrimary = Math.max(4, Math.min(18, 0.052 * diag));
  const cornersPrimary = refinePolygonCorners(loop, simplifyClosedCorners(loop, epsPrimary, 0.13 * diag, 25));
  let matched = classifyByCorners(cornersPrimary, effPoints, minX, minY, w, h, diag, loop);

  if (!matched && cornersPrimary.length >= 4) {
    const epsTight = Math.max(3, Math.min(14, 0.036 * diag));
    const cornersTight = refinePolygonCorners(loop, simplifyClosedCorners(loop, epsTight, 0.11 * diag, 24));
    if (cornersTight.length === 5 || cornersTight.length === 6) {
      matched = classifyByCorners(cornersTight, effPoints, minX, minY, w, h, diag, loop);
    }
  }

  if (matched) {
    const skel = buildClosedPolygonSkeleton(matched.absPoints);
    return {
      kind: matched.kind,
      x: skel.x,
      y: skel.y,
      width: skel.width,
      height: skel.height,
      points: skel.points,
    };
  }

  if (nativePreliminary?.type === 'freedraw') {
    return classifyNativeRecovery(effPoints, cornersPrimary, minX, minY, w, h, diag, loop);
  }
  return null;
}
