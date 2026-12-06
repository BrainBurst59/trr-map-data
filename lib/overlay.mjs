// Cutting polygons against each other, in plain JavaScript, for the city limits job (census-places.mjs;
// the Sleuthr map documentation, city limits). No library: the same steps a map program takes for an
// "overlay", kept as small as the job needs.
//
//   1. Every point goes onto one integer grid (about a metre a step), so every test below is exact: whether a
//      point is left of a line, whether two lines cross, whether a point is inside a shape.
//   2. "Noding": every edge of every shape is cut wherever it meets another edge, until no two edges cross or
//      overlap except at their ends. A crossing between grid points is moved to the nearest grid point (the
//      same point whichever edge it is worked out from), and the cutting is repeated until nothing new appears.
//      Two shapes that share a border then share exactly the same edges.
//   3. For any edge, which shapes lie on its left and on its right: a shape that owns the edge says so by the
//      edge's direction (every ring runs with its inside on the left, as GeoJSON's do); any other shape is asked
//      whether the middle of the edge is inside it (a winding count, exact on the grid).
//   4. A region (a city inside a county, or a county minus its cities) is then the edges with the region on one
//      side and not on the other, joined into rings, with the region on the left.
//
// The input rings are GeoJSON's (outer rings counter-clockwise, holes clockwise), as lib/shapefile.mjs gives.

/** Point keys: x and y are below 2^25 on every grid made here, so the key is an exact number. */
const SHIFT = 33554432; // 2^25
const pk = (x, y) => x * SHIFT + y;

/**
 * The grid for an area (a bounding box in degrees). A step is 1/S of a degree, with S at most 100,000 (about 1.1 m)
 * and small enough that the area is under 25,000,000 steps across, which keeps every product below exact in a double.
 */
export function gridFor([x0, y0, x1, y1]) {
  const ext = Math.max(x1 - x0, y1 - y0, 1e-9);
  const S = Math.min(1e5, Math.floor(2.5e7 / ext));
  return {
    S,
    x0,
    y0,
    toInt: ([x, y]) => [Math.round((x - x0) * S), Math.round((y - y0) * S)],
    toLonLat: ([x, y]) => [x0 + x / S, y0 + y / S],
  };
}

/** Twice the signed area of an open ring of grid points (positive: counter-clockwise). */
export function ringArea2(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a;
}

/** The open rings of a GeoJSON Polygon or MultiPolygon on the grid: repeated points dropped, flat rings dropped. */
export function ringsOf(geometry, grid) {
  const out = [];
  if (!geometry) return out;
  const polys = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  for (const p of polys)
    for (const r of p) {
      const pts = [];
      for (const c of r) {
        const q = grid.toInt(c);
        const last = pts[pts.length - 1];
        if (!last || last[0] !== q[0] || last[1] !== q[1]) pts.push(q);
      }
      while (
        pts.length > 1 &&
        pts[0][0] === pts[pts.length - 1][0] &&
        pts[0][1] === pts[pts.length - 1][1]
      )
        pts.pop();
      if (pts.length >= 3 && ringArea2(pts) !== 0) out.push(pts);
    }
  return out;
}

const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

/** n / d rounded to the nearest whole number (a half goes up), exactly, for BigInts. */
function roundDiv(n, d) {
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const a = 2n * n + d;
  const b = 2n * d;
  let q = a / b;
  if (a % b !== 0n && a < 0n) q -= 1n;
  return Number(q);
}

/** The grid point nearest to where two crossing edges meet: the same whichever edge it is worked out from. */
function crossPoint(s, t) {
  const rx = s.bx - s.ax;
  const ry = s.by - s.ay;
  const qx = t.bx - t.ax;
  const qy = t.by - t.ay;
  const den = BigInt(rx * qy - ry * qx);
  const num = BigInt((t.ax - s.ax) * qy - (t.ay - s.ay) * qx);
  return [s.ax + roundDiv(BigInt(rx) * num, den), s.ay + roundDiv(BigInt(ry) * num, den)];
}

/** True when (px, py), known to be on the line through the segment, lies strictly between its ends. */
const strictlyWithin = (s, px, py) =>
  !(px === s.ax && py === s.ay) &&
  !(px === s.bx && py === s.by) &&
  Math.min(s.ax, s.bx) <= px &&
  px <= Math.max(s.ax, s.bx) &&
  Math.min(s.ay, s.by) <= py &&
  py <= Math.max(s.ay, s.by);

/** The points at which two segments must be cut so that they meet only at their ends. */
function meet(s, t, add) {
  if (
    Math.max(s.ax, s.bx) < Math.min(t.ax, t.bx) ||
    Math.max(t.ax, t.bx) < Math.min(s.ax, s.bx) ||
    Math.max(s.ay, s.by) < Math.min(t.ay, t.by) ||
    Math.max(t.ay, t.by) < Math.min(s.ay, s.by)
  )
    return;
  const d1 = orient(t.ax, t.ay, t.bx, t.by, s.ax, s.ay);
  const d2 = orient(t.ax, t.ay, t.bx, t.by, s.bx, s.by);
  const d3 = orient(s.ax, s.ay, s.bx, s.by, t.ax, t.ay);
  const d4 = orient(s.ax, s.ay, s.bx, s.by, t.bx, t.by);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const p = crossPoint(s, t);
    add(s, p);
    add(t, p);
    return;
  }
  if (d1 === 0 && strictlyWithin(t, s.ax, s.ay)) add(t, [s.ax, s.ay]);
  if (d2 === 0 && strictlyWithin(t, s.bx, s.by)) add(t, [s.bx, s.by]);
  if (d3 === 0 && strictlyWithin(s, t.ax, t.ay)) add(s, [t.ax, t.ay]);
  if (d4 === 0 && strictlyWithin(s, t.bx, t.by)) add(s, [t.bx, t.by]);
}

/** A segment record, with its ends in key order and the shapes that own it as [shape, +1 | -1] pairs. */
function segment(ax, ay, bx, by, owners) {
  if (pk(ax, ay) > pk(bx, by)) {
    return { ax: bx, ay: by, bx: ax, by: ay, own: owners.map(([p, d]) => [p, -d]) };
  }
  return { ax, ay, bx, by, own: owners };
}

/** Adds a segment to a list, merging it with an equal one already there. */
function keepSegment(map, list, s) {
  if (s.ax === s.bx && s.ay === s.by) return null;
  const k = `${pk(s.ax, s.ay)},${pk(s.bx, s.by)}`;
  const had = map.get(k);
  if (had) {
    had.own.push(...s.own);
    return null;
  }
  map.set(k, s);
  list.push(s);
  return s;
}

/** Every pair of segments whose boxes may meet, through a grid of cells; each pair once. */
function eachPair(segs, isDirty, fn) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const s of segs) {
    x0 = Math.min(x0, s.ax, s.bx);
    y0 = Math.min(y0, s.ay, s.by);
    x1 = Math.max(x1, s.ax, s.bx);
    y1 = Math.max(y1, s.ay, s.by);
  }
  // Short segments decide the cell: about the mean length, so a cell holds a few of them.
  let total = 0;
  for (const s of segs) total += Math.abs(s.bx - s.ax) + Math.abs(s.by - s.ay);
  const cell = Math.max(1, Math.ceil((total / Math.max(1, segs.length)) * 2));
  const cols = Math.floor((x1 - x0) / cell) + 1;
  const cells = new Map();
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const cx0 = Math.floor((Math.min(s.ax, s.bx) - x0) / cell);
    const cx1 = Math.floor((Math.max(s.ax, s.bx) - x0) / cell);
    const cy0 = Math.floor((Math.min(s.ay, s.by) - y0) / cell);
    const cy1 = Math.floor((Math.max(s.ay, s.by) - y0) / cell);
    for (let cy = cy0; cy <= cy1; cy++)
      for (let cx = cx0; cx <= cx1; cx++) {
        const k = cy * cols + cx;
        let l = cells.get(k);
        if (!l) cells.set(k, (l = []));
        l.push(i);
      }
  }
  for (const [k, l] of cells) {
    if (l.length < 2) continue;
    const cx = k % cols;
    const cy = Math.floor(k / cols);
    for (let a = 0; a < l.length; a++) {
      const s = segs[l[a]];
      for (let b = a + 1; b < l.length; b++) {
        const t = segs[l[b]];
        if (!isDirty(l[a]) && !isDirty(l[b])) continue;
        // The pair is looked at only in the cell holding the low corner of where their boxes overlap.
        const ox = Math.max(Math.min(s.ax, s.bx), Math.min(t.ax, t.bx));
        const oy = Math.max(Math.min(s.ay, s.by), Math.min(t.ay, t.by));
        if (Math.floor((ox - x0) / cell) !== cx || Math.floor((oy - y0) / cell) !== cy) continue;
        fn(s, t);
      }
    }
  }
}

/**
 * Nodes a set of shapes: `shapes` is a list of lists of open grid rings (each shape's rings). Returns
 * { edges, shapeEdges, rounds, left } where every edge is { ax, ay, bx, by, w: Map(shape -> net direction) }
 * (the net number of times the shape runs along the edge from a to b, less the times it runs back), and no two
 * edges cross or overlap except at their ends. `left` is the number of crossings still there when the rounds ran
 * out (0 in every file tried; anything else is reported by the job).
 */
export function node(shapes, { maxRounds = 12 } = {}) {
  let map = new Map();
  let segs = [];
  shapes.forEach((rings, id) => {
    for (const r of rings)
      for (let i = 0; i < r.length; i++) {
        const a = r[i];
        const b = r[(i + 1) % r.length];
        const s = keepSegment(map, segs, segment(a[0], a[1], b[0], b[1], [[id, 1]]));
        if (s) s.dirty = true;
      }
  });
  let rounds = 0;
  let left = 0;
  for (;;) {
    const cuts = new Map();
    const add = (s, p) => {
      let l = cuts.get(s);
      if (!l) cuts.set(s, (l = []));
      l.push(p);
    };
    eachPair(
      segs,
      (i) => segs[i].dirty,
      (s, t) => meet(s, t, add),
    );
    for (const s of segs) s.dirty = false;
    if (cuts.size === 0) break;
    if (rounds === maxRounds) {
      // Still cutting after every round allowed: counted, for the job's report, and left as it is.
      left = cuts.size;
      break;
    }
    rounds++;
    const nextMap = new Map();
    const next = [];
    for (const s of segs) {
      const pts = cuts.get(s);
      if (!pts) {
        keepSegment(nextMap, next, s);
        continue;
      }
      const dx = s.bx - s.ax;
      const dy = s.by - s.ay;
      const seen = new Set();
      const list = [];
      for (const p of pts) {
        const k = pk(p[0], p[1]);
        if (seen.has(k) || (p[0] === s.ax && p[1] === s.ay) || (p[0] === s.bx && p[1] === s.by))
          continue;
        seen.add(k);
        list.push({ p, t: (p[0] - s.ax) * dx + (p[1] - s.ay) * dy });
      }
      list.sort((a, b) => a.t - b.t || pk(a.p[0], a.p[1]) - pk(b.p[0], b.p[1]));
      let px = s.ax;
      let py = s.ay;
      for (const { p } of [...list, { p: [s.bx, s.by] }]) {
        const part = keepSegment(
          nextMap,
          next,
          segment(
            px,
            py,
            p[0],
            p[1],
            s.own.map(([o, d]) => [o, d]),
          ),
        );
        if (part) part.dirty = true;
        px = p[0];
        py = p[1];
      }
    }
    map = nextMap;
    segs = next;
  }
  // The net direction of each shape along each edge.
  const edges = [];
  const shapeEdges = shapes.map(() => []);
  for (const s of segs) {
    const w = new Map();
    for (const [o, d] of s.own) w.set(o, (w.get(o) ?? 0) + d);
    for (const [o, v] of [...w]) if (v === 0) w.delete(o);
    const e = { ax: s.ax, ay: s.ay, bx: s.bx, by: s.by, w };
    const i = edges.length;
    edges.push(e);
    for (const o of w.keys()) shapeEdges[o].push(i);
  }
  return { edges, shapeEdges, rounds, left };
}

// ─── inside or outside ───────────────────────────────────────────────────────

/** A shape's edges in horizontal bands, to count windings quickly. */
export function shapeIndex(edges, list, shape) {
  let y0 = Infinity;
  let y1 = -Infinity;
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const i of list) {
    const e = edges[i];
    y0 = Math.min(y0, e.ay, e.by);
    y1 = Math.max(y1, e.ay, e.by);
    x0 = Math.min(x0, e.ax, e.bx);
    x1 = Math.max(x1, e.ax, e.bx);
  }
  const nb = Math.max(1, Math.min(4096, Math.ceil(Math.sqrt(list.length))));
  const h = Math.max(1, (y1 - y0 + 1) / nb);
  const bands = Array.from({ length: nb }, () => []);
  for (const i of list) {
    const e = edges[i];
    const b0 = Math.floor((Math.min(e.ay, e.by) - y0) / h);
    const b1 = Math.min(nb - 1, Math.floor((Math.max(e.ay, e.by) - y0) / h));
    for (let b = b0; b <= b1; b++) bands[b].push(i);
  }
  return {
    shape,
    box: [x0, y0, x1, y1],
    /** True when the point (in doubled grid units, so an edge's middle is whole) is inside the shape. */
    contains2(X, Y) {
      if (X < 2 * x0 || X > 2 * x1 || Y < 2 * y0 || Y > 2 * y1) return false;
      const b = Math.min(nb - 1, Math.floor((Y / 2 - y0) / h));
      if (b < 0) return false;
      let wn = 0;
      for (const i of bands[b]) {
        const e = edges[i];
        const ay = 2 * e.ay;
        const by = 2 * e.by;
        const w = e.w.get(shape);
        if (ay <= Y) {
          if (by > Y && orient(2 * e.ax, ay, 2 * e.bx, by, X, Y) > 0) wn += w;
        } else if (by <= Y && orient(2 * e.ax, ay, 2 * e.bx, by, X, Y) < 0) wn -= w;
      }
      return wn !== 0;
    },
  };
}

/** [inside on the left, inside on the right] of an edge, for one shape. */
export function sides(edge, index) {
  const w = edge.w.get(index.shape);
  if (w) return [w > 0, w < 0];
  const m = index.contains2(edge.ax + edge.bx, edge.ay + edge.by);
  return [m, m];
}

// ─── regions into rings ──────────────────────────────────────────────────────

/**
 * The rings of a region: `candidates` are the edges that may bound it, `inside(edge)` gives
 * [region on the left, region on the right]. Rings run with the region on their left; at a point where two rings
 * touch, each takes the sharpest left turn, so the rings are simple.
 */
export function regionRings(edges, candidates, inside) {
  const out = new Map(); // point key -> list of directed edges leaving it
  const dirs = [];
  for (const i of candidates) {
    const e = edges[i];
    const [l, r] = inside(e);
    if (l === r) continue;
    const d = l ? [e.ax, e.ay, e.bx, e.by] : [e.bx, e.by, e.ax, e.ay];
    const k = pk(d[0], d[1]);
    let list = out.get(k);
    if (!list) out.set(k, (list = []));
    const rec = { d, used: false };
    list.push(rec);
    dirs.push(rec);
  }
  const rings = [];
  for (const start of dirs) {
    if (start.used) continue;
    const ring = [];
    let cur = start;
    for (let guard = 0; guard <= dirs.length; guard++) {
      cur.used = true;
      ring.push([cur.d[0], cur.d[1]]);
      const [ax, ay, bx, by] = cur.d;
      if (bx === start.d[0] && by === start.d[1]) break;
      const options = (out.get(pk(bx, by)) ?? []).filter((o) => !o.used);
      if (options.length === 0) break;
      if (options.length === 1) {
        cur = options[0];
        continue;
      }
      // The sharpest left turn: the smallest clockwise angle from the way back.
      const back = Math.atan2(ay - by, ax - bx);
      let best = null;
      let bestAngle = Infinity;
      for (const o of options) {
        let a = back - Math.atan2(o.d[3] - o.d[1], o.d[2] - o.d[0]);
        while (a <= 0) a += 2 * Math.PI;
        while (a > 2 * Math.PI) a -= 2 * Math.PI;
        if (a < bestAngle) {
          bestAngle = a;
          best = o;
        }
      }
      cur = best;
    }
    if (ring.length >= 3 && ringArea2(ring) !== 0) rings.push(ring);
  }
  return rings;
}

/** Even-odd test of a point in doubled grid units against one open ring. */
function inRing2(X, Y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = 2 * ring[i][0];
    const yi = 2 * ring[i][1];
    const xj = 2 * ring[j][0];
    const yj = 2 * ring[j][1];
    if (yi > Y !== yj > Y && (X - xi) * (yj - yi) < (xj - xi) * (Y - yi) === yj > yi)
      inside = !inside;
  }
  return inside;
}

/**
 * Rings into polygons: counter-clockwise rings are outer rings, clockwise ones holes, each hole in the smallest outer
 * ring round it. Returns [{ outer, holes, area2 }] with area2 the polygon's doubled area in grid steps.
 */
export function polygonsOf(rings) {
  const outers = [];
  const holes = [];
  for (const r of rings) {
    const a = ringArea2(r);
    (a > 0 ? outers : holes).push({ ring: r, a });
  }
  const polys = outers.map((o) => ({ outer: o.ring, holes: [], area2: o.a }));
  for (const h of holes) {
    const [p, q] = [h.ring[0], h.ring[1]];
    const X = p[0] + q[0];
    const Y = p[1] + q[1];
    let host = null;
    for (const poly of polys)
      if ((!host || poly.area2 < host.area2) && inRing2(X, Y, poly.outer)) host = poly;
    if (host) {
      host.holes.push(h.ring);
      host.area2 += h.a;
    }
  }
  return polys;
}
