/**
 * DumbPad Stage 0 几何磁吸与边界贴合引擎（纯 JS、零运行时依赖）：
 * 支持封闭图形内画线自动修剪（Trim）与延伸（Extend）至精确边缘交点、正交分割微调，
 * 以及箭头/连线起终点靠近封闭图形四边中点或边缘时的磁吸对齐与 FixedPointBinding 双向绑定。
 */

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function clamp01(n) {
  return Math.max(0, Math.min(1, n));
}

function rotateVec(dx, dy, angleRad) {
  if (!angleRad) return [dx, dy];
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return [dx * c - dy * s, dx * s + dy * c];
}

function pointToSegDistAndProj(p, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) {
    return { dist: Math.hypot(wx, wy), point: [a[0], a[1]] };
  }
  const t = clamp01((wx * vx + wy * vy) / lenSq);
  const px = a[0] + t * vx;
  const py = a[1] + t * vy;
  return { dist: Math.hypot(p[0] - px, p[1] - py), point: [px, py] };
}

function pointInPolygon(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersects = ((yi > pt[1]) !== (yj > pt[1]))
      && (pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi || 1e-12) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function nearestPointOnPolygon(pt, poly) {
  let bestDist = Infinity;
  let bestPt = poly[0];
  for (let i = 0; i < poly.length; i += 1) {
    const res = pointToSegDistAndProj(pt, poly[i], poly[(i + 1) % poly.length]);
    if (res.dist < bestDist) {
      bestDist = res.dist;
      bestPt = res.point;
    }
  }
  return { dist: bestDist, point: bestPt };
}

function intersectLineWithPolygon(origin, unitDir, poly) {
  const dx = unitDir[0];
  const dy = unitDir[1];
  const hits = [];
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const sx = b[0] - a[0];
    const sy = b[1] - a[1];
    const denom = dx * sy - dy * sx;
    if (Math.abs(denom) <= 1e-9) continue;
    const rx = a[0] - origin[0];
    const ry = a[1] - origin[1];
    const t = (rx * sy - ry * sx) / denom;
    const u = (rx * dy - ry * dx) / denom;
    if (u >= -1e-6 && u <= 1 + 1e-6) {
      hits.push({ t, point: [origin[0] + t * dx, origin[1] + t * dy] });
    }
  }
  hits.sort((p, q) => p.t - q.t);
  const deduped = [];
  for (const h of hits) {
    if (!deduped.length || Math.abs(h.t - deduped[deduped.length - 1].t) > 1e-3) {
      deduped.push(h);
    }
  }
  return deduped;
}

function nearestPointOnEllipse(pt, rx, ry) {
  const x = pt[0];
  const y = pt[1];
  let bestAngle = Math.atan2(y / Math.max(1e-6, ry), x / Math.max(1e-6, rx));
  let bestDist = Infinity;
  const samples = 48;
  for (let i = 0; i < samples; i += 1) {
    const a = (i * 2 * Math.PI) / samples;
    const ex = rx * Math.cos(a);
    const ey = ry * Math.sin(a);
    const d = Math.hypot(ex - x, ey - y);
    if (d < bestDist) {
      bestDist = d;
      bestAngle = a;
    }
  }
  let theta = bestAngle;
  for (let iter = 0; iter < 6; iter += 1) {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const ex = rx * c;
    const ey = ry * s;
    const f = -rx * s * (ex - x) + ry * c * (ey - y);
    const df = -rx * c * (ex - x) + rx * rx * s * s - ry * s * (ey - y) + ry * ry * c * c;
    if (Math.abs(df) <= 1e-9) break;
    theta -= f / df;
  }
  const px = rx * Math.cos(theta);
  const py = ry * Math.sin(theta);
  return { dist: Math.hypot(px - x, py - y), point: [px, py] };
}

function getLinearWorldPoints(el) {
  if (!Array.isArray(el?.points) || !el.points.length) return [];
  const rawPts = el.points.map(([px, py]) => [el.x + px, el.y + py]);
  const angle = el.angle || 0;
  if (!angle) return rawPts;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of rawPts) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return rawPts.map(([px, py]) => {
    const [rx, ry] = rotateVec(px - cx, py - cy, angle);
    return [cx + rx, cy + ry];
  });
}

function isClosedPolygonLine(el) {
  return Boolean(el && el.type === 'line' && el.polygon && Array.isArray(el.points) && el.points.length >= 4);
}

export function getClosedShapeBoundary(el) {
  if (!el || el.isDeleted) return null;
  const angle = el.angle || 0;

  if (el.type === 'rectangle' || el.type === 'diamond' || el.type === 'ellipse') {
    const w = Math.abs(Number(el.width) || 0);
    const h = Math.abs(Number(el.height) || 0);
    if (w < 8 || h < 8) return null;
    const cx = el.x + (el.width || 0) / 2;
    const cy = el.y + (el.height || 0) / 2;
    const rx = w / 2;
    const ry = h / 2;

    const toLocal = (pt) => rotateVec(pt[0] - cx, pt[1] - cy, -angle);
    const toWorld = (lpt) => {
      const [wx, wy] = rotateVec(lpt[0], lpt[1], angle);
      return [cx + wx, cy + wy];
    };

    const localPoly = el.type === 'rectangle'
      ? [[-rx, -ry], [rx, -ry], [rx, ry], [-rx, ry]]
      : el.type === 'diamond'
        ? [[0, -ry], [rx, 0], [0, ry], [-rx, 0]]
        : null;

    const worldVerts = localPoly ? localPoly.map(toWorld) : [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    if (localPoly) {
      for (const [wx, wy] of worldVerts) {
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wx > maxX) maxX = wx;
        if (wy > maxY) maxY = wy;
      }
    } else {
      const radius = Math.max(rx, ry);
      minX = cx - radius;
      minY = cy - radius;
      maxX = cx + radius;
      maxY = cy + radius;
    }

    const area = el.type === 'rectangle'
      ? w * h
      : el.type === 'diamond'
        ? (w * h) / 2
        : Math.PI * rx * ry;

    return {
      id: el.id,
      type: el.type,
      element: el,
      width: w,
      height: h,
      cx,
      cy,
      angle,
      area,
      bbox: { minX, minY, maxX, maxY },
      containsPoint(pt, pad = 0) {
        const [lx, ly] = toLocal(pt);
        if (el.type === 'ellipse') {
          const erx = Math.max(1e-3, rx + pad);
          const ery = Math.max(1e-3, ry + pad);
          return (lx * lx) / (erx * erx) + (ly * ly) / (ery * ery) <= 1;
        }
        if (el.type === 'rectangle') {
          return Math.abs(lx) <= rx + pad && Math.abs(ly) <= ry + pad;
        }
        const drx = Math.max(1e-3, rx + pad);
        const dry = Math.max(1e-3, ry + pad);
        return Math.abs(lx) / drx + Math.abs(ly) / dry <= 1;
      },
      intersectInfiniteLine(originWorld, unitDirWorld) {
        const o = toLocal(originWorld);
        const d = rotateVec(unitDirWorld[0], unitDirWorld[1], -angle);
        if (el.type === 'ellipse') {
          const invRx2 = 1 / Math.max(1e-6, rx * rx);
          const invRy2 = 1 / Math.max(1e-6, ry * ry);
          const a = d[0] * d[0] * invRx2 + d[1] * d[1] * invRy2;
          const b = 2 * (o[0] * d[0] * invRx2 + o[1] * d[1] * invRy2);
          const c = o[0] * o[0] * invRx2 + o[1] * o[1] * invRy2 - 1;
          const disc = b * b - 4 * a * c;
          if (disc < 0 || a <= 1e-12) return [];
          const sq = Math.sqrt(disc);
          const t1 = (-b - sq) / (2 * a);
          const t2 = (-b + sq) / (2 * a);
          const out = [
            { t: t1, x: originWorld[0] + t1 * unitDirWorld[0], y: originWorld[1] + t1 * unitDirWorld[1] },
          ];
          if (Math.abs(t2 - t1) > 1e-3) {
            out.push({ t: t2, x: originWorld[0] + t2 * unitDirWorld[0], y: originWorld[1] + t2 * unitDirWorld[1] });
          }
          return out.sort((p, q) => p.t - q.t);
        }
        return intersectLineWithPolygon(o, d, localPoly).map((h) => {
          const [wx, wy] = toWorld(h.point);
          return { t: h.t, x: wx, y: wy };
        });
      },
      nearestBoundaryPoint(pt) {
        const lpt = toLocal(pt);
        const res = el.type === 'ellipse'
          ? nearestPointOnEllipse(lpt, rx, ry)
          : nearestPointOnPolygon(lpt, localPoly);
        const [wx, wy] = toWorld(res.point);
        return {
          x: wx,
          y: wy,
          dist: res.dist,
          fixedPoint: [
            round4(clamp01((res.point[0] + rx) / w)),
            round4(clamp01((res.point[1] + ry) / h)),
          ],
        };
      },
      getMagneticAnchors() {
        const cardinals = [
          { local: [0, -ry], fixedPoint: [0.5, 0], edgeLen: w },
          { local: [rx, 0], fixedPoint: [1, 0.5], edgeLen: h },
          { local: [0, ry], fixedPoint: [0.5, 1], edgeLen: w },
          { local: [-rx, 0], fixedPoint: [0, 0.5], edgeLen: h },
        ].map((item) => {
          const [wx, wy] = toWorld(item.local);
          return { x: wx, y: wy, fixedPoint: item.fixedPoint, edgeLen: item.edgeLen, isCardinal: true };
        });
        return cardinals;
      },
    };
  }

  if (isClosedPolygonLine(el)) {
    const worldPts = getLinearWorldPoints(el);
    const verts = (worldPts.length >= 4 && Math.hypot(worldPts[0][0] - worldPts[worldPts.length - 1][0], worldPts[0][1] - worldPts[worldPts.length - 1][1]) < 0.5)
      ? worldPts.slice(0, -1)
      : worldPts.slice();
    if (verts.length < 3) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let signedArea = 0;
    for (let i = 0; i < verts.length; i += 1) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      minX = Math.min(minX, a[0]);
      minY = Math.min(minY, a[1]);
      maxX = Math.max(maxX, a[0]);
      maxY = Math.max(maxY, a[1]);
      signedArea += a[0] * b[1] - b[0] * a[1];
    }
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const cx = minX + w / 2;
    const cy = minY + h / 2;
    const area = Math.abs(signedArea) * 0.5;
    if (w < 8 || h < 8 || area < 16) return null;

    const toFixed = (wx, wy) => [
      round4(clamp01((wx - minX) / w)),
      round4(clamp01((wy - minY) / h)),
    ];

    const polyBoundary = {
      id: el.id,
      type: 'polygon',
      element: el,
      width: w,
      height: h,
      cx,
      cy,
      angle,
      area,
      bbox: { minX, minY, maxX, maxY },
      containsPoint(pt, pad = 0) {
        if (pointInPolygon(pt, verts)) return true;
        if (pad > 0) {
          return nearestPointOnPolygon(pt, verts).dist <= pad;
        }
        return false;
      },
      intersectInfiniteLine(originWorld, unitDirWorld) {
        return intersectLineWithPolygon(originWorld, unitDirWorld, verts).map((hHit) => ({
          t: hHit.t,
          x: hHit.point[0],
          y: hHit.point[1],
        }));
      },
      nearestBoundaryPoint(pt) {
        const res = nearestPointOnPolygon(pt, verts);
        return {
          x: res.point[0],
          y: res.point[1],
          dist: res.dist,
          fixedPoint: toFixed(res.point[0], res.point[1]),
        };
      },
      getMagneticAnchors() {
        const cardinalRayDirs = [
          { dir: [0, -1], edgeLen: w },
          { dir: [1, 0], edgeLen: h },
          { dir: [0, 1], edgeLen: w },
          { dir: [-1, 0], edgeLen: h },
        ];
        const anchors = [];
        for (const item of cardinalRayDirs) {
          const hits = intersectLineWithPolygon([cx, cy], item.dir, verts).filter((hHit) => hHit.t > 0);
          if (hits.length) {
            const best = hits[hits.length - 1].point;
            anchors.push({
              x: best[0],
              y: best[1],
              fixedPoint: toFixed(best[0], best[1]),
              edgeLen: item.edgeLen,
              isCardinal: true,
            });
          }
        }
        return anchors;
      },
    };
    return polyBoundary;
  }

  return null;
}

function isStraightishFreedraw(el) {
  if (!el || el.type !== 'freedraw' || el.isDeleted || !Array.isArray(el.points) || el.points.length < 2) {
    return null;
  }
  const worldPts = getLinearWorldPoints(el);
  const start = worldPts[0];
  const end = worldPts[worldPts.length - 1];
  const chordLen = Math.hypot(end[0] - start[0], end[1] - start[1]);
  if (chordLen < 28) return null;

  let totalPath = 0;
  let maxDev = 0;
  for (let i = 0; i < worldPts.length; i += 1) {
    if (i > 0) {
      totalPath += Math.hypot(worldPts[i][0] - worldPts[i - 1][0], worldPts[i][1] - worldPts[i - 1][1]);
    }
    const { dist } = pointToSegDistAndProj(worldPts[i], start, end);
    if (dist > maxDev) maxDev = dist;
  }
  if (maxDev / chordLen > 0.065 || totalPath > 1.06 * chordLen) {
    return null;
  }
  return { start, end, chordLen };
}

function extractCandidateSegment(el) {
  if (!el || el.isDeleted) return null;
  if (el.type === 'line' && !el.polygon && Array.isArray(el.points) && el.points.length === 2) {
    const pts = getLinearWorldPoints(el);
    const start = pts[0];
    const end = pts[1];
    const chordLen = Math.hypot(end[0] - start[0], end[1] - start[1]);
    if (chordLen < 8) return null;
    return { start, end, chordLen, fromFreedraw: false };
  }
  if (el.type === 'freedraw') {
    const fd = isStraightishFreedraw(el);
    if (!fd) return null;
    return { start: fd.start, end: fd.end, chordLen: fd.chordLen, fromFreedraw: true };
  }
  return null;
}

export function snapLineToClosedShapeBoundary(el, allElements = [], { zoom = 1 } = {}) {
  const seg = extractCandidateSegment(el);
  if (!seg) return null;

  const { start: A, end: B, chordLen: L, fromFreedraw } = seg;
  const ux = (B[0] - A[0]) / L;
  const uy = (B[1] - A[1]) / L;
  const sampleFracs = [0.15, 0.25, 0.35, 0.5, 0.65, 0.75, 0.85];
  const midpoint = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];

  const boundaries = [];
  for (const candidate of allElements) {
    if (!candidate || candidate.id === el.id || candidate.isDeleted) continue;
    const b = getClosedShapeBoundary(candidate);
    if (b) boundaries.push(b);
  }
  if (!boundaries.length) return null;

  let bestMatch = null;
  const safeZoom = zoom || 1;
  for (const shape of boundaries) {
    const minDim = Math.min(shape.width, shape.height);
    const overshootTol = Math.max(8 / safeZoom, Math.min(18 / safeZoom, 0.14 * minDim));
    const undershootTol = Math.max(8 / safeZoom, Math.min(16 / safeZoom, 0.14 * minDim));
    const hits = shape.intersectInfiniteLine(A, [ux, uy]);
    if (hits.length < 2) continue;

    let bestChordForShape = null;
    for (let k = 0; k < hits.length - 1; k += 1) {
      const t0 = hits[k].t;
      const t1 = hits[k + 1].t;
      if (t1 - t0 < 8) continue;
      const tMid = (t0 + t1) / 2;
      const chordMid = [A[0] + tMid * ux, A[1] + tMid * uy];
      if (!shape.containsPoint(chordMid, 0.5)) continue;

      const overlapLen = Math.max(0, Math.min(L, t1) - Math.max(0, t0));
      let insideSamples = 0;
      for (const f of sampleFracs) {
        if (shape.containsPoint([A[0] + f * L * ux, A[1] + f * L * uy], 0)) {
          insideSamples += 1;
        }
      }
      if (overlapLen / L < 0.35 && insideSamples === 0 && !shape.containsPoint(midpoint, 0)) {
        continue;
      }

      const dA = Math.abs(0 - t0);
      const dB = Math.abs(L - t1);
      const tolA = t0 > 0 ? overshootTol : undershootTol;
      const tolB = t1 < L ? overshootTol : undershootTol;
      const snapA = dA <= tolA;
      const snapB = dB <= tolB;
      if (!snapA && !snapB) continue;

      // Require un-snapped endpoint (if any) to either stay inside or be reasonable; don't yank an unrelated line across whole viewport
      if (snapA && !snapB && dB > 1.35 * tolB && !shape.containsPoint(B, 0)) continue;
      if (snapB && !snapA && dA > 1.35 * tolA && !shape.containsPoint(A, 0)) continue;

      const scoreErr = (snapA ? dA : 0) + (snapB ? dB : 0);
      if (!bestChordForShape || overlapLen > bestChordForShape.overlapLen) {
        bestChordForShape = {
          shape,
          hitA: [hits[k].x, hits[k].y],
          hitB: [hits[k + 1].x, hits[k + 1].y],
          snapA,
          snapB,
          dA,
          dB,
          scoreErr,
          overlapLen,
        };
      }
    }

    if (!bestChordForShape) continue;
    if (
      !bestMatch
      || bestChordForShape.shape.area < bestMatch.shape.area - 1
      || (Math.abs(bestChordForShape.shape.area - bestMatch.shape.area) <= 1 && bestChordForShape.scoreErr < bestMatch.scoreErr)
    ) {
      bestMatch = bestChordForShape;
    }
  }

  if (!bestMatch) return null;

  let newA = bestMatch.snapA ? bestMatch.hitA.slice() : A.slice();
  let newB = bestMatch.snapB ? bestMatch.hitB.slice() : B.slice();

  // Orthogonal axis polish for divider lines spanning opposite edges of unrotated rectangles
  if (
    bestMatch.snapA
    && bestMatch.snapB
    && bestMatch.shape.type === 'rectangle'
    && Math.abs(bestMatch.shape.angle) < 1e-4
  ) {
    const dx = newB[0] - newA[0];
    const dy = newB[1] - newA[1];
    const degSlope = Math.atan2(Math.abs(dy), Math.max(1e-6, Math.abs(dx))) * (180 / Math.PI);
    const { minX, minY, maxX, maxY } = bestMatch.shape.bbox;
    if (
      degSlope <= 4.5
      && Math.min(Math.abs(newA[0] - minX), Math.abs(newA[0] - maxX)) < 1
      && Math.min(Math.abs(newB[0] - minX), Math.abs(newB[0] - maxX)) < 1
    ) {
      const yMid = Math.max(minY + 1, Math.min(maxY - 1, (newA[1] + newB[1]) / 2));
      newA[1] = yMid;
      newB[1] = yMid;
    } else if (
      90 - degSlope <= 4.5
      && Math.min(Math.abs(newA[1] - minY), Math.abs(newA[1] - maxY)) < 1
      && Math.min(Math.abs(newB[1] - minY), Math.abs(newB[1] - maxY)) < 1
    ) {
      const xMid = Math.max(minX + 1, Math.min(maxX - 1, (newA[0] + newB[0]) / 2));
      newA[0] = xMid;
      newB[0] = xMid;
    }
  }

  const finalLen = Math.hypot(newB[0] - newA[0], newB[1] - newA[1]);
  if (finalLen < 8) return null;

  if (!fromFreedraw) {
    const moved = Math.hypot(newA[0] - A[0], newA[1] - A[1]) + Math.hypot(newB[0] - B[0], newB[1] - B[1]);
    if (moved < 0.5) return null;
  }

  const nx = round2(newA[0]);
  const ny = round2(newA[1]);
  const rdx = round2(newB[0] - nx);
  const rdy = round2(newB[1] - ny);

  const updated = {
    ...el,
    type: 'line',
    x: nx,
    y: ny,
    width: Math.max(0, round2(Math.abs(rdx))),
    height: Math.max(0, round2(Math.abs(rdy))),
    angle: 0,
    points: [[0, 0], [rdx, rdy]],
    polygon: false,
    roundness: null,
    lastCommittedPoint: null,
    startBinding: el.startBinding ?? null,
    endBinding: el.endBinding ?? null,
    startArrowhead: null,
    endArrowhead: null,
    version: (el.version || 1) + 1,
    versionNonce: ((el.versionNonce || 1) + 1) | 0,
  };
  if (fromFreedraw) {
    delete updated.pressures;
    delete updated.simulatePressure;
  }
  return updated;
}

function appendArrowBindingEntry(boundElements, arrowId) {
  const list = Array.isArray(boundElements) ? [...boundElements] : [];
  if (!list.some((item) => item && item.id === arrowId && item.type === 'arrow')) {
    list.push({ id: arrowId, type: 'arrow' });
  }
  return list;
}

function findBestAnchorTargetForPoint(pt, boundaries, zoom) {
  const safeZoom = zoom || 1;
  const snapRadius = 16 / safeZoom;
  let best = null;

  for (const shape of boundaries) {
    const insideDepthLimit = Math.min(16 / safeZoom, 0.18 * Math.min(shape.width, shape.height));
    const nearest = shape.nearestBoundaryPoint(pt);
    const isInside = shape.containsPoint(pt, 0);
    const allowed = isInside ? nearest.dist <= insideDepthLimit : nearest.dist <= snapRadius;
    if (!allowed) continue;

    // Pull to cardinal edge midpoints only when aimed genuinely close to that midpoint
    let chosen = { x: nearest.x, y: nearest.y, fixedPoint: nearest.fixedPoint, dist: nearest.dist };
    for (const anchor of shape.getMagneticAnchors()) {
      const aDist = Math.hypot(pt[0] - anchor.x, pt[1] - anchor.y);
      const cardinalTol = Math.min(16 / safeZoom, 0.14 * anchor.edgeLen);
      if (aDist <= cardinalTol && (!chosen.isCardinal || aDist < chosen.dist)) {
        chosen = {
          x: anchor.x,
          y: anchor.y,
          fixedPoint: anchor.fixedPoint,
          dist: aDist,
          isCardinal: true,
        };
      }
    }

    if (
      !best
      || chosen.dist < best.dist - 1
      || (Math.abs(chosen.dist - best.dist) <= 1 && shape.area < best.shape.area)
    ) {
      best = {
        shape,
        x: chosen.x,
        y: chosen.y,
        fixedPoint: chosen.fixedPoint,
        dist: chosen.dist,
      };
    }
  }
  return best;
}

export function snapArrowToShapeAnchors(arrowEl, allElements = [], { zoom = 1 } = {}) {
  if (!arrowEl || arrowEl.isDeleted || arrowEl.type !== 'arrow' || !Array.isArray(arrowEl.points) || arrowEl.points.length < 2) {
    return null;
  }

  const worldPts = getLinearWorldPoints(arrowEl);
  if (worldPts.length < 2) return null;

  const boundaries = [];
  for (const candidate of allElements) {
    if (!candidate || candidate.id === arrowEl.id || candidate.isDeleted) continue;
    const b = getClosedShapeBoundary(candidate);
    if (b) boundaries.push(b);
  }
  if (!boundaries.length) return null;

  const startIdx = 0;
  const endIdx = worldPts.length - 1;
  const startMatch = findBestAnchorTargetForPoint(worldPts[startIdx], boundaries, zoom);
  let endMatch = findBestAnchorTargetForPoint(worldPts[endIdx], boundaries, zoom);

  if (startMatch && endMatch && startMatch.shape.id === endMatch.shape.id) {
    if (Math.hypot(startMatch.x - endMatch.x, startMatch.y - endMatch.y) < 24) {
      if (startMatch.dist <= endMatch.dist) {
        endMatch = null;
      }
    }
  }

  if (!startMatch && !endMatch) return null;

  const nextWorldPts = worldPts.map((pt) => [pt[0], pt[1]]);
  if (startMatch) nextWorldPts[startIdx] = [startMatch.x, startMatch.y];
  if (endMatch) nextWorldPts[endIdx] = [endMatch.x, endMatch.y];

  if (nextWorldPts.length === 2 && Math.hypot(nextWorldPts[1][0] - nextWorldPts[0][0], nextWorldPts[1][1] - nextWorldPts[0][1]) < 8) {
    return null;
  }

  const startAlreadyAligned = !startMatch || (
    arrowEl.startBinding?.elementId === startMatch.shape.id
    && Math.hypot(worldPts[startIdx][0] - startMatch.x, worldPts[startIdx][1] - startMatch.y) <= 1.5
    && arrowEl.startBinding?.mode === 'orbit'
  );
  const endAlreadyAligned = !endMatch || (
    arrowEl.endBinding?.elementId === endMatch.shape.id
    && Math.hypot(worldPts[endIdx][0] - endMatch.x, worldPts[endIdx][1] - endMatch.y) <= 1.5
    && arrowEl.endBinding?.mode === 'orbit'
  );
  if (startAlreadyAligned && endAlreadyAligned) {
    const startShapeBound = !startMatch || (startMatch.shape.element.boundElements || []).some((b) => b?.id === arrowEl.id);
    const endShapeBound = !endMatch || (endMatch.shape.element.boundElements || []).some((b) => b?.id === arrowEl.id);
    if (startShapeBound && endShapeBound) return null;
  }

  const originX = round2(nextWorldPts[0][0]);
  const originY = round2(nextWorldPts[0][1]);
  let minRelX = 0;
  let minRelY = 0;
  let maxRelX = 0;
  let maxRelY = 0;
  const relPts = nextWorldPts.map(([wx, wy], idx) => {
    if (idx === 0) return [0, 0];
    const rx = round2(wx - originX);
    const ry = round2(wy - originY);
    minRelX = Math.min(minRelX, rx);
    minRelY = Math.min(minRelY, ry);
    maxRelX = Math.max(maxRelX, rx);
    maxRelY = Math.max(maxRelY, ry);
    return [rx, ry];
  });

  const nextArrow = {
    ...arrowEl,
    x: originX,
    y: originY,
    angle: 0,
    width: Math.max(0, round2(maxRelX - minRelX)),
    height: Math.max(0, round2(maxRelY - minRelY)),
    points: relPts,
    startBinding: startMatch
      ? { elementId: startMatch.shape.id, fixedPoint: startMatch.fixedPoint, mode: 'orbit' }
      : (arrowEl.startBinding ?? null),
    endBinding: endMatch
      ? { elementId: endMatch.shape.id, fixedPoint: endMatch.fixedPoint, mode: 'orbit' }
      : (arrowEl.endBinding ?? null),
    version: (arrowEl.version || 1) + 1,
    versionNonce: ((arrowEl.versionNonce || 1) + 1) | 0,
  };

  const shapeBindingsToAdd = new Set();
  if (startMatch) shapeBindingsToAdd.add(startMatch.shape.id);
  if (endMatch) shapeBindingsToAdd.add(endMatch.shape.id);

  return {
    arrow: nextArrow,
    boundShapeIds: shapeBindingsToAdd,
  };
}

export function applySmartGeometrySnap(committedEl, allElements = [], { enabled = true, zoom = 1 } = {}) {
  if (!enabled || !committedEl || committedEl.isDeleted || !Array.isArray(allElements)) {
    return { changed: false, elements: allElements };
  }

  if ((committedEl.type === 'line' && !committedEl.polygon) || committedEl.type === 'freedraw') {
    const snappedLine = snapLineToClosedShapeBoundary(committedEl, allElements, { zoom });
    if (!snappedLine) {
      return { changed: false, elements: allElements };
    }
    const nextElements = allElements.map((item) => (item && item.id === committedEl.id ? snappedLine : item));
    return {
      changed: true,
      kind: 'boundary-trim-extend',
      elements: nextElements,
    };
  }

  if (committedEl.type === 'arrow') {
    const snapped = snapArrowToShapeAnchors(committedEl, allElements, { zoom });
    if (!snapped) {
      return { changed: false, elements: allElements };
    }
    const nextElements = allElements.map((item) => {
      if (!item) return item;
      if (item.id === committedEl.id) return snapped.arrow;
      if (snapped.boundShapeIds.has(item.id)) {
        const nextBound = appendArrowBindingEntry(item.boundElements, committedEl.id);
        return {
          ...item,
          boundElements: nextBound,
          version: (item.version || 1) + 1,
          versionNonce: ((item.versionNonce || 1) + 1) | 0,
        };
      }
      return item;
    });
    return {
      changed: true,
      kind: 'arrow-anchor-snap',
      elements: nextElements,
    };
  }

  return { changed: false, elements: allElements };
}
