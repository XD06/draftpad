const assert = require('node:assert/strict');

function makeHandDrawnPolyline(waypoints, { stepsPerEdge = 10, jitter = 1.2, seed = 11 } = {}) {
  let s = seed;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s / 0xffffffff) - 0.5;
  };
  const out = [];
  for (let i = 0; i < waypoints.length - 1; i += 1) {
    const [x0, y0] = waypoints[i];
    const [x1, y1] = waypoints[i + 1];
    for (let k = 0; k < stepsPerEdge; k += 1) {
      const t = k / stepsPerEdge;
      out.push([
        x0 + (x1 - x0) * t + rand() * jitter,
        y0 + (y1 - y0) * t + rand() * jitter,
      ]);
    }
  }
  const last = waypoints[waypoints.length - 1];
  out.push([last[0] + rand() * jitter * 0.4, last[1] + rand() * jitter * 0.4]);
  return out;
}

function makeCircleArc(cx, cy, rx, ry, startAngle, endAngle, steps = 48) {
  const pts = [];
  for (let i = 0; i <= steps; i += 1) {
    const a = startAngle + ((endAngle - startAngle) * i) / steps;
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}

function rectEl(id, x, y, width, height, angle = 0) {
  return { id, type: 'rectangle', x, y, width, height, angle, isDeleted: false, version: 1, versionNonce: 1, boundElements: [] };
}

function ellipseEl(id, x, y, width, height) {
  return { id, type: 'ellipse', x, y, width, height, angle: 0, isDeleted: false, version: 1, versionNonce: 1, boundElements: [] };
}

function triangleEl(id, x, y, width, height) {
  return {
    id,
    type: 'line',
    polygon: true,
    x: x + width / 2,
    y,
    width,
    height,
    angle: 0,
    points: [[0, 0], [width / 2, height], [-width / 2, height], [0, 0]],
    isDeleted: false,
    version: 1,
    versionNonce: 1,
    boundElements: [],
  };
}

function lineEl(id, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  return {
    id,
    type: 'line',
    polygon: false,
    x: x1,
    y: y1,
    width: Math.abs(dx),
    height: Math.abs(dy),
    angle: 0,
    points: [[0, 0], [dx, dy]],
    isDeleted: false,
    version: 1,
    versionNonce: 1,
  };
}

function freedrawEl(id, worldPts) {
  const ox = worldPts[0][0];
  const oy = worldPts[0][1];
  return {
    id,
    type: 'freedraw',
    x: ox,
    y: oy,
    width: Math.abs(worldPts[worldPts.length - 1][0] - ox),
    height: Math.abs(worldPts[worldPts.length - 1][1] - oy),
    angle: 0,
    points: worldPts.map(([px, py]) => [px - ox, py - oy]),
    pressures: worldPts.map(() => 0.5),
    simulatePressure: true,
    isDeleted: false,
    version: 1,
    versionNonce: 1,
  };
}

function arrowEl(id, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  return {
    id,
    type: 'arrow',
    x: x1,
    y: y1,
    width: Math.abs(dx),
    height: Math.abs(dy),
    angle: 0,
    points: [[0, 0], [dx, dy]],
    startBinding: null,
    endBinding: null,
    isDeleted: false,
    version: 1,
    versionNonce: 1,
  };
}

async function testBoundaryTrimAndExtend(snapMod) {
  const { applySmartGeometrySnap } = snapMod;
  const box = rectEl('box1', 100, 100, 200, 120);
  const oval = ellipseEl('oval1', 400, 100, 160, 120);
  const tri = triangleEl('tri1', 700, 100, 180, 160);

  // 1. Overshoot left & undershoot right inside rectangle + nearly horizontal -> squared to exact vertical edges
  const divLine = lineEl('l1', 88, 158, 286, 162);
  const r1 = applySmartGeometrySnap(divLine, [box, divLine], { enabled: true, zoom: 1 });
  assert.equal(r1.changed, true);
  assert.equal(r1.kind, 'boundary-trim-extend');
  const s1 = r1.elements.find((e) => e.id === 'l1');
  assert.ok(Math.abs(s1.x - 100) < 0.1, `expected left border x=100, got ${s1.x}`);
  assert.ok(Math.abs((s1.x + s1.points[1][0]) - 300) < 0.1, `expected right border x=300, got ${s1.x + s1.points[1][0]}`);
  assert.equal(s1.points[1][1], 0, 'nearly horizontal divider must square to exact horizontal');

  // 2. Both ends stop slightly short (10px) inside ellipse -> extended to exact ellipse perimeter
  const chordLine = lineEl('l2', 410, 160, 550, 160);
  const r2 = applySmartGeometrySnap(chordLine, [oval, chordLine], { enabled: true, zoom: 1 });
  assert.equal(r2.changed, true);
  const s2 = r2.elements.find((e) => e.id === 'l2');
  assert.ok(Math.abs(s2.x - 400) < 0.2, `expected ellipse left x=400, got ${s2.x}`);
  assert.ok(Math.abs((s2.x + s2.points[1][0]) - 560) < 0.2, `expected ellipse right x=560, got ${s2.x + s2.points[1][0]}`);

  // 3. Straight freedraw stroke across triangle with overshoot both sides -> converted to clean trimmed line
  const triPts = [];
  for (let i = 0; i <= 10; i += 1) triPts.push([735 + i * 11, 180]);
  const triStroke = freedrawEl('fd1', triPts);
  const r3 = applySmartGeometrySnap(triStroke, [tri, triStroke], { enabled: true, zoom: 1 });
  assert.equal(r3.changed, true);
  const s3 = r3.elements.find((e) => e.id === 'fd1');
  assert.equal(s3.type, 'line');
  assert.equal(s3.polygon, false);
  // At y=180 (half height of triangle top=100, bottom=260), edges sit at x = 790 ± 45 => [745, 835]
  assert.ok(Math.abs(s3.x - 745) < 0.5, `expected triangle edge x=745, got ${s3.x}`);
  assert.ok(Math.abs((s3.x + s3.points[1][0]) - 835) < 0.5, `expected triangle edge x=835, got ${s3.x + s3.points[1][0]}`);

  // 4. Excessive overshoot (32px) or excessive undershoot (28px) must NOT snap lazily
  const farOvershoot = lineEl('lFarOver', 68, 160, 332, 160);
  assert.equal(applySmartGeometrySnap(farOvershoot, [box, farOvershoot], { enabled: true, zoom: 1 }).changed, false, '32px overshoot must stay untouched');
  const farShort = lineEl('lFarShort', 128, 160, 272, 160);
  assert.equal(applySmartGeometrySnap(farShort, [box, farShort], { enabled: true, zoom: 1 }).changed, false, '28px undershoot must stay untouched');

  // 5. Gently bowed freedraw (10% curve) inside box must NOT straighten
  const bowPts = [];
  for (let i = 0; i <= 16; i += 1) {
    const t = i / 16;
    bowPts.push([110 + t * 180, 160 + Math.sin(t * Math.PI) * 18]);
  }
  const gentleBow = freedrawEl('fdBow', bowPts);
  assert.equal(applySmartGeometrySnap(gentleBow, [box, gentleBow], { enabled: true }).changed, false);

  // 6. Curved freedraw handwriting inside box must NOT be altered
  const wavePts = [];
  for (let i = 0; i <= 16; i += 1) {
    wavePts.push([120 + i * 10, 160 + Math.sin(i * 0.7) * 32]);
  }
  const wave = freedrawEl('fdWave', wavePts);
  assert.equal(applySmartGeometrySnap(wave, [box, wave], { enabled: true }).changed, false);

  // 7. Short inner tick far from borders must NOT stretch to boundaries
  const shortInner = lineEl('lShort', 180, 160, 220, 160);
  assert.equal(applySmartGeometrySnap(shortInner, [box, shortInner], { enabled: true }).changed, false);

  // 8. Toggle off disables snapping
  assert.equal(applySmartGeometrySnap(divLine, [box, divLine], { enabled: false }).changed, false);
}

async function testArrowAnchorSnapping(snapMod) {
  const { applySmartGeometrySnap } = snapMod;
  const src = rectEl('rSrc', 100, 100, 160, 100);
  const dst = ellipseEl('eDst', 420, 100, 160, 100);

  // Start close (10px inside src right midpoint (250, 156)) -> snaps to [1, 0.5] = (260, 150)
  // End close (10px outside dst left midpoint (410, 145)) -> snaps to [0, 0.5] = (420, 150)
  const rawArr = arrowEl('a1', 250, 156, 410, 145);
  const res = applySmartGeometrySnap(rawArr, [src, dst, rawArr], { enabled: true, zoom: 1 });
  assert.equal(res.changed, true);
  assert.equal(res.kind, 'arrow-anchor-snap');

  const nextArr = res.elements.find((e) => e.id === 'a1');
  const nextSrc = res.elements.find((e) => e.id === 'rSrc');
  const nextDst = res.elements.find((e) => e.id === 'eDst');

  assert.deepEqual(nextArr.startBinding, { elementId: 'rSrc', fixedPoint: [1, 0.5], mode: 'orbit' });
  assert.deepEqual(nextArr.endBinding, { elementId: 'eDst', fixedPoint: [0, 0.5], mode: 'orbit' });
  assert.ok(Math.abs(nextArr.x - 260) < 0.1);
  assert.ok(Math.abs(nextArr.y - 150) < 0.1);
  assert.ok(Math.abs((nextArr.x + nextArr.points[1][0]) - 420) < 0.1);
  assert.ok(nextSrc.boundElements.some((b) => b.id === 'a1' && b.type === 'arrow'));
  assert.ok(nextDst.boundElements.some((b) => b.id === 'a1' && b.type === 'arrow'));

  // Distant arrow tip (26px outside shapes) must NOT snap
  const farArr = arrowEl('aFar', 286, 150, 394, 150);
  assert.equal(applySmartGeometrySnap(farArr, [src, dst, farArr], { enabled: true, zoom: 1 }).changed, false, '26px away arrow must not snap');

  // Off-midpoint tip near upper right edge (32px above midpoint, 8px outside edge) snaps to nearest perimeter, NOT cardinal midpoint
  const sideArr = arrowEl('aSide', 268, 118, 360, 118);
  const sideRes = applySmartGeometrySnap(sideArr, [src, sideArr], { enabled: true, zoom: 1 });
  assert.equal(sideRes.changed, true);
  const snappedSideArr = sideRes.elements.find((e) => e.id === 'aSide');
  assert.equal(snappedSideArr.startBinding?.elementId, 'rSrc');
  assert.ok(Math.abs(snappedSideArr.startBinding.fixedPoint[0] - 1) < 0.01);
  assert.ok(Math.abs(snappedSideArr.startBinding.fixedPoint[1] - 0.18) < 0.02, `must snap near perimeter y=0.18, got ${snappedSideArr.startBinding.fixedPoint}`);

  // Rotated rectangle single-end snap
  const rotBox = rectEl('rRot', 100, 400, 120, 80, Math.PI / 4);
  // Top local (0, -40) rotated +45deg around (160, 440) is (188.28, 411.72); tip 8px away snaps to [0.5, 0]
  const rotArr = arrowEl('aRot', 350, 350, 193, 405);
  const rotRes = applySmartGeometrySnap(rotArr, [rotBox, rotArr], { enabled: true, zoom: 1 });
  assert.equal(rotRes.changed, true);
  const snappedRotArr = rotRes.elements.find((e) => e.id === 'aRot');
  assert.equal(snappedRotArr.endBinding?.elementId, 'rRot');
  assert.deepEqual(snappedRotArr.endBinding?.fixedPoint, [0.5, 0]);
}

async function testAutoshapePrecisionAndClosure(extMod) {
  const { normalizeAutoshapeLoop, recognizeExtendedPolygon } = extMod;

  // 1. Small-gap hand-drawn circle (~12% gap) -> recovers native ellipse, snapped to clean circle
  const openCircle = makeCircleArc(240, 240, 72, 68, 0, Math.PI * 2 * 0.88, 48);
  const normCircle = normalizeAutoshapeLoop(openCircle);
  assert.equal(normCircle.isNearClosed, true);
  const recCircle = recognizeExtendedPolygon(openCircle, 1, { type: 'freedraw' });
  assert.equal(recCircle?.nativeType, 'ellipse');
  assert.ok(Math.abs(recCircle.width - recCircle.height) < 0.1, 'near-circle should snap equal sides');

  // 2. Wide-gap C-arc (~28% gap) must NOT falsely close
  const wideGapArc = makeCircleArc(240, 240, 72, 72, 0, Math.PI * 2 * 0.72, 48);
  assert.equal(normalizeAutoshapeLoop(wideGapArc).isNearClosed, false);
  assert.equal(recognizeExtendedPolygon(wideGapArc, 1, { type: 'freedraw' }), null);

  // 3. Slightly overshot hand-drawn rectangle (~12% tail past start corner) -> trimmed & recovered native rectangle
  const overshotRect = makeHandDrawnPolyline([
    [100, 100],
    [280, 100],
    [280, 220],
    [100, 220],
    [100, 96],
    [128, 99],
  ], { stepsPerEdge: 10, jitter: 0.8 });
  const normRect = normalizeAutoshapeLoop(overshotRect);
  assert.equal(normRect.wasTrimmed, true);
  const recRect = recognizeExtendedPolygon(overshotRect, 1, { type: 'freedraw' });
  assert.equal(recRect?.nativeType, 'rectangle');

  // 4. Corner completion: triangle missing its final closing corner by ~12%
  const unclosedTri = makeHandDrawnPolyline([
    [125, 215],
    [190, 100],
    [280, 260],
    [140, 260],
  ], { stepsPerEdge: 10, jitter: 0.7 });
  const normTri = normalizeAutoshapeLoop(unclosedTri);
  assert.equal(normTri.isNearClosed, true);
  assert.equal(normTri.cornerCompleted, true);
  const recUnclosedTri = recognizeExtendedPolygon(unclosedTri, 1, { type: 'freedraw' });
  assert.equal(recUnclosedTri?.kind, 'triangle');
  assert.equal(recUnclosedTri.points.length, 4);

  // 5. Corner completion: rectangle missing its final corner by ~12%
  const unclosedRect = makeHandDrawnPolyline([
    [100, 130],
    [100, 100],
    [280, 100],
    [280, 220],
    [135, 220],
  ], { stepsPerEdge: 10, jitter: 0.7 });
  const normUnclosedRect = normalizeAutoshapeLoop(unclosedRect);
  assert.equal(normUnclosedRect.isNearClosed, true);
  assert.equal(normUnclosedRect.cornerCompleted, true);
  const recUnclosedRect = recognizeExtendedPolygon(unclosedRect, 1, { type: 'freedraw' });
  assert.equal(recUnclosedRect?.nativeType, 'rectangle');

  // 6. Overshot triangle (~10% tail) -> crisp 3-vertex polygon
  const overshotTri = makeHandDrawnPolyline([
    [100, 260],
    [190, 100],
    [280, 260],
    [96, 260],
    [118, 215],
  ], { stepsPerEdge: 10, jitter: 0.8 });
  const recOverTri = recognizeExtendedPolygon(overshotTri, 1, { type: 'freedraw' });
  assert.equal(recOverTri?.kind, 'triangle');
  assert.equal(recOverTri.points.length, 4);

  // 7. Open curved arc / straight line must NEVER falsely close
  const openArc = makeCircleArc(240, 240, 80, 80, 0, Math.PI * 0.65, 24);
  assert.equal(normalizeAutoshapeLoop(openArc).isNearClosed, false);
  assert.equal(recognizeExtendedPolygon(openArc, 1, { type: 'freedraw' }), null);

  const straight = makeHandDrawnPolyline([[100, 100], [280, 130]], { stepsPerEdge: 12, jitter: 0.6 });
  assert.equal(recognizeExtendedPolygon(straight, 1, { type: 'freedraw' }), null);
}

async function main() {
  const snapMod = await import('../scripts/excalidraw/geometry-snap.js');
  const extMod = await import('../scripts/excalidraw/extended-shapes.js');
  await testBoundaryTrimAndExtend(snapMod);
  await testArrowAnchorSnapping(snapMod);
  await testAutoshapePrecisionAndClosure(extMod);
  console.log('Excalidraw geometry snap & autoshape closure unit tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
