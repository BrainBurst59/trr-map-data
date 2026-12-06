// The FBI Crime Data Explorer job (the Sleuthr map documentation, stage (g)). Two runs of one source, `fbi-cde`:
//
//   states   The nation and each state, month by month, for the eight summary offences, from the
//            Explorer's API (about 416 requests for everything, well inside api.data.gov's 1,000 an
//            hour). Loaded as the state's own figure (offences and clearances).
//   agencies Every police agency, month by month, from the FBI's yearly bulk file of Return A (6 MB a
//            year, one record per agency per year), whose column layout is in mappings/fbi-cde.json.
//            An agency is placed in a county by the Explorer's agency list (51 requests). Counties and
//            their coverage are then worked out from their agencies by the database (map_run_finish).
//
// What these jobs drop before anything reaches a loader: the agency's mailing address, its zip code and
// its coordinates (never loaded), the column for unfounded offences, simple assault and everything else
// the table does not name. There is nothing about a person in either answer.
//
// The newest months are provisional (the Explorer says nothing of it; the last three months are
// marked from the data's own newest month, as the probe advised). Only months that are provisional, new,
// or in a file the FBI has published again are loaded again; every change to an older figure is listed
// in the run's result (the database's map_revisions).
//
// The key. The API wants an api.data.gov key (FBI_API_KEY in the jobs' secret settings). It is sent as
// a header and never written to a file, a log or a result. In the build environment a proxy adds it.
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import {
  JobFailure,
  addMonths,
  isoDay,
  lastCompleteMonth,
  monthOf,
  runSource,
  sha256,
} from "./load.mjs";
import { getBytes, getJson } from "./lib/http.mjs";
import { monthsIn } from "./lib/completeness.mjs";

export const SOURCE = "fbi-cde";
export const STATES_KEY = "fbi-cde-states";
export const AGENCIES_KEY = "fbi-cde-agencies";
export const mapping = JSON.parse(
  readFileSync(new URL("./mappings/fbi-cde.json", import.meta.url), "utf8"),
);
const census = JSON.parse(
  readFileSync(new URL("./mappings/census-population.json", import.meta.url), "utf8"),
);
const countyTable = JSON.parse(
  readFileSync(new URL("./mappings/us-counties.json", import.meta.url), "utf8"),
).counties;

/** How many months are marked provisional: the newest data month and the two before it. */
export const PROVISIONAL_MONTHS = 3;
/** The first run asks for five years. */
export const FIRST_RUN_MONTHS = 60;
/**
 * A month is "in" (and may be the newest month) only when its reporting is about as complete as usual: at
 * least this percent of the median of the twelve months before it. Both files give the population of the
 * agencies that took part each month (the agency file in each agency's record, the Explorer for the nation in
 * `populations.participated_population`, which is what its "Percent of Population Coverage" is made from), a
 * measure that does not follow the seasons or the year's trend, so both are held to 95%. A month that is not
 * in is still loaded, as provisional, and is never the newest month.
 */
export const AGENCY_IN_PERCENT = 95;
export const STATE_IN_PERCENT = 95;

const STATE_ABBRS = Object.entries(census.states).map(([fips, abbr]) => ({ fips, abbr }));

// ─── county names ────────────────────────────────────────────────────────────

/** A county's name made comparable: no accents, punctuation, spaces or the word county, parish and so on. */
export function normName(name) {
  return String(name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[.'’]/g, "")
    .replace(/\bsaint\b/g, "st")
    .replace(
      /\b(county|parish|borough|census area|municipality|city and borough|planning region|region)\b/g,
      "",
    )
    .replace(/[^a-z0-9]+/g, "");
}

const countyIndex = (() => {
  const by = new Map();
  for (const [fips, name] of Object.entries(countyTable)) {
    const st = fips.slice(0, 2);
    if (!by.has(st)) by.set(st, new Map());
    by.get(st).set(normName(name), fips);
  }
  return by;
})();
const stateFips = new Map(STATE_ABBRS.map((s) => [s.abbr, s.fips]));
/** The states to ask about: all of them, or only those named (a first sizing, or a test). */
const statesOf = (only) => (only ? STATE_ABBRS.filter((s) => only.includes(s.abbr)) : STATE_ABBRS);

/**
 * The county of an agency from the FBI's county text for it ("INYO", or "GREGG, RUSK": the first one
 * listed, as the spec says). Returns { fips } or { why }.
 */
export function resolveCounty(stateAbbr, countyText) {
  const first = String(countyText ?? "")
    .split(",")[0]
    .trim();
  if (!first || /^not specified$/i.test(first)) return { why: "the FBI gives no county" };
  if (/^unmapped county$/i.test(first)) return { why: "the FBI's county is 'unmapped'" };
  const alias = mapping.countyAliases[`${stateAbbr}/${first}`];
  if (alias !== undefined)
    return alias ? { fips: alias } : { why: `no current county for ${first}` };
  const st = stateFips.get(stateAbbr);
  const fips = st ? countyIndex.get(st)?.get(normName(first)) : undefined;
  return fips ? { fips } : { why: `no current county named ${first}` };
}

/** "Inyo County Sheriff's Office" -> "inyo-county-sheriff-s-office" (at most 80). */
const slugOf = (name) =>
  String(name)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");

// ─── Return A ────────────────────────────────────────────────────────────────

const RECORD = mapping.reta.recordLength;
const MONTH0 = 305; // 0-based start of January (position 306)
const MONTH_LEN = mapping.reta.month.length;
const OVERPUNCH = "}JKLMNOPQR";

/** One five-character count, or null when it is not a number. A last character of } or J to R marks a negative. */
export function decodeCount(text) {
  const t = text.trim();
  if (t === "") return null;
  const last = t[t.length - 1];
  const neg = OVERPUNCH.indexOf(last);
  if (neg >= 0) {
    const n = Number(t.slice(0, -1) + String(neg));
    return Number.isFinite(n) ? -n : null;
  }
  return /^\d+$/.test(t) ? Number(t) : null;
}

/** The 28 counts of one card (1 = offences, 2 = cleared) of a month's 590 characters. */
function cardOf(month, card) {
  const base = 157 + 140 * (card - 1);
  const out = new Array(28);
  for (let i = 0; i < 28; i++) out[i] = decodeCount(month.slice(base + 5 * i, base + 5 * i + 5));
  return out;
}

/** Where each record (line) of a Return A text starts: only lines of the right length. */
export function* retaOffsets(buf) {
  let at = 0;
  while (at < buf.length) {
    let end = buf.indexOf(10, at);
    if (end < 0) end = buf.length;
    let stop = end;
    if (stop > at && buf[stop - 1] === 13) stop--;
    if (stop - at >= RECORD) yield at;
    at = end + 1;
  }
}

/** The record that starts at `offset`, as a latin1 string of the right length. */
export const retaLine = (buf, offset) => buf.toString("latin1", offset, offset + RECORD);

/** A record's header and which of its months were reported: { ori, group, population, reported: [1..12] }. */
export function retaHeader(line) {
  const ori = `${line.slice(3, 10).trim()}00`;
  const pop = [line.slice(44, 53), line.slice(59, 68), line.slice(74, 83)].map(
    (x) => Number(x.trim() || 0) || 0,
  );
  const reported = [];
  for (let m = 0; m < 12; m++) {
    const s = line.slice(MONTH0 + MONTH_LEN * m, MONTH0 + MONTH_LEN * (m + 1));
    // Card 1's type is 5 for a normal return; a month included in another month's return has no counts of its own.
    if (s[9] === "5" && s.slice(0, 2).trim() === "00") reported.push(m + 1);
  }
  return {
    ori,
    state: line.slice(1, 3),
    group: line.slice(10, 12).trim(),
    population: pop[0] + pop[1] + pop[2],
    reported,
  };
}

/** One month's rows for an agency: the offences and the cleared counts, as the loader takes them. */
export function agencyMonthRows(line, ori, year, month, provisional, counts) {
  const s = line.slice(MONTH0 + MONTH_LEN * (month - 1), MONTH0 + MONTH_LEN * month);
  const period = `${year}-${String(month).padStart(2, "0")}-01`;
  const out = [];
  const f = mapping.reta.fields;
  const totalsOnly = s[14] === "T";
  for (const [measure, card] of [
    ["offences", 1],
    ["cleared", 2],
  ]) {
    const c = cardOf(s, card);
    const at = (name) => c[f[name] - 1];
    const emit = (type, value) => {
      if (value === null || value === undefined) return;
      if (value < 0) {
        counts.negative++;
        return;
      }
      out.push({ place: `ag:${ori}`, type, measure, grain: "month", period, value, provisional });
    };
    emit("hom", at("hom"));
    emit("rape", at("rape"));
    emit("rob", at("rob"));
    emit("burg", at("burg"));
    emit("theft", at("theft"));
    // Aggravated assault is the four weapon columns; with totals only it cannot be told from simple assault.
    if (totalsOnly) counts.totalsOnly++;
    else {
      const kinds = mapping.reta.kinds.agg.map((k) => at(k));
      if (kinds.every((v) => v !== null && v >= 0)) {
        mapping.reta.kinds.agg.forEach((k, i) => emit(k, kinds[i]));
        emit(mapping.reta.notStated.agg, 0);
      } else counts.negative++;
    }
    // Vehicle theft as its kinds where they add up to the total, else whole.
    const whole = at("veh");
    const vk = mapping.reta.kinds.veh.map((k) => at(k));
    if (
      !totalsOnly &&
      whole !== null &&
      vk.every((v) => v !== null && v >= 0) &&
      vk.reduce((a, b) => a + b, 0) <= whole
    ) {
      mapping.reta.kinds.veh.forEach((k, i) => emit(k, vk[i]));
      emit(mapping.reta.notStated.veh, whole - vk.reduce((a, b) => a + b, 0));
    } else emit("veh", whole);
  }
  return out;
}

// ─── the Explorer's agency list ──────────────────────────────────────────────

/** { ORI9: { name, type, state, county } } from the agency lists (one answer per state). */
export function agencyTable(lists) {
  const out = new Map();
  for (const [abbr, json] of Object.entries(lists))
    for (const group of Object.values(json ?? {}))
      for (const a of Array.isArray(group) ? group : []) {
        if (!a?.ori) continue;
        out.set(a.ori, {
          name: String(a.agency_name ?? a.ori).trim() || a.ori,
          type: String(a.agency_type_name ?? ""),
          state: abbr,
          counties: a.counties,
        });
      }
  return out;
}

// ─── states and the nation ───────────────────────────────────────────────────

const monthKey = (mmyyyy) => {
  const m = /^(\d{2})-(\d{4})$/.exec(mmyyyy);
  return m ? `${m[2]}-${m[1]}-01` : null;
};

/** The counts and clearances of one Explorer answer: { offences: Map(month -> n), cleared: Map }. */
export function parseSummary(json) {
  const actuals = json?.offenses?.actuals;
  if (!actuals || typeof actuals !== "object")
    throw new JobFailure("the Explorer's answer has no counts");
  const take = (suffix) => {
    const key = Object.keys(actuals).find((k) => k.endsWith(suffix));
    const m = new Map();
    for (const [mm, v] of Object.entries(key ? actuals[key] : {})) {
      const month = monthKey(mm);
      if (month && Number.isInteger(v) && v >= 0) m.set(month, v);
    }
    return m;
  };
  // The population of the agencies that took part each month: the Explorer's own measure of how complete a
  // month is (its "Percent of Population Coverage" is this over the population).
  const part = json?.populations?.participated_population;
  const participated = new Map();
  for (const v of part && typeof part === "object" ? Object.values(part).slice(0, 1) : [])
    for (const [mm, n] of Object.entries(v ?? {})) {
      const month = monthKey(mm);
      if (month && Number.isFinite(n) && n >= 0) participated.set(month, n);
    }
  return { offences: take("Offenses"), cleared: take("Clearances"), participated };
}

/** The months to ask the API for: five years the first time, then the provisional months and anything newer. */
export function stateMonths(state, now) {
  const last = lastCompleteMonth(now);
  const from = state?.newestMonth
    ? addMonths(state.newestMonth, -(PROVISIONAL_MONTHS - 1))
    : addMonths(last, -(FIRST_RUN_MONTHS - 1));
  return { from, to: last };
}

const mmyyyy = (month) => `${month.slice(5, 7)}-${month.slice(0, 4)}`;

async function fetchStates({ fetchImpl, env, now, state, only }) {
  const headers = env.FBI_API_KEY ? { "x-api-key": env.FBI_API_KEY } : {};
  const get = (path) =>
    getJson(`${mapping.api.base}${path}`, {
      fetchImpl,
      headers,
      label: "the FBI Crime Data Explorer",
    });
  const refresh = await get("/refresh-date");
  const ucr = refresh.json?.last_refresh_date?.UCR;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(ucr ?? "");
  if (!m) throw new JobFailure("the Explorer gave no refresh date");
  const publishedOn = `${m[3]}-${m[1]}-${m[2]}`;
  if (state?.publishedOn === publishedOn)
    return {
      unchanged: true,
      note: "the Explorer has not refreshed since the last success",
      publishedOn,
    };
  const { from, to } = stateMonths(state, now);
  const answers = {};
  const files = [{ name: "refresh-date.json", bytes: refresh.bytes }];
  const places = [
    ...statesOf(only).map((s) => ({ place: `us:${s.fips}`, path: `state/${s.abbr}` })),
    { place: "w:840", path: "national" },
  ];
  for (const p of places)
    for (const [type, word] of Object.entries(mapping.api.offences)) {
      const res = await get(`/summarized/${p.path}/${word}?from=${mmyyyy(from)}&to=${mmyyyy(to)}`);
      (answers[p.place] ??= {})[type] = parseSummary(res.json);
      files.push({ name: `${p.path.replace("/", "-")}-${word}.json`, bytes: res.bytes });
    }
  return { files, answers, from, to, publishedOn };
}

export function convertStates(fetched, state, now = new Date(), ctx = {}) {
  const figures = [];
  const dropped = {};
  const lastComplete = lastCompleteMonth(now);
  // The newest month for which the nation has every offence.
  const nation = fetched.answers["w:840"];
  const common = [...nation.hom.offences.keys()]
    .filter((mo) => mo <= lastComplete && Object.values(nation).every((s) => s.offences.has(mo)))
    .sort();
  const newest = common[common.length - 1] ?? null;
  if (!newest)
    throw new JobFailure("the Explorer's national counts have no month with every offence");
  const provisionalFrom = addMonths(newest, -(PROVISIONAL_MONTHS - 1));
  // How complete each month is: the population of the agencies that took part, as the Explorer gives it for the
  // nation (the same kind of measure as the agency file's). A month the reporting has not caught up on reads far
  // below the months before it, and is not in.
  const measures = {};
  for (const mo of common) {
    const n = nation.hom.participated.get(mo);
    if (n === undefined)
      throw new JobFailure(
        "the Explorer's national answer has no participating population for a month",
      );
    measures[mo] = n;
  }
  const isIn = monthsIn(measures, ctx.stored ?? {}, STATE_IN_PERCENT, isoDay(now));
  let later = 0;
  for (const [place, byType] of Object.entries(fetched.answers))
    for (const [type, s] of Object.entries(byType))
      for (const [measure, map] of [
        ["offences", s.offences],
        ["cleared", s.cleared],
      ])
        for (const [month, value] of map) {
          if (month > newest) {
            later++;
            continue;
          }
          figures.push({
            place,
            type,
            measure,
            grain: "month",
            period: month,
            value,
            provisional: month >= provisionalFrom || isIn[month] === false,
          });
        }
  dropped["months after the newest complete one"] = later;
  return {
    places: [],
    populations: [],
    figures,
    incidents: null,
    newestMonth: newest,
    counts: { read: figures.length + later, loaded: figures.length, dropped, unmapped: {} },
    months: { measures, percent: STATE_IN_PERCENT },
    next: {},
  };
}

// ─── agencies ────────────────────────────────────────────────────────────────

/** The text of a Return A zip (one file inside). */
function retaTextOf(zipBytes) {
  const eocd = zipBytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new JobFailure("the Return A download is not a zip file");
  const count = zipBytes.readUInt16LE(eocd + 10);
  let p = zipBytes.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    const method = zipBytes.readUInt16LE(p + 10);
    const compressed = zipBytes.readUInt32LE(p + 20);
    const nameLen = zipBytes.readUInt16LE(p + 28);
    const extraLen = zipBytes.readUInt16LE(p + 30);
    const commentLen = zipBytes.readUInt16LE(p + 32);
    const local = zipBytes.readUInt32LE(p + 42);
    const name = zipBytes.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!/\.txt$/i.test(name)) continue;
    const start =
      local + 30 + zipBytes.readUInt16LE(local + 26) + zipBytes.readUInt16LE(local + 28);
    const data = zipBytes.subarray(start, start + compressed);
    return method === 0 ? Buffer.from(data) : inflateRawSync(data);
  }
  throw new JobFailure("the Return A zip holds no text file");
}

/** The agencies of a year's file, the best record where an agency appears twice. Holds offsets, not text. */
export function indexRecords(buf) {
  const best = new Map();
  for (const offset of retaOffsets(buf)) {
    const h = retaHeader(retaLine(buf, offset));
    const old = best.get(h.ori);
    if (!old || h.reported.length > old.header.reported.length)
      best.set(h.ori, { header: h, offset });
  }
  return best;
}

async function signedFile(get, fetchImpl, key) {
  const { json } = await get(`/s3/signedurl?key=${encodeURIComponent(key)}`);
  const url = json?.[key];
  if (typeof url !== "string") return null;
  return url;
}

async function fetchAgencies({ fetchImpl, env, now, state, only, years: yearsAsked }) {
  const headers = env.FBI_API_KEY ? { "x-api-key": env.FBI_API_KEY } : {};
  const get = (path) =>
    getJson(`${mapping.api.base}${path}`, {
      fetchImpl,
      headers,
      label: "the FBI Crime Data Explorer",
    });
  const refresh = await get("/refresh-date");
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(refresh.json?.last_refresh_date?.UCR ?? "");
  if (!m) throw new JobFailure("the Explorer gave no refresh date");
  const publishedOn = `${m[3]}-${m[1]}-${m[2]}`;
  const thisYear = now.getUTCFullYear();
  const years = yearsAsked ?? agencyYears(now);
  // Nothing new only when every year asked for is one we already hold from this very refresh.
  // (and no year is half loaded: a repeat after a failed batch must finish the year, whatever the date)
  if (
    state?.publishedOn === publishedOn &&
    years.every((y) => state?.files?.[y] && !state?.partial?.[y])
  )
    return {
      unchanged: true,
      note: "the Explorer has not refreshed since the last success",
      publishedOn,
    };
  const files = [{ name: "refresh-date.json", bytes: refresh.bytes }];
  const retas = {};
  for (const y of years) {
    const url = await signedFile(get, fetchImpl, `master_files/reta/reta-${y}.zip`);
    if (!url) {
      // The year-to-date file is not there until the FBI has a month of the year.
      if (y === thisYear) continue;
      throw new JobFailure(`the Explorer has no Return A file for ${y}`);
    }
    const { bytes } = await getBytes(url, { fetchImpl, label: "the FBI's download storage" });
    const hash = sha256(bytes);
    const before = state?.files?.[y];
    // A past year the FBI has not published again is not read again.
    if (before && y < thisYear && before.sha256 === hash) continue;
    retas[y] = {
      buf: retaTextOf(bytes),
      sha256: hash,
      republished: Boolean(before) && before.sha256 !== hash,
    };
    files.push({ name: `reta-${y}.zip`, bytes });
  }
  // Every file is one the FBI has not published again: there is nothing to read.
  if (Object.keys(retas).length === 0 && state)
    return {
      unchanged: true,
      note: "the FBI has not published again any Return A file we hold",
      publishedOn,
    };
  const lists = {};
  for (const { abbr } of statesOf(only)) {
    const res = await get(`/agency/byStateAbbr/${abbr}`);
    lists[abbr] = res.json;
    files.push({ name: `agencies-${abbr}.json`, bytes: res.bytes });
  }
  return { files, retas, lists, publishedOn, thisYear };
}

/** Which months of a year's file to load: all of them for a year new to us or published again, else the provisional and newer ones. */
export function monthsOf(year, info, state) {
  const all = Array.from({ length: 12 }, (_, i) => i + 1);
  const before = state?.files?.[year];
  if (!before || info.republished) return all;
  const from = addMonths(before.newestMonth, -(PROVISIONAL_MONTHS - 1));
  return all.filter((mo) => `${year}-${String(mo).padStart(2, "0")}-01` >= from);
}

/** What a year has finished so far: which file, and which states (not a batch number: the batches are planned afresh). */
const partialOf = (fetched, ctx) =>
  Object.fromEntries(
    Object.entries(fetched.retas).map(([y, info]) => [
      y,
      {
        sha: info.sha256,
        states: [...new Set([...(ctx.doneStates ?? []), ...(ctx.batch ?? [])])].sort(),
      },
    ]),
  );
const dropPartial = (partial, years) =>
  Object.fromEntries(Object.entries(partial ?? {}).filter(([y]) => !years.includes(Number(y))));

export function convertAgencies(fetched, state, now = new Date(), ctx = {}) {
  // The last batch marks the year loaded: every state of the year's file must have been loaded, in this attempt
  // or an earlier one (a state moved across a batch boundary by changed lists must not be skipped).
  if (ctx.final === true && ctx.batch && fetched.allStates) {
    const have = new Set([...(ctx.doneStates ?? []), ...ctx.batch]);
    const missing = fetched.allStates.filter((st) => !have.has(st));
    if (missing.length)
      throw new JobFailure(
        `the year is not whole: ${missing.length} state(s) are not loaded yet, so it is not marked loaded`,
      );
  }
  const table = agencyTable(fetched.lists);
  const counts = {
    read: 0,
    loaded: 0,
    agencies: 0,
    dropped: {
      "mailing address, zip code and coordinates": "never read",
      "months with no return": 0,
    },
    unmapped: { agencies: [], notInTheFBIsList: 0 },
    negative: 0,
    totalsOnly: 0,
  };
  // Pass one: which agencies, in which county, with what population, and the newest month with a return.
  const years = Object.keys(fetched.retas).map(Number).sort();
  const perYear = {};
  const placed = new Map();
  const unmappedAgencies = new Map();
  const slugs = new Map();
  let newest = state?.newestMonth ?? null;
  const yearNewest = {};
  // How complete each month is: the population of the agencies that reported it (every agency of the file,
  // whether or not it could be placed in a county).
  const measures = {};
  for (const y of years) {
    const info = fetched.retas[y];
    const recs = indexRecords(info.buf);
    perYear[y] = recs;
    const months = monthsOf(y, info, state);
    let top = null;
    for (const { header: h } of recs.values()) {
      counts.read++;
      for (const mo of h.reported)
        measures[`${y}-${String(mo).padStart(2, "0")}-01`] =
          (measures[`${y}-${String(mo).padStart(2, "0")}-01`] ?? 0) + h.population;
      const reportedIn = h.reported.filter((mo) => months.includes(mo));
      if (h.reported.length) top = Math.max(top ?? 0, ...h.reported);
      if (reportedIn.length === 0) continue;
      const a = table.get(h.ori);
      if (!a) {
        if (!ctx.batch || ctx.batchIndex === 0) counts.unmapped.notInTheFBIsList++;
        continue;
      }
      // A state's batch loads only its own agencies; the other batches load the rest (the months' measures
      // above are the whole country's whichever batch this is).
      if (ctx.batch && !ctx.batch.has(a.state)) continue;
      const county = resolveCounty(a.state, a.counties);
      if (!county.fips) {
        const u = unmappedAgencies.get(county.why) ?? { why: county.why, agencies: 0 };
        u.agencies++;
        unmappedAgencies.set(county.why, u);
        continue;
      }
      if (!placed.has(h.ori)) {
        const parent = `us:${county.fips}`;
        let slug = slugOf(a.name) || h.ori.toLowerCase();
        if (slugs.has(`${parent}/${slug}`)) slug = `${slug.slice(0, 70)}-${h.ori.toLowerCase()}`;
        slugs.set(`${parent}/${slug}`, true);
        placed.set(h.ori, {
          key: `ag:${h.ori}`,
          level: "agency",
          parent,
          name: a.name.slice(0, 120),
          slug,
          type: a.type,
          populations: {},
        });
      }
      placed.get(h.ori).populations[y] = h.population;
    }
    yearNewest[y] = top;
  }
  const places = [];
  const populations = [];
  for (const p of placed.values()) {
    const years2 = Object.entries(p.populations);
    const anyResidents = years2.some(([, n]) => n > 0);
    places.push({
      key: p.key,
      level: p.level,
      parent: p.parent,
      name: p.name,
      slug: p.slug,
      has_residents: anyResidents && !mapping.noResidentTypes.includes(p.type),
    });
    for (const [y, n] of years2) populations.push({ place: p.key, year: Number(y), population: n });
  }
  counts.agencies = places.length;
  counts.unmapped.agencies = [...unmappedAgencies.values()].sort((a, b) => b.agencies - a.agencies);
  // Never a month that is not over.
  const lastComplete = lastCompleteMonth(now);
  // The newest month of the newest year with any return.
  const topYear = years[years.length - 1];
  if (topYear !== undefined && yearNewest[topYear]) {
    let m = `${topYear}-${String(yearNewest[topYear]).padStart(2, "0")}-01`;
    if (m > lastComplete) m = lastComplete;
    if (!newest || m > newest) newest = m;
  }
  const provisionalFrom = newest ? addMonths(newest, -(PROVISIONAL_MONTHS - 1)) : null;
  // A month with no agency reporting is not recorded; one that reads far below the months before it is not in.
  const isIn = monthsIn(measures, ctx.stored ?? {}, AGENCY_IN_PERCENT, isoDay(now));
  const recorded = Object.fromEntries(Object.entries(measures).filter(([, v]) => v > 0));

  // Pass two, as the loader asks for them: each agency-month's rows, worked out as they are sent.
  function* figures() {
    for (const y of years) {
      const months = monthsOf(y, fetched.retas[y], state);
      for (const { header: h, offset } of perYear[y].values()) {
        if (!placed.has(h.ori)) continue;
        const line = retaLine(fetched.retas[y].buf, offset);
        for (const mo of h.reported) {
          if (!months.includes(mo)) continue;
          const period = `${y}-${String(mo).padStart(2, "0")}-01`;
          if (newest && period > newest) continue;
          const rows = agencyMonthRows(
            line,
            h.ori,
            y,
            mo,
            (provisionalFrom !== null && period >= provisionalFrom) || isIn[period] === false,
            counts,
          );
          counts.loaded += rows.length;
          yield* rows;
        }
      }
    }
  }

  const next = { files: { ...(state?.files ?? {}) } };
  for (const y of years)
    next.files[y] = {
      sha256: fetched.retas[y].sha256,
      newestMonth: yearNewest[y]
        ? `${y}-${String(yearNewest[y]).padStart(2, "0")}-01`
        : `${y}-01-01`,
    };
  return {
    places,
    populations,
    figures: figures(),
    incidents: null,
    newestMonth: newest,
    counts,
    // How complete each month is is recorded once, after the year's last batch, from the whole country.
    months: ctx.final === false ? undefined : { measures: recorded, percent: AGENCY_IN_PERCENT },
    next:
      ctx.final === false
        ? { partial: { ...(state?.partial ?? {}), ...partialOf(fetched, ctx) } }
        : { ...next, partial: dropPartial(state?.partial, years) },
  };
}

// ─── runs ────────────────────────────────────────────────────────────────────

export async function runStates({
  client,
  store,
  fetchImpl = fetch,
  env = {},
  now = new Date(),
  log = () => {},
  only,
}) {
  return runSource(
    { client, store, now, log },
    {
      source: SOURCE,
      stateKey: STATES_KEY,
      monthly: true,
      monthsPart: "states",
      fetch: (state) => fetchStates({ fetchImpl, env, now, state, only }),
      convert: (fetched, state, at, ctx) => convertStates(fetched, state, now, ctx),
    },
  );
}

/** The years of Return A to load, oldest first: the current year and the four before it. */
export const agencyYears = (now) => {
  const y = now.getUTCFullYear();
  return [y - 4, y - 3, y - 2, y - 1, y];
};

/**
 * At most this many agencies in a batch: about 70,000 staged figures. On the live database (6 Dec 2026) a batch of
 * about 600 agencies took two minutes to finish and refresh, past the API gateway's wait (a 504, while the database
 * carried on); batches of up to about 250 finished in under a minute.
 */
export const BATCH_AGENCIES = 250;

/** The states of a year, in groups of at most `max` agencies (a state of its own that is larger has a group alone). */
export function planBatches(lists, max = BATCH_AGENCIES) {
  const count = (json) =>
    Object.values(json ?? {}).reduce((n, g) => n + (Array.isArray(g) ? g.length : 0), 0);
  const batches = [];
  let cur = [];
  let n = 0;
  for (const { abbr } of STATE_ABBRS) {
    if (!(abbr in lists)) continue;
    const c = count(lists[abbr]);
    if (cur.length && n + c > max) {
      batches.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(abbr);
    n += c;
  }
  if (cur.length) batches.push(cur);
  return batches.map((b) => new Set(b));
}

/**
 * One year's file, loaded in batches of states, each batch its own run (its own REST calls and its own
 * transaction, so none is long) and each safe to repeat. The file and the agency lists are fetched once.
 * A batch that fails changes nothing of its own and the batches before it stay (each is whole states); the
 * year is not marked loaded until the last batch has finished, and run again it resumes at the batch that
 * failed. How complete each month is, the newest month and the level shading are done once, after the
 * last batch. Returns a result for each batch.
 */
export async function runAgenciesYear(year, ctx) {
  const {
    client,
    store,
    fetchImpl = fetch,
    env = {},
    now = new Date(),
    log = () => {},
    only,
  } = ctx;
  const base = { client, store, now, log };
  const spec = (fetchFn, convertFn, extra = {}) => ({
    source: SOURCE,
    stateKey: AGENCIES_KEY,
    monthly: true,
    monthsPart: "agencies",
    fetch: fetchFn,
    convert: convertFn,
    ...extra,
  });
  let state;
  let cache;
  try {
    // A store that cannot be read is this year's failed run (like a failed fetch); the other years still run.
    state = await store.readState(AGENCIES_KEY);
    cache = await fetchAgencies({ fetchImpl, env, now, state, only, years: [year] });
  } catch (e) {
    return [
      await runSource(
        base,
        spec(
          () => Promise.reject(e),
          () => ({}),
        ),
      ),
    ];
  }
  if (cache.unchanged)
    return [
      await runSource(
        base,
        spec(
          () => cache,
          () => ({}),
        ),
      ),
    ];
  const sha = cache.retas[year]?.sha256;
  const allStates = STATE_ABBRS.map((x) => x.abbr).filter((abbr) => abbr in cache.lists);
  // Resume by the states already finished (the same file), never by a batch number.
  const done = sha && state?.partial?.[year]?.sha === sha ? [...state.partial[year].states] : [];
  const remaining = Object.fromEntries(
    Object.entries(cache.lists).filter(([abbr]) => !done.includes(abbr)),
  );
  const plan = planBatches(remaining, ctx.batchAgencies ?? BATCH_AGENCIES);
  const results = [];
  let before = done;
  for (let i = 0; i < plan.length; i++) {
    const last = i === plan.length - 1;
    const doneStates = before;
    const r = await runSource(
      base,
      spec(
        () => ({
          ...cache,
          files: doneStates.length === 0 && i === 0 ? cache.files : [],
          batch: plan[i],
          batchIndex: i,
          doneStates,
          allStates,
          final: last,
        }),
        (fetched, st, at, c) =>
          convertAgencies(fetched, st, now, {
            ...c,
            batch: fetched.batch,
            batchIndex: fetched.batchIndex,
            doneStates: fetched.doneStates,
            final: fetched.final,
          }),
        {
          isFinal: (fetched) => fetched.final,
          finishedPeriods: (fetched) => Object.keys(fetched.retas).map((y) => `${y}-01-01`),
        },
      ),
    );
    results.push(r);
    if (r.status === "failed" || r.storeError) break;
    before = [...new Set([...before, ...plan[i]])];
  }
  return results;
}

/**
 * Every year's file, one run each, oldest first (so the newest month is set from the newest year last). A year
 * that fails does not stop the others. Returns the results, one per year.
 */
export async function runAgencies(ctx) {
  const results = [];
  for (const year of ctx.years ?? agencyYears(ctx.now ?? new Date()))
    results.push(...(await runAgenciesYear(year, ctx)));
  return results;
}

/** Both, the states first. Returns the states' result and then each year's. */
export async function run(ctx) {
  const states = await runStates(ctx);
  const agencies = await runAgencies(ctx);
  return [states, ...agencies];
}

export { isoDay, monthOf };
