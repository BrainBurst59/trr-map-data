// The shared part of the Now jobs (the Sleuthr map documentation, section 5): fetch, convert, load in batches,
// finish, and write the one public line.
//
// Each job (now-seattle-fire.mjs, now-seattle-police.mjs, now-nws-alerts.mjs) gives this file a "spec": how to ask
// its source, and how to read one row of the answer. Everything that decides what may be shown is here, in one place.
//
// WHAT THIS NEVER LETS THROUGH. For each row, in memory only, in this order:
//   1. its type is looked up in the job's mapping: "held" (a death, an overdose, a crisis, a violent scene, a person
//      rather than an event...) is counted and the row dropped before anything else is done with it; a type not in
//      the mapping is counted under its text and dropped;
//   2. a point outside the area's box is counted and dropped; the address is rounded to the block (lib/block.mjs), and
//      one that cannot be is counted as unplaced and dropped; the point is snapped to the area's grid;
//   3. the time is read as the area's local time and cut to the minute;
//   4. the source's own record key goes to the loader, which hashes it. It is never printed or kept here.
// The address and the exact point are then gone. A row is built from named fields, never copied, so nothing else a
// source sends can travel.
//
// WHAT IS PRINTED. These logs are public. A run writes one line: the source, ok or failed, how many items it has
// in the window by kind, and how old the source's own stamp is. Never a place, a time of a call, a type text, a
// key, a held count or an unmapped type: those are counted only in the database (live.run_notes and
// live.unmapped_types), which only the founders see. A failure gives a short reason and nothing from the source.
//
// A failed run changes nothing a member sees: it finishes the run "not ok", the rows it staged go, and the
// source's own fetch time does not move.
import { JobFailure, pieces, safeError } from "../load.mjs";
import { getJson } from "./http.mjs";
import { blockOf, labelOk, nameOfPlace, snapToGrid } from "./block.mjs";

/** The area: the contract's Seattle (the Census city boundary the map's Seattle outline uses). */
export const AREAS = {
  seattle: {
    key: "seattle",
    name: "Seattle",
    timeZone: "America/Los_Angeles",
    box: { west: -122.43694, south: 47.49524, east: -122.21982, north: 47.73609 },
    label: { lat: 47.6062, lon: -122.3321 },
  },
};

/** The titles a job may send, and the kind each belongs to: the same list as the database's live.titles. */
export const TITLES = {
  building_fire: "fire",
  vehicle_fire: "fire",
  outdoor_fire: "fire",
  fire: "fire",
  smoke: "fire",
  alarm: "fire",
  gas_leak: "fire",
  hazmat: "fire",
  fire_call: "fire",
  rescue: "other",
  water_rescue: "other",
  medical_aid: "medical",
  crash: "crash",
  police_call: "police",
  disturbance: "police",
  theft_report: "police",
  burglary_report: "police",
  traffic_police: "police",
  alarm_police: "police",
  flood_watch: "weather",
  flood_warning: "weather",
  wind_advisory: "weather",
  winter_storm_warning: "weather",
  heat_advisory: "weather",
  weather_alert: "weather",
};

/** The loader's rows: at most this many a call, and at most this many calls a run. */
export const BATCH_ROWS = 1000;
export const MAX_BATCHES = 5;
const MAX_UNMAPPED_LISTED = 50;
const REQUEST_MS = 25_000;

export const normalise = (text) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

/**
 * A job's mapping file as a lookup: each type to { kind, title } or "held". Throws (so a wrong file stops the job
 * and a test) when a title is not one of the contract's, or its kind is not the title's kind.
 */
export function lookupOf(file) {
  const table = new Map();
  for (const [type, value] of Object.entries(file.types ?? {})) {
    if (value !== "held") {
      if (!value || TITLES[value.title] === undefined || TITLES[value.title] !== value.kind)
        throw new Error(`mapping: "${type}" has a title or kind the contract does not have`);
    }
    table.set(normalise(type), value);
  }
  return table;
}

// ─── time ────────────────────────────────────────────────────────────────────

function offsetMinutes(utcMs, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(utcMs))
      .map((p) => [p.type, p.value]),
  );
  const local = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return (local - Math.floor(utcMs / 1000) * 1000) / 60000;
}

/** A moment as a local, zone-less stamp ("2026-12-02T01:28:00"), the way the City's portals write theirs. */
export function localStamp(ms, timeZone) {
  const shifted = new Date(ms + offsetMinutes(ms, timeZone) * 60000);
  return shifted.toISOString().slice(0, 19);
}

/** An ISO time cut to the minute ("2026-12-02T09:28:00Z"). */
const toMinute = (ms) =>
  new Date(Math.floor(ms / 60000) * 60000).toISOString().replace(".000Z", "Z");

/**
 * A portal's time ("2026-12-02T01:28:00.000", read as the area's local time) as an ISO time to the minute, in UTC.
 * A time with its own zone ("...-08:00", "...Z") is read as it says. Null for something that is not a time.
 */
export function minuteOf(stamp, timeZone) {
  if (stamp === null || stamp === undefined) return null;
  const text = String(stamp).trim();
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      text,
    );
  if (!m) return null;
  const [, y, mo, d, h, mi, , zone] = m;
  const fields = [Number(y), Number(mo), Number(d), Number(h), Number(mi)];
  if (
    fields[1] < 1 ||
    fields[1] > 12 ||
    fields[2] < 1 ||
    fields[2] > 31 ||
    fields[3] > 23 ||
    fields[4] > 59
  )
    return null;
  if (zone) {
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? toMinute(ms) : null;
  }
  const guess = Date.UTC(fields[0], fields[1] - 1, fields[2], fields[3], fields[4]);
  if (new Date(guess).getUTCDate() !== fields[2]) return null;
  let ms = guess - offsetMinutes(guess, timeZone) * 60000;
  const again = offsetMinutes(ms, timeZone);
  if (again !== offsetMinutes(guess, timeZone)) ms = guess - again * 60000;
  return toMinute(ms);
}

// ─── converting rows ─────────────────────────────────────────────────────────
const insideBox = (box, lat, lon) =>
  lat >= box.south && lat <= box.north && lon >= box.west && lon <= box.east;

/** The most a shape may be, as the database measures it (octet_length of the jsonb as text). */
export const MAX_SHAPE_BYTES = 20_000;

/**
 * The length of a shape as the database counts it: jsonb writes a space after every comma and colon, so this is the
 * length of the plain JSON plus one for each (a shape holds no text with a comma or colon in it).
 */
export const jsonbLength = (value) => {
  const text = JSON.stringify(value);
  return text.length + (text.match(/[,:]/g) ?? []).length;
};

const isShape = (s) =>
  s !== null &&
  typeof s === "object" &&
  (s.type === "Polygon" || s.type === "MultiPolygon") &&
  Array.isArray(s.coordinates) &&
  s.coordinates.length > 0 &&
  Object.keys(s).length === 2 &&
  jsonbLength(s) <= MAX_SHAPE_BYTES;

const cleanText = (text) =>
  String(text ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);

const TIME_FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/;
const DAY_MS = 86_400_000;

/**
 * Turns a source's rows into the loader's rows, and counts what it drops. `spec.read(row)` gives the fields named in
 * each job; everything else in a row is ignored. Pure: no request, no clock but `now`.
 *
 * The database refuses a whole call when one row in it is wrong, so every row is checked here by the database's own
 * rules before it can be sent (the place, the grid and box, the shape, the times, the key). A row that fails is
 * dropped and counted as unplaced, never sent.
 */
export function convertRows(rows, spec, now = new Date()) {
  const area = AREAS[spec.area];
  const seen = new Set();
  const items = [];
  const unmapped = new Map();
  const counts = { read: 0, held: 0, unmapped: 0, unplaced: 0, outside: 0 };
  const nowMs = now.getTime();
  for (const row of rows) {
    const r = spec.read(row);
    counts.read++;
    // One call can be in the answer many times (the police list a row for each unit): it is one item.
    if (r.ref !== null && r.ref !== undefined) {
      if (seen.has(r.ref)) continue;
      seen.add(r.ref);
    }

    // 1. The type. If any of a row's type texts is held, the row is held. Otherwise, if any is unknown, the row is
    // unmapped (and each unknown text is recorded). Only when every text is known is the row mapped, by the first.
    const texts = (r.types ?? []).map((t) => String(t ?? "").trim()).filter((t) => t && t !== "-");
    const found = texts.map((t) => spec.lookup.get(normalise(t)));
    if (found.includes("held")) {
      counts.held++;
      continue;
    }
    if (texts.length === 0 || found.includes(undefined)) {
      counts.unmapped++;
      const unknown =
        texts.length === 0 ? ["(blank)"] : texts.filter((_, i) => found[i] === undefined);
      // A row records each different unknown text once (the final and initial types are often the same words).
      for (const text of new Set(unknown.map((t) => cleanText(t) || "(blank)")))
        unmapped.set(text, (unmapped.get(text) ?? 0) + 1);
      continue;
    }
    const mapped = found[0];

    // 2. The place. The box is tested on the snapped point, as the database tests it.
    const lat =
      r.lat === null || r.lat === undefined || String(r.lat).trim() === "" ? NaN : Number(r.lat);
    const lon =
      r.lon === null || r.lon === undefined || String(r.lon).trim() === "" ? NaN : Number(r.lon);
    const point = Number.isFinite(lat) && Number.isFinite(lon) ? snapToGrid(lat, lon) : null;
    if (!point) {
      counts.unplaced++;
      continue;
    }
    if (!insideBox(area.box, point.lat, point.lon)) {
      counts.outside++;
      continue;
    }
    const place = blockOf(r.address) ?? (spec.namedPlaces ? nameOfPlace(r.placeName) : null);
    if (!place || !labelOk(place)) {
      counts.unplaced++;
      continue;
    }

    // 3. The time: to the minute, not older than the 30 days kept, not in the future, and never ending before it starts.
    const startedAt = r.startedAt ?? null;
    const startMs = startedAt ? Date.parse(startedAt) : NaN;
    const weather = mapped.kind === "weather";
    const later = (v) =>
      v === null || v === undefined || (TIME_FORM.test(v) && Date.parse(v) >= startMs);
    if (
      !TIME_FORM.test(startedAt ?? "") ||
      startMs <= nowMs - 30 * DAY_MS ||
      startMs > nowMs + (weather ? 7 * DAY_MS : 10 * 60_000) ||
      !later(r.endsAt) ||
      !later(r.overAt)
    ) {
      counts.unplaced++;
      continue;
    }

    // 4. The key goes to the loader as it is; there it is hashed. One of 1 to 200 characters.
    const ref = r.ref === null || r.ref === undefined || r.ref === "" ? null : String(r.ref);
    if (ref === null || ref.length > 200) {
      counts.unplaced++;
      continue;
    }

    // 5. The shape: only an alert has one, and one the database would take; else the alert is kept without it.
    const shape = weather && isShape(r.shape) ? r.shape : null;
    items.push({
      ref,
      area: area.key,
      kind: mapped.kind,
      title: mapped.title,
      dispatch: Boolean(spec.dispatch),
      place,
      lat: point.lat,
      lon: point.lon,
      shape,
      started_at: startedAt,
      ends_at: r.endsAt ?? null,
      over_at: r.overAt ?? null,
    });
  }
  const listed = [...unmapped.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_UNMAPPED_LISTED)
    .map(([type_text, n]) => ({ type_text, n }));
  return { items, counts, unmapped: listed };
}

// ─── fetching ────────────────────────────────────────────────────────────────

/** `fetch` that gives up on one request after a while (a run has three minutes in all). */
export const withTimeout =
  (fetchImpl, ms = REQUEST_MS) =>
  (url, init = {}) =>
    fetchImpl(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ms) });

/**
 * Every row of a Socrata (SODA) query, a page at a time, newest first. Stops after `maxPages` pages: a run reads
 * what it can in its time and never loops.
 */
export async function sodaRows({
  fetchImpl,
  label,
  url,
  params,
  pageSize = BATCH_ROWS,
  maxPages = 5,
}) {
  const out = [];
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({
      ...params,
      $limit: String(pageSize),
      $offset: String(page * pageSize),
    });
    const { json } = await getJson(`${url}?${qs}`, { fetchImpl, label });
    if (!Array.isArray(json))
      throw new JobFailure(`${label} answered with something that is not a list`);
    out.push(...json);
    if (json.length < pageSize) break;
  }
  return out;
}

/** The source's own "last updated" stamp (Socrata's rowsUpdatedAt, in seconds), as milliseconds; a failure when missing. */
export async function socrataStamp({ fetchImpl, label, viewUrl }) {
  const { json } = await getJson(viewUrl, { fetchImpl, label });
  const seconds = Number(json?.rowsUpdatedAt);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new JobFailure(`${label} gave no time it was last updated`);
  return seconds * 1000;
}

// ─── the line ────────────────────────────────────────────────────────────────

function ageWords(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

/** The one public line of a good run: counts of shown items by kind only. */
export function lineOf(source, items, stampMs, now, finished) {
  const byKind = {};
  for (const i of items) byKind[i.kind] = (byKind[i.kind] ?? 0) + 1;
  const kinds = Object.entries(byKind)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  // The database may give back what is new, changed and closed; the job cannot know them itself.
  const counted =
    finished && ["new_n", "changed_n", "ended_n"].every((k) => Number.isInteger(finished[k]))
      ? `${finished.new_n} new · ${finished.changed_n} changed · ${finished.ended_n} closed`
      : `${items.length} current${kinds ? ` (${kinds})` : ""}`;
  return `${source}: ok · ${counted} · source updated ${ageWords(now.getTime() - stampMs)} before`;
}

/** A short reason for a failed run, with anything quoted or number-like taken out (a source's words never travel). */
export function reasonOf(e) {
  return safeError(e)
    .replace(/"[^"]*"|'[^']*'/g, "[removed]")
    .replace(/\d{3,}/g, "[n]")
    .slice(0, 140);
}

// ─── one run ─────────────────────────────────────────────────────────────────

const zeroNotes = () => ({
  new_n: 0,
  changed_n: 0,
  ended_n: 0,
  held_n: 0,
  unmapped_n: 0,
  unplaced_n: 0,
  outside_n: 0,
  unmapped: [],
});

/**
 * Runs one Now source once. `spec`:
 *   source        the key in map.sources
 *   area          the area's key
 *   dispatch      true for a dispatch call (fire, police), false for an alert
 *   namedPlaces   true when a call with no usable address may be placed by its neighbourhood's or area's name
 *   lookup        the mapping as a lookup (lookupOf)
 *   fetch({ fetchImpl, now, area })
 *                 returns { rows, stampMs }: the source's rows and its own last-updated time
 *   read(row)     returns { types, ref, address, placeName, lat, lon, startedAt, endsAt, overAt, shape }
 * Returns { source, ok, line, run, error }. Never throws: a failure is a result.
 */
export async function runNowJob(
  { client, now = new Date(), fetchImpl = fetch, log = () => {} },
  spec,
) {
  const result = { source: spec.source, ok: false, line: "", run: null, error: null };
  let run = null;
  let finished = false;
  try {
    // 1. Open the run. Refused while the source's terms have not been read; nothing changes then.
    run = await client.rpc("map_run_start", { p_source: spec.source });
    result.run = run;
    // 2 and 3. The source's own stamp, and the rows since a while ago.
    const { rows, stampMs } = await spec.fetch({
      fetchImpl: withTimeout(fetchImpl),
      now,
      area: AREAS[spec.area],
    });
    // 4. Convert, in memory.
    const conv = convertRows(rows, spec, now);
    // The loader takes at most five calls of a thousand rows: the newest are kept.
    const items = conv.items
      .sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0))
      .slice(0, BATCH_ROWS * MAX_BATCHES);
    // 5. Load, then finish.
    let batch = 0;
    for (const part of pieces(items, BATCH_ROWS))
      await client.rpc("live_load_items", { p_run: run, p_batch: batch++, p_rows: part });
    const notes = {
      ...zeroNotes(),
      held_n: conv.counts.held,
      unmapped_n: conv.counts.unmapped,
      unplaced_n: conv.counts.unplaced,
      outside_n: conv.counts.outside,
      unmapped: conv.unmapped,
    };
    const fin = await client.rpc("live_run_finish", {
      p_run: run,
      p_ok: true,
      p_error: null,
      p_source_updated_at: new Date(stampMs).toISOString(),
      p_notes: notes,
    });
    finished = true;
    result.ok = true;
    result.line = lineOf(
      spec.source,
      items,
      stampMs,
      now,
      fin && typeof fin === "object" ? fin : null,
    );
  } catch (e) {
    result.error = reasonOf(e);
    result.line = `${spec.source}: failed · ${result.error}`;
    // A run that was opened is finished as failed, so its staged rows go and a missed run shows.
    if (run !== null && !finished) {
      try {
        await client.rpc("live_run_finish", {
          p_run: run,
          p_ok: false,
          p_error: result.error,
          p_source_updated_at: null,
          p_notes: zeroNotes(),
        });
      } catch {
        /* the database may be the very thing that failed */
      }
    }
  }
  log(result.line);
  return result;
}
