// The Dallas city feed job (the Sleuthr map documentation, "Built (more cities, 30 Nov 2026)"): the Dallas Police
// Department's "Police Incidents" (RMS incidents from June 2014) on www.dallasopendata.com, dataset qv6i-rri7, turned
// into the map's incidents for 36 months (D14), and the city's places.
//
// WHAT A ROW IS. The dataset has a row for each offence of a report, and the same report with two offences has two
// rows; it also records the person involved in each (victim, registered owner, owner). On 30 Nov 2026 every row had
// its own incident-and-offence number, so a row is one recorded offence and each is counted once, as Seattle's are.
// That is asked of the source and never taken for granted: the source's own count by month is asked with the count of
// different incident-and-offence numbers beside it (an answer that is only two numbers, never a number itself), and a
// month where they differ is refused, because a person repeated on a row would otherwise count an offence twice.
//
// WHAT THIS JOB NEVER LETS THROUGH. The same rules as Seattle's (lib/city-feed.mjs). The dataset carries the
// incident number, the street address and apartment, the victim's race, ethnicity and sex, the responding and
// reporting officers' names and badges, the call numbers, the narrative ("mo") and much more. None of it is asked
// for. The job asks for five things: the date and time of the start of the occurrence, the NIBRS offence code, the
// offence's name (to find the sexual ones), and the latitude and longitude, taken as two numbers out of the
// geocoded column so the street address that column also holds never leaves the source. The time and the point are
// turned into a part of the day and an H3 level 8 area and dropped. The feed has no outcome field, so `cleared` is
// never stated.
import { JobFailure } from "./load.mjs";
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
};

export const SOURCE = "city-dallas";
export const mapping = readMapping(import.meta.url, "city-dallas.json");
export const areas = readMapping(import.meta.url, "city-dallas-areas.json");

const HOST = "www.dallasopendata.com";
const DATASET = `https://${HOST}/resource/qv6i-rri7.json`;
const VIEW = `https://${HOST}/api/views/qv6i-rri7.json`;
const PAGE = 50000;
/**
 * The only things asked of the source, as the select list names them. The last two are the two numbers of the
 * geocoded column: asking for the column itself would bring its street address.
 */
export const COLUMNS = [
  "date1",
  "time1",
  "nibrs_code",
  "offincident",
  "geocoded_column.latitude AS la",
  "geocoded_column.longitude AS lo",
];

const sexualWords = new RegExp(mapping.sexual_words, "i");

/**
 * The date and the part of the day of the feed's date1 ("2026-09-11 00:00:00.0000000", a date) and time1 ("06:13").
 * A time of exactly 00:00, or none, is the feed's unknown time: "not stated". Returns null for something that is not a
 * date. The time itself is not returned.
 */
export function dateAndPart(day, time) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T][\d:.]*)?$/.exec(String(day ?? "").trim());
  if (!m) return null;
  const date = realDate(m[1], m[2], m[3]);
  if (!date) return null;
  const t = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(time ?? "").trim());
  if (!t) return { date, part: "not_stated" };
  const hh = Number(t[1]);
  if (hh === 0 && t[2] === "00") return { date, part: "not_stated" };
  return { date, part: partOfHour(hh) };
}

/** The offence or kind of a feed row; `unmapped` for a code the table does not know; `dropped` for a sexual offence. */
export function typeOf(row) {
  const code = String(row.nibrs_code ?? "")
    .trim()
    .toUpperCase();
  if (mapping.sexual.includes(code) || sexualWords.test(String(row.offincident ?? "")))
    return { dropped: "sexual", code };
  const base = mapping.map[code];
  if (!base) return { unmapped: true, code: code || "(none)" };
  return { type: base, code };
}

// The text dates compare by their first characters: "2026-09-11 00:00:00.0000000" is on or after "2026-09-01".
const whereOf = ({ first, end }) => `date1 >= '${first}' AND date1 < '${end}'`;

/**
 * The source's own count of rows in each month, with the count of different incident-and-offence numbers beside
 * it. The answer is two numbers a month and never one of the numbers.
 */
async function sourceCounts({ fetchImpl, where }) {
  const qs = new URLSearchParams({
    $select: "substring(date1, 1, 7) AS m, count(*) AS n, count(distinct servnumid) AS d",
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
    const m = `${String(r.m ?? "")}-01`;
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
  readRow: (r) => dateAndPart(r.date1, r.time1),
  classify: typeOf,
  coordinates: (r) => [r.la, r.lo],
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
    rows: ({ fetchImpl, ...span }) =>
      readPages({
        label: HOST,
        pageSize: PAGE,
        rowsOf: (json) => json,
        getPage: (page) => {
          const qs = new URLSearchParams({
            $select: COLUMNS.join(", "),
            $where: whereOf(span),
            $order: "date1,:id",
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
