// The Los Angeles city feed job (the Sleuthr map documentation, "Built (more cities, 30 Nov 2026)" and the west coast
// cities of 5 Dec 2026): the Los Angeles Police Department's "LAPD NIBRS Offenses Dataset" on data.lacity.org, dataset
// k7nn-b2ep, turned into the map's incidents (from January 2025, the first month the dataset is whole, to the newest
// month the department has finished), and the city's places.
//
// WHAT A ROW IS. The dataset has a row for each NIBRS offence of a case, and a case with two offences has two rows. On
// 5 Dec 2026 every row had its own offence number (uniquenibrno), so a row is one recorded offence and each is counted
// once, as Dallas's are. That is asked of the source and never taken for granted: its own count by month is asked with
// the count of different offence numbers beside it (an answer that is only two numbers, never a number itself), and a
// month where they differ is refused. The number is never asked for as data.
//
// WHAT THIS JOB NEVER LETS THROUGH. The same rules as Seattle's (lib/city-feed.mjs). The dataset carries the case
// number, the offence number, the hundred-block address, the weapon, the kind of place, the case's status, the number
// of victims, whether a victim was shot and a set of flags (domestic violence, hate crime, gang, homeless victim,
// suspect or arrestee). None of it is asked for. The job asks for six things: the date and the time the offence began,
// the NIBRS offence code, the offence's name (to find the sexual ones), and the latitude and longitude, which the
// department has already rounded to the hundred block. The time and the point are turned into a part of the day and an
// H3 level 8 area and dropped. The feed has no outcome field, so `cleared` is never stated.
//
// WHEN A MONTH IS WHOLE. The department updates about every two weeks and is about ten days behind, so a month is asked
// for only once the newest day it holds is the last day of that month. A date after today (the dataset holds a few
// dirty dates, back to 1800 and forward) is never believed, and the question that finds the newest day is bounded by
// the run's own date; the questions for the rows are bounded by the months asked for.
import { JobFailure, isoDay, monthOf } from "./load.mjs";
import { getBytes, getJson } from "./lib/http.mjs";
import {
  HARD_DROP,
  KEPT_MONTHS,
  PROVISIONAL_MONTHS,
  SETTLED_AFTER,
  SHARP_DROP,
  countMismatches,
  createCityFeed,
  monthsToLoad,
  partOfHour,
  readMapping,
  readPages,
  realDate,
  sharpDrops,
  socrataNewestDay,
  wholeThroughOf,
} from "./lib/city-feed.mjs";

export {
  HARD_DROP,
  KEPT_MONTHS,
  PROVISIONAL_MONTHS,
  SETTLED_AFTER,
  SHARP_DROP,
  countMismatches,
  monthsToLoad,
  partOfHour,
  sharpDrops,
  wholeThroughOf,
};

export const SOURCE = "city-los-angeles";
export const mapping = readMapping(import.meta.url, "city-los-angeles.json");
export const areas = readMapping(import.meta.url, "city-los-angeles-areas.json");

const HOST = "data.lacity.org";
const DATASET = `https://${HOST}/resource/k7nn-b2ep.json`;
const VIEW = `https://${HOST}/api/views/k7nn-b2ep.json`;
const PAGE = 50000;
/** The dataset is whole only from January 2025 (see the mapping's notes). */
const FIRST_MONTH = "2025-01-01";
/** The only things asked of the source. */
export const COLUMNS = [
  "date_occ",
  "time_occ",
  "nibr_code",
  "nibr_description",
  "hndrdth_lat",
  "hndrdth_lon",
];

const sexualWords = new RegExp(mapping.sexual_words, "i");

/**
 * The date and the part of the day of the feed's date_occ ("2026-09-14T00:00:00.000", a date) and time_occ ("2157",
 * hours and minutes). A time of exactly 0000, none, or one that is not a time is the feed's unknown time: "not stated". Returns null for
 * something that is not a date. The time itself is not returned.
 */
export function dateAndPart(day, time) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]*)?$/.exec(String(day ?? "").trim());
  if (!m) return null;
  const date = realDate(m[1], m[2], m[3]);
  if (!date) return null;
  // "2157", "21:57", or the same with its leading zeros lost ("930" is 09:30).
  const text = String(time ?? "")
    .trim()
    .replace(":", "");
  if (!/^\d{1,4}$/.test(text)) return { date, part: "not_stated" };
  const n = Number(text);
  const hour = Math.floor(n / 100);
  if (n === 0 || hour > 23 || n % 100 > 59) return { date, part: "not_stated" };
  return { date, part: partOfHour(hour) };
}

/** The offence of a feed row; `unmapped` for a code the table does not know; `dropped` for a sexual offence. */
export function typeOf(row) {
  const code = String(row.nibr_code ?? "")
    .trim()
    .toUpperCase();
  if (mapping.sexual.includes(code) || sexualWords.test(String(row.nibr_description ?? "")))
    return { dropped: "sexual", code };
  const base = mapping.map[code];
  if (!base) return { unmapped: true, code: code || "(none)" };
  return { type: base, code };
}

const tomorrowOf = (now) => {
  const d = new Date(`${isoDay(now)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return isoDay(d);
};

const whereOf = ({ first, end }) => `date_occ >= '${first}' AND date_occ < '${end}'`;

/**
 * The source's own count of rows in each month, with the count of different offence numbers beside it. The answer is
 * two numbers a month and never one of the numbers.
 */
async function sourceCounts({ fetchImpl, where }) {
  const qs = new URLSearchParams({
    $select: "date_trunc_ym(date_occ) AS m, count(*) AS n, count(distinct uniquenibrno) AS d",
    $where: where,
    $group: "m",
    $order: "m",
    $limit: "200",
  });
  const { bytes, json } = await getJson(`${DATASET}?${qs}`, { fetchImpl, label: HOST });
  if (!Array.isArray(json))
    throw new JobFailure(`${HOST} answered with something that is not a list of counts`);
  const out = {};
  for (const r of json) {
    const m = monthOf(String(r.m ?? "").slice(0, 10));
    const n = Number(r.n);
    const d = Number(r.d);
    if (!/^\d{4}-\d{2}-01$/.test(m) || !Number.isInteger(n) || n < 0 || !Number.isInteger(d))
      throw new JobFailure(`${HOST} gave a count that is not a month and a number`);
    if (d !== n)
      throw new JobFailure(
        `${HOST} holds rows that are not one for each offence in ${m.slice(0, 7)}; the job counts a row once, so nothing was loaded`,
      );
    out[m] = (out[m] ?? 0) + n;
  }
  return { counts: out, bytes };
}

const feed = createCityFeed({
  source: SOURCE,
  label: HOST,
  mapping,
  areas,
  firstMonth: FIRST_MONTH,
  readRow: (r) => dateAndPart(r.date_occ, r.time_occ),
  classify: typeOf,
  coordinates: (r) => [r.hndrdth_lat, r.hndrdth_lon],
  api: {
    async lastUpdated({ fetchImpl }) {
      const view = await getJson(VIEW, { fetchImpl, label: HOST });
      const updated = Number(view.json?.rowsUpdatedAt);
      return {
        updated,
        file: {
          name: "view-metadata-time.json",
          bytes: Buffer.from(JSON.stringify({ rowsUpdatedAt: updated })),
        },
      };
    },
    /**
     * The newest day the data really reaches: never after today, and never a day that holds only a mistyped date or
     * two (the dataset has dirty dates; lib/city-feed.mjs, frontierDay).
     */
    async newestDay({ fetchImpl, now }) {
      const { day, bytes } = await socrataNewestDay({
        dataset: DATASET,
        column: "date_occ",
        where: `date_occ >= '${FIRST_MONTH}' AND date_occ < '${tomorrowOf(now)}'`,
        fetchImpl,
        label: HOST,
        now,
      });
      return { day, file: { name: "newest-day.json", bytes } };
    },
    rows: ({ fetchImpl, ...span }) =>
      readPages({
        label: HOST,
        pageSize: PAGE,
        rowsOf: (json) => json,
        getPage: (page) => {
          const qs = new URLSearchParams({
            $select: COLUMNS.join(", "),
            $where: whereOf(span),
            $order: "date_occ,:id",
            $limit: String(PAGE),
            $offset: String(page * PAGE),
          });
          return getBytes(`${DATASET}?${qs}`, { fetchImpl, label: HOST });
        },
      }),
    counts: ({ fetchImpl, ...span }) => sourceCounts({ fetchImpl, where: whereOf(span) }),
  },
});

export const { areaOf, placesOf, receivedByMonth, convertRows, convert, fetchFeed, run } = feed;
