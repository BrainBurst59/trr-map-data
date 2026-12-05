// The Portland city feed job (the Sleuthr map documentation, "Built (west coast cities, 5 Dec 2026)"): the Portland
// Police Bureau's "Reported Crime Data" (portland.gov, the yearly offence files the bureau serves from Tableau Public),
// turned into the map's incidents for 36 months (D14), and the city's places.
//
// WHAT THE SOURCE IS. A whole CSV file for each year (New_Offense_Data_2020 to the current year, 10 to 15 MB each),
// published about once a month. There is no way to ask it a question, it has no count of its own, and the server sends
// neither an ETag nor a Last-Modified. So the shared file reader (lib/city-files.mjs) downloads each file TWICE (the
// second time when the counts are checked) and loads nothing unless the two are byte for byte the same (SHA-256), and
// it reduces every row at once to the seven columns below.
//
// WHICH FILE HOLDS WHICH DATE. Observed on 5 Dec 2026: the files are bucketed by the day an offence was REPORTED
// (ReportDate): every row of each of the files 2023 to 2026 has a ReportDate in that file's year, while OccurDate,
// the day the offence happened, runs back years (the 2026 file holds 48,072 offences from 2026, 970 from 2025 and 80
// from 2024). The map dates an incident by the day it happened (OccurDate), so an offence reported in a later year than
// it happened is in a later file than its month suggests. The files read are therefore every one from the first month
// asked for's year through the current year's. The bureau publishes a month about 30 days after it ends, so the
// current year's file cannot exist before about March: only that one may be missing, and only through June, which
// leaves room for a late start to the year (the host answers 404 for a file that is not there; any other missing
// file is a failure, and so is the current year's from July on). If the newest file there is goes missing after it
// was loaded, the newest ReportDate found is older than the one held, and the shared layer refuses that as an older
// copy.
//
// HOW FAR IT HAS PUBLISHED. The bureau publishes a month about 30 days after it ends. The newest ReportDate in the
// newest file says how far it has got (31 Oct 2026 on 5 Dec 2026), and a month is asked for only once the bureau has
// published through its last day. The job's "last updated" time is that newest ReportDate (midnight, UTC).
//
// WHAT A ROW IS. One type of offence within a case (the file's OffenseCount is ignored: each row is counted once).
// There is no row number, and identical rows exist: they are counted as the file has them. The rows also hold the case
// number, the address, the neighbourhood, the council district and the point as a state-plane X and Y; none of that is
// kept: the job keeps the seven columns in COLUMNS, built into new rows at the door. OccurTime is a whole number HHMM
// with its leading zeros lost ("30" is 00:30, "930" is 09:30) and "0" means no time was recorded. The time and the
// point are turned into a part of the day and an H3 level 8 area and dropped. About one row in nine has no point (the
// bureau withholds it for cases it deems sensitive): it is the city's, with no area. The feed has no outcome field,
// so `cleared` is never stated.
import { JobFailure, isoDay } from "./load.mjs";
import { createFileSource, newestDayOf } from "./lib/city-files.mjs";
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

export const SOURCE = "city-portland";
export const mapping = readMapping(import.meta.url, "city-portland.json");
export const areas = readMapping(import.meta.url, "city-portland-areas.json");

const HOST = "public.tableau.com";
const fileUrl = (year) =>
  `https://${HOST}/views/PPBOpenDataDownloads/New_Offense_Data_${year}.csv?:showVizHome=no`;
/**
 * The only columns of the file the job keeps. ReportDate is kept only to find how far the bureau has published.
 * Every other column is dropped as the row is read.
 */
export const COLUMNS = [
  "OccurDate",
  "OccurTime",
  "ReportDate",
  "OffenseType",
  "OffenseCategory",
  "OpenDataLat",
  "OpenDataLon",
];

const sexualWords = new RegExp(mapping.sexual_words, "i");
const plain = (t) =>
  String(t ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

/** "2026-09-14" from the file's day, written month/day/year ("9/14/2026"), or null for something that is not a day. */
function dayOfText(text) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(text ?? "").trim());
  if (!m) return null;
  return realDate(m[3], m[1].padStart(2, "0"), m[2].padStart(2, "0"));
}

/**
 * The date and the part of the day of the file's OccurDate ("9/14/2026") and OccurTime (a whole number HHMM whose
 * leading zeros were lost: "30" is 00:30, "930" is 09:30, "2157" is 21:57). A time of "0", none, or one that is not a
 * time is the file's unknown time: "not stated". Returns null for something that is not a date. The time itself is
 * not returned.
 */
export function dateAndPart(day, time) {
  const date = dayOfText(day);
  if (!date) return null;
  const t = String(time ?? "").trim();
  if (!/^\d{1,4}$/.test(t)) return { date, part: "not_stated" };
  const n = Number(t);
  if (n === 0 || n % 100 > 59 || Math.floor(n / 100) > 23) return { date, part: "not_stated" };
  return { date, part: partOfHour(Math.floor(n / 100)) };
}

/** The offence or kind of a feed row; `unmapped` for a type the table does not know; `dropped` for a sexual offence. */
export function typeOf(row) {
  const type = plain(row.OffenseType);
  const category = plain(row.OffenseCategory);
  const code = String(row.OffenseType ?? "").trim() || "(none)";
  if (
    mapping.sexual.includes(type) ||
    mapping.sexual_categories.includes(category) ||
    sexualWords.test(`${row.OffenseType ?? ""} ${row.OffenseCategory ?? ""}`)
  )
    return { dropped: "sexual", code };
  const base = mapping.map[type];
  if (!base) return { unmapped: true, code };
  return { type: base, code };
}

const occurredOn = (r) => dayOfText(r.OccurDate);

const files = createFileSource({
  label: HOST,
  urlOf: fileUrl,
  columns: COLUMNS,
  dateOf: occurredOn,
  proof: "twice",
  // The year's first month is published about 30 days after it ends; June allows for a late start.
  missingThrough: 6,
  // The files are bucketed by the day reported, so a month's offences may be in any file from its own year on.
  yearsFor: ({ months, now }) => {
    const from = Number(months[0].slice(0, 4));
    const to = now.getUTCFullYear();
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  },
});

const json = (x) => Buffer.from(JSON.stringify(x));

/** The newest day the bureau has reported, from the newest file (read once per run). */
async function newestReport({ fetchImpl, now }) {
  const newest = await files.newest({ fetchImpl, now });
  const day = newestDayOf(newest.rows, (r) => dayOfText(r.ReportDate), isoDay(now));
  return { year: newest.year, day };
}

const feed = createCityFeed({
  source: SOURCE,
  label: HOST,
  mapping,
  areas,
  readRow: (r) => dateAndPart(r.OccurDate, r.OccurTime),
  classify: typeOf,
  coordinates: (r) => [r.OpenDataLat, r.OpenDataLon],
  api: {
    // The newest ReportDate in the newest file, at midnight UTC (this costs one download, which the rest of the run
    // uses again). It is also the start of a run: nothing from an earlier run is kept.
    async lastUpdated({ fetchImpl, now }) {
      files.begin();
      const newest = await newestReport({ fetchImpl, now });
      if (!newest.day) throw new JobFailure(`${HOST} gave no day its data was last reported`);
      return {
        updated: Date.parse(`${newest.day}T00:00:00Z`) / 1000,
        file: { name: "newest-report-date.json", bytes: json(newest) },
      };
    },
    async newestDay({ fetchImpl, now }) {
      const newest = await newestReport({ fetchImpl, now });
      return { day: newest.day, file: { name: "newest-day.json", bytes: json(newest) } };
    },
    rows: (args) => files.rows(args),
    counts: (args) => files.counts(args),
  },
});

export const { areaOf, placesOf, receivedByMonth, convertRows, convert, fetchFeed, run } = feed;
