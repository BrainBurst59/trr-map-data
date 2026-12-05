// The San Diego city feed job (the Sleuthr map documentation, "Built (west coast cities, 5 Dec 2026)"): the San Diego
// Police Department's "Police NIBRS Crime Offenses" on data.sandiego.gov (the files at seshat.datasd.org), turned into
// the map's incidents for 36 months (D14), and the city's places.
//
// WHAT THE SOURCE IS. A whole CSV file for each year (pd_nibrs_2020_datasd.csv to the current year, about 30 MB each),
// rewritten by the city every day. There is no way to ask it a question and it has no count of its own, so the shared
// file reader (lib/city-files.mjs) downloads a file, reduces every row at once to the six columns below, and proves the
// file arrived whole before anything is loaded: the bytes received must equal the Content-Length the server sent, and a
// second request for the file's headers must show the same ETag and Last-Modified as the download (a file the city
// rewrote while it was being read is refused, and the next run reads it again).
//
// WHICH FILE HOLDS WHICH DATE. Observed on 5 Dec 2026: a file holds the offences that OCCURRED in its year. Every
// row of each of the files 2020 to 2026 has an occured_on in that file's year (86,057 of 86,057 in the 2020 file, ...,
// 72,735 of 72,735 in 2026), while the approval date (approved_on) runs into the following years (3,386 of the 77,931
// rows of the 2025 file were approved in 2026). So a month that is asked for is in the file of its own year, whenever
// the report was approved, and the files read are those of the years of the months asked, from the first month's year
// to the last month's. A file for the current year may not exist yet in January: only that one may be missing, and
// only in January (the host answers 403 for a file that is not there; any other missing file is a failure, and so is
// the current year's from February on: the host's 403 cannot be told from a refusal, so the allowance is one month).
//
// WHAT A ROW IS. One countable offence (`nibrs_uniq` is unique to each row: 150,666 rows in the 2025 and 2026 files and
// no repeat). The row also holds the case number, a block address, the beat, the neighbourhood, the zip code and the
// approval date; none of that is kept: the job keeps the six columns in COLUMNS, built into new rows at the door.
// The date of an offence is a day (occured_on, "2026-09-14"); the data records no time of day, so every incident's
// part of the day is "not stated". The code_section column (the statute) is kept only to find sexual offences by
// their words. The time and the point are turned into a part of the day and an H3 level 8 area and dropped. The feed
// has no outcome field, so `cleared` is never stated.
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

export const SOURCE = "city-san-diego";
export const mapping = readMapping(import.meta.url, "city-san-diego.json");
export const areas = readMapping(import.meta.url, "city-san-diego-areas.json");

const HOST = "seshat.datasd.org";
const fileUrl = (year) => `https://${HOST}/police_nibrs/pd_nibrs_${year}_datasd.csv`;
/**
 * The only columns of the file the job keeps (the source's own spelling, `occured_on` included). Every other column
 * is dropped as the row is read.
 */
export const COLUMNS = [
  "occured_on",
  "ibr_offense",
  "ibr_offense_description",
  "code_section",
  "latitude",
  "longitude",
];

const sexualWords = new RegExp(mapping.sexual_words, "i");
// The Penal Code sections of sexual offences, read from the row's code section ("261 (A)(2) PC ..."): a row is
// dropped by its statute even when its words say nothing.
const sexualStatutes = new RegExp(mapping.sexual_statutes, "i");

/**
 * The date and the part of the day of the file's occured_on ("2026-09-11", a day). The data has no time of day, so the
 * part is always "not stated" (any time given is ignored, never read). Returns null for something that is not a date.
 */
export function dateAndPart(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? "").trim());
  if (!m) return null;
  const date = realDate(m[1], m[2], m[3]);
  return date ? { date, part: "not_stated" } : null;
}

const dayOf = (r) => dateAndPart(r.occured_on)?.date ?? null;

/** The offence or kind of a feed row; `unmapped` for a code the table does not know; `dropped` for a sexual offence. */
export function typeOf(row) {
  const code = String(row.ibr_offense ?? "")
    .trim()
    .toUpperCase();
  if (
    mapping.sexual.includes(code) ||
    sexualWords.test(`${row.ibr_offense_description ?? ""} ${row.code_section ?? ""}`) ||
    sexualStatutes.test(String(row.code_section ?? ""))
  )
    return { dropped: "sexual", code };
  const base = mapping.map[code];
  if (!base) return { unmapped: true, code: code || "(none)" };
  return { type: base, code };
}

const files = createFileSource({
  label: HOST,
  urlOf: fileUrl,
  columns: COLUMNS,
  dateOf: dayOf,
  proof: "validators",
  // The city updates daily, so a year's file is there within days of the new year: only January may lack it.
  missingThrough: 1,
  // The file of each year holds that year's occurrences: the years of the months asked, oldest first.
  yearsFor: ({ months }) => {
    const from = Number(months[0].slice(0, 4));
    const to = Number(months[months.length - 1].slice(0, 4));
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
  },
});

const json = (x) => Buffer.from(JSON.stringify(x));

const feed = createCityFeed({
  source: SOURCE,
  label: HOST,
  mapping,
  areas,
  readRow: (r) => dateAndPart(r.occured_on),
  classify: typeOf,
  coordinates: (r) => [r.latitude, r.longitude],
  api: {
    // The newest Last-Modified among the files that could be needed (a request for the headers only: nothing is
    // downloaded when nothing has changed). It is also the start of a run: nothing from an earlier run is kept.
    async lastUpdated({ fetchImpl, now }) {
      files.begin();
      const first = Number(monthsToLoad(null, now)[0].slice(0, 4));
      const years = Array.from({ length: files.thisYear(now) - first + 1 }, (_, i) => first + i);
      const heads = await files.headers(years, { fetchImpl, now });
      const times = heads.map((h) => Date.parse(h.lastModified ?? "") / 1000);
      if (heads.length === 0 || times.some((t) => !Number.isFinite(t)))
        throw new JobFailure(`${HOST} gave no time its files were last changed`);
      return {
        updated: Math.max(...times),
        file: {
          name: "file-times.json",
          bytes: json({
            files: heads.map((h) => ({
              year: h.year,
              lastModified: h.lastModified,
              etag: h.etag,
            })),
          }),
        },
      };
    },
    // The newest day of an offence the data holds, not after today. A month is asked for only once it holds its last day.
    async newestDay({ fetchImpl, now }) {
      const newest = await files.newest({ fetchImpl, now });
      const day = newestDayOf(newest.rows, dayOf, isoDay(now));
      return { day, file: { name: "newest-day.json", bytes: json({ year: newest.year, day }) } };
    },
    rows: (args) => files.rows(args),
    counts: (args) => files.counts(args),
  },
});

export const { areaOf, placesOf, receivedByMonth, convertRows, convert, fetchFeed, run } = feed;
