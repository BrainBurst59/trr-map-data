// A small TopoJSON writer for the map's outlines: it takes polygons, snaps their points to a grid, and
// writes each border once however many places share it. Written here so the outline build needs no
// library; the app reads the result with topojson-client, as it always has.
//
// The steps are the usual ones:
//   1. snap every point to an integer grid (the "quantization") and drop repeated points;
//   2. find the junctions: a point where the rings that pass through it do not all go the same way;
//   3. cut every ring at its junctions into arcs;
//   4. keep each arc once, whichever way round a ring walks it (a ring can use an arc backwards).

const key = (x, y) => x * 131072 + y;

/**
 * A topology from named lists of features. `objects` is { name: [{ id, properties, geometry }] }, each
 * geometry a GeoJSON Polygon or MultiPolygon (or null). `q` is the number of grid steps along each axis.
 * Returns { type: "Topology", bbox, transform, objects, arcs } with objects as GeometryCollections.
 */
export function buildTopology(objects, { q = 100000, simplify = 0 } = {}) {
  // The box of everything.
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const eachPoint = (fn) => {
    for (const list of Object.values(objects))
      for (const f of list) {
        const g = f.geometry;
        if (!g) continue;
        const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
        for (const p of polys) for (const r of p) for (const pt of r) fn(pt);
      }
  };
  eachPoint(([x, y]) => {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  });
  const kx = (q - 1) / (x1 - x0 || 1);
  const ky = (q - 1) / (y1 - y0 || 1);
  const snap = ([x, y]) => [Math.round((x - x0) * kx), Math.round((y - y0) * ky)];

  // 1. Snap and clean every ring. A ring that no longer has four points is gone.
  const rings = []; // { pts: [[x, y]...] closed }
  const shaped = {}; // name -> [{ id, properties, type, rings: [[ringIndex...]...] }]
  for (const [name, list] of Object.entries(objects)) {
    shaped[name] = list.map((f) => {
      const out = { id: f.id, properties: f.properties, type: null, polys: [] };
      const g = f.geometry;
      if (!g) return out;
      const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
      out.type = g.type;
      for (const p of polys) {
        const idxs = [];
        for (const r of p) {
          const pts = [];
          for (const raw of r) {
            const s = snap(raw);
            const last = pts[pts.length - 1];
            if (!last || last[0] !== s[0] || last[1] !== s[1]) pts.push(s);
          }
          if (
            pts.length >= 2 &&
            (pts[0][0] !== pts[pts.length - 1][0] || pts[0][1] !== pts[pts.length - 1][1])
          )
            pts.push(pts[0]);
          if (pts.length < 4) {
            // A hole that collapsed is simply gone; an outer ring that collapsed takes its polygon with it.
            if (idxs.length === 0) break;
            continue;
          }
          rings.push({ pts });
          idxs.push(rings.length - 1);
        }
        if (idxs.length) out.polys.push(idxs);
      }
      return out;
    });
  }

  // 2. Junctions. For each point, the unordered neighbour pairs of every visit to it.
  const visits = new Map(); // key -> { a, b } of the first visit, or true when a visit differs
  for (const { pts } of rings) {
    const n = pts.length - 1;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const prev = pts[(i - 1 + n) % n];
      const next = pts[(i + 1) % n];
      const k = key(p[0], p[1]);
      const ka = key(prev[0], prev[1]);
      const kb = key(next[0], next[1]);
      const lo = Math.min(ka, kb);
      const hi = Math.max(ka, kb);
      const seen = visits.get(k);
      if (seen === undefined) visits.set(k, { lo, hi });
      else if (seen !== true && (seen.lo !== lo || seen.hi !== hi)) visits.set(k, true);
    }
  }
  const junction = (pt) => visits.get(key(pt[0], pt[1])) === true;

  // 3 and 4. Cut each ring into arcs, keep each arc once.
  const arcs = [];
  const index = new Map(); // forward key string -> arc index (or ~index when stored the other way round)
  const seq = (pts) => pts.map((p) => key(p[0], p[1])).join(",");
  const keep = (pts) => {
    const fwd = seq(pts);
    const found = index.get(fwd);
    if (found !== undefined) return found;
    const at = arcs.length;
    arcs.push(pts);
    index.set(fwd, at);
    index.set(seq(pts.slice().reverse()), ~at);
    return at;
  };
  const refsOf = rings.map(({ pts }) => {
    const n = pts.length - 1;
    const cuts = [];
    for (let i = 0; i < n; i++) if (junction(pts[i])) cuts.push(i);
    if (cuts.length === 0) {
      // No junction: the whole ring is one arc, written from its smallest point in the smaller direction
      // so a ring seen twice (a state that is one county) is the same arc both times.
      let m = 0;
      for (let i = 1; i < n; i++) if (key(pts[i][0], pts[i][1]) < key(pts[m][0], pts[m][1])) m = i;
      const rot = (dir) => {
        const out = [];
        for (let j = 0; j < n; j++) out.push(pts[(m + dir * j + n * 2) % n]);
        out.push(out[0]);
        return out;
      };
      const f = rot(1);
      const b = rot(-1);
      return [keep(seq(f) <= seq(b) ? f : b)];
    }
    const refs = [];
    for (let c = 0; c < cuts.length; c++) {
      const from = cuts[c];
      const to = cuts[(c + 1) % cuts.length];
      const part = [];
      for (let i = from; ; i = (i + 1) % n) {
        part.push(pts[i]);
        if (i === to && part.length > 1) break;
      }
      refs.push(keep(part));
    }
    return refs;
  });

  // Fewer points, where a straight line is as good as a run of them: Douglas-Peucker on each arc, which
  // keeps the ends of every arc where they are, so places still meet exactly along their shared borders.
  // `simplify` is the largest sideways distance, in grid steps, a dropped point may be from the line that
  // replaces it.
  if (simplify > 0) for (let i = 0; i < arcs.length; i++) arcs[i] = simplifyArc(arcs[i], simplify);

  // The objects.
  const out = {};
  for (const [name, list] of Object.entries(shaped))
    out[name] = {
      type: "GeometryCollection",
      geometries: list.map((f) => {
        const g = { type: f.type ?? null };
        if (f.id !== undefined && f.id !== null) g.id = f.id;
        if (f.properties) g.properties = f.properties;
        // A ring simplified to fewer than four points is not a ring: it goes, and an outer ring takes its polygon.
        const ringPoints = (i) =>
          refsOf[i].reduce((n, r) => n + arcs[r < 0 ? ~r : r].length - 1, 1);
        for (const poly of f.polys)
          for (let j = poly.length - 1; j >= 0; j--) if (ringPoints(poly[j]) < 4) poly.splice(j, 1);
        f.polys = f.polys.filter((poly) => poly.length > 0);
        if (f.type === "Polygon") g.arcs = f.polys[0]?.map((i) => refsOf[i]) ?? [];
        else if (f.type === "MultiPolygon")
          g.arcs = f.polys.map((poly) => poly.map((i) => refsOf[i]));
        else if (f.type) g.arcs = [];
        if (f.type && f.polys.length === 0) {
          g.type = null;
          delete g.arcs;
        } else if (f.type === "MultiPolygon" && f.polys.length === 1) {
          g.type = "Polygon";
          g.arcs = g.arcs[0];
        }
        return g;
      }),
    };

  // Arcs, delta-encoded on the grid.
  const encoded = arcs.map((pts) => {
    let px = 0;
    let py = 0;
    return pts.map(([x, y], i) => {
      const d = i === 0 ? [x, y] : [x - px, y - py];
      px = x;
      py = y;
      return d;
    });
  });
  return {
    type: "Topology",
    bbox: [x0, y0, x1, y1],
    transform: { scale: [1 / kx, 1 / ky], translate: [x0, y0] },
    objects: out,
    arcs: encoded,
  };
}

/** Douglas-Peucker on one arc of grid points; a closed arc is cut at its farthest point first. */
function simplifyArc(pts, eps) {
  if (pts.length <= 3) return pts;
  const keepIdx = new Set([0, pts.length - 1]);
  const dist2 = (p, a, b) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
    const cross = (p[0] - a[0]) * dy - (p[1] - a[1]) * dx;
    return (cross * cross) / len2;
  };
  const run = (lo, hi) => {
    const stack = [[lo, hi]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let far = -1;
      let best = eps * eps;
      for (let i = a + 1; i < b; i++) {
        const d = dist2(pts[i], pts[a], pts[b]);
        if (d > best) {
          best = d;
          far = i;
        }
      }
      if (far >= 0) {
        keepIdx.add(far);
        stack.push([a, far], [far, b]);
      }
    }
  };
  const closed = pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  if (closed) {
    let far = 1;
    let best = -1;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
      if (d > best) {
        best = d;
        far = i;
      }
    }
    keepIdx.add(far);
    run(0, far);
    run(far, pts.length - 1);
  } else run(0, pts.length - 1);
  return [...keepIdx].sort((a, b) => a - b).map((i) => pts[i]);
}

/**
 * One MultiPolygon geometry from features' polygons, for an object that is only a ground (the land, the
 * nation): the polygons are listed, not dissolved.
 */
export function multiPolygonOf(features) {
  const coordinates = [];
  for (const f of features) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === "Polygon") coordinates.push(g.coordinates);
    else coordinates.push(...g.coordinates);
  }
  return { type: "MultiPolygon", coordinates };
}
