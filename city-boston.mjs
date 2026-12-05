// The Boston city feed job (the Sleuthr map documentation, "Built (more cities, 30 Nov 2026)"): the Boston Police
// Department's "Crime Incident Reports (August 2015 - To Date) (Source: New System)" on data.boston.gov, the file
// "2023 to Present", turned into the map's incidents for 36 months (D14), and the city's places.
//
// A row of this feed is one recorded offence of an incident. This job counts each row once, as Seattle's counts
// each of its rows, and never asks for the incident number that would say which rows belong together.
//
// WHAT THIS JOB NEVER LETS THROUGH. The same rules as Seattle's (lib/city-feed.mjs). It asks for six columns: the
// time the incident occurred, the offence code and its description, whether a shooting was involved, and the
// latitude and longitude. It never asks for the incident number, the street, the reporting area or district, the
// "Location" text, or anything else. The time and the point are turned into a part of the day and an H3 level 8
// area and dropped; every sexual offence is dropped by code and by the words of its description before anything
// is counted. The feed has no outcome field, so `cleared` is never stated.
import { JobFailure } from "./load.mjs";
import {
  createCityFeed,
  partOfHour,
  readMapping,
  realDate,
  HARD_DROP,
  KEPT_MONTHS,
  PROVISIONAL_MONTHS,
  SETTLED_AFTER,
  SHARP_DROP,
  countMismatches,
  monthsToLoad,
  sharpDrops,
} from "./lib/city-feed.mjs";
import { ckanLastModified, ckanPages, ckanSql, monthCounts } from "./lib/ckan.mjs";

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

export const SOURCE = "city-boston";
export const mapping = readMapping(import.meta.url, "city-boston.json");
export const areas = readMapping(import.meta.url, "city-boston-areas.json");

const HOST = "data.boston.gov";
/** "Crime Incident Reports - 2023 to Present" (36 months run from November 2023, so this one file holds them). */
const RESOURCE = "b973d8cb-eeb2-4e7e-99da-c92938efc9c0";
const PAGE = 30000;
/** The only columns asked of the source. */
export const COLUMNS = [
  "OCCURRED_ON_DATE",
  "OFFENSE_CODE",
  "OFFENSE_DESCRIPTION",
  "SHOOTING",
  "Lat",
  "Long",
];

const sexualWords = new RegExp(mapping.sexual_words, "i");

/**
 * The date and the part of the day of the feed's OCCURRED_ON_DATE ("2026-09-14 21:57:00+00": the local wall-clock
 * time, written with a zone that does not apply). A time of exactly midnight, or none, is the feed's unknown time:
 * "not stated". Returns null for something that is not a date. The time itself is not returned.
 */
export function dateAndPart(stamp) {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(
      String(stamp ?? "").trim(),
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
  const code = String(row.OFFENSE_CODE ?? "").trim();
  if (mapping.sexual.includes(code) || sexualWords.test(String(row.OFFENSE_DESCRIPTION ?? "")))
    return { dropped: "sexual", code };
  const base = mapping.map[code];
  if (!base) return { unmapped: true, code: code || "(none)" };
  const shooting = String(row.SHOOTING ?? "").trim() === "1";
  return { type: shooting && mapping.firearm[code] ? mapping.firearm[code] : base, code };
}

const table = `"${RESOURCE}"`;
const whereOf = ({ first, end }) =>
  `"OCCURRED_ON_DATE" >= '${first}' AND "OCCURRED_ON_DATE" < '${end}'`;
const select = COLUMNS.map((c) => `"${c}"`).join(", ");

const feed = createCityFeed({
  source: SOURCE,
  label: HOST,
  mapping,
  areas,
  readRow: (r) => dateAndPart(r.OCCURRED_ON_DATE),
  classify: typeOf,
  coordinates: (r) => [r.Lat, r.Long],
  api: {
    lastUpdated: ({ fetchImpl }) =>
      ckanLastModified({ host: HOST, resource: RESOURCE, fetchImpl, label: HOST }),
    // The order is by the table's own row number, which is never asked for, so a page is the same page twice.
    rows: ({ fetchImpl, ...span }) =>
      ckanPages({
        host: HOST,
        label: HOST,
        fetchImpl,
        pageSize: PAGE,
        sqlFor: (limit, offset) =>
          `SELECT ${select} FROM ${table} WHERE ${whereOf(span)} ORDER BY "_id" LIMIT ${limit} OFFSET ${offset}`,
      }),
    // The source's own count by month, with the count of different (incident, offence code) pairs beside it: two numbers,
    // never a value. A row is one offence of an incident, so the two agree; a month where they do not is refused, because
    // a repeated row would count an offence twice. (The incident number is named only inside this count.)
    async counts({ fetchImpl, ...span }) {
      const { bytes, records } = await ckanSql({
        host: HOST,
        label: HOST,
        fetchImpl,
        sql: `SELECT left("OCCURRED_ON_DATE", 7) AS m, count(*) AS n, count(distinct ("INCIDENT_NUMBER" || '|' || "OFFENSE_CODE")) AS d FROM ${table} WHERE ${whereOf(span)} GROUP BY 1 ORDER BY 1`,
      });
      if (records.length > 200) throw new JobFailure(`${HOST} gave too many months`);
      for (const r of records)
        if (Number(r.d) !== Number(r.n))
          throw new JobFailure(
            `${HOST} holds rows that are not one for each offence in ${String(r.m)}; the job counts a row once, so nothing was loaded`,
          );
      return { counts: monthCounts(records, HOST), bytes };
    },
  },
});

export const { areaOf, placesOf, receivedByMonth, convertRows, convert, fetchFeed, run } = feed;
