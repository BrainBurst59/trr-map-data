// "A month is in only when it is about as complete as usual" (stage (g) review, item 9).
//
// The database holds the rule that decides which month is the newest one (`map_months_record`, in
// the map database migrations). This file is the same rule in the job, used for one
// thing only: to mark a month that is not in as provisional while its figures are loaded, which has to be known
// before the database has the month. A test keeps the two the same, month for month, on the same series.
//
// The rule: a month is in when its measure is above zero and at least `percent` of the median of the months
// before it (within twelve) that are held for the same source and part and are themselves in; a month that fell
// short never lowers the line for the ones after it. With no such month, any month above zero is in. A level that
// settles (six months in a row, each above zero and within 2% of the others) is in from the first of them, and
// the line starts there; a lag whose newest months keep falling is not six alike. A percent of 0 says the
// source is whole by construction and every month is in.
import { addMonths } from "../load.mjs";

/** The median of a list of numbers (the middle one, or the mean of the two middle ones). */
export function median(list) {
  const a = [...list].sort((x, y) => x - y);
  if (a.length === 0) return null;
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * Which of the months are in. `measures` is { "2026-09-01": 123, ... } for the months being judged, `stored`
 * the measures already held ({ month: n } or { month: { measure, in } }, from `map_months_stored`); a month in
 * both takes the new measure. Returns { month: boolean } for every month of the two together.
 */
export function monthsIn(measures, stored = {}, percent = 95, today = null) {
  // A settled month (a year before last or earlier: the FBI has published that year's final figures) is in
  // whatever its coverage; only open months (this year's and last year's) are judged. `today` is the run's own date.
  const settledBefore = today === null ? null : Number(String(today).slice(0, 4)) - 1;
  const all = new Map();
  for (const [m, v] of Object.entries(stored))
    all.set(m, typeof v === "object" ? Number(v.measure) : Number(v));
  for (const [m, v] of Object.entries(measures)) all.set(m, Number(v));
  const out = {};
  let start = null;
  const keys = [...all.keys()].sort();
  for (const m of keys) {
    const measure = all.get(m);
    if (percent === 0 || (settledBefore !== null && Number(m.slice(0, 4)) < settledBefore)) {
      out[m] = true;
      continue;
    }
    const from = addMonths(m, -12);
    const before = [...all]
      .filter(([k]) => k < m && k >= from && out[k] && (start === null || k >= start))
      .map(([, v]) => v);
    const med = median(before);
    let ok = measure > 0 && (med === null || measure >= (med * percent) / 100);
    if (!ok) {
      // The new level: this month and the five before it, all above zero and within 2% of each other, are a
      // level that has held, not a lag still filling in. The six are in and the line starts at the first.
      const run = [0, 1, 2, 3, 4, 5].map((k) => all.get(addMonths(m, -k)));
      if (
        run.every((v) => v !== undefined && v > 0) &&
        Math.max(...run) <= Math.min(...run) * 1.02
      ) {
        for (let k = 1; k <= 5; k++) out[addMonths(m, -k)] = true;
        start = addMonths(m, -5);
        ok = true;
      }
    }
    out[m] = ok;
  }
  return out;
}
