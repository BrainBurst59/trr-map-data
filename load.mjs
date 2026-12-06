// The shared part of every fetch job (the Sleuthr map documentation, stage (g), "How every job runs").
//
// Every job runs the same six steps, in this order:
//   1. fetch what the source has published since the last success;
//   2. keep an untouched, dated copy of exactly what came back;
//   3. convert it through the source's hand-kept mapping table (the job's own file);
//   4. call `map_run_start`;
//   5. call the loaders, then `map_run_finish`;
//   6. record the result.
//
// And every job, because it goes through here:
//   * is safe to run twice (the loaders replace a figure with the same figure);
//   * asks for everything since its last success, never "the last hour" (the job's `fetch`
//     reads the state this file keeps);
//   * treats an answer with nothing in it as a failure, even if the source said "ok";
//   * leaves the previous figures where they are when it fails (a run that does not finish
//     leaves nothing a member can see, and the database refuses a run that loaded nothing);
//   * has the database keep the changes it made to a figure more than three months old (place,
//     offence, month, old and new count) in a private table for the founders, and prints and
//     records only how many changed, by group, never a place with a count and nothing about a
//     sensitive offence (these logs are public: the jobs' repository and its Actions logs are);
//   * records how complete each month of a monthly source is, in the database, and asks the database
//     to set the newest month once every monthly source has it in (a month is in only when it is
//     about as complete as usual: lib/completeness.mjs, and the rule in map_months_record).
//
// Personal names, victim details, ages, sexes, races, addresses, times, coordinates and the
// source's record numbers are dropped by each job's convert step, before anything gets here. This
// file never sees them. It checks, as a second guard, that nothing it is about to send has a
// field the loaders do not take.
//
// The job runs with the service role key, which lives only in the jobs' own secret settings. It is
// never a `NEXT_PUBLIC_` variable, never in the app and never in a file.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The loaders take at most this many rows a call. */
export const BATCH = 5000;

/** A failure the job understands: its message is safe to record (never a response body). */
export class JobFailure extends Error {}

// ─── small helpers ───────────────────────────────────────────────────────────

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** "2026-09-01" for a Date, in UTC. */
export const isoDay = (d) => d.toISOString().slice(0, 10);
/** The first day of a date's month, "2026-09-01". */
export const monthOf = (day) => `${day.slice(0, 7)}-01`;
/** A month's first day moved by n months. */
export function addMonths(month, n) {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}-01`;
}
/** The newest complete month at `now`: the month before this one. */
export const lastCompleteMonth = (now) => addMonths(monthOf(isoDay(now)), -1);

/** Splits a list, or any iterable (a job streaming a big file), into pieces of at most `size`. */
export function* pieces(list, size = BATCH) {
  if (Array.isArray(list)) {
    for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
    return;
  }
  let part = [];
  for (const row of list) {
    part.push(row);
    if (part.length >= size) {
      yield part;
      part = [];
    }
  }
  if (part.length) yield part;
}

/**
 * The parts of the monthly sources whose months decide the newest month, as `source:part`. Held in the
 * database (`map.source_months`), so it does not matter which job, on which machine, recorded which part.
 */
export const MONTH_PARTS = ["fbi-cde:states", "fbi-cde:agencies", "city-seattle:city"];

/**
 * Something safe to write into `map.runs.error` and a log: a short message, with anything that
 * looks like a key or a web address taken out. Never a response body.
 */
export function safeError(e) {
  const text = e instanceof Error ? e.message : String(e);
  return text
    .replace(/https?:\/\/\S+/g, "[address]")
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[key]")
    .replace(/(key|token|secret|apikey)=\S+/gi, "$1=[removed]")
    .replace(/\s+/g, " ")
    .slice(0, 280);
}

// ─── the database: the service role, through the REST API ────────────────────

/**
 * Calls the loaders through Supabase's REST API as the service role. `url` and `key` come from the
 * jobs' secret settings (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY). A refusal is thrown as a
 * JobFailure carrying the database's own message, which says what was refused and holds no data.
 */
export function liveClient({ url, key, fetchImpl = fetch }) {
  if (!url || !key) throw new JobFailure("the database address and the service key are not set");
  const base = url.replace(/\/+$/, "");
  return {
    async rpc(name, args) {
      const res = await fetchImpl(`${base}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: {
          apikey: key,
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(args ?? {}),
      });
      if (!res.ok) {
        let message = `the database answered ${res.status}`;
        try {
          const body = await res.json();
          if (body && typeof body.message === "string") message = body.message;
        } catch {
          /* the status is what we have */
        }
        throw new JobFailure(safeError(message));
      }
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    },
  };
}

// ─── the untouched copies, the state and the result records ──────────────────

/**
 * A local folder standing in for the founders' private bucket (D21: Cloudflare R2). Layout:
 *   raw/<source>/<day>/<name>       exactly what the source answered, kept as it came
 *   state/<source>.json             what the last success loaded (for "everything since")
 *   runs/<source>/<time>.json       the result of each run
 * The R2 bucket is the other store (lib/r2-store.mjs): the same methods, answering with promises, which
 * the callers await (this one answers at once).
 */
export function createLocalStore(dir) {
  const at = (...parts) => join(dir, ...parts);
  return {
    dir,
    keepRaw(source, name, bytes, now) {
      const day = at("raw", source, isoDay(now));
      mkdirSync(day, { recursive: true });
      let target = join(day, name);
      if (existsSync(target)) {
        // The same day twice: never overwrite what was kept.
        const stamp = now.toISOString().slice(11, 19).replace(/:/g, "");
        target = join(day, `${stamp}-${name}`);
        // The same second twice (the agencies' years share one clock): a counter, never an overwrite.
        for (let n = 2; existsSync(target); n++) target = join(day, `${stamp}-${n}-${name}`);
      }
      writeFileSync(target, bytes);
      return { path: target, sha256: sha256(bytes), bytes: bytes.length };
    },
    readState(source) {
      try {
        return JSON.parse(readFileSync(at("state", `${source}.json`), "utf8"));
      } catch {
        return null;
      }
    },
    writeState(source, state) {
      mkdirSync(at("state"), { recursive: true });
      writeFileSync(at("state", `${source}.json`), JSON.stringify(state, null, 2) + "\n");
    },
    writeResult(source, now, result) {
      const folder = at("runs", source);
      mkdirSync(folder, { recursive: true });
      // Results written at the same instant (the agencies' batches share one clock) each get their own file.
      const stem = now.toISOString().replace(/[:.]/g, "-");
      let name = `${stem}.json`;
      for (let n = 2; existsSync(join(folder, name)); n++) name = `${stem}-${n}.json`;
      writeFileSync(join(folder, name), JSON.stringify(result, null, 2) + "\n");
      return join(folder, name);
    },
    /**
     * Keeps the folder from growing without bound until the founders' bucket exists (D21): of a source's
     * untouched copies only the newest `keepDays` days stay, and of its result records the newest
     * `keepResults`. The state files are small and never pruned. Copies kept for the record belong in the
     * bucket, which is needed before the map goes live (the Sleuthr map documentation).
     */
    prune(source, { keepDays = 1, keepResults = 20 } = {}) {
      try {
        const days = readdirSync(at("raw", source)).sort();
        for (const d of days.slice(0, Math.max(0, days.length - keepDays)))
          rmSync(at("raw", source, d), { recursive: true, force: true });
      } catch {
        /* nothing kept */
      }
      try {
        for (const folder of readdirSync(at("runs"), { withFileTypes: true })) {
          if (
            !folder.isDirectory() ||
            !(folder.name === source || folder.name.startsWith(`${source}-`))
          )
            continue;
          const files = readdirSync(at("runs", folder.name)).sort();
          for (const f of files.slice(0, Math.max(0, files.length - keepResults)))
            rmSync(at("runs", folder.name, f), { force: true });
        }
      } catch {
        /* nothing kept */
      }
    },
  };
}

// ─── the second guard: only fields the loaders take ──────────────────────────

const ALLOWED = {
  places: [
    "key",
    "level",
    "parent",
    "name",
    "short_name",
    "slug",
    "state_abbr",
    "has_residents",
    "area_km2",
    "centre_lon",
    "centre_lat",
    "bbox",
    "outline",
  ],
  populations: ["place", "year", "population"],
  figures: [
    "place",
    "type",
    "measure",
    "grain",
    "period",
    "value",
    "provisional",
    "source_suppressed",
    "coverage",
  ],
  incidents: ["city", "area", "on", "part", "type", "cleared"],
  // A city's outline key in one county and the agency matched to it (census-places.mjs): a pointer, no figure.
  place_outlines: ["key", "county", "name", "agency", "policed_by"],
};

/** Throws if a row has a field the loaders do not take (a time, an address, a name, a record number). */
export function assertOnlyAllowedFields(kind, rows) {
  const allowed = new Set(ALLOWED[kind]);
  for (const r of rows)
    for (const k of Object.keys(r))
      if (!allowed.has(k))
        throw new JobFailure(`a ${kind} row has a field the loaders do not take: ${k}`);
}

// ─── one run ─────────────────────────────────────────────────────────────────

/**
 * Runs one source. `spec`:
 *   source          the key in map.sources
 *   fetch(state)    step 1. Returns { files: [{ name, bytes }], publishedOn, unchanged?, ... } or throws.
 *   convert(fetched, state, now)
 *                   step 3. Pure. Returns { places, populations, figures, incidents, newestMonth,
 *                   counts: { read, dropped, unmapped }, next }, where `incidents` is
 *                   { city, months: { "2026-09-01": n }, rows } or null.
 *   monthly         true when the source gives monthly figures (it takes part in the newest month).
 *   extraLoads      [{ kind, rpc }]: rows of a kind of its own the source loads through its own loader (the
 *                   city limits job's `place_outlines`), from `conv[kind]`, after the figures and before the finish.
 * Returns the result record (also written to the store). Never throws: a failure is a result.
 */
export async function runSource(
  { client, store, now = new Date(), log = () => {}, monthParts = MONTH_PARTS },
  spec,
) {
  const startedAt = now.toISOString();
  const stateKey = spec.stateKey ?? spec.source;
  const result = {
    source: spec.source,
    startedAt,
    status: "failed",
    ok: false,
    run: null,
    error: null,
    files: [],
    counts: {},
    loaded: { places: 0, populations: 0, figures: 0, incidents: 0 },
    rowsChanged: null,
    // Counts only: how many figures changed, by kind and by group. The changes themselves are in the database.
    revisions: { total: 0, by_kind: {}, by_group: {} },
    newestMonth: null,
    latestMonthSet: null,
    shading: null,
  };
  let run = null;
  let finished = false;
  try {
    const state = await store.readState(stateKey);
    // 1. Fetch what is new since the last success.
    const fetched = await spec.fetch(state, now);
    if (fetched.unchanged) {
      result.status = "skipped";
      result.ok = true;
      result.note = fetched.note ?? "the source has nothing new since the last success";
      // The source had nothing new and nothing was opened in the database: a store that cannot keep the
      // record is told apart in `storeError`; it must not make the database record a failed run.
      try {
        await store.writeResult(stateKey, now, result);
      } catch (e) {
        result.storeError = safeError(e);
        log(`${spec.source}: the result could not be kept, ${result.storeError}`);
      }
      return result;
    }
    // 2. Keep an untouched, dated copy.
    for (const f of fetched.files ?? []) {
      const kept = await store.keepRaw(spec.source, f.name, f.bytes, now);
      result.files.push({ name: f.name, sha256: kept.sha256, bytes: kept.bytes });
    }
    // 3. Convert through the mapping table. A job with a very big file hands back lists it works out as
    // they are read (any iterable), and fills `counts` as it goes.
    // The months already held for this part (their measures), so a month can be judged against the ones before it.
    const stored = spec.monthsPart
      ? ((await client.rpc("map_months_stored", {
          p_source: spec.source,
          p_part: spec.monthsPart,
        })) ?? {})
      : {};
    const conv = spec.convert(fetched, state, now, { stored });
    result.counts = conv.counts ?? {};
    const lists = {
      places: conv.places ?? [],
      populations: conv.populations ?? [],
      figures: conv.figures ?? [],
      incidents: conv.incidents?.rows ?? [],
    };
    const extra = spec.extraLoads ?? [];
    for (const { kind } of extra) lists[kind] = conv[kind] ?? [];
    // An answer with nothing in it is a failure, whatever the source said. A list that is known to be
    // empty stops the job before a run is opened; one still being read is checked when it ends.
    if (
      [lists.populations, lists.figures, lists.incidents, ...extra.map((x) => lists[x.kind])].every(
        (l) => Array.isArray(l) && l.length === 0,
      )
    )
      throw new JobFailure("the source answered, but with nothing to load");
    for (const { kind } of extra)
      if (Array.isArray(lists[kind])) assertOnlyAllowedFields(kind, lists[kind]);
    if (Array.isArray(lists.places)) assertOnlyAllowedFields("places", lists.places);
    if (Array.isArray(lists.populations)) assertOnlyAllowedFields("populations", lists.populations);
    if (Array.isArray(lists.figures)) assertOnlyAllowedFields("figures", lists.figures);
    if (Array.isArray(lists.incidents)) assertOnlyAllowedFields("incidents", lists.incidents);

    // 4. Open the run.
    run = await client.rpc("map_run_start", { p_source: spec.source });
    result.run = run;
    // 5. Load, in batches, then finish.
    for (const part of pieces(lists.places)) {
      assertOnlyAllowedFields("places", part);
      result.loaded.places += await client.rpc("map_load_places", { p_run: run, p_rows: part });
    }
    for (const part of pieces(lists.populations)) {
      assertOnlyAllowedFields("populations", part);
      result.loaded.populations += await client.rpc("map_load_populations", {
        p_run: run,
        p_rows: part,
      });
    }
    for (const part of pieces(lists.figures)) {
      assertOnlyAllowedFields("figures", part);
      result.loaded.figures += await client.rpc("map_load_figures", { p_run: run, p_rows: part });
    }
    if (conv.incidents) {
      await client.rpc("map_declare_incident_months", {
        p_run: run,
        p_city: conv.incidents.city,
        p_months: conv.incidents.months,
      });
      let batch = 0;
      for (const part of pieces(lists.incidents)) {
        assertOnlyAllowedFields("incidents", part);
        result.loaded.incidents += await client.rpc("map_load_incidents", {
          p_run: run,
          p_batch: batch++,
          p_rows: part,
        });
      }
    }
    for (const { kind, rpc } of extra) {
      result.loaded[kind] = 0;
      for (const part of pieces(lists[kind])) {
        assertOnlyAllowedFields(kind, part);
        result.loaded[kind] += await client.rpc(rpc, { p_run: run, p_rows: part });
      }
    }
    if (
      result.loaded.populations +
        result.loaded.figures +
        result.loaded.incidents +
        extra.reduce((n, x) => n + result.loaded[x.kind], 0) ===
      0
    )
      throw new JobFailure("the source answered, but with nothing to load");
    // The changes to a figure more than three months old: the database keeps every one for the founders and
    // gives back only counts, which are all that is printed or recorded here.
    const rev = await client.rpc("map_revisions", { p_run: run });
    result.revisions = {
      total: rev?.total ?? 0,
      by_kind: rev?.by_kind ?? {},
      by_group: rev?.by_group ?? {},
    };
    const fin = await client.rpc("map_run_finish", {
      p_run: run,
      p_ok: true,
      p_error: null,
      p_published_on: fetched.publishedOn ?? null,
    });
    finished = true;
    if (!fin?.ok) throw new JobFailure(fin?.error ?? "the database refused the run");
    result.rowsChanged = fin.rows_changed;
    // The counts of what changed, now that the worked-out counties' changes are written too (and counting
    // nothing sensitive).
    try {
      const after = await client.rpc("map_revisions_counts", { p_run: run });
      if (after)
        result.revisions = {
          total: after.total ?? 0,
          by_kind: after.by_kind ?? {},
          by_group: after.by_group ?? {},
        };
    } catch {
      /* the counts from before the finish stand */
    }
    // The year's last batch only: how complete the months are, the newest month and the shading.
    const isFinal = spec.isFinal ? spec.isFinal(fetched) : true;
    // The steps that decide what is released and what is logged later, in ONE database call, all or nothing:
    // how complete the months are, the periods finished, and the newest month. If it is refused the run fails
    // loudly (the data of the run are already in; the state is not moved, so a repeat does all three).
    if (isFinal && spec.monthsPart && conv.months) {
      const list = Object.entries(conv.months.measures)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(-120)
        .map(([month, measure]) => ({ month, measure }));
      const done = await client.rpc("map_months_conclude", {
        p_source: spec.source,
        p_part: spec.monthsPart,
        p_percent: conv.months.percent,
        p_months: list,
        p_required: monthParts,
        p_periods: spec.finishedPeriods ? spec.finishedPeriods(fetched) : null,
        p_today: isoDay(now),
      });
      result.monthsRecorded = { recorded: done?.recorded ?? 0, newest_in: done?.newest_in ?? null };
      result.monthsIn = done?.newest_in ?? null;
      result.latestMonthSet = done?.latest ?? null;
    }
    result.ok = true;
    result.status = "ok";
    result.newestMonth = conv.newestMonth ?? null;
    // Only a success moves the state, so the next run asks for everything since this one.
    // The run is finished in the database, so a store that cannot keep the state is a `storeError` and does
    // not turn the run into a failed one (the next run is then a full one, which is safe).
    try {
      await store.writeState(stateKey, {
        ...(state ?? {}),
        ...(conv.next ?? {}),
        source: spec.source,
        monthly: Boolean(spec.monthly),
        lastSuccessAt: startedAt,
        // A file's publish date is recorded only once its last batch has finished: a repeat after a failed batch must
        // not read "nothing new" and leave the year half old and half new.
        publishedOn: isFinal
          ? (fetched.publishedOn ?? state?.publishedOn ?? null)
          : (state?.publishedOn ?? null),
        newestMonth: conv.newestMonth ?? state?.newestMonth ?? null,
      });
    } catch (e) {
      result.storeError = safeError(e);
      log(`${spec.source}: the state could not be kept, ${result.storeError}`);
    }
    log(`${spec.source}: ok, ${result.revisions.total} older figures revised`);
    // After a success, still in this job and only counts of what it knows: how complete each month is, then
    // the newest month, decided by the database from every part it needs, then the level shading, worked out
    // once for everyone. None of them can fail the run that already succeeded.
    if (isFinal)
      try {
        result.shading = await refreshShading(client);
      } catch (e) {
        result.shadingError = safeError(e);
      }
    try {
      await store.prune?.(spec.source);
    } catch {
      /* the folder is a convenience */
    }
  } catch (e) {
    result.error = safeError(e);
    result.status = "failed";
    result.ok = false;
    log(`${spec.source}: FAILED, ${result.error}`);
    // Record the failure in the database too, so a missed run shows. A run that was opened is
    // finished as failed; one that never opened is opened and finished at once.
    try {
      if (run === null) run = await client.rpc("map_run_start", { p_source: spec.source });
      if (!finished)
        await client.rpc("map_run_finish", {
          p_run: run,
          p_ok: false,
          p_error: result.error,
          p_published_on: null,
        });
      result.run = result.run ?? run;
    } catch {
      /* the database may be the very thing that failed; the local record still says so */
    }
  }
  try {
    await store.writeResult(stateKey, now, result);
  } catch (e) {
    // The run's outcome stands; only the record of it was not kept. run.mjs turns the workflow red for it.
    result.storeError = safeError(e);
  }
  return result;
}

// ─── the level shading ───────────────────────────────────────────────────────

/**
 * Asks the database to work out the kept level shading (the same for every member) for what the run
 * changed, a few sets a call, until none remain. Returns the last answer.
 */
export async function refreshShading(client, { maxCalls = 400 } = {}) {
  let last = null;
  for (let i = 0; i < maxCalls; i++) {
    last = await client.rpc("map_shading_refresh", {});
    if (!last || last.remaining === 0 || last.made === 0) break;
  }
  return last;
}

// ─── the newest month ────────────────────────────────────────────────────────

/**
 * Asks the database to set the newest month: the oldest of the newest months that are in, over every part the
 * month needs (`parts`), moving forward only. When some part has no month in yet, or the month is not newer than
 * the one already set, it sets nothing and returns null. Below state level a sensitive calendar year is shown
 * only once all its months are at or before it.
 */
export async function setLatestFromDatabase(client, parts = MONTH_PARTS, today = undefined) {
  const args = today ? { p_required: parts, p_today: today } : { p_required: parts };
  return (await client.rpc("map_set_latest_from_months", args)) ?? null;
}
