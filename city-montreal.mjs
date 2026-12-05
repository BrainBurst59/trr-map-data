// The Montréal city feed job (the Sleuthr map documentation, "Built (more cities, 30 Nov 2026)"): the Service de
// police de la Ville de Montréal's "Actes criminels" on donnees.montreal.ca, turned into the map's incidents for 36
// months (D14), and the city's places. The data is in French; the map shows its own English type names.
//
// WHAT A ROW IS. One event, with the most serious offence of the event when there were several (the dataset's own
// methodology says so). The dataset has no record number, address or person at all: six columns besides the
// internal row number, which is never asked for. The job asks for five: the category, the date, the shift, and the
// latitude and longitude. The point the dataset gives is already moved to an intersection of the street.
//
// THE TIME. Montréal records no time, only the shift (quart) of the report: jour (8:01 to 16:00), soir (16:01 to
// midnight) and nuit (0:01 to 8:00). The job sends the shift as the part of the day (shift_day, shift_evening,
// shift_night), as Montréal gives it, and a missing or unknown shift as "not stated". The date is the day the event
// was reported to the SPVM, not the day it happened.
//
// The same rules as Seattle's for the rest (lib/city-feed.mjs).
import { JobFailure } from "./load.mjs";
import {
  HARD_DROP,
  KEPT_MONTHS,
  PROVISIONAL_MONTHS,
  SETTLED_AFTER,
  SHARP_DROP,
  countMismatches,
  createCityFeed,
  monthsToLoad,
  readMapping,
  realDate,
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
  sharpDrops,
};

export const SOURCE = "city-montreal";
export const mapping = readMapping(import.meta.url, "city-montreal.json");
export const areas = readMapping(import.meta.url, "city-montreal-areas.json");

const HOST = "donnees.montreal.ca";
const RESOURCE = "c6f482bf-bf0f-4960-8b2f-9982c211addd";
const PAGE = 30000;
/** The only columns asked of the source. */
export const COLUMNS = ["CATEGORIE", "DATE", "QUART", "LATITUDE", "LONGITUDE"];

const sexualWords = new RegExp(mapping.sexual_words, "i");

/** A French word or phrase without accents or capitals, so "Vols qualifiés" and "vols qualifies" are the same. */
export const plain = (text) =>
  String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const SHIFTS = { jour: "shift_day", soir: "shift_evening", nuit: "shift_night" };

/** The shift of the feed's QUART: jour, soir or nuit; anything else is "not stated". */
export function shiftOf(quart) {
  return SHIFTS[plain(quart)] ?? "not_stated";
}

/**
 * The date and the shift of the feed's DATE ("2026-09-14") and QUART. Returns null for something that is not a
 * date. There is no time to return.
 */
export function dateAndPart(day, quart) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? "").trim());
  if (!m) return null;
  const date = realDate(m[1], m[2], m[3]);
  return date ? { date, part: shiftOf(quart) } : null;
}

/** The offence or kind of a feed row; `unmapped` for a category the table does not know; `dropped` for a sexual one. */
export function typeOf(row) {
  const code = plain(row.CATEGORIE);
  if (mapping.sexual.includes(code) || sexualWords.test(code)) return { dropped: "sexual", code };
  const base = mapping.map[code];
  if (!base) return { unmapped: true, code: code || "(none)" };
  return { type: base, code };
}

const table = `"${RESOURCE}"`;
const whereOf = ({ first, end }) => `"DATE" >= '${first}' AND "DATE" < '${end}'`;
const select = COLUMNS.map((c) => `"${c}"`).join(", ");

const feed = createCityFeed({
  source: SOURCE,
  label: HOST,
  mapping,
  areas,
  readRow: (r) => dateAndPart(r.DATE, r.QUART),
  classify: typeOf,
  coordinates: (r) => [r.LATITUDE, r.LONGITUDE],
  api: {
    lastUpdated: ({ fetchImpl }) =>
      ckanLastModified({ host: HOST, resource: RESOURCE, fetchImpl, label: HOST }),
    rows: ({ fetchImpl, ...span }) =>
      ckanPages({
        host: HOST,
        label: HOST,
        fetchImpl,
        pageSize: PAGE,
        sqlFor: (limit, offset) =>
          `SELECT ${select} FROM ${table} WHERE ${whereOf(span)} ORDER BY "_id" LIMIT ${limit} OFFSET ${offset}`,
      }),
    async counts({ fetchImpl, ...span }) {
      const { bytes, records } = await ckanSql({
        host: HOST,
        label: HOST,
        fetchImpl,
        sql: `SELECT left("DATE", 7) AS m, count(*) AS n FROM ${table} WHERE ${whereOf(span)} GROUP BY 1 ORDER BY 1`,
      });
      if (records.length > 200) throw new JobFailure(`${HOST} gave too many months`);
      return { counts: monthCounts(records, HOST), bytes };
    },
  },
});

export const { areaOf, placesOf, receivedByMonth, convertRows, convert, fetchFeed, run } = feed;
