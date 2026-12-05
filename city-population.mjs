// The city population job (the Sleuthr map documentation, "Built (more cities, 30 Nov 2026)"): the resident population
// of each U.S. city the map has an incident feed for, from the Census Bureau's yearly estimates
// for incorporated places. Before this job nothing loaded a city's population (Seattle's job loads incidents only, and
// the Census job loads the nation, states and counties), so a city showed counts and figures per square kilometre but
// no rate per 100,000 residents. It loads populations only, for places the city jobs have already made, so it runs
// after them (the Sleuthr map documentation, section 5). Montréal has no row here: see the mapping file.
//
// A CITY THAT IS NOT LOADED YET IS LEFT OUT, NOT A FAILURE (5 Dec 2026). The table lists every U.S. city that has a
// job, and a city's feed may wait a long time for its terms to be read. The job asks the database which of the
// table's cities exist (`map_places_known`) and loads those; the others are counted as waiting. It remembers which
// cities it loaded, so a city that appears later is loaded on the next run even when the Bureau's file is the same.
import { JobFailure, sha256, runSource } from "./load.mjs";
import { getBytes } from "./lib/http.mjs";
import { readMapping } from "./lib/city-feed.mjs";

export const SOURCE = "census-city-population";
export const mapping = readMapping(import.meta.url, "city-population.json");
const BASE = "https://www2.census.gov/programs-surveys/popest";
/** The address of a vintage's file of incorporated places. */
export const vintageUrl = (v) => `${BASE}/datasets/2020-${v}/cities/totals/sub-est${v}.csv`;

/**
 * The populations of the mapped cities from the file's text: [{ place, year, population }]. `only`, when given, is
 * the list of cities to load; the file must still hold a row for every city in the table (a wrong table is loud).
 */
export function convertCsv(text, vintage, only = null) {
  const wanted = only ? new Set(only) : null;
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(",");
  const col = (n) => head.indexOf(n);
  const need = ["SUMLEV", "STATE", "PLACE", "NAME"];
  if (need.some((n) => col(n) < 0))
    throw new JobFailure("the Census Bureau's places file has not the columns it should");
  const years = [];
  for (let y = 2020; y <= vintage; y++) if (col(`POPESTIMATE${y}`) >= 0) years.push(y);
  const found = new Map();
  const populations = [];
  for (const l of lines.slice(1)) {
    const f = l.split(",");
    if (f[col("SUMLEV")] !== "162") continue;
    for (const [key, c] of Object.entries(mapping.cities)) {
      if (f[col("STATE")] !== c.state || f[col("PLACE")] !== c.place) continue;
      found.set(key, f[col("NAME")]);
      if (wanted && !wanted.has(key)) continue;
      for (const y of years) {
        const n = Number(f[col(`POPESTIMATE${y}`)]);
        if (Number.isInteger(n) && n >= 0) populations.push({ place: key, year: y, population: n });
      }
    }
  }
  const missing = Object.keys(mapping.cities).filter((k) => !found.has(k));
  if (missing.length)
    throw new JobFailure(`the Census Bureau's file has no row for ${missing.length} of the cities`);
  return {
    populations,
    counts: {
      read: lines.length - 1,
      cities: wanted ? [...found.keys()].filter((k) => wanted.has(k)).length : found.size,
      // Cities in the table whose feed has not been loaded yet: they have no place to give a population to.
      waiting: wanted ? [...found.keys()].filter((k) => !wanted.has(k)).length : 0,
      years: years.length,
      populations: populations.length,
    },
  };
}

/** The table's cities that exist in the database, in the table's order. */
async function loadedCities(client) {
  const keys = Object.keys(mapping.cities);
  const known = await client.rpc("map_places_known", { p_keys: keys });
  if (!Array.isArray(known))
    throw new JobFailure("the database did not say which cities are loaded");
  const have = new Set(known);
  return keys.filter((k) => have.has(k));
}

async function fetchFile({ client, fetchImpl, now, state }) {
  const cities = await loadedCities(client);
  if (cities.length === 0)
    return {
      unchanged: true,
      note: "no city in the table has been loaded yet, so there is no place to give a population to",
    };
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
      "the Census Bureau has no places population file for the last two vintages",
    );
  const hash = sha256(got.bytes);
  const modified = got.headers.get?.("last-modified") ?? null;
  return {
    files: [{ name: `sub-est${vintage}.csv`, bytes: got.bytes }],
    publishedOn: modified ? new Date(modified).toISOString().slice(0, 10) : null,
    // The same file AND the same cities as the last success: a city that has appeared since is loaded.
    unchanged: Boolean(
      state?.sha256 &&
      state.sha256 === hash &&
      Array.isArray(state.cities) &&
      state.cities.join("|") === cities.join("|"),
    ),
    note: "the Census Bureau's file and the cities loaded are the same as the last success",
    vintage,
    cities,
    sha256: hash,
    text: got.bytes.toString("latin1"),
  };
}

export function convert(fetched) {
  const c = convertCsv(fetched.text, fetched.vintage, fetched.cities ?? null);
  return {
    places: [],
    populations: c.populations,
    figures: [],
    incidents: null,
    newestMonth: null,
    counts: c.counts,
    next: { sha256: fetched.sha256, vintage: fetched.vintage, cities: fetched.cities ?? null },
  };
}

export async function run({ client, store, fetchImpl = fetch, now = new Date(), log = () => {} }) {
  return runSource(
    { client, store, now, log },
    {
      source: SOURCE,
      monthly: false,
      fetch: (state) => fetchFile({ client, fetchImpl, now, state }),
      convert,
    },
  );
}
