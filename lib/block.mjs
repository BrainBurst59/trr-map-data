// Rounding a place to the block, and a point to the grid (the Sleuthr map documentation, section 7, rules 1 and 2).
//
// A street address is asked of the source only so it can be rounded here, and goes no further than the job's
// memory. The only places that leave this file are:
//   "1200 block of Mill Lane"      the house number rounded down to its hundred ("First block of Mill Lane" for 1 to 99)
//   "Mill Lane and Union St"       an intersection, which is already a public place
//   null                           the address cannot be made safe, so the call is counted as unplaced and dropped
// (The area's own name, or a neighbourhood's, is a third form the jobs use when the source has only a point; see
// nameOfPlace.) Anywhere in a label, digits are allowed only as part of a numbered street ("24th", "1st") or a
// highway ("I-5", "SR 99", "US 2", "Hwy 99").
//
// The grid: a point is snapped to the nearest multiple of the area's steps (latitude 0.0015, longitude 0.002), worked
// out in whole ten-thousandths of a degree so the answer is exact (47.6055, never 47.605500000000006).

/** The grid steps, in ten-thousandths of a degree (the contract's 0.0015 and 0.002). */
export const GRID = { latUnits: 15, lonUnits: 20, perDegree: 10000 };

/** The nearest grid point to a latitude and longitude, as exact decimals; null for anything that is not a point. */
export function snapToGrid(lat, lon) {
  if (lat === null || lon === null || lat === undefined || lon === undefined) return null;
  if (String(lat).trim() === "" || String(lon).trim() === "") return null;
  const a = Number(lat);
  const b = Number(lon);
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180)
    return null;
  const snap = (v, step) => (Math.round((v * GRID.perDegree) / step) * step) / GRID.perDegree;
  // `+ 0` turns -0 into 0.
  return { lat: snap(a, GRID.latUnits) + 0, lon: snap(b, GRID.lonUnits) + 0 };
}

/** True when a point is exactly on the grid (the test the database makes, in whole ten-thousandths). */
export function onGrid(lat, lon) {
  const a = Math.round(lat * GRID.perDegree);
  const b = Math.round(lon * GRID.perDegree);
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    a % GRID.latUnits === 0 &&
    b % GRID.lonUnits === 0 &&
    Math.abs(a / GRID.perDegree - lat) < 1e-9 &&
    Math.abs(b / GRID.perDegree - lon) < 1e-9
  );
}

const DIRECTIONS = new Set(["N", "S", "E", "W", "NE", "NW", "SE", "SW"]);
const ORDINAL = /^\d+(?:st|nd|rd|th)$/i;
// A highway as the feeds write it: "I5", "I-5", "SR 99", "SR99", "US 2", "HWY 99", "State Route 99".
const HIGHWAY_NAMES = "I|SR|US|HWY|STATE ROUTE|HIGHWAY|INTERSTATE";
const HIGHWAY_IN_TEXT = new RegExp(`\\b(${HIGHWAY_NAMES})[ -]?(\\d{1,3})\\b`, "gi");
const HIGHWAY_WHOLE = new RegExp(`^(?:${HIGHWAY_NAMES})[ -]?\\d{1,3}$`, "i");
const HIGHWAY_WORD = {
  I: "I-",
  INTERSTATE: "I-",
  SR: "SR ",
  "STATE ROUTE": "SR ",
  US: "US ",
  HWY: "Hwy ",
  HIGHWAY: "Hwy ",
};
const MARK = "\u0001";
const UNIT_WORDS =
  "apt|apartment|unit|ste|suite|rm|room|bldg|building|fl|floor|lot|space|spc|trlr|trailer";
// A unit is a unit word and then a number or one letter ("Apt 2", "Unit B", "Ste 400", "Apt 2B").
const UNIT = new RegExp(
  `(?:^|\\s+)(?:${UNIT_WORDS})\\b\\.?\\s*(?:\\d+[A-Za-z]?|[A-Za-z])(?=\\s|$)`,
  "gi",
);
// A unit word with nothing after it ("1219 Mill Ln Apt"), at the end.
const BARE_UNIT = new RegExp(`(?:^|\\s+)(?:${UNIT_WORDS})\\b\\.?\\s*$`, "i");
const TRAVEL = /\s+(?:NB|SB|EB|WB)\b\.?/gi;
// Everything a label may hold once it is made: letters, digits, spaces, apostrophes, full stops and hyphens.
const SAFE = /^[A-Za-z0-9][A-Za-z0-9 '.-]*$/;

/** One word with its capitals fixed: "QUARRY" and "quarry" are "Quarry"; a direction stays in capitals; "24TH" is "24th". */
function cap(word) {
  if (word.length <= 2 && DIRECTIONS.has(word.toUpperCase())) return word.toUpperCase();
  if (ORDINAL.test(word)) return word.toLowerCase();
  if (/\d/.test(word)) return word;
  // Mixed case ("McGraw", "DeKalb") is kept; all capitals or all lower case is made "Word" ("O'BRIEN" is "O'Brien").
  if (word !== word.toUpperCase() && word !== word.toLowerCase()) return word;
  return word
    .toLowerCase()
    .replace(/^([a-z])'([a-z])/, (_, a, b) =>
      `${a}'${b}`.replace(/^./, (c) => c.toUpperCase()).replace(/'./, (c) => c.toUpperCase()),
    )
    .replace(/(^|-)([a-z])/g, (_, edge, c) => edge + c.toUpperCase());
}

/** "QUARRY PIKE" is "Quarry Pike", "i5" is "I-5"; highways and directions are fixed. */
function titleCase(text) {
  const marked = text.replace(
    HIGHWAY_IN_TEXT,
    (_, name, n) => `${MARK}${HIGHWAY_WORD[name.toUpperCase()]}${n}${MARK}`,
  );
  return marked
    .split(new RegExp(`(${MARK}[^${MARK}]*${MARK})`))
    .map((part) =>
      part.startsWith(MARK)
        ? ` ${part.slice(1, -1)} `
        : part.split(/\s+/).filter(Boolean).map(cap).join(" "),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The street words of a part, with units, travel directions and anything after a comma taken off. */
function streetWords(raw) {
  return String(raw ?? "")
    .split(",")[0]
    .replace(/#\s*[\w-]*/g, " ")
    .replace(UNIT, " ")
    .replace(BARE_UNIT, " ")
    .replace(TRAVEL, " ")
    .replace(/\bblock\s+of\b/gi, " ")
    .replace(/\.+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True when text has a digit that is not part of an ordinal or a highway. */
function hasOtherDigits(text) {
  const rest = text
    .replace(HIGHWAY_IN_TEXT, " ")
    .split(/\s+/)
    .filter((w) => w && !ORDINAL.test(w))
    .join(" ");
  return /\d/.test(rest);
}

/** A street name made safe: no house number, no stray digit, and words with letters in them (or a highway); else null. */
function streetName(text) {
  const name = titleCase(streetWords(text));
  if (!name || name.length > 60 || !SAFE.test(name) || hasOtherDigits(name)) return null;
  const letters = /[A-Za-z]{2}/.test(name.replace(HIGHWAY_IN_TEXT, " "));
  return letters || /^(?:I-|SR |US |Hwy )\d{1,3}$/.test(name) ? name : null;
}

/** The house number rounded down to its hundred, and what is left of the address after it; null when there is none. */
function leadingNumber(text) {
  // "12XX BLOCK", "1XX BLK": the feed's own rounding.
  let m = /^(\d{1,4})([xX]{1,3})\b\s*(?:(?:blk|block|bl)\b\.?\s*(?:of\b\s*)?)?(.*)$/.exec(text);
  if (m) {
    const value = Number(m[1]) * 10 ** m[2].length;
    return { hundred: Math.floor(value / 100) * 100, rest: m[3] };
  }
  // "1219", "1219-1221", "1219A", "1219 1/2", "1200 Blk", "1200 BLOCK OF".
  m =
    /^(\d{1,6})(?:\s*-\s*\d{1,6})?[A-Za-z]?\b\s*(?:\d+\/\d+\b\s*)?(?:(?:blk|block|bl)\b\.?\s*(?:of\b\s*)?)?(.*)$/i.exec(
      text,
    );
  if (!m) return null;
  return { hundred: Math.floor(Number(m[1]) / 100) * 100, rest: m[2] };
}

const SUFFIXES = new Set(
  `st street ave av avenue way pl place rd road blvd boulevard dr drive ln lane ct court pkwy pky parkway ter terrace
   cir circle loop hwy highway broadway pike alley aly trl trail sq square fwy freeway expy walk path`.split(
    /\s+/,
  ),
);
/** True when a street name ends in a street suffix (then perhaps a direction), or is a highway or a numbered street. */
function looksLikeStreet(name) {
  if (/^(?:I-|SR |US |Hwy )\d{1,3}$/.test(name)) return true;
  const words = name.split(" ");
  while (words.length > 1 && DIRECTIONS.has(words.at(-1).toUpperCase())) words.pop();
  const last = words.at(-1);
  if (ORDINAL.test(last)) return true;
  return (
    (words.length > 1 || last.toLowerCase() === "broadway") && SUFFIXES.has(last.toLowerCase())
  );
}

const SEPARATOR = /\s*(?:\/|&|@|\band\b|\bat\b)\s*/i;

/**
 * An address as the sources write it, rounded to the block or made an intersection. Returns the place's label, or
 * null when it cannot be done safely (a named place with no number and no cross street, a lone road, nonsense).
 *
 *   "1219 Mill Lane"          "1200 block of Mill Lane"
 *   "12 Mill Lane"            "First block of Mill Lane"
 *   "Mill Lane / Union St"    "Mill Lane and Union St"
 */
export function blockOf(address) {
  if (typeof address !== "string") return null;
  const text = address
    .replace(/\b[NSEW]\/B\b/gi, " ")
    .replace(/(^|\s)\d+\/\d+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > 120) return null;

  // An intersection: two street names with a separator between them.
  const parts = text.split(SEPARATOR).filter((p) => p.trim());
  if (parts.length >= 2) {
    const names = parts.slice(0, 2).map((p) => {
      // A house number in front of one side is noise at an intersection: it is dropped, never kept.
      const lead = leadingNumber(p.trim());
      const name = streetName(lead ? lead.rest : p);
      // Each side must look like a street, so a place's name ("Joe's Bar") is never passed through.
      return name && looksLikeStreet(name) ? name : null;
    });
    if (names[0] && names[1] && names[0].toLowerCase() !== names[1].toLowerCase())
      return `${names[0]} and ${names[1]}`;
    return null;
  }

  const lead = leadingNumber(text);
  if (!lead) return null;
  const name = streetName(lead.rest);
  if (!name) return null;
  return lead.hundred < 100 ? `First block of ${name}` : `${lead.hundred} block of ${name}`;
}

/**
 * A neighbourhood's or an area's name as a place: letters, spaces, apostrophes, full stops and hyphens only ("A/B"
 * becomes "A and B"). Returns null for anything else, and for the feeds' ways of saying nothing.
 */
export function nameOfPlace(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text || text.length > 60 || /^(?:-+|unknown|n\/a|none|null)$/i.test(text)) return null;
  if (/[^A-Za-z '.\-/]/.test(text) || !/[A-Za-z]{2}/.test(text)) return null;
  const cased =
    text === text.toUpperCase() || text === text.toLowerCase()
      ? titleCase(text.replace(/\//g, " / "))
      : text;
  return cased.replace(/\s*\/\s*/g, " and ");
}

const LABEL_UNITS =
  /\b(?:apt|apartment|unit|suite|ste|rm|room|bldg|building|trlr|trailer|lot|space|spc|floor|fl)\b/i;

/**
 * The database's own test of a place (private.live_place_ok), ported: a label it would refuse is never sent.
 * Length 3 to 120, trimmed, no double spaces, only letters, digits and . , ' & -; digits only in a block's hundred, a
 * numbered street or a highway; and no unit word (the database's list, and a few more).
 */
export function labelOk(label) {
  if (typeof label !== "string") return false;
  let v = label;
  if (v.length < 3 || v.length > 120 || v !== v.trim() || /\s\s/.test(v)) return false;
  if (!/^[A-Za-zÀ-ÖØ-öø-ÿ0-9 .,'&-]+$/.test(v)) return false;
  if (/^[1-9][0-9]{0,3}00 block of /.test(v)) v = v.replace(/^[1-9][0-9]{0,3}00 block of /, "");
  else if (/^First block of /.test(v)) v = v.replace(/^First block of /, "");
  if (v.trim().length < 2) return false;
  v = v.replace(/\b(?:I-[0-9]{1,3}|(?:SR|US|Hwy)[ -][0-9]{1,3})\b/g, " ");
  v = v.replace(/\b[0-9]+(?:st|nd|rd|th)\b/gi, " ");
  if (/[0-9]/.test(v)) return false;
  return !LABEL_UNITS.test(v);
}
