// The Now job for the Seattle Fire Department's "Real Time Fire 911 Calls" (data.seattle.gov, dataset kzjm-xkqj)
// (the Sleuthr map documentation, section 5). Every five minutes it asks for the calls of the last few hours, drops
// what Now never shows, rounds each address to the block and each point to the grid, and loads what is left.
// The shared steps, and everything about what may be shown and printed, are in lib/now-feed.mjs.
//
// Columns asked for (read from the dataset's own metadata): the time, the type, the address, latitude and longitude,
// and the incident number (the call's key; the loader hashes it, and it is never printed). Nothing else is asked for.
// The feed never says a call closed, so `ends_at` and `over_at` stay empty: the database ends an item after its
// window (decision N9 of the Now plan).
import { sha256 } from "./load.mjs";
import fire from "./mappings/now-seattle-fire.json" with { type: "json" };
import {
  localStamp,
  lookupOf,
  minuteOf,
  runNowJob,
  socrataStamp,
  sodaRows,
} from "./lib/now-feed.mjs";

export const SOURCE = "now-seattle-fire";
export const mapping = fire;
export const lookup = lookupOf(fire);

const DATASET = "https://data.seattle.gov/resource/kzjm-xkqj.json";
const VIEW = "https://data.seattle.gov/api/views/kzjm-xkqj.json";
const LABEL = "data.seattle.gov";
/** The only columns asked of the source. */
export const COLUMNS = ["datetime", "type", "address", "latitude", "longitude", "incident_number"];
/**
 * How far back each run reads. The job keeps nothing between runs (there is no untouched copy of a Now feed), so it
 * reads a trailing window every time; loading a call again changes nothing. Six hours is twice the longest time a
 * fire call stays in Now (three hours, N9), which also catches a row the feed adds late.
 */
export const WINDOW_HOURS = 6;

/** What a fire row says, by name: the type, a place to round, the point, the time, the key. */
export function read(row, timeZone = "America/Los_Angeles") {
  const incident = String(row.incident_number ?? "").trim();
  return {
    types: [row.type],
    // With no incident number, the time, type and address together are the key, as a SHA-256 hex of them (the database hashes it again).
    ref: incident || sha256(`${row.datetime ?? ""}|${row.type ?? ""}|${row.address ?? ""}`),
    address: row.address,
    lat: row.latitude,
    lon: row.longitude,
    startedAt: minuteOf(row.datetime, timeZone),
  };
}

export const spec = {
  source: SOURCE,
  area: "seattle",
  dispatch: true,
  namedPlaces: false,
  lookup,
  async fetch({ fetchImpl, now, area }) {
    const stampMs = await socrataStamp({ fetchImpl, label: LABEL, viewUrl: VIEW });
    const since = localStamp(now.getTime() - WINDOW_HOURS * 3600_000, area.timeZone);
    const rows = await sodaRows({
      fetchImpl,
      label: LABEL,
      url: DATASET,
      params: {
        $select: COLUMNS.join(","),
        $where: `datetime >= '${since}'`,
        $order: "datetime DESC,:id",
      },
    });
    return { rows, stampMs };
  },
  read: (row) => read(row),
};

/** Runs the job once. */
export const run = (ctx) => runNowJob(ctx, spec);
