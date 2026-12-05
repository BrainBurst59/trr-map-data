// What every city incident feed shares (the Sleuthr map documentation, stage (g) and "Built (more cities,
// 30 Nov 2026)"). Seattle's job was the first; Boston, Dallas and Montréal are the same job with a different
// source. A city's own file keeps only what is its own:
//   * where the data is and which columns are asked for (never a record number, an address, a victim's age,
//     sex or race, an officer, a call number or a narrative);
//   * the source's own count of its rows by month;
//   * how its offences become the map's types, and which are sexual and so never loaded;
//   * how it reads a row's date, its part of the day (or shift) and its coordinates.
// Everything below is the same for every city, so the rules cannot drift apart:
//   * the months asked for (36 kept, the newest three asked for again every time) and the whole-month rule;
//   * a short answer is refused against the source's own count by month (asked twice before refusing);
//   * a stale copy of the feed is refused and a feed not updated since the last success is skipped;
//   * a month already held that would fall to nothing or by more than half, or a settled month that would
//     fall by more than a fifth, is refused unless a founder runs the job with the accept-drops switch;
//   * the H3 level 8 area, worked out from the coordinates, which are then dropped; a row with no usable place is
//     loaded as an incident of the city with no area (it is in the city's total, in no area's), and a row whose point
//     is outside the city's areas is not loaded; both are counted in the result;
//   * every sexual offence is dropped before anything is counted, whatever the other fields say;
//   * what could not be mapped or placed is counted and listed in the run's result, never hidden;
//   * the result record, which says the sexual offences were dropped and never how many.
// Each new row is built from named fields, never copied from the source's row.
import { readFileSync } from "node:fs";
import * as H3 from "h3-js";
import { JobFailure, addMonths, isoDay, lastCompleteMonth, monthOf, runSource } from "../load.mjs";
import { getJson } from "./http.mjs";

const h3 = H3.default ?? H3;

/** D14: thirty-six months, ending with the newest complete month. */
export const KEPT_MONTHS = 36;
/** D13: the newest three months are provisional, and are asked for again every time. */
export const PROVISIONAL_MONTHS = 3;
/** A settled month (older than the newest two) that would lose more than this share of what is held is refused. */
export const SHARP_DROP = 0.2;
export const SETTLED_AFTER = 2;
/** Any month already held that would fall by more than this share is refused, settled or not. */
export const HARD_DROP = 0.5;

/** The label every city's result gives to the sexual offences it dropped. */
export const SEXUAL_LABEL = "rape and sexual assault (never loaded)";

/** A JSON file next to a job, read once. */
export const readMapping = (importMetaUrl, name) =>
  JSON.parse(readFileSync(new URL(`./mappings/${name}`, importMetaUrl), "utf8"));

/** The part of the day for an hour of the day: the same rule as the map app code's partOfDay. */
export function partOfHour(hour) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return "not_stated";
  if (hour >= 6 && hour <= 11) return "morning";
  if (hour >= 12 && hour <= 17) return "afternoon";
  if (hour >= 18 && hour <= 21) return "evening";
  return "night";
}

/** A date written yyyy-mm-dd that exists, or null. */
export function realDate(y, mo, d) {
  const date = `${y}-${mo}-${d}`;
  const check = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || isoDay(check) !== date) return null;
  return date;
}

/** The area finder of a city: the level 8 cell of a point, when it is one of the city's areas. */
export function makeAreaOf(areas) {
  return function areaOf(lat, lon) {
    // The feeds mark an unknown place with nothing, -1 or 0: none of those is in the city's box.
    if (lat === null || lat === undefined || lon === null || lon === undefined) return null;
    if (String(lat).trim() === "" || String(lon).trim() === "") return null;
    const la = Number(lat);
    const lo = Number(lon);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return null;
    const [w, s, e, n] = areas.bbox;
    if (lo < w - 0.05 || lo > e + 0.05 || la < s - 0.05 || la > n + 0.05) return null;
    const cell = h3.latLngToCell(la, lo, areas.resolution);
    return areas.areas[cell] ? { key: `area:${areas.city}:${cell}`, cell } : null;
  };
}

/** The city and its areas as the loader takes them. */
export function makePlacesOf(mapping, areas) {
  return function placesOf() {
    const [w, s, e, n] = areas.bbox;
    const total = Object.values(areas.areas).reduce((a, [, km]) => a + km, 0);
    const city = {
      key: mapping.city.key,
      level: "city",
      parent: mapping.city.parent,
      name: mapping.city.name,
      slug: mapping.city.slug,
      has_residents: true,
      area_km2: Math.round(total * 1000) / 1000,
      centre_lon: Math.round(((w + e) / 2) * 1e4) / 1e4,
      centre_lat: Math.round(((s + n) / 2) * 1e4) / 1e4,
      bbox: [w, s, e, n],
      outline: "city",
    };
    const list = Object.entries(areas.areas).map(([cell, [name, km]]) => ({
      key: `area:${areas.city}:${cell}`,
      level: "area",
      parent: city.key,
      name,
      slug: cell,
      has_residents: true,
      area_km2: km,
      outline: cell,
    }));
    return [city, ...list];
  };
}

/**
 * The whole months to ask for: everything not loaded yet, and the provisional ones again.
 * `firstMonth` is a city's own floor ("2025-01-01"): a feed that is only complete from some month is never asked for
 * an earlier one. `wholeThrough` is the newest month the source itself has finished (see wholeThroughOf): a feed that
 * is published late is never asked for a month it has not reached the end of. Both are optional, and without them the
 * answer is what it always was. A month that is already held is still asked for again, whatever the source now says
 * of how far it has got: the newest month held never moves backwards (if a mistyped date once made a month look
 * finished and was then corrected, that month goes on being refreshed until the source really reaches it).
 */
export function monthsToLoad(state, now, { firstMonth = null, wholeThrough = null } = {}) {
  const complete = lastCompleteMonth(now);
  let last = complete;
  if (wholeThrough && wholeThrough < last) last = wholeThrough;
  if (state?.newestMonth && state.newestMonth > last && state.newestMonth <= complete)
    last = state.newestMonth;
  let floor = addMonths(lastCompleteMonth(now), -(KEPT_MONTHS - 1));
  if (firstMonth && firstMonth > floor) floor = firstMonth;
  let from = floor;
  if (state?.newestMonth) {
    const again = addMonths(state.newestMonth, -(PROVISIONAL_MONTHS - 1));
    from = again > floor ? again : floor;
  }
  const months = [];
  for (let m = from; m <= last; m = addMonths(m, 1)) months.push(m);
  return months;
}

/**
 * The newest month a source has finished, from the newest day it holds ("2026-11-14"): a month is whole once the
 * source holds its last day. A newest day of 14 November gives October; 31 October gives October; 30 November gives
 * November. A day after today (a mistyped date in a feed) counts as today. Null for something that is not a day.
 */
export function wholeThroughOf(newestDay, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(newestDay ?? ""));
  if (!m || !realDate(m[1], m[2], m[3])) return null;
  const today = isoDay(now);
  const day = newestDay > today ? today : newestDay;
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return addMonths(monthOf(isoDay(next)), -1);
}

/**
 * The newest day a source really holds, from its count of rows on each day ({ "2026-11-14": 580, ... }). The newest
 * date in a feed is not that day: a feed holds mistyped dates, and one row dated the last day of a month would make a
 * half-published month look finished. So a day counts only if it holds at least a tenth of the usual day's rows (the
 * middle count of the newest 60 days that have any, none after `today`). A feed with a handful of rows a day has no
 * usual day to speak of, and every day counts. Null when no day does.
 */
export function frontierDay(byDay, today) {
  const days = Object.entries(byDay ?? {})
    .filter(([d, n]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today && Number.isInteger(n) && n > 0)
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .slice(0, 60);
  if (days.length === 0) return null;
  const counts = days.map(([, n]) => n).sort((a, b) => a - b);
  const usual = counts[Math.floor(counts.length / 2)];
  const least = Math.max(1, Math.ceil(usual / 10));
  const hit = days.find(([, n]) => n >= least);
  return hit ? hit[0] : null;
}

/**
 * The newest day a Socrata dataset really holds (see frontierDay): its count of rows on each of the newest 60 days
 * that have any, asked as two columns (a day and a number), never a row. `where` must keep out any day after today.
 * Returns { day, bytes }: the day, or "" when there is none, and the answer's own bytes to keep as a copy.
 */
export async function socrataNewestDay({ dataset, column, where, fetchImpl, label, now }) {
  const qs = new URLSearchParams({
    $select: `date_trunc_ymd(${column}) AS day, count(*) AS n`,
    $where: where,
    $group: "day",
    $order: "day DESC",
    $limit: "60",
  });
  const { bytes, json } = await getJson(`${dataset}?${qs}`, { fetchImpl, label });
  if (!Array.isArray(json))
    throw new JobFailure(`${label} answered with something that is not a list of days`);
  const byDay = {};
  for (const r of json) byDay[String(r.day ?? "").slice(0, 10)] = Number(r.n);
  return { day: frontierDay(byDay, isoDay(now)) ?? "", bytes };
}

/** The months where the rows received are not the number the source says it holds: [{ month, source, received }]. */
export function countMismatches(received, sourceCounts, months) {
  return months
    .map((month) => ({ month, source: sourceCounts[month] ?? 0, received: received[month] ?? 0 }))
    .filter((x) => x.source !== x.received);
}

/**
 * The months that would fall too far against what the database holds: [{ month, held, loaded, why }].
 * Any month already held: a fall to nothing, or by more than half, is refused (the newest two included, whose
 * incidents are still being added but never taken away that far). A settled month (older than the newest two)
 * is held to the 20% line as well.
 */
export function sharpDrops(loaded, held, months) {
  const settled = new Set(months.slice(0, Math.max(0, months.length - SETTLED_AFTER)));
  const out = [];
  for (const month of months) {
    const h = held[month] ?? 0;
    const l = loaded[month] ?? 0;
    if (h <= 0) continue;
    if (l === 0) out.push({ month, held: h, loaded: l, why: "to nothing" });
    else if (l < h * (1 - HARD_DROP))
      out.push({ month, held: h, loaded: l, why: "by more than half" });
    else if (settled.has(month) && l < h * (1 - SHARP_DROP))
      out.push({ month, held: h, loaded: l, why: "by more than 20%" });
  }
  return out;
}

const show = (list, a, b) =>
  list
    .slice(0, 6)
    .map((x) => `${x.month.slice(0, 7)} (${x[a]} against ${x[b]})`)
    .join(", ") + (list.length > 6 ? `, and ${list.length - 6} more` : "");

/**
 * Reads pages of rows from a source until one is short. `getPage(n)` gives { bytes } (the source's answer for
 * page n); `rowsOf(json)` gives the list of rows in it. Returns the rows and the untouched pages, kept as copies.
 */
export async function readPages({ getPage, rowsOf, pageSize, label }) {
  const files = [];
  const rows = [];
  for (let page = 0; ; page++) {
    const { bytes } = await getPage(page);
    let json;
    try {
      json = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new JobFailure(`${label} did not answer with JSON`);
    }
    const list = rowsOf(json);
    if (!Array.isArray(list))
      throw new JobFailure(`${label} answered with something that is not a list of rows`);
    files.push({ name: `page-${String(page + 1).padStart(4, "0")}.json`, bytes });
    rows.push(...list);
    if (list.length < pageSize) break;
  }
  return { rows, files };
}

/**
 * Builds a city's job from what is its own. `city`:
 *   source, label        the key in map.sources, and the source's host as a short name for messages
 *   mapping, areas       the city's mapping file and its areas file
 *   readRow(row)         { date: "2026-09-14", part } or null for a row with no real date. The time (if any) is not
 *                        returned: only the part of the day (or the shift)
 *   classify(row)        { dropped: "sexual", code } | { unmapped: true, code } | { type, code }
 *   coordinates(row)     [lat, lon] as the source gave them
 *   api.lastUpdated({ fetchImpl })            { updated (epoch seconds), file } the source's own "last updated" time
 *   api.rows({ fetchImpl, first, end, months }) { rows, files } the rows asked for, with the named columns only
 *   api.counts({ fetchImpl, first, end, months }) { counts: { "2026-09-01": n }, bytes } the source's own count by month
 *   firstMonth           optional. The first month the feed is complete from ("2025-01-01"); no earlier month is asked for
 *   api.newestDay({ fetchImpl })  optional. { day: "2026-11-14", file? } the newest day the source really holds
 *                        (frontierDay: a day with a tenth of the usual day's rows, so one mistyped date is not it). A month the
 *                        source has not reached the end of is not asked for (a feed published every two weeks or every
 *                        month would otherwise have its part-month loaded as if it were whole)
 *   Every api call is also given `now`, the run's own date (a file source picks its yearly files by it).
 *   outside(row)         optional. True for a row the source itself says happened outside the city: it is counted with
 *                        the rows outside the city's areas and never loaded, whatever its coordinates
 */
export function createCityFeed(city) {
  const { mapping, areas, label } = city;
  const areaOf = makeAreaOf(areas);
  const placesOf = makePlacesOf(mapping, areas);

  /** The rows received, counted by month, whatever they are (a dropped or unplaced row is still a row the source sent). */
  function receivedByMonth(rows, months) {
    const wanted = new Set(months);
    const out = Object.fromEntries(months.map((m) => [m, 0]));
    for (const r of rows) {
      const when = city.readRow(r);
      if (when && wanted.has(monthOf(when.date))) out[monthOf(when.date)]++;
    }
    return out;
  }

  /**
   * The incidents of the whole months `months` from the feed's rows. Each new row is built from named fields
   * only. Returns the rows, what was dropped and what could not be placed, and each month's count (the number
   * the loader is told to expect).
   */
  function convertRows(rows, months) {
    const wanted = new Set(months);
    const counts = Object.fromEntries(months.map((m) => [m, 0]));
    const out = [];
    const dropped = { [SEXUAL_LABEL]: 0, "a date outside the months asked": 0 };
    const unmapped = new Map();
    // "no usable place" is loaded, as a city incident with no area; "outside the city's areas" is not loaded.
    const unplaced = { "no usable place": 0, "outside the city's areas": 0 };
    for (const r of rows) {
      const when = city.readRow(r);
      if (!when || !wanted.has(monthOf(when.date))) {
        dropped["a date outside the months asked"]++;
        continue;
      }
      const t = city.classify(r);
      if (t.dropped) {
        dropped[SEXUAL_LABEL]++;
        continue;
      }
      if (t.unmapped) {
        unmapped.set(t.code, (unmapped.get(t.code) ?? 0) + 1);
        continue;
      }
      // The source itself says this row happened outside the city: not loaded, and counted.
      if (city.outside?.(r)) {
        unplaced["outside the city's areas"]++;
        continue;
      }
      const [rawLat, rawLon] = city.coordinates(r);
      const la = Number(rawLat);
      const lo = Number(rawLon);
      const area = areaOf(rawLat, rawLon);
      // A point that is a real place but not one of the city's areas is outside the city: not loaded, and counted.
      if (!area && Number.isFinite(la) && Number.isFinite(lo) && la > 1) {
        unplaced["outside the city's areas"]++;
        continue;
      }
      // No usable place at all (nothing, 0, -1, redacted): the incident is the city's, with no area. It is in the
      // city's total and in no area's.
      if (!area) unplaced["no usable place"]++;
      out.push({
        city: mapping.city.key,
        area: area ? area.key : null,
        on: when.date,
        part: when.part,
        type: t.type,
        cleared: null,
      });
      counts[monthOf(when.date)]++;
    }
    return {
      rows: out,
      months: counts,
      dropped,
      unmapped: [...unmapped]
        .map(([code, n]) => ({ code, rows: n }))
        .sort((a, b) => b.rows - a.rows),
      unplaced,
    };
  }

  async function fetchFeed({ client, fetchImpl, now, state, allowDrops }) {
    // The dataset's own "last updated" time (its publish date), and a stale copy is never loaded over a newer one.
    const meta = await city.api.lastUpdated({ fetchImpl, now });
    const updated = Number(meta.updated);
    if (!Number.isFinite(updated) || updated <= 0)
      throw new JobFailure(`${label} gave no time the data was last updated`);
    const publishedOn = isoDay(new Date(updated * 1000));
    if (state?.rowsUpdatedAt && updated < state.rowsUpdatedAt)
      throw new JobFailure(
        `${label} says the data was last updated before the copy we hold; an older copy is not loaded over a newer one`,
      );
    if (state?.rowsUpdatedAt && updated === state.rowsUpdatedAt)
      return {
        unchanged: true,
        note: `${label} has not updated the data since the last success`,
        publishedOn,
      };
    // The months to ask for. A feed that says how far it has got is never asked for a month it has not finished.
    let wholeThrough = null;
    let newestFile = null;
    if (city.api.newestDay) {
      const newest = await city.api.newestDay({ fetchImpl, now });
      wholeThrough = wholeThroughOf(newest?.day, now);
      if (!wholeThrough) throw new JobFailure(`${label} gave no newest day of its data`);
      newestFile = newest.file ?? null;
    }
    const months = monthsToLoad(state, now, { firstMonth: city.firstMonth ?? null, wholeThrough });
    if (months.length === 0)
      return {
        unchanged: true,
        note: `${label} has not finished a month that is not already loaded`,
        publishedOn,
      };
    const first = months[0];
    const end = addMonths(months[months.length - 1], 1);
    const span = { first, end, months, now };
    const files = newestFile ? [meta.file, newestFile] : [meta.file];
    const got = await city.api.rows({ fetchImpl, ...span });
    const rows = got.rows;
    files.push(...got.files);
    // 1. The rows must be the number the source says it holds. If they differ, ask for the count once more (the
    // feed may have moved between the two asks) before refusing.
    const received = receivedByMonth(rows, months);
    let source = await city.api.counts({ fetchImpl, ...span });
    let bad = countMismatches(received, source.counts, months);
    if (bad.length) {
      source = await city.api.counts({ fetchImpl, ...span });
      bad = countMismatches(received, source.counts, months);
    }
    files.push({ name: "source-counts.json", bytes: source.bytes });
    if (bad.length)
      throw new JobFailure(
        `the rows received are not the number ${label} says it holds: ${show(bad, "received", "source")}; nothing was loaded`,
      );
    // 3. A settled month must not fall sharply against what is held, unless a founder has looked.
    const converted = convertRows(rows, months);
    if (!allowDrops) {
      const held =
        (await client.rpc("map_incident_month_counts", {
          p_city: mapping.city.key,
          p_months: months,
        })) ?? {};
      const drops = sharpDrops(converted.months, held, months);
      if (drops.length)
        throw new JobFailure(
          `a month would hold far fewer incidents than we hold (${[...new Set(drops.map((d) => d.why))].join(", ")}): ${show(drops, "loaded", "held")}; nothing was loaded (a founder who has looked can run it again with the accept-drops switch)`,
        );
    }
    return { files, months, rows, converted, publishedOn, rowsUpdatedAt: updated };
  }

  function convert(fetched) {
    const c = fetched.converted ?? convertRows(fetched.rows, fetched.months);
    const newest = fetched.months[fetched.months.length - 1];
    return {
      places: placesOf(),
      populations: [],
      figures: [],
      incidents: { city: mapping.city.key, months: c.months, rows: c.rows },
      newestMonth: newest,
      counts: {
        read: fetched.rows.length,
        loaded: c.rows.length,
        months: fetched.months.length,
        // The record of a run says the sexual offences were dropped, and never how many: the number of rapes and
        // sexual assaults in a city's feed is itself a sensitive count (convertRows counts them, for the tests).
        dropped: { ...c.dropped, [SEXUAL_LABEL]: "dropped, not counted" },
        unmapped: { offences: c.unmapped.slice(0, 40), unplaced: c.unplaced },
      },
      // This feed is whole by construction (a month is loaded only when its rows matched the source's own count).
      months: { measures: receivedByMonth(fetched.rows, fetched.months), percent: 0 },
      next: { rowsUpdatedAt: fetched.rowsUpdatedAt ?? null },
    };
  }

  async function run({
    client,
    store,
    fetchImpl = fetch,
    now = new Date(),
    log = () => {},
    allowDrops = false,
  }) {
    return runSource(
      { client, store, now, log },
      {
        source: city.source,
        monthly: true,
        monthsPart: "city",
        fetch: (state) => fetchFeed({ client, fetchImpl, now, state, allowDrops }),
        convert,
      },
    );
  }

  return {
    areaOf,
    placesOf,
    receivedByMonth,
    convertRows,
    convert,
    fetchFeed,
    run,
    monthsToLoad,
    countMismatches,
    sharpDrops,
    wholeThroughOf,
    frontierDay,
  };
}
