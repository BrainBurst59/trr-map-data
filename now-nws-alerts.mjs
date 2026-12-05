// The Now job for the National Weather Service's alerts (api.weather.gov), the ones that cover Seattle
// (the Sleuthr map documentation, sections 3 and 5). Every five minutes it asks for the alerts in force at the area's
// label point (the service's own `point` search: the alerts whose zones or shapes cover that point), maps each event
// to a title or counts it as unmapped, and loads the rest.
//
// An alert has no street address: its place is the area's own name ("Seattle"), the marker is the area's label point
// on the grid, and its shape (when the service sends one) is simplified to at most 20 KB. `ends_at` is the alert's
// stated end; `over_at` is set when the alert is cancelled or its stated end has passed. An alert that has simply
// gone from the feed is not reported as over by this job (the database moves an item to Earlier at its stated end).
// The service asks for a User-Agent; it names the app generically and carries no person's name or address.
import nws from "./mappings/now-nws-alerts.json" with { type: "json" };
import { JobFailure } from "./load.mjs";
import { getJson } from "./lib/http.mjs";
import { jsonbLength, lookupOf, minuteOf, runNowJob } from "./lib/now-feed.mjs";

export const SOURCE = "now-nws-alerts";
export const mapping = nws;
export const lookup = lookupOf(nws);

const ALERTS = "https://api.weather.gov/alerts/active";
const LABEL = "api.weather.gov";
export const USER_AGENT = "Sleuthr map jobs";
/** The database takes 20,000 bytes, counted as jsonb writes it (a space after every comma and colon); 500 are kept back. */
export const MAX_SHAPE_BYTES = 19_500;

// ─── the shape ───────────────────────────────────────────────────────────────

const round4 = (n) => Math.round(n * 1e4) / 1e4;

function distanceToSegment(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t =
    len === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Douglas-Peucker, keeping both ends. */
function simplifyLine(points, tolerance) {
  if (points.length < 3) return points;
  const keep = new Array(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [from, to] = stack.pop();
    let worst = -1;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const d = distanceToSegment(points[i], points[from], points[to]);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tolerance) {
      keep[at] = true;
      stack.push([from, at], [at, to]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

function simplifyRing(ring, tolerance) {
  const flat = ring.map(([x, y]) => [round4(x), round4(y)]);
  const out = simplifyLine(flat, tolerance);
  return out.length >= 4 ? out : null;
}

function simplifyPolygon(rings, tolerance) {
  const outer = simplifyRing(rings[0] ?? [], tolerance);
  if (!outer) return null;
  const holes = rings
    .slice(1)
    .map((r) => simplifyRing(r, tolerance))
    .filter(Boolean);
  return [outer, ...holes];
}

/**
 * A GeoJSON Polygon or MultiPolygon cut to at most `maxBytes` of JSON, by rounding to four decimals and removing points
 * until it fits; null when there is no shape, it is another kind, or it cannot be made small enough.
 */
export function simplifyShape(geometry, maxBytes = MAX_SHAPE_BYTES) {
  if (!geometry || (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon")) return null;
  for (let tolerance = 0.0001; tolerance <= 0.1; tolerance *= 2) {
    let shape = null;
    if (geometry.type === "Polygon") {
      const rings = simplifyPolygon(geometry.coordinates ?? [], tolerance);
      shape = rings && { type: "Polygon", coordinates: rings };
    } else {
      const polygons = (geometry.coordinates ?? [])
        .map((p) => simplifyPolygon(p, tolerance))
        .filter(Boolean);
      shape = polygons.length ? { type: "MultiPolygon", coordinates: polygons } : null;
    }
    if (shape && jsonbLength(shape) <= maxBytes) return shape;
  }
  return null;
}

// ─── the job ─────────────────────────────────────────────────────────────────

const earliest = (times) => (times.length ? times.reduce((a, b) => (a <= b ? a : b)) : null);

/**
 * An alert's key: the root of its chain. An Update or a Cancel lists the messages it replaces in `references`; the
 * earliest-sent of them is the original, so the whole chain is one item. With no references it is its own root.
 */
export function rootOf(properties, fallbackId) {
  const own = properties?.id ?? fallbackId ?? null;
  const refs = (Array.isArray(properties?.references) ? properties.references : [])
    .map((r) => ({
      id: r?.identifier ?? (typeof r?.["@id"] === "string" ? r["@id"].split("/").pop() : null),
      sent: Date.parse(r?.sent),
    }))
    .filter((r) => r.id);
  if (refs.length === 0) return own;
  refs.sort(
    (a, b) =>
      (Number.isFinite(a.sent) ? a.sent : Infinity) - (Number.isFinite(b.sent) ? b.sent : Infinity),
  );
  return refs[0].id;
}

/** What an alert says, by name. `nowMs` is when the run began (an alert whose stated end has passed is over). */
export function read(row, timeZone = "America/Los_Angeles") {
  const ends = minuteOf(row.ends ?? row.expires, timeZone);
  const cancelled = row.messageType === "Cancel";
  const passed = ends !== null && Date.parse(ends) <= row.nowMs;
  const sent = minuteOf(row.sent, timeZone);
  const overAt = cancelled ? sent : passed ? ends : null;
  let startedAt = minuteOf(row.onset ?? row.effective ?? row.sent, timeZone);
  // An Update or a Cancel can name an onset later than the moment it was sent. Then it starts when it was sent (the
  // earlier of the two), so its end and over times never come before its start. Any other alert starts at its onset.
  if (startedAt && ((overAt && overAt < startedAt) || (ends && ends < startedAt)))
    startedAt = earliest([startedAt, sent].filter(Boolean));
  return {
    types: [row.event],
    ref: row.id ?? null,
    address: null,
    placeName: row.areaName,
    lat: row.lat,
    lon: row.lon,
    startedAt,
    endsAt: ends,
    overAt,
    shape: simplifyShape(row.geometry),
  };
}

export const spec = {
  source: SOURCE,
  area: "seattle",
  dispatch: false,
  namedPlaces: true,
  lookup,
  async fetch({ fetchImpl, now, area }) {
    const url = `${ALERTS}?point=${area.label.lat},${area.label.lon}`;
    const { json } = await getJson(url, {
      fetchImpl,
      label: LABEL,
      headers: { "user-agent": USER_AGENT, accept: "application/geo+json" },
    });
    const stampMs = Date.parse(json?.updated);
    if (!Number.isFinite(stampMs) || !Array.isArray(json?.features))
      throw new JobFailure(`${LABEL} answered with something that is not a list of alerts`);
    // Only real alerts: a test, an exercise or a draft is never shown.
    const all = json.features
      .filter((f) => f?.properties?.status === "Actual")
      .map((f) => ({
        id: rootOf(f.properties, f.id),
        event: f.properties.event,
        messageType: f.properties.messageType,
        sent: f.properties.sent,
        effective: f.properties.effective,
        onset: f.properties.onset,
        ends: f.properties.ends,
        expires: f.properties.expires,
        geometry: f.geometry,
        areaName: area.name,
        lat: area.label.lat,
        lon: area.label.lon,
        nowMs: now.getTime(),
      }));
    // An alert and its Updates and Cancel are one item: within one answer the newest message of each chain stands.
    const newest = new Map();
    for (const row of all) {
      const was = newest.get(row.id);
      if (!was || !(Date.parse(was.sent) > Date.parse(row.sent))) newest.set(row.id, row);
    }
    return { rows: [...newest.values()], stampMs };
  },
  read: (row) => read(row),
};

/** Runs the job once. */
export const run = (ctx) => runNowJob(ctx, spec);
