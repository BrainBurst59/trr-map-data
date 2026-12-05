// The World Bank job (the Sleuthr map documentation, stage (g)): two sources, two runs.
//   world-bank-homicide    intentional homicides per 100,000 people (VC.IHR.PSRC.P5, from UNODC), by
//                          country and year: the world, the countries and the published rate.
//   world-bank-population  population, total (SP.POP.TOTL), by country and year, for rates.
// Both are yearly and refreshed about once a year, so the check is weekly and loads only when the
// source's own "last updated" date has moved. Nothing personal is in either answer.
//
// The hand-kept mapping table (mappings/world-bank.json) says which World Bank code is which place;
// a country with no line there is "Unmapped" and is listed in the result, never loaded, never dropped
// silently. Regions and income groups are not places and are counted as aggregates.
import { readFileSync } from "node:fs";
import { JobFailure, runSource } from "./load.mjs";
import { getJson } from "./lib/http.mjs";

export const HOMICIDE = "world-bank-homicide";
export const POPULATION = "world-bank-population";
export const mapping = JSON.parse(
  readFileSync(new URL("./mappings/world-bank.json", import.meta.url), "utf8"),
);

const API = "https://api.worldbank.org/v2";
const FIRST_YEAR = 2000;

/** "Cote d'Ivoire" -> "cote-d-ivoire": lower-case letters and digits, one hyphen between words. */
export function slugOf(name) {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The World Bank's answer is [meta, rows]; anything else is not an answer. */
function parseAnswer(json, what) {
  if (!Array.isArray(json) || json.length < 1)
    throw new JobFailure(`the World Bank's ${what} is not in the shape it should be`);
  const [meta, rows] = json;
  if (meta?.message) throw new JobFailure(`the World Bank refused the ${what} request`);
  return { meta: meta ?? {}, rows: Array.isArray(rows) ? rows : [] };
}

/** The places: the world, then each country the World Bank lists that the mapping knows. */
export function placesFrom(countriesRows) {
  const out = [{ key: mapping.world.key, level: "world", name: mapping.world.name }];
  const seen = new Set();
  const unmapped = [];
  let aggregates = 0;
  for (const c of countriesRows) {
    if (c.region?.id === "NA") {
      aggregates++;
      continue;
    }
    const line = mapping.countries[c.id];
    if (!line) {
      unmapped.push({ code: c.id, name: c.name, rows: 0 });
      continue;
    }
    const [numeric, name] = line;
    if (seen.has(numeric)) continue;
    seen.add(numeric);
    out.push({
      key: `w:${numeric}`,
      level: "country",
      parent: mapping.world.key,
      name,
      slug: slugOf(name),
      outline: numeric,
    });
  }
  return { places: out, unmapped, aggregates };
}

/**
 * Each indicator row as { numeric, year, value } for a mapped country with a value; counts the rest.
 * `maxYear` keeps a year that has not happened out.
 */
export function valuesFrom(rows, countriesRows, maxYear) {
  // A region or an income group: listed under the World Bank's own code, and in a row under its two-letter
  // code (its three-letter field is empty there), so both are known.
  const aggregate = new Set(
    countriesRows
      .filter((c) => c.region?.id === "NA")
      .flatMap((c) => [c.id, c.iso2Code].filter(Boolean)),
  );
  const known = new Map(countriesRows.map((c) => [c.id, c.name]));
  const out = [];
  const unmapped = new Map();
  let aggregates = 0;
  let empty = 0;
  for (const r of rows) {
    const code = r.countryiso3code || r.country?.id;
    if (aggregate.has(code)) {
      aggregates++;
      continue;
    }
    const line = mapping.countries[code];
    if (!line) {
      const u = unmapped.get(code) ?? {
        code,
        name: known.get(code) ?? r.country?.value ?? code,
        rows: 0,
      };
      u.rows++;
      unmapped.set(code, u);
      continue;
    }
    const year = Number(r.date);
    if (!Number.isInteger(year) || year < 1960 || year > maxYear) continue;
    if (r.value === null || r.value === undefined) {
      empty++;
      continue;
    }
    const value = Number(r.value);
    if (!Number.isFinite(value) || value < 0) {
      empty++;
      continue;
    }
    out.push({ numeric: line[0], year, value });
  }
  return { values: out, unmapped: [...unmapped.values()], aggregates, empty };
}

const jsonBytes = (j) => Buffer.from(JSON.stringify(j));

async function fetchAll({ fetchImpl, now, state, indicator }) {
  const year = now.getUTCFullYear();
  const get = (path) => getJson(`${API}${path}`, { fetchImpl, label: "the World Bank" });
  const ind = await get(
    `/country/all/indicator/${indicator}?format=json&per_page=20000&date=${FIRST_YEAR}:${year}`,
  );
  const countries = await get(`/country?format=json&per_page=400`);
  const meta = parseAnswer(ind.json, "indicator").meta;
  const publishedOn = typeof meta.lastupdated === "string" ? meta.lastupdated : null;
  const unchanged = Boolean(state?.publishedOn && publishedOn && state.publishedOn === publishedOn);
  return {
    files: [
      { name: `${indicator}.json`, bytes: ind.bytes },
      { name: "countries.json", bytes: countries.bytes },
    ],
    publishedOn,
    unchanged,
    note: "the World Bank has not updated since the last success",
    indicator: ind.json,
    countries: countries.json,
  };
}

/** Homicide: the world and the countries, and the published rate for each year. */
export function convertHomicide(fetched, state, now) {
  const rows = parseAnswer(fetched.indicator, "homicide figures").rows;
  const countries = parseAnswer(fetched.countries, "country list").rows;
  const maxYear = now.getUTCFullYear();
  const { places, unmapped: unmappedPlaces, aggregates: aggPlaces } = placesFrom(countries);
  const { values, unmapped, aggregates, empty } = valuesFrom(rows, countries, maxYear);
  const figures = values.map((v) => ({
    place: `w:${v.numeric}`,
    type: mapping.type,
    measure: mapping.measure,
    grain: "year",
    period: `${v.year}-01-01`,
    value: Math.round(v.value * 1000) / 1000,
  }));
  return {
    places,
    populations: [],
    figures,
    incidents: null,
    newestMonth: null,
    counts: {
      read: rows.length,
      loaded: figures.length,
      dropped: { aggregates, "no value for the year": empty },
      unmapped: { countries: unmapped.length ? unmapped : unmappedPlaces },
      places: places.length,
      aggregatesListed: aggPlaces,
    },
    next: {},
  };
}

/** Population: residents by country and year, for rates. */
export function convertPopulation(fetched, state, now) {
  const rows = parseAnswer(fetched.indicator, "population figures").rows;
  const countries = parseAnswer(fetched.countries, "country list").rows;
  const { values, unmapped, aggregates, empty } = valuesFrom(rows, countries, now.getUTCFullYear());
  const populations = values.map((v) => ({
    place: `w:${v.numeric}`,
    year: v.year,
    population: Math.round(v.value),
  }));
  return {
    places: [],
    populations,
    figures: [],
    incidents: null,
    newestMonth: null,
    counts: {
      read: rows.length,
      loaded: populations.length,
      dropped: { aggregates, "no value for the year": empty },
      unmapped: { countries: unmapped },
    },
    next: {},
  };
}

/** Runs both World Bank sources, homicide first (it makes the places the population needs). */
export async function run({ client, store, fetchImpl = fetch, now = new Date(), log = () => {} }) {
  const ctx = { client, store, now, log };
  const homicide = await runSource(ctx, {
    source: HOMICIDE,
    monthly: false,
    fetch: (state) => fetchAll({ fetchImpl, now, state, indicator: mapping.indicators.homicide }),
    convert: convertHomicide,
  });
  const population = await runSource(ctx, {
    source: POPULATION,
    monthly: false,
    fetch: (state) => fetchAll({ fetchImpl, now, state, indicator: mapping.indicators.population }),
    convert: convertPopulation,
  });
  return [homicide, population];
}
