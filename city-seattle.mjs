// The city feed job (the Sleuthr map documentation, stage (g)): the Seattle Police Department's
// "SPD Crime Data: 2008-Present" on data.seattle.gov (D11), turned into the map's incidents for 36
// months (D14), and the city's places.
//
// WHAT THIS JOB NEVER LETS THROUGH. The loader takes a date, a part of the day, an offence or kind, an
// area and whether it was cleared, and nothing else. This job:
//   * asks the source for only the columns it needs (never a report number, an offence id or a block
//     address: they are not requested, so they never leave data.seattle.gov), and drops anything else a
//     row carries all the same, by building each new row from named fields rather than copying;
//   * works out the incident's H3 level 8 area (D11) from its coordinates, then drops the coordinates;
//   * works out the part of the day from the time (the co-founder's choice), then drops the time;
//   * drops every sexual offence (NIBRS 11A to 11D, and the two non-forcible sex offences 36A and 36B)
//     before anything is counted, whatever its other fields say;
//   * counts, and lists in the run's result, what it could not place or map: nothing is hidden.
// The feed has no outcome field, so `cleared` is never stated.
//
// It asks for everything since the last success: the whole of every month still provisional (the last
// three) and any month not loaded yet, never "the last hour", and only whole months that are over.
//
// WHAT IT NEVER LETS REPLACE GOOD MONTHS (stage (g) review, item 2). A month is replaced whole, so a short
// answer would empty it. Before anything is loaded:
//   1. the source is asked for its own count of incidents by month (a separate grouped query to the same
//      dataset, which asks for no row), and the rows received must match it, month by month. A month the
//      source counts but the answer lacks, or holds fewer of, refuses the whole run;
//   2. the dataset's own "last updated" time must not be older than the one already loaded (a stale copy
//      of the feed), and a feed not updated since the last success is skipped;
//   3. a month already held that would fall to nothing or by more than half (any month, the newest two
//      included), or a month older than the newest two that would hold more than 20% fewer incidents than the
//      database already holds for it, refuses the whole run, unless a founder runs the job with the
//      accept-drops switch after looking (a department can really remove records).
// The month's declared count is then the number this job loads from rows that matched the source's count.
import { JobFailure, monthOf } from "./load.mjs";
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

export const SOURCE = "city-seattle";
export const mapping = readMapping(import.meta.url, "city-seattle.json");
export const areas = readMapping(import.meta.url, "city-seattle-areas.json");

const DATASET = "https://data.seattle.gov/resource/tazs-3rd5.json";
const VIEW = "https://data.seattle.gov/api/views/tazs-3rd5.json";
const PAGE = 50000;
const LABEL = "data.seattle.gov";
/** The only columns asked of the source. */
export const COLUMNS = [
  "offense_date",
  "nibrs_offense_code",
  "latitude",
  "longitude",
  "shooting_type_group",
];

/**
 * The date and the part of the day of the feed's `offense_date` ("2026-09-14T21:57:00.000"). A time of
 * exactly midnight, or none, is the feed's unknown time: "not stated", never put in the night. Returns
 * null for something that is not a date. The time itself is not returned.
 */
export function dateAndPart(stamp) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?)?$/.exec(
    String(stamp ?? ""),
  );
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  const date = realDate(y, mo, d);
  if (!date) return null;
  if (hh === undefined || (hh === "00" && mm === "00" && ss === "00"))
    return { date, part: "not_stated" };
  return { date, part: partOfHour(Number(hh)) };
}

/** The offence or kind of a feed row; `unmapped` for a code the table does not know; `dropped` for a sexual offence. */
export function typeOf(row) {
  const code = String(row.nibrs_offense_code ?? "")
    .trim()
    .toUpperCase();
  if (mapping.sexual.includes(code)) return { dropped: "sexual", code };
  const base = mapping.map[code];
  if (!base) return { unmapped: true, code: code || "(none)" };
  const shooting = String(row.shooting_type_group ?? "").startsWith("Shooting");
  return { type: shooting && mapping.firearm[code] ? mapping.firearm[code] : base, code };
}

/** The source's own count of incidents in each month, from a grouped query that asks for no row. */
async function sourceCounts({ fetchImpl, where }) {
  const qs = new URLSearchParams({
    $select: "date_trunc_ym(offense_date) AS m, count(*) AS n",
    $where: where,
    $group: "m",
    $order: "m",
    $limit: "200",
  });
  const { bytes, json } = await getJson(`${DATASET}?${qs}`, { fetchImpl, label: LABEL });
  if (!Array.isArray(json))
    throw new JobFailure(`${LABEL} answered with something that is not a list of counts`);
  const out = {};
  for (const r of json) {
    const m = monthOf(String(r.m ?? "").slice(0, 10));
    const n = Number(r.n);
    if (!/^\d{4}-\d{2}-01$/.test(m) || !Number.isInteger(n) || n < 0)
      throw new JobFailure(`${LABEL} gave a count that is not a month and a number`);
    out[m] = (out[m] ?? 0) + n;
  }
  return { counts: out, bytes };
}

const whereOf = ({ first, end }) =>
  `offense_date >= '${first}T00:00:00' AND offense_date < '${end}T00:00:00'`;

const feed = createCityFeed({
  source: SOURCE,
  label: LABEL,
  mapping,
  areas,
  readRow: (r) => dateAndPart(r.offense_date),
  classify: typeOf,
  coordinates: (r) => [r.latitude, r.longitude],
  api: {
    async lastUpdated({ fetchImpl }) {
      const view = await getJson(VIEW, { fetchImpl, label: LABEL });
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
        label: LABEL,
        pageSize: PAGE,
        rowsOf: (json) => json,
        getPage: (page) => {
          const qs = new URLSearchParams({
            $select: COLUMNS.join(","),
            $where: whereOf(span),
            $order: "offense_date,:id",
            $limit: String(PAGE),
            $offset: String(page * PAGE),
          });
          return getBytes(`${DATASET}?${qs}`, { fetchImpl, label: LABEL });
        },
      }),
    counts: ({ fetchImpl, ...span }) => sourceCounts({ fetchImpl, where: whereOf(span) }),
  },
});

export const { areaOf, placesOf, receivedByMonth, convertRows, convert, run } = feed;
