// The Census Bureau job (the Sleuthr map documentation, stage (g)): resident population estimates by
// state and county, from the Bureau's yearly download (not its Data API, so no API notice applies).
// It makes the United States' places (the nation, the 50 states and the District of Columbia, and every
// county) and loads the yearly estimates for rates. Yearly, so the check is monthly.
//
// County codes are the Bureau's current ones; the 2025 vintage gives Connecticut as its nine planning
// regions in place of the eight old counties. The hand-kept table (mappings/census-population.json)
// holds the states' abbreviations; a state it does not know is "Unmapped", listed and never loaded.
import { readFileSync } from "node:fs";
import { JobFailure, runSource, sha256 } from "./load.mjs";
import { getBytes } from "./lib/http.mjs";
import { parseCsv } from "./lib/csv.mjs";
import { slugOf } from "./world-bank.mjs";

export const SOURCE = "census-population";
export const mapping = JSON.parse(
  readFileSync(new URL("./mappings/census-population.json", import.meta.url), "utf8"),
);

const BASE = "https://www2.census.gov/programs-surveys/popest";

/** The address of a vintage's county file. */
export const vintageUrl = (v) =>
  `${BASE}/datasets/2020-${v}/counties/totals/co-est${v}-alldata.csv`;

/**
 * Places and populations from the county file's text. Each row is a state (SUMLEV 040) or a county
 * (050); every other column is left alone.
 */
export function convertCsv(text, vintage) {
  const rows = parseCsv(text);
  if (rows.length === 0) return null;
  const years = [];
  for (let y = mapping.populationYears.first; y <= vintage; y++) {
    if (!(`POPESTIMATE${y}` in rows[0])) continue;
    years.push(y);
  }
  const places = [
    { key: mapping.world.key, level: "world", name: mapping.world.name },
    {
      key: mapping.country.key,
      level: "country",
      parent: mapping.world.key,
      name: mapping.country.name,
      slug: mapping.country.slug,
      outline: mapping.country.outline,
    },
  ];
  const populations = [];
  const unmapped = new Map();
  const slugs = new Map();
  let states = 0;
  let counties = 0;
  const stateRows = rows.filter((r) => r.SUMLEV === "040");
  const countyRows = rows.filter((r) => r.SUMLEV === "050");
  const addPop = (key, r) => {
    for (const y of years) {
      const raw = r[`POPESTIMATE${y}`];
      if (raw === "" || raw === undefined) continue;
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0) populations.push({ place: key, year: y, population: n });
    }
  };
  for (const r of stateRows) {
    const abbr = mapping.states[r.STATE];
    if (!abbr) {
      const u = unmapped.get(r.STATE) ?? { code: r.STATE, name: r.STNAME, rows: 0 };
      u.rows++;
      unmapped.set(r.STATE, u);
      continue;
    }
    const key = `us:${r.STATE}`;
    places.push({
      key,
      level: "state",
      parent: mapping.country.key,
      name: r.STNAME,
      slug: abbr.toLowerCase(),
      state_abbr: abbr.toLowerCase(),
      outline: r.STATE,
    });
    addPop(key, r);
    states++;
  }
  const knownStates = new Set(stateRows.filter((r) => mapping.states[r.STATE]).map((r) => r.STATE));
  for (const r of countyRows) {
    if (!knownStates.has(r.STATE)) {
      const u = unmapped.get(r.STATE) ?? { code: r.STATE, name: r.STNAME, rows: 0 };
      u.rows++;
      unmapped.set(r.STATE, u);
      continue;
    }
    const code = `${r.STATE}${r.COUNTY}`;
    const key = `us:${code}`;
    let slug = slugOf(r.CTYNAME);
    const used = slugs.get(`${r.STATE}/${slug}`);
    if (used) slug = `${slug}-${r.COUNTY}`;
    slugs.set(`${r.STATE}/${slug}`, true);
    places.push({
      key,
      level: "county",
      parent: `us:${r.STATE}`,
      name: r.CTYNAME,
      slug,
      outline: code,
    });
    addPop(key, r);
    counties++;
  }
  return {
    places,
    populations,
    counts: {
      read: rows.length,
      states,
      counties,
      loaded: populations.length,
      dropped: { "components of change (births, deaths, migration)": "not loaded" },
      unmapped: { states: [...unmapped.values()] },
    },
    years,
  };
}

async function fetchFile({ fetchImpl, now, state }) {
  const year = now.getUTCFullYear();
  let got = null;
  let vintage = null;
  for (const v of [year - 1, year - 2]) {
    try {
      got = await getBytes(vintageUrl(v), { fetchImpl, label: "the Census Bureau" });
      vintage = v;
      break;
    } catch (e) {
      if (!(e instanceof JobFailure) || !/answered 404/.test(e.message)) throw e;
    }
  }
  if (!got)
    throw new JobFailure(
      "the Census Bureau has no county population file for the last two vintages",
    );
  const hash = sha256(got.bytes);
  const modified = got.headers.get?.("last-modified") ?? null;
  return {
    files: [{ name: `co-est${vintage}-alldata.csv`, bytes: got.bytes }],
    publishedOn: modified ? new Date(modified).toISOString().slice(0, 10) : null,
    unchanged: Boolean(state?.sha256 && state.sha256 === hash),
    note: "the Census Bureau's file is the same as the last success",
    vintage,
    sha256: hash,
    text: got.bytes.toString("latin1"),
  };
}

export function convert(fetched) {
  const c = convertCsv(fetched.text, fetched.vintage);
  if (!c) throw new JobFailure("the Census Bureau's file is empty");
  return {
    places: c.places,
    populations: c.populations,
    figures: [],
    incidents: null,
    newestMonth: null,
    counts: c.counts,
    next: { sha256: fetched.sha256, vintage: fetched.vintage },
  };
}

export async function run({ client, store, fetchImpl = fetch, now = new Date(), log = () => {} }) {
  return runSource(
    { client, store, now, log },
    {
      source: SOURCE,
      monthly: false,
      fetch: (state) => fetchFile({ fetchImpl, now, state }),
      convert,
    },
  );
}
