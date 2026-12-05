// What the city jobs whose source is a WHOLE FILE for each year share (San Diego's and Portland's). A source like
// Dallas's can be asked questions (give me these columns, these months, and your own count of them); a file can only
// be downloaded. So this helper does three things the question-asking sources do for themselves:
//
//   1. REDUCE AT THE DOOR. A source file holds columns the job must never keep (the case number, the street address,
//      the beat, the neighbourhood). The file is read once, row by row, and each row at once becomes a new object built
//      from the job's own `columns` and nothing else. The source's rows are never kept, returned, stored, logged or put
//      in an error. What leaves this file is the reduced rows (`rows`) and a JSON copy of the reduced rows of each
//      file (`files`); the source file itself is never kept.
//
//   2. WHOLE OR NOTHING. A file has no count of its own to ask, so before anything is loaded each file is proven to
//      have arrived whole, by one of two proofs a source allows:
//        "validators"  the bytes received equal the Content-Length the server sent, and a second request for the
//                      file's headers shows the same ETag and Last-Modified as the download (the city rewrites its
//                      files daily; a file that changed while it was being read is refused and read again next run);
//        "twice"       the file is downloaded a second time and the two have the same SHA-256 (for a source that
//                      sends neither an ETag nor a Last-Modified). This shows the file did not change and that no
//                      one download was cut on the way; it cannot show that the host itself made a whole file,
//                      which nothing can for a host that states no length. The row check below and the shared
//                      layer's floors (a month never falls to nothing, by half, or by a fifth) are what is left.
//      A file that is not CSV (an error page), that lacks one of the job's columns, that holds no rows, or that
//      stops half way (a quoted field that never ends, a row without the heading's number of fields), is a failure
//      that names the file's year and what is missing, never what the file held.
//
//      A yearly file that is not there is a failure too, with one exception: the current year's own file, early in
//      the year, before the source has made it (`missingThrough`).
//
//   3. ONE DOWNLOAD PER RUN. `begin` (the first call of every run) starts a fresh cache; the newest-day question and
//      the rows use what the run has already read.
//
// Nothing here knows a city's columns, codes or dates: the job says which columns to keep, how to read a date from a
// reduced row, and which yearly files to read for the months asked.
import { JobFailure, monthOf, sha256 } from "../load.mjs";
import { frontierDay } from "./city-feed.mjs";
import { getBytes } from "./http.mjs";

/**
 * Reads the CSV text row by row (quoted fields with commas, doubled quotes and line breaks inside quotes), calling
 * `onRow(fields)` for each row that is not blank, the header first. One row is held at a time.
 */
export function eachCsvRow(text, onRow) {
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let row = [];
  const flush = () => {
    if (!(row.length === 1 && row[0] === "")) onRow(row);
  };
  if (i >= n) return;
  const plainField = () => {
    let k = i;
    while (k < n) {
      const c = text.charCodeAt(k);
      if (c === 44 || c === 10 || c === 13) break;
      k++;
    }
    const f = text.slice(i, k);
    i = k;
    return f;
  };
  for (;;) {
    let field;
    if (text.charCodeAt(i) === 34) {
      let out = "";
      i++;
      for (;;) {
        const j = text.indexOf('"', i);
        if (j < 0) {
          // A quoted field that never ends: the text was cut short. Nothing of it is quoted in the failure.
          const cut = new JobFailure("the CSV text is cut short: a quoted field never ends");
          cut.cutShort = true;
          throw cut;
        }
        out += text.slice(i, j);
        if (text.charCodeAt(j + 1) === 34) {
          out += '"';
          i = j + 2;
        } else {
          i = j + 1;
          break;
        }
      }
      field = out + plainField();
    } else field = plainField();
    row.push(field);
    if (i >= n) {
      flush();
      return;
    }
    const c = text.charCodeAt(i);
    if (c === 44) {
      i++;
      if (i >= n) {
        row.push("");
        flush();
        return;
      }
      continue;
    }
    i += c === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
    flush();
    row = [];
    if (i >= n) return;
  }
}

/**
 * The reduced rows of a CSV text: for each row, a NEW object holding the named `columns` and nothing else, built field
 * by field. A failure (naming the file and the job's own missing columns, never the file's words) if the text does not
 * have every column or holds no rows. `label` is the file's short name in messages, for example "the 2026 file".
 * A file that was cut short is refused as well: a quoted field that never ends, or a row that does not have as many
 * fields as the heading (the last row of a file that stopped half way). The failure gives the row's number, never
 * its words.
 */
export function reduceCsv(text, columns, label) {
  let index = null;
  let width = 0;
  let seen = 0;
  let ragged = 0;
  const rows = [];
  try {
    eachCsvRow(text, (fields) => {
      seen++;
      if (index === null) {
        const head = fields.map((f) => f.trim());
        width = head.length;
        index = columns.map((c) => head.indexOf(c));
        return;
      }
      if (fields.length !== width && ragged === 0) ragged = seen;
      const out = {};
      for (let k = 0; k < columns.length; k++)
        out[columns[k]] = index[k] < 0 ? "" : (fields[index[k]] ?? "");
      rows.push(out);
    });
  } catch (e) {
    if (!(e instanceof JobFailure && e.cutShort)) throw e;
    throw new JobFailure(`${label} is cut short (a quoted field never ends); nothing was loaded`);
  }
  if (index === null || index.some((k) => k < 0)) {
    const missing = index === null ? columns : columns.filter((_, k) => index[k] < 0);
    throw new JobFailure(
      `${label} is not the CSV file the job expects; it has no column named ${missing.join(", ")}; nothing was loaded`,
    );
  }
  if (rows.length === 0) throw new JobFailure(`${label} holds no rows; nothing was loaded`);
  if (ragged)
    throw new JobFailure(
      `${label} is cut short or damaged (row ${ragged} does not have the heading's ${width} fields); nothing was loaded`,
    );
  return rows;
}

/** The statuses that mean "there is no such file" (a missing object on S3 answers 403, Tableau's answers 404). */
const GONE = /answered (403|404)$/;

/**
 * Builds the file reader of one city. `src`:
 *   label        the source's host, as a short name for messages (never an address)
 *   urlOf(year)  the address of a yearly file
 *   columns      the job's COLUMNS: the only columns that survive the download
 *   dateOf(row)  "2026-09-14" from a REDUCED row, or null
 *   proof        "validators" or "twice" (see above)
 *   yearsFor({ first, end, months, now })  the years of the files the months asked need, oldest first
 *   missingThrough  the last month of a year (1 to 12) in which that year's own file may still not exist; 1 (January)
 *                unless the job says otherwise. After it, a missing file for the current year is a failure like any
 *                other missing file. (A host answers 403 or 404 for a file it does not have, and may answer 403 for
 *                one it refuses; inside the window the two cannot be told apart, which is why the window is short.)
 */
export function createFileSource(src) {
  const { label, urlOf, columns, dateOf, proof, missingThrough = 1 } = src;
  let cache = new Map();

  const nameOf = (year) => `the ${year} file`;
  const thisYear = (now) => now.getUTCFullYear();

  /** What one request for a yearly file answers, or null when there is no such file. */
  async function ask(year, { fetchImpl, method }) {
    try {
      return await getBytes(urlOf(year), {
        fetchImpl,
        label,
        method,
        // The file's own length is wanted, not a compressed one.
        headers: { "accept-encoding": "identity" },
      });
    } catch (e) {
      if (e instanceof JobFailure && GONE.test(e.message)) return null;
      throw e;
    }
  }

  const stamp = (headers) => ({
    etag: headers.get("etag") ?? null,
    lastModified: headers.get("last-modified") ?? null,
    contentLength: headers.get("content-length") ?? null,
    encoded: Boolean(
      headers.get("content-encoding") && headers.get("content-encoding") !== "identity",
    ),
  });

  /**
   * Only the current year's file may be missing, and only early in the year, before the source has made it (through
   * the month `missingThrough`). Any other missing file is a failure.
   */
  function mayBeMissing(year, now) {
    if (year !== thisYear(now) || now.getUTCMonth() + 1 > missingThrough)
      throw new JobFailure(`${label} has no file for ${year}; nothing was loaded`);
  }

  /** A file, downloaded and reduced, once per run. Null for a current-year file that does not exist yet. */
  async function load(year, { fetchImpl, now }) {
    if (cache.has(year)) return cache.get(year);
    const got = await ask(year, { fetchImpl });
    if (!got) {
      mayBeMissing(year, now);
      cache.set(year, null);
      return null;
    }
    const { bytes, headers } = got;
    const s = stamp(headers);
    // A part of a file is never the file (no part is asked for; a host that sends one anyway is refused).
    if (headers.get("content-range"))
      throw new JobFailure(`${label} sent only a part of ${nameOf(year)}; nothing was loaded`);
    // A file with no version mark at all cannot be shown not to have changed while it was read.
    if (proof === "validators" && s.etag === null && s.lastModified === null)
      throw new JobFailure(
        `${label} sent no version mark (ETag or Last-Modified) for ${nameOf(year)}; nothing was loaded`,
      );
    // The length is the proof for a file sent as it is. One sent compressed (though the job asks for it plain) has
    // no length to compare; its own format ends with a check that fails the download if the stream was cut.
    if (proof === "validators" && !s.encoded) {
      if (s.contentLength === null || !/^\d+$/.test(s.contentLength))
        throw new JobFailure(
          `${label} did not say how long ${nameOf(year)} is; nothing was loaded`,
        );
      if (Number(s.contentLength) !== bytes.length)
        throw new JobFailure(
          `${nameOf(year)} did not arrive whole (${bytes.length} bytes of ${s.contentLength}); nothing was loaded`,
        );
    }
    const rows = reduceCsv(bytes.toString("utf8"), columns, nameOf(year));
    const entry = { year, rows, bytesReceived: bytes.length, sha256: sha256(bytes), ...s };
    cache.set(year, entry);
    return entry;
  }

  /** The files of these years, in order, a missing current year left out. */
  async function loadAll(years, opts) {
    const out = [];
    for (const y of years) {
      const e = await load(y, opts);
      if (e) out.push(e);
    }
    return out;
  }

  /** The headers of each file asked for (a request for the headers only); a missing current year is left out. */
  async function headersOf(years, { fetchImpl, now }) {
    const out = [];
    for (const year of years) {
      const got = await ask(year, { fetchImpl, method: "HEAD" });
      if (!got) {
        mayBeMissing(year, now);
        continue;
      }
      out.push({ year, ...stamp(got.headers) });
    }
    return out;
  }

  return {
    /** Starts a run: nothing from an earlier run is kept. Call it first. */
    begin() {
      cache = new Map();
    },
    load,
    loadAll,
    headers: headersOf,
    thisYear,

    /** The newest year's file there is (this year's, or last year's when this year's is not there yet). */
    async newest({ fetchImpl, now }) {
      const e = await load(thisYear(now), { fetchImpl, now });
      if (e) return e;
      const before = await load(thisYear(now) - 1, { fetchImpl, now });
      if (!before)
        throw new JobFailure(`${label} has no file for ${thisYear(now) - 1}; nothing was loaded`);
      return before;
    },

    /** { rows, files }: the reduced rows in the months asked, and a JSON copy of each file's reduced rows. */
    async rows({ fetchImpl, months, now, ...span }) {
      const entries = await loadAll(src.yearsFor({ months, now, ...span }), { fetchImpl, now });
      const wanted = new Set(months);
      const rows = [];
      const files = [];
      for (const e of entries) {
        for (const r of e.rows) {
          const d = dateOf(r);
          if (d && wanted.has(monthOf(d))) rows.push(r);
        }
        files.push({ name: `rows-${e.year}.json`, bytes: Buffer.from(JSON.stringify(e.rows)) });
      }
      return { rows, files };
    },

    /**
     * { counts, bytes }: the rows of each month asked, as received, after the proof that each file arrived whole.
     * `bytes` is a small JSON record of the proof (years, lengths, hashes, validators; never a row).
     */
    async counts({ fetchImpl, months, now, ...span }) {
      const entries = await loadAll(src.yearsFor({ months, now, ...span }), { fetchImpl, now });
      const record = [];
      const seen = [];
      if (proof === "validators") {
        const heads = await headersOf(
          entries.map((e) => e.year),
          { fetchImpl, now },
        );
        for (const e of entries) {
          const h = heads.find((x) => x.year === e.year);
          if (!h || h.etag !== e.etag || h.lastModified !== e.lastModified)
            throw new JobFailure(
              `${nameOf(e.year)} changed while it was being read; nothing was loaded, and the next run reads it again`,
            );
          record.push({
            year: e.year,
            bytes: e.bytesReceived,
            contentLength: e.contentLength,
            lengthChecked: !e.encoded,
            etag: e.etag,
            lastModified: e.lastModified,
            sha256: e.sha256,
          });
          seen.push(e.rows);
        }
      } else {
        for (const e of entries) {
          const again = await ask(e.year, { fetchImpl });
          if (!again)
            throw new JobFailure(
              `${nameOf(e.year)} was not there the second time; nothing was loaded`,
            );
          if (sha256(again.bytes) !== e.sha256)
            throw new JobFailure(
              `${nameOf(e.year)} was not the same twice (the two downloads differ); nothing was loaded`,
            );
          seen.push(reduceCsv(again.bytes.toString("utf8"), columns, nameOf(e.year)));
          record.push({ year: e.year, bytes: e.bytesReceived, sha256: e.sha256, downloads: 2 });
        }
      }
      const counts = Object.fromEntries(months.map((m) => [m, 0]));
      for (const rows of seen)
        for (const r of rows) {
          const d = dateOf(r);
          if (d && monthOf(d) in counts) counts[monthOf(d)]++;
        }
      return { counts, bytes: Buffer.from(JSON.stringify({ proof, files: record }, null, 1)) };
    },
  };
}

/**
 * The newest day the rows really reach (`dayOf(row)` is "2026-11-24" or null), not after `today`, or null. Not simply
 * the newest date among them: a file holds mistyped dates, so a day counts only if it holds a tenth of the usual
 * day's rows (lib/city-feed.mjs, frontierDay).
 */
export function newestDayOf(rows, dayOf, today) {
  const byDay = {};
  for (const r of rows) {
    const d = dayOf(r);
    if (d) byDay[d] = (byDay[d] ?? 0) + 1;
  }
  return frontierDay(byDay, today);
}
