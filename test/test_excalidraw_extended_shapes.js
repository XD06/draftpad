const assert = require('node:assert/strict');

function segmentsIntersect(a, b, c, d) {
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function makeHandDrawnPolyline(waypoints, { stepsPerEdge = 10, jitter = 1.6, seed = 7 } = {}) {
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
      const midWeight = Math.sin(t * Math.PI);
      out.push([
        x0 + (x1 - x0) * t + rand() * jitter * (0.4 + midWeight),
        y0 + (y1 - y0) * t + rand() * jitter * (0.4 + midWeight),
      ]);
    }
  }
  const last = waypoints[waypoints.length - 1];
  out.push([last[0] + rand() * jitter * 0.5, last[1] + rand() * jitter * 0.5]);
  return out;
}

function makeEllipseStroke(cx, cy, rx, ry, { steps = 64, jitter = 1.2, closeGap = 0 } = {}) {
  const pts = [];
  for (let i = 0; i <= steps; i += 1) {
    const a = (i / steps) * (2 * Math.PI - closeGap);
    const jx = ((i * 17) % 5 - 2) * 0.35 * jitter;
    const jy = ((i * 23) % 5 - 2) * 0.35 * jitter;
    pts.push([cx + rx * Math.cos(a) + jx, cy + ry * Math.sin(a) + jy]);
  }
  return pts;
}

function testCatalogBuilders(mod) {
  const { EXTENDED_SHAPES_CATALOG, buildExtendedShapeSkeletons, buildExtendedLibraryItems } = mod;
  assert.equal(EXTENDED_SHAPES_CATALOG.length, 13);
  const seenKeys = new Set();

  for (const spec of EXTENDED_SHAPES_CATALOG) {
    assert.ok(spec.key && !seenKeys.has(spec.key), `duplicate or empty key: ${spec.key}`);
    seenKeys.add(spec.key);
    assert.ok(spec.name && spec.svgIcon.includes('<svg'));

    const skeletons = buildExtendedShapeSkeletons(spec.key, { centerX: 200, centerY: 160 });
    assert.ok(skeletons.length >= 1, `${spec.key} must return >= 1 skeleton`);

    const primary = skeletons[0];
    assert.equal(primary.type, 'line');
    assert.equal(primary.polygon, true);
    assert.equal(primary.roundness, null);
    assert.ok(primary.width >= 50 && primary.height >= 50);
    assert.deepEqual(primary.points[0], [0, 0]);
    assert.deepEqual(primary.points.at(-1), [0, 0]);
    assert.ok(primary.points.length >= 4);

    // Ensure main polygon silhouette has non-zero area and no self-intersections
    const poly = primary.points.slice(0, -1);
    let area2 = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    assert.ok(Math.abs(area2) > 500, `${spec.key} area too small: ${area2}`);

    for (let i = 0; i < poly.length; i += 1) {
      for (let j = i + 2; j < poly.length; j += 1) {
        if (i === 0 && j === poly.length - 1) continue;
        assert.equal(
          segmentsIntersect(poly[i], poly[(i + 1) % poly.length], poly[j], poly[(j + 1) % poly.length]),
          false,
          `${spec.key} edge ${i} self-intersects edge ${j}`,
        );
      }
    }
  }

  const libItems = buildExtendedLibraryItems((els) => els);
  assert.equal(libItems.length, EXTENDED_SHAPES_CATALOG.length);
  for (const item of libItems) {
    assert.match(item.id, /^dumbpad-ext-shape-/);
    assert.equal(item.status, 'unpublished');
    assert.ok(item.elements.length >= 1);
  }
}

function testRecognizeExtendedShapes(mod) {
  const { recognizeExtendedPolygon } = mod;

  // 1. Triangles (upright, inverted, right, sideways)
  const uprightTri = makeHandDrawnPolyline([[100, 260], [190, 100], [280, 260], [102, 258]], { jitter: 2.2 });
  const rUpright = recognizeExtendedPolygon(uprightTri, 1);
  assert.equal(rUpright?.kind, 'triangle');
  assert.equal(rUpright.points.length, 4);
  assert.deepEqual(rUpright.points[0], [0, 0]);
  assert.deepEqual(rUpright.points[3], [0, 0]);

  const downTri = makeHandDrawnPolyline([[100, 100], [260, 100], [180, 240], [103, 104]], { jitter: 2.0 });
  assert.equal(recognizeExtendedPolygon(downTri, 1)?.kind, 'triangle');

  const rightTri = makeHandDrawnPolyline([[100, 100], [100, 240], [240, 240], [102, 104]], { jitter: 1.8 });
  assert.equal(recognizeExtendedPolygon(rightTri, 1)?.kind, 'triangle');

  const sideTri = makeHandDrawnPolyline([[100, 180], [250, 110], [250, 250], [104, 178]], { jitter: 1.8 });
  assert.equal(recognizeExtendedPolygon(sideTri, 1)?.kind, 'triangle');

  // 2. Pentagon & Hexagon
  const regPts = (sides, start = -Math.PI / 2, rx = 85, ry = 85) => {
    const list = [];
    for (let i = 0; i < sides; i += 1) {
      const a = start + (i * 2 * Math.PI) / sides;
      list.push([200 + rx * Math.cos(a), 200 + ry * Math.sin(a)]);
    }
    list.push(list[0]);
    return list;
  };
  const pentagonStroke = makeHandDrawnPolyline(regPts(5), { stepsPerEdge: 8, jitter: 2.0 });
  const rPent = recognizeExtendedPolygon(pentagonStroke, 1);
  assert.equal(rPent?.kind, 'pentagon');
  assert.equal(rPent.points.length, 6);

  const hexFlatStroke = makeHandDrawnPolyline(regPts(6, 0, 90, 80), { stepsPerEdge: 8, jitter: 1.8 });
  const rHexFlat = recognizeExtendedPolygon(hexFlatStroke, 1);
  assert.equal(rHexFlat?.kind, 'hexagon');
  assert.equal(rHexFlat.points.length, 7);

  const hexPointyStroke = makeHandDrawnPolyline(regPts(6, -Math.PI / 2, 82, 92), { stepsPerEdge: 8, jitter: 1.8 });
  const rHexPointy = recognizeExtendedPolygon(hexPointyStroke, 1);
  assert.equal(rHexPointy?.kind, 'hexagon');
  assert.equal(rHexPointy.points.length, 7);

  // 3. 5-point Star (both single-stroke crossing pentagram AND 10-vertex hollow outline)
  const pentagramVerts = [];
  for (let k = 0; k <= 5; k += 1) {
    const idx = (k * 2) % 5;
    const a = -Math.PI / 2 + (idx * 2 * Math.PI) / 5;
    pentagramVerts.push([220 + 95 * Math.cos(a), 220 + 95 * Math.sin(a)]);
  }
  const pentagramStroke = makeHandDrawnPolyline(pentagramVerts, { stepsPerEdge: 8, jitter: 1.5 });
  const rStarA = recognizeExtendedPolygon(pentagramStroke, 1);
  assert.equal(rStarA?.kind, 'star');
  assert.equal(rStarA.points.length, 11);

  const outlineStarVerts = [];
  for (let i = 0; i <= 10; i += 1) {
    const r = i % 2 === 0 ? 95 : 40;
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    outlineStarVerts.push([220 + r * Math.cos(a), 220 + r * Math.sin(a)]);
  }
  const hollowStarStroke = makeHandDrawnPolyline(outlineStarVerts, { stepsPerEdge: 5, jitter: 1.2 });
  const rStarB = recognizeExtendedPolygon(hollowStarStroke, 1);
  assert.equal(rStarB?.kind, 'star');
  assert.equal(rStarB.points.length, 11);

  // 4. Parallelogram & Trapezoid
  const paraLeft = makeHandDrawnPolyline([[140, 120], [300, 120], [260, 230], [100, 230], [141, 122]], { jitter: 1.6 });
  const rPara = recognizeExtendedPolygon(paraLeft, 1);
  assert.equal(rPara?.kind, 'parallelogram');
  assert.equal(rPara.points.length, 5);

  const trapUp = makeHandDrawnPolyline([[140, 120], [260, 120], [305, 230], [95, 230], [141, 122]], { jitter: 1.6 });
  const rTrap = recognizeExtendedPolygon(trapUp, 1);
  assert.equal(rTrap?.kind, 'trapezoid');
  assert.equal(rTrap.points.length, 5);
}

function testNativeShapesMustNotBeStolen(mod) {
  const { recognizeExtendedPolygon } = mod;

  const rect = makeHandDrawnPolyline([[100, 100], [280, 102], [278, 220], [102, 218], [100, 102]], { jitter: 1.8 });
  assert.equal(recognizeExtendedPolygon(rect, 1), null, 'rectangle must stay native');

  const diamond = makeHandDrawnPolyline([[200, 100], [300, 180], [200, 260], [100, 180], [201, 102]], { jitter: 1.8 });
  assert.equal(recognizeExtendedPolygon(diamond, 1), null, 'diamond must stay native');

  const circle = makeEllipseStroke(220, 220, 85, 85, { jitter: 2.0 });
  assert.equal(recognizeExtendedPolygon(circle, 1), null, 'circle must stay native ellipse');

  const wideEllipse = makeEllipseStroke(220, 220, 130, 72, { jitter: 2.2 });
  assert.equal(recognizeExtendedPolygon(wideEllipse, 1), null, 'ellipse must stay native ellipse');

  const line = makeHandDrawnPolyline([[100, 100], [280, 150]], { stepsPerEdge: 14, jitter: 1.0 });
  assert.equal(recognizeExtendedPolygon(line, 1), null, 'open line must return null');

  const tiny = makeHandDrawnPolyline([[10, 10], [20, 10], [15, 20], [10, 10]], { stepsPerEdge: 4, jitter: 0.2 });
  assert.equal(recognizeExtendedPolygon(tiny, 1), null, 'tiny stroke must return null');
}

async function main() {
  const mod = await import('../scripts/excalidraw/extended-shapes.js');
  testCatalogBuilders(mod);
  testRecognizeExtendedShapes(mod);
  testNativeShapesMustNotBeStolen(mod);
  console.log('Excalidraw extended shapes & autoshape recognizer unit tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
