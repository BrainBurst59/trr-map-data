// The San Francisco city feed job (the Sleuthr map documentation, "Built (more cities, 30 Nov 2026)" and the west
// coast cities of 5 Dec 2026): the San Francisco Police Department's "Police Department Incident Reports: 2018 to
// Present" on data.sfgov.org, dataset wg3w-h783, turned into the map's incidents for 36 months (D14), and the city's
// places.
//
// WHAT A ROW IS. The dataset has a row for each incident code of a report, and a supplement to a report adds rows for
// the same incident. So the job asks only for the initial reports (report type Initial, Coplogic Initial and Vehicle
// Initial) in every question it puts: the rows, the count by month and the newest day. Of those, the dataset's own row
// number was unique to each row on 5 Dec 2026, so a row is one recorded offence and each is counted once. That is asked
// of the source and never taken for granted: its own count by month is asked with the count of different row numbers
// beside it (an answer that is only two numbers, never a number itself), and a month where they differ is refused. The
// row number is never asked for as data.
//
// WHAT THIS JOB NEVER LETS THROUGH. The same rules as Seattle's (lib/city-feed.mjs). The dataset carries the incident
// number, the CAD number, the incident id, the intersection and its number, the report time, the resolution and much
// more. None of it is asked for. The job asks for eight things: the date and time the incident began, the department's
// incident code, category, subcategory and description (to map the offence and to find the sexual ones), the latitude
// and longitude, and the police district (only to see "Out of SF"). The time and the point are turned into a part of
// the day and an H3 level 8 area and dropped. The feed has no outcome field, so `cleared` is never stated.
//
// The department withholds reports that involve juveniles and records it marks confidential, which it says often
// include homicides, so Homicide and Manslaughter are left Unmapped (see mappings/city-san-francisco.json).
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
  socrataNewestDay,
  realDate,
  sharpDrops,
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

export const SOURCE = "city-san-francisco";
export const mapping = readMapping(import.meta.url, "city-san-francisco.json");
export const areas = readMapping(import.meta.url, "city-san-francisco-areas.json");

// The host answers from data.sfgov.org with a redirect to data.sf.gov; a plain fetch follows it.
const HOST = "data.sfgov.org";
const DATASET = `https://${HOST}/resource/wg3w-h783.json`;
const VIEW = `https://${HOST}/api/views/wg3w-h783.json`;
const PAGE = 50000;
/** The only things asked of the source. */
export const COLUMNS = [
  "incident_datetime",
  "incident_code",
  "incident_category",
  "incident_subcategory",
  "incident_description",
  "latitude",
  "longitude",
  "police_district",
];

/** The kinds of report that are the first report of an incident; supplements are never asked for. */
const INITIAL = "report_type_description in ('Initial','Coplogic Initial','Vehicle Initial')";

/** Text compared without capitals, accents or repeated spaces. */
export const plain = (t) =>
  String(t ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const sexualWords = new RegExp(mapping.sexual_words, "i");

/**
 * The date and the part of the day of the feed's incident_datetime ("2026-09-14T21:57:00.000", a floating time). A time
 * of exactly 00:00, or none, is the feed's unknown time: "not stated". Returns null for something that is not a date.
 * The time itself is not returned.
 */
export function dateAndPart(stamp) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/.exec(
    String(stamp ?? "").trim(),
  );
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  const date = realDate(y, mo, d);
  if (!date) return null;
  if (hh === undefined || (hh === "00" && mm === "00" && (ss === undefined || ss === "00")))
    return { date, part: "not_stated" };
  return { date, part: partOfHour(Number(hh)) };
}

/**
 * The offence of a feed row by its subcategory; `unmapped` for a subcategory the table does not know; `dropped` for a
 * sexual offence (by its code, its category, or any of the words over the category, subcategory and description).
 */
export function typeOf(row) {
  // A code is five digits ("04144"); one that has lost its leading zeros is the same code.
  const digits = String(row.incident_code ?? "").trim();
  const code = /^\d{1,5}$/.test(digits) ? digits.padStart(5, "0") : digits;
  const category = plain(row.incident_category);
  const sub = plain(row.incident_subcategory);
  const words = `${row.incident_category ?? ""} ${row.incident_subcategory ?? ""} ${row.incident_description ?? ""}`;
  if (
    mapping.sexual.includes(code) ||
    mapping.sexual_categories.some((c) => category.startsWith(c)) ||
    sexualWords.test(words)
  )
    return { dropped: "sexual", code: sub };
  const base = mapping.map[sub];
  if (!base) {
    const shown = String(row.incident_subcategory ?? "").trim();
    // A subcategory called "Other" says nothing alone: it is listed with its category.
    const label = !shown
      ? "(none)"
      : sub === "other"
        ? `Other (${String(row.incident_category ?? "").trim() || "no category"})`
        : shown;
    return { unmapped: true, code: label };
  }
  return { type: base, code: sub };
}

/** The department says the incident was outside the city: counted with the points outside the areas, never loaded. */
export const outside = (row) => plain(row.police_district) === "out of sf";

/** Today and tomorrow as days, from the run's own date: nothing the feed says is in the future is believed. */
const tomorrowOf = (now) => {
  const d = new Date(`${isoDay(now)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return isoDay(d);
};

const whereOf = ({ first, end }) =>
  `${INITIAL} AND incident_datetime >= '${first}' AND incident_datetime < '${end}'`;

/**
 * The source's own count of rows in each month, with the count of different row numbers beside it. The answer is two
 * numbers a month and never one of the numbers.
 */
async function sourceCounts({ fetchImpl, where }) {
  const qs = new URLSearchParams({
    $select: "date_trunc_ym(incident_datetime) AS m, count(*) AS n, count(distinct row_id) AS d",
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
  readRow: (r) => dateAndPart(r.incident_datetime),
  classify: typeOf,
  coordinates: (r) => [r.latitude, r.longitude],
  outside,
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
     * The newest day the initial reports really reach, never one after today, and never a day that holds only a
     * mistyped date or two (lib/city-feed.mjs, frontierDay). The answer's own bytes are kept as a copy.
     */
    async newestDay({ fetchImpl, now }) {
      const { day, bytes } = await socrataNewestDay({
        dataset: DATASET,
        column: "incident_datetime",
        where: `${INITIAL} AND incident_datetime < '${tomorrowOf(now)}'`,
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
            $order: "incident_datetime,:id",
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
