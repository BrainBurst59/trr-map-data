// The city limits job (the Sleuthr map documentation, city limits): a county split into its cities.
//
// It reads the Census Bureau's cartographic boundary file of every state's places (cb_2024_us_place_500k, one
// national file: the Bureau's server refuses automated downloads of some states' own files, and the shapes are the
// same; public domain; credit "U.S. Census Bureau, cartographic boundary files") and the counties of the same vintage as
// the map's us.json (cb_2024_us_county_500k), and:
//
//   1. keeps the incorporated places only (cities, towns, villages, boroughs and the rest of the kinds in
//      INCORPORATED); census-designated places (LSAD 57) are not cities and are part of the land outside them;
//   2. clips each place to the counties it lies in (lib/overlay.mjs), and drops a place's piece in a county that
//      holds under a tenth of the place's land: the place is not in that county (as the preview's make-places.py);
//   3. works out each county's rest, the county less its cities' pieces;
//   4. thins the outlines together (lib/topology.mjs), so two neighbours still share one border, into one
//      TopoJSON file a state: `places`, one shape for each piece of a city in a county, id `pl:` and the place's
//      seven-digit code, properties { name, county }; and `rest`, one shape for each county with a city, id
//      `rest:` and the county's five digits, properties { county }. A county with no city has neither;
//   5. matches each police agency of type City in the FBI's agency list to a city by the spec's rule (section 3,
//      `matchState`), adds the hand matches and marks of mappings/agency-places.json, and loads one row a piece,
//      { key, county, name, agency, policed_by }, through `map_load_place_outlines` in a run of `census-places`.
//      A city that crosses a county line carries its agency on every piece: the city's figures are its department's
//      whole-city figures, wherever the FBI files the department (the database takes an agency of the same state).
//
// WHAT IS PRINTED (the logs are public): by state, how many places were kept and dropped and how many agencies were
// matched and not. Never a place's or an agency's name. The lists of what was not matched, and why, are in the run's
// result record, which is kept in the private store only.
//
// The outline files are written (with --out, `node run.mjs census-places --out <folder>`) only after the database
// has taken the run. To make them with no database, from files already downloaded:
//
//   node census-places.mjs --zips <folder of cb_2024_us_place_500k.zip (or a state's own file) and the county zip>
//     --out <folder>
//     [--states 53,56]
//
// (In the Third Rail Report repository the files are served from the Sleuthr app's map/outlines/places folder.)
//
// Nothing about a person is in either source. The key for the FBI's API is FBI_API_KEY, sent as a header and never
// written anywhere (as in fbi-cde.mjs).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { readZippedShapefile } from "./lib/shapefile.mjs";
import { buildTopology } from "./lib/topology.mjs";
import { JobFailure, runSource, sha256 } from "./load.mjs";
import { getBytes, getJson } from "./lib/http.mjs";
import {
  gridFor,
  node,
  polygonsOf,
  regionRings,
  ringArea2,
  ringsOf,
  shapeIndex,
  sides,
} from "./lib/overlay.mjs";
import { agencyTable, mapping as fbiMapping, resolveCounty } from "./fbi-cde.mjs";

export const SOURCE = "census-places";
/** The vintage of the map's county outlines (us.json): the places must be the same year's. */
export const VINTAGE = 2024;
const census = JSON.parse(
  readFileSync(new URL("./mappings/census-population.json", import.meta.url), "utf8"),
);
export const handFile = () =>
  JSON.parse(readFileSync(new URL("./mappings/agency-places.json", import.meta.url), "utf8"));

const BASE = `https://www2.census.gov/geo/tiger/GENZ${VINTAGE}/shp`;
export const placesUrl = () => `${BASE}/cb_${VINTAGE}_us_place_500k.zip`;
export const countiesUrl = () => `${BASE}/cb_${VINTAGE}_us_county_500k.zip`;
export const placesName = () => `cb_${VINTAGE}_us_place_500k.zip`;
/** A state's own file, read only from a folder by `--zips` (the job itself downloads the national file). */
export const statePlacesName = (fips) => `cb_${VINTAGE}_${fips}_place_500k.zip`;
export const countiesName = () => `cb_${VINTAGE}_us_county_500k.zip`;

/**
 * The kinds of place (LSAD) that are incorporated: a borough, a city, a town, a village, a municipality, a city and
 * borough, a metro township, and the consolidated governments' kinds (00 is the "balance" of a consolidated city, and
 * Carson City and Princeton). 57 is a census-designated place, never a city. A kind in neither list is dropped and
 * counted, for a person to look at.
 */
export const INCORPORATED = new Set([
  "00",
  "21",
  "25",
  "35",
  "37",
  "43",
  "47",
  "53",
  "CG",
  "CN",
  "MG",
  "UC",
  "UG",
]);
export const CENSUS_DESIGNATED = "57";
/**
 * A piece of a place is a sliver, and goes, only when it is both under this share of the place's land and under
 * SLIVER_KM2: the Census Bureau's place and county files are thinned separately, so a city's edge and a county line
 * can disagree by a few metres. A real part of a city in a neighbouring county (Auburn in Pierce County, about 4 km²
 * and 5% of Auburn; Dallas in Collin County) is kept whatever its share.
 */
export const SLIVER = 0.1;
/** See SLIVER: a piece of at least this many km² is kept whatever its share of the place. */
export const SLIVER_KM2 = 1;
/** A bit of a piece, or of a county's rest, smaller than this (km²) is a crumb left by the cutting, and goes. */
export const CRUMB_KM2 = 0.004;
/**
 * How far (in degrees) a dropped point may lie from the line that replaces it when the outlines are thinned: about
 * 22 m north to south and 15 to 18 m east to west in the lower 48. The Census files are drawn for 1:500,000 and their
 * points are already far apart, so thinning more saves little (all states: 18.4 MB at 0.00014, 17.7 MB at 0.0003,
 * 15.0 MB at 0.0009, measured 6 Dec 2026) and costs the small towns their shape; a county's 2.2 km (us.json) would
 * lose most of them.
 */
export const THIN = 0.0002;

const STATES = Object.entries(census.states).map(([fips, abbr]) => ({ fips, abbr }));
const statesOf = (only) =>
  only ? STATES.filter((s) => only.includes(s.abbr) || only.includes(s.fips)) : STATES;

// ─── the shapes ──────────────────────────────────────────────────────────────

const boxOfGeometry = (g, box) => {
  const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
  for (const p of polys)
    for (const r of p)
      for (const [x, y] of r) {
        if (x < box[0]) box[0] = x;
        if (y < box[1]) box[1] = y;
        if (x > box[2]) box[2] = x;
        if (y > box[3]) box[3] = y;
      }
  return box;
};
const boxesMeet = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const edgeInBox = (e, b) =>
  Math.max(e.ax, e.bx) >= b[0] &&
  Math.min(e.ax, e.bx) <= b[2] &&
  Math.max(e.ay, e.by) >= b[1] &&
  Math.min(e.ay, e.by) <= b[3];

/**
 * One state's cities in its counties. `placeFeatures` are the state's places (GeoJSON features with the Census file's
 * fields), `countyFeatures` the counties (any states; the state's are picked out). Returns
 * { places: [feature], rest: [feature], counts, lists } in degrees, before thinning; `lists` is for the private
 * record only (kinds of place not known, places with no piece kept).
 */
export function cutState(
  fips,
  placeFeatures,
  countyFeatures,
  { sliver = SLIVER, sliverKm2 = SLIVER_KM2, crumbKm2 = CRUMB_KM2 } = {},
) {
  const counts = {
    read: 0,
    kept: 0,
    pieces: 0,
    crossing: 0,
    counties: 0,
    dropped: { censusDesignated: 0, otherKind: 0, noShape: 0, sliverPieces: 0, noPieceLeft: 0 },
    crumbs: 0,
    noding: { rounds: 0, left: 0 },
  };
  const lists = { otherKinds: {}, noPieceLeft: [] };
  const counties = countyFeatures
    .filter((f) => String(f.properties.STATEFP) === fips && f.geometry)
    .map((f) => ({ geoid: String(f.properties.GEOID), geometry: f.geometry }))
    .sort((a, b) => (a.geoid < b.geoid ? -1 : 1));
  const places = [];
  for (const f of placeFeatures) {
    const p = f.properties;
    if (String(p.STATEFP) !== fips) continue;
    counts.read++;
    const lsad = String(p.LSAD ?? "");
    if (lsad === CENSUS_DESIGNATED) {
      counts.dropped.censusDesignated++;
      continue;
    }
    if (!INCORPORATED.has(lsad)) {
      counts.dropped.otherKind++;
      lists.otherKinds[lsad] = (lists.otherKinds[lsad] ?? 0) + 1;
      continue;
    }
    if (!f.geometry) {
      counts.dropped.noShape++;
      continue;
    }
    places.push({ geoid: String(p.GEOID), name: String(p.NAME), geometry: f.geometry });
  }
  places.sort((a, b) => (a.geoid < b.geoid ? -1 : 1));
  if (counties.length === 0 || places.length === 0)
    return { places: [], rest: [], counts, lists, grid: null };

  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const s of [...counties, ...places]) boxOfGeometry(s.geometry, box);
  const grid = gridFor(box);
  const shapes = [
    ...counties.map((c) => ringsOf(c.geometry, grid)),
    ...places.map((p) => ringsOf(p.geometry, grid)),
  ];
  const nc = counties.length;
  const { edges, shapeEdges, rounds, left } = node(shapes);
  counts.noding = { rounds, left };
  const index = shapes.map((_, i) => shapeIndex(edges, shapeEdges[i], i));
  const km2 = (area2, latStep) =>
    (area2 / 2 / (grid.S * grid.S)) *
    111.32 *
    110.57 *
    Math.cos(((grid.y0 + latStep / grid.S) * Math.PI) / 180);

  const toFeature = (polys) => ({
    type: polys.length === 1 ? "Polygon" : "MultiPolygon",
    coordinates: (() => {
      const cs = polys.map((p) =>
        [p.outer, ...p.holes].map((r) => {
          const ring = r.map((pt) => grid.toLonLat(pt));
          ring.push(ring[0]);
          return ring;
        }),
      );
      return polys.length === 1 ? cs[0] : cs;
    })(),
  });
  // Crumbs: a polygon smaller than crumbKm2 goes, except a piece's largest (a very small town is still a town).
  const withoutCrumbs = (polys, keepLargest) => {
    const lat = (p) => p.outer[0][1];
    const big = polys.filter((p) => km2(p.area2, lat(p)) >= crumbKm2);
    counts.crumbs += polys.length - big.length;
    if (big.length || !keepLargest || polys.length === 0) return big;
    counts.crumbs--;
    return [polys.reduce((a, b) => (b.area2 > a.area2 ? b : a))];
  };

  const pieces = [];
  const keptIn = new Map(); // county index -> place indexes kept in it
  for (let pi = 0; pi < places.length; pi++) {
    const P = nc + pi;
    const ip = index[P];
    const whole = shapes[P].reduce((a, r) => a + ringArea2(r), 0);
    if (!(whole > 0) || shapeEdges[P].length === 0) {
      counts.dropped.noShape++;
      continue;
    }
    let mine = 0;
    for (let ci = 0; ci < nc; ci++) {
      const ic = index[ci];
      if (!boxesMeet(ip.box, ic.box)) continue;
      const candidates = shapeEdges[P].concat(
        shapeEdges[ci].filter((i) => !edges[i].w.has(P) && edgeInBox(edges[i], ip.box)),
      );
      const rings = regionRings(edges, candidates, (e) => {
        const [pl, pr] = sides(e, ip);
        if (!pl && !pr) return [false, false];
        const [cl, cr] = sides(e, ic);
        return [pl && cl, pr && cr];
      });
      if (rings.length === 0) continue;
      const polys = polygonsOf(rings);
      const area2 = polys.reduce((a, p) => a + p.area2, 0);
      if (!(area2 > 0)) continue;
      const pieceKm2 = polys.reduce((a, p) => a + km2(p.area2, p.outer[0][1]), 0);
      if (area2 / whole < sliver && pieceKm2 < sliverKm2) {
        counts.dropped.sliverPieces++;
        continue;
      }
      pieces.push({ place: places[pi], county: counties[ci].geoid, polys });
      if (!keptIn.has(ci)) keptIn.set(ci, []);
      keptIn.get(ci).push(pi);
      mine++;
    }
    if (mine === 0) {
      counts.dropped.noPieceLeft++;
      lists.noPieceLeft.push(`pl:${places[pi].geoid}`);
    } else {
      counts.kept++;
      if (mine > 1) counts.crossing++;
    }
  }

  const placeOut = [];
  for (const pc of pieces) {
    const polys = withoutCrumbs(pc.polys, true);
    placeOut.push({
      id: `pl:${pc.place.geoid}`,
      properties: { name: pc.place.name, county: pc.county },
      geometry: toFeature(polys),
    });
  }
  const restOut = [];
  for (const [ci, list] of [...keptIn].sort((a, b) => a[0] - b[0])) {
    const ic = index[ci];
    const ips = list.map((pi) => index[nc + pi]);
    const candidates = new Set(shapeEdges[ci]);
    for (const pi of list) for (const e of shapeEdges[nc + pi]) candidates.add(e);
    const rings = regionRings(edges, [...candidates], (e) => {
      const [cl, cr] = sides(e, ic);
      let l = cl;
      let r = cr;
      const X = e.ax + e.bx;
      const Y = e.ay + e.by;
      for (const ix of ips) {
        if (!l && !r) break;
        const b = ix.box;
        if (!e.w.has(ix.shape) && (X < 2 * b[0] || X > 2 * b[2] || Y < 2 * b[1] || Y > 2 * b[3]))
          continue;
        const [pl, pr] = sides(e, ix);
        if (pl) l = false;
        if (pr) r = false;
      }
      return [l, r];
    });
    const polys = withoutCrumbs(polygonsOf(rings), false);
    if (polys.length)
      restOut.push({
        id: `rest:${counties[ci].geoid}`,
        properties: { county: counties[ci].geoid },
        geometry: toFeature(polys),
      });
  }
  counts.pieces = placeOut.length;
  counts.counties = keptIn.size;
  placeOut.sort((a, b) =>
    a.id === b.id ? (a.properties.county < b.properties.county ? -1 : 1) : a.id < b.id ? -1 : 1,
  );
  return { places: placeOut, rest: restOut, counts, lists };
}

/**
 * The state's outline file: the pieces and the rests thinned together, as TopoJSON. Shapes with nothing left after
 * thinning are left out and counted (`vanished`).
 */
export function stateTopology(cut, { thin = THIN, q = 100000 } = {}) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const f of [...cut.places, ...cut.rest]) boxOfGeometry(f.geometry, box);
  const ext = Math.max(box[2] - box[0], box[3] - box[1], 1e-9);
  const simplify = thin / (ext / (q - 1));
  const topo = buildTopology({ places: cut.places, rest: cut.rest }, { q, simplify });
  let vanished = 0;
  for (const obj of Object.values(topo.objects))
    obj.geometries = obj.geometries.filter((g) => {
      if (g.type) return true;
      vanished++;
      return false;
    });
  return { topology: topo, vanished };
}

// ─── which agency lights which city ──────────────────────────────────────────

/**
 * A city's or an agency's name made comparable (section 3): no accents, capitals or punctuation; "Police
 * Department" and "Department of Public Safety" taken off, and the words city, town, village and borough (with an
 * "of" that follows one of them, as in "City of Angels"); "Saint" and "St." alike.
 */
export function cityName(name) {
  return String(name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bpolice department\b/g, " ")
    .replace(/\bdepartment of public safety\b/g, " ")
    .replace(/[.'’]/g, "")
    .replace(/\bsaint\b/g, "st")
    .replace(/\b(city|town|village|borough)( of\b)?/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

/** Every county an agency's county text names, as five-digit codes (the FBI lists the main one first). */
export function agencyCounties(abbr, text) {
  const out = [];
  for (const part of String(text ?? "").split(",")) {
    const c = resolveCounty(abbr, part);
    if (c.fips && !out.includes(c.fips)) out.push(c.fips);
  }
  return out;
}

const ENTRY_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The hand-kept file's entries, checked. A wrong entry stops the job, named by its number only. */
export function readHand(file) {
  const entries = Array.isArray(file?.entries) ? file.entries : null;
  if (!entries) throw new JobFailure("the hand-kept agency and city file has no list of entries");
  const byPlace = new Map();
  entries.forEach((e, i) => {
    const bad = (why) => {
      throw new JobFailure(`entry ${i + 1} of the hand-kept agency and city file ${why}`);
    };
    if (!e || typeof e !== "object") bad("is not an entry");
    if (typeof e.place !== "string" || !/^pl:\d{7}$/.test(e.place)) bad("has no city code");
    const hasAgency = e.agency !== undefined;
    const hasMark = e.policedBy !== undefined;
    if (!hasAgency && !hasMark) bad("must give an agency, who polices the city, or both");
    if (hasAgency && (typeof e.agency !== "string" || !/^ag:[A-Z0-9]{9}$/.test(e.agency)))
      bad("has an agency code that is not right");
    if (
      hasMark &&
      (typeof e.policedBy !== "string" ||
        e.policedBy.trim().length < 1 ||
        e.policedBy.trim().length > 120)
    )
      bad("says who polices the city in no words, or too many");
    if (typeof e.added !== "string" || !ENTRY_DAY.test(e.added)) bad("has no day it was added");
    if (typeof e.by !== "string" || e.by.trim() === "") bad("does not say who added it");
    for (const k of Object.keys(e))
      if (!["place", "agency", "policedBy", "added", "by"].includes(k))
        bad("has a field it should not");
    if (byPlace.has(e.place)) bad("is about a city another entry is about");
    byPlace.set(e.place, e);
  });
  return byPlace;
}

/**
 * The spec's rule (section 3), for one state. `pieces` are the state's kept pieces { key, name, county } (county:
 * five digits), `agencies` the FBI's agency table for the state (agencyTable), `hand` the checked hand-kept entries.
 * Returns { rows, counts, unmatched } where `rows` are one a piece, as the loader takes them, and `unmatched` is for
 * the private record only.
 */
export function matchState(abbr, pieces, agencies, hand = new Map()) {
  const cities = new Map(); // key -> { key, name, norm, counties: Set }
  for (const p of pieces) {
    let c = cities.get(p.key);
    if (!c)
      cities.set(
        p.key,
        (c = { key: p.key, name: p.name, norm: cityName(p.name), counties: new Set() }),
      );
    c.counties.add(p.county);
  }
  const byName = new Map();
  for (const c of cities.values()) {
    if (!byName.has(c.norm)) byName.set(c.norm, []);
    byName.get(c.norm).push(c);
  }
  const counts = {
    cityAgencies: 0,
    matched: 0,
    matchedByHand: 0,
    policedBy: 0,
    unmatchedAgencies: 0,
    citiesWithNoMatch: 0,
    piecesOutsideAgencyCounty: 0,
  };
  const unmatched = { agencies: [], cities: [] };
  const info = new Map(); // ag key -> { home, name }
  const tentative = new Map(); // city key -> [agency keys]
  const why = new Map(); // agency key -> reason
  for (const [ori, a] of agencies) {
    const key = `ag:${ori}`;
    const counties = agencyCounties(abbr, a.counties);
    info.set(key, { name: a.name, home: counties[0] ?? null, type: a.type });
    if (a.type !== "City") continue;
    counts.cityAgencies++;
    if (counties.length === 0) {
      why.set(key, "the FBI gives no county the map knows");
      continue;
    }
    const found = (byName.get(cityName(a.name)) ?? []).filter((c) =>
      counties.some((f) => c.counties.has(f)),
    );
    if (found.length === 0) {
      why.set(key, "no city of that name in its counties");
      continue;
    }
    if (found.length > 1) {
      why.set(key, "its name matches more than one city");
      continue;
    }
    if (!tentative.has(found[0].key)) tentative.set(found[0].key, []);
    tentative.get(found[0].key).push(key);
  }
  const match = new Map(); // city key -> agency key
  for (const [city, list] of tentative) {
    if (list.length === 1) match.set(city, list[0]);
    else for (const k of list) why.set(k, "its city is matched by more than one agency");
  }
  // The hand-kept file: a match lights the city whatever the name said; a mark alone takes any match away; both
  // together are a city policed by contract, lit by the agency and saying who polices it.
  const policed = new Map();
  for (const [city, e] of hand) {
    if (!cities.has(city)) continue;
    if (e.agency) {
      const before = match.get(city);
      if (before && before !== e.agency)
        why.set(before, "a person matched its city to another agency");
      for (const [c, k] of match) if (k === e.agency && c !== city) match.delete(c);
      match.set(city, e.agency);
      why.delete(e.agency);
      counts.matchedByHand++;
      if (e.policedBy) policed.set(city, e.policedBy.trim().slice(0, 120));
    } else {
      const before = match.get(city);
      if (before) why.set(before, "a person marked its city as policed by another agency");
      match.delete(city);
      policed.set(city, e.policedBy.trim().slice(0, 120));
    }
  }
  const rows = [];
  for (const p of pieces) {
    const agency = match.get(p.key) ?? null;
    // Counted only: a piece outside the county the FBI files its department under keeps the department.
    if (agency && info.get(agency)?.home !== p.county) counts.piecesOutsideAgencyCounty++;
    rows.push({
      key: p.key,
      county: `us:${p.county}`,
      name: p.name.slice(0, 120),
      agency,
      policed_by: policed.get(p.key) ?? null,
    });
  }
  counts.matched = match.size;
  counts.policedBy = [...policed.keys()].filter((k) => cities.has(k)).length;
  for (const [key, reason] of why) {
    if ([...match.values()].includes(key)) continue;
    const a = info.get(key);
    unmatched.agencies.push({ key, name: a?.name ?? key, why: reason });
  }
  unmatched.agencies.sort((a, b) => (a.key < b.key ? -1 : 1));
  counts.unmatchedAgencies = unmatched.agencies.length;
  for (const c of cities.values())
    if (!match.has(c.key) && !policed.has(c.key))
      unmatched.cities.push({ key: c.key, name: c.name, counties: [...c.counties].sort() });
  counts.citiesWithNoMatch = unmatched.cities.length;
  return { rows, counts, unmatched, match };
}

// ─── the whole country ───────────────────────────────────────────────────────

/** The features of a Census zip, refusing anything that is not a zip (the Bureau's gate answers 200 with a page). */
export function featuresOf(bytes, what) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50)
    throw new JobFailure(`the Census Bureau did not answer with a zip file for ${what}`);
  try {
    return readZippedShapefile(bytes);
  } catch {
    throw new JobFailure(`the Census Bureau's file for ${what} could not be read`);
  }
}

/**
 * Cuts, thins and matches every state given. `zips` is { counties: bytes, places: bytes } (the national file of
 * every state's places), `lists` the
 * FBI's agency lists by state abbreviation (or null, for the outlines alone). Returns { states: [{ fips, abbr,
 * topology, rows, counts, unmatched, lists }] }.
 */
export function buildAll({ zips, lists, hand = new Map(), only, log = () => {} }) {
  const counties = featuresOf(zips.counties, "the counties");
  const all = featuresOf(zips.places, "every state's places");
  const out = [];
  for (const { fips, abbr } of statesOf(only)) {
    const features = all.filter((f) => String(f.properties.STATEFP) === fips);
    if (features.length === 0) continue;
    const cut = cutState(fips, features, counties);
    const { topology, vanished } = stateTopology(cut);
    const pieces = (topology.objects.places?.geometries ?? []).map((g) => ({
      key: g.id,
      name: g.properties.name,
      county: g.properties.county,
    }));
    const m = lists ? matchState(abbr, pieces, agencyTable({ [abbr]: lists[abbr] }), hand) : null;
    const counts = {
      ...cut.counts,
      vanished,
      places: new Set(pieces.map((p) => p.key)).size,
      ...(m ? { matching: m.counts } : {}),
    };
    out.push({
      fips,
      abbr,
      topology,
      rows: m ? m.rows : [],
      counts,
      unmatched: m ? m.unmatched : null,
      lists: cut.lists,
    });
    log(printableState(abbr, counts));
  }
  return { states: out };
}

/** The public line for a state: counts only (no place, no agency, no name). */
export function printableState(abbr, c) {
  const d = c.dropped;
  const dropped =
    d.censusDesignated +
    d.otherKind +
    d.noShape +
    d.sliverPieces +
    d.noPieceLeft +
    (c.vanished ?? 0);
  const parts = [
    `${SOURCE}: ${abbr}, ${c.places ?? c.kept} places kept in ${c.pieces} pieces (${c.counties} counties)`,
    `dropped: ${d.censusDesignated} census-designated, ${d.otherKind} other kinds, ${d.sliverPieces} slivers, ${d.noPieceLeft} with no piece left, ${d.noShape} with no shape, ${c.vanished ?? 0} thinned away (${dropped} in all)`,
  ];
  if (c.matching)
    parts.push(
      `agencies: ${c.matching.cityAgencies} city agencies, ${c.matching.matched} cities matched (${c.matching.matchedByHand} by hand), ${c.matching.unmatchedAgencies} agencies unmatched, ${c.matching.citiesWithNoMatch} cities with no match, ${c.matching.policedBy} marked policed by another agency`,
    );
  return parts.join("; ");
}

// ─── the job ─────────────────────────────────────────────────────────────────

/** Which of these keys the database holds (it answers at most 200 at a time). */
async function knownKeys(client, keys) {
  const have = new Set();
  const list = [...new Set(keys)];
  for (let i = 0; i < list.length; i += 200) {
    const got = await client.rpc("map_places_known", { p_keys: list.slice(i, i + 200) });
    if (!Array.isArray(got)) throw new JobFailure("the database did not say which places it holds");
    for (const k of got) have.add(k);
  }
  return have;
}

async function fetchAll({ client, fetchImpl, env, only, log }) {
  const label = "the Census Bureau";
  const files = [];
  const counties = await getBytes(countiesUrl(), { fetchImpl, label });
  files.push({ name: countiesName(), bytes: counties.bytes });
  const headers = env?.FBI_API_KEY ? { "x-api-key": env.FBI_API_KEY } : {};
  const got = await getBytes(placesUrl(), { fetchImpl, label });
  const places = got.bytes;
  files.push({ name: placesName(), bytes: places });
  const lists = {};
  for (const { abbr } of statesOf(only)) {
    const res = await getJson(`${fbiMapping.api.base}/agency/byStateAbbr/${abbr}`, {
      fetchImpl,
      headers,
      label: "the FBI Crime Data Explorer",
    });
    lists[abbr] = res.json;
    files.push({ name: `agencies-${abbr}.json`, bytes: res.bytes });
  }
  const hand = readHand(handFile());
  const built = buildAll({ zips: { counties: counties.bytes, places }, lists, hand, only, log });
  // The database takes a row only for a county it holds and an agency of that state it holds (an agency the FBI
  // lists but whose figures were never loaded is not there). Such a row loses its agency, or goes, and is counted.
  const rows = built.states.flatMap((s) => s.rows);
  const known = await knownKeys(client, [
    ...rows.map((r) => r.county),
    ...rows.filter((r) => r.agency).map((r) => r.agency),
  ]);
  for (const s of built.states) {
    let noCounty = 0;
    let agencyNotLoaded = 0;
    s.rows = s.rows.filter((r) => {
      if (!known.has(r.county)) {
        noCounty++;
        return false;
      }
      if (r.agency && !known.has(r.agency)) {
        agencyNotLoaded++;
        r.agency = null;
      }
      return true;
    });
    s.counts.database = { countyNotLoaded: noCounty, agencyNotLoaded };
  }
  const hash = sha256(
    Buffer.concat(files.map((f) => Buffer.from(sha256(f.bytes)))).toString() +
      JSON.stringify([...hand.values()]),
  );
  return { files, built, sha256: hash, publishedOn: null };
}

export function convert(fetched) {
  const states = fetched.built.states;
  const rows = states.flatMap((s) => s.rows);
  if (rows.length === 0) throw new JobFailure("the Census Bureau's files held no city to load");
  const byState = {};
  for (const s of states)
    byState[s.abbr] = {
      counts: s.counts,
      // For a person to read, in the private record only: never printed.
      unmatched: s.unmatched,
      otherKinds: s.lists.otherKinds,
      noPieceLeft: s.lists.noPieceLeft,
    };
  return {
    places: [],
    populations: [],
    figures: [],
    incidents: null,
    place_outlines: rows,
    newestMonth: null,
    counts: { read: rows.length, states: byState },
    next: { sha256: fetched.sha256, vintage: VINTAGE },
  };
}

/** Writes each state's outline file, `<SS>.json`, into a folder. Returns { fips: bytes } of what was written. */
export function writeOutlines(states, dir) {
  mkdirSync(dir, { recursive: true });
  const sizes = {};
  for (const s of states) {
    const text = JSON.stringify(s.topology) + "\n";
    writeFileSync(join(dir, `${s.fips}.json`), text);
    sizes[s.fips] = text.length;
  }
  return sizes;
}

export async function run({
  client,
  store,
  fetchImpl = fetch,
  env = {},
  only,
  outDir,
  now = new Date(),
  log = () => {},
}) {
  let fetched = null;
  const result = await runSource(
    { client, store, now, log },
    {
      source: SOURCE,
      monthly: false,
      extraLoads: [{ kind: "place_outlines", rpc: "map_load_place_outlines" }],
      fetch: async () => (fetched = await fetchAll({ client, fetchImpl, env, only, log })),
      convert,
    },
  );
  // The outline files go out only with a run the database took, so the files and the rows are of one run.
  if (result.ok && outDir && fetched) writeOutlines(fetched.built.states, outDir);
  return result;
}

// ─── the outlines alone, from files already downloaded ───────────────────────

function main() {
  const argv = process.argv.slice(2);
  const opt = (k) => {
    const i = argv.indexOf(k);
    return i > -1 ? argv[i + 1] : undefined;
  };
  const zipsDir = opt("--zips");
  if (!zipsDir || !opt("--out")) {
    console.error("usage: node census-places.mjs --zips <folder> --out <folder> [--states 53,56]");
    process.exit(2);
  }
  const out = opt("--out");
  const only = opt("--states")
    ?.split(",")
    .map((s) => s.trim().toUpperCase());
  const counties = featuresOf(readFileSync(join(zipsDir, countiesName())), "the counties");
  // A folder may hold the Bureau's one file of every state's places (the same shapes) for a state with no file.
  const national = join(zipsDir, placesName());
  let all = null;
  let total = 0;
  let totalGz = 0;
  for (const { fips, abbr } of statesOf(only)) {
    const own = join(zipsDir, statePlacesName(fips));
    let features;
    if (existsSync(own)) features = featuresOf(readFileSync(own), `a state's places (${abbr})`);
    else if (existsSync(national)) {
      all ??= featuresOf(readFileSync(national), "every state's places");
      features = all.filter((f) => String(f.properties.STATEFP) === fips);
    } else {
      console.log(`${fips} ${abbr}: no file of its places in the folder`);
      continue;
    }
    const cut = cutState(fips, features, counties);
    const { topology, vanished } = stateTopology(cut);
    const places = new Set(topology.objects.places.geometries.map((g) => g.id)).size;
    console.log(printableState(abbr, { ...cut.counts, vanished, places }));
    mkdirSync(out, { recursive: true });
    const text = JSON.stringify(topology) + "\n";
    writeFileSync(join(out, `${fips}.json`), text);
    const gz = gzipSync(text, { level: 9 }).length;
    total += text.length;
    totalGz += gz;
    console.log(`${fips} ${abbr}: ${text.length} bytes, ${gz} gzipped`);
  }
  console.log(`all: ${total} bytes, ${totalGz} gzipped`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
