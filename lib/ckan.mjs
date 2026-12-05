// Asking a CKAN open-data portal (Boston's Analyze Boston, Montréal's données ouvertes) for what a city feed
// needs: the resource's own "last modified" time, a count by month, and the rows. The SQL search is asked with
// a POST (Montréal's portal does not read the query from the address); every query names its columns, and the
// job's own file lists them.
import { JobFailure } from "../load.mjs";
import { getBytes, getJson } from "./http.mjs";

/** The resource's own "last modified" time, as epoch seconds, from resource_show (an ISO time without a zone is UTC). */
export async function ckanLastModified({ host, resource, fetchImpl, label }) {
  const { json, bytes } = await getJson(
    `https://${host}/api/3/action/resource_show?id=${encodeURIComponent(resource)}`,
    { fetchImpl, label },
  );
  const stamp = String(json?.result?.last_modified ?? "");
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(stamp)
    ? Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(stamp) ? stamp : `${stamp}Z`)
    : NaN;
  return {
    updated: Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN,
    file: {
      name: "view-metadata-time.json",
      bytes: Buffer.from(JSON.stringify({ last_modified: stamp || null })),
    },
    bytes,
  };
}

/** One SQL search: the answer's bytes and its records. Anything but a successful list of records is a failure. */
export async function ckanSql({ host, sql, fetchImpl, label }) {
  const { bytes } = await getBytes(`https://${host}/api/3/action/datastore_search_sql`, {
    fetchImpl,
    label,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql }),
  });
  let json;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new JobFailure(`${label} did not answer with JSON`);
  }
  if (!json?.success || !Array.isArray(json?.result?.records))
    throw new JobFailure(`${label} answered with something that is not a list of rows`);
  return { bytes, records: json.result.records };
}

/** The source's own count by month from records like { m: "2026-09", n: "7248" }, as { "2026-09-01": 7248 }. */
export function monthCounts(records, label) {
  const out = {};
  for (const r of records) {
    const m = `${String(r.m ?? "")}-01`;
    const n = Number(r.n);
    if (!/^\d{4}-\d{2}-01$/.test(m) || !Number.isInteger(n) || n < 0)
      throw new JobFailure(`${label} gave a count that is not a month and a number`);
    out[m] = (out[m] ?? 0) + n;
  }
  return out;
}

/**
 * Reads the pages of a SQL search by LIMIT and OFFSET. `sqlFor(limit, offset)` is the whole statement; the answer
 * is read until a page is short. The raw pages are kept as the run's untouched copies.
 */
export async function ckanPages({ host, sqlFor, pageSize, fetchImpl, label }) {
  const files = [];
  const rows = [];
  for (let page = 0; ; page++) {
    const { bytes, records } = await ckanSql({
      host,
      sql: sqlFor(pageSize, page * pageSize),
      fetchImpl,
      label,
    });
    files.push({ name: `page-${String(page + 1).padStart(4, "0")}.json`, bytes });
    rows.push(...records);
    if (records.length < pageSize) break;
  }
  return { rows, files };
}
