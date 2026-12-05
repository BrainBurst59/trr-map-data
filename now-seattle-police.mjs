// The Now job for the Seattle Police Department's "Call Data" (cos-data.seattle.gov, dataset 33kz-ixgy)
// (the Sleuthr map documentation, sections 3 and 5). The feed is days behind, so Now shows it as what it is: late,
// in its own list. The job runs every hour and reads the last eight days each time, so a row the City adds late is
// still caught. It never sends `late`: the loader copies it from the feed's own row.
//
// The dataset has one row for each unit sent to a call, so a call is in the answer several times: the job reads its
// CAD event number as the key and keeps one item for each call. A call is held when its final type or its initial type
// is held, so a call that began as something held never shows because its final type is mild. The point the City gives
// is already blurred to the hundred block; the job rounds the address it asks for to the block all the same, and
// when it has none it uses the City's own neighbourhood name for the place.
import police from "./mappings/now-seattle-police.json" with { type: "json" };
import {
  localStamp,
  lookupOf,
  minuteOf,
  runNowJob,
  socrataStamp,
  sodaRows,
} from "./lib/now-feed.mjs";

export const SOURCE = "now-seattle-police";
export const mapping = police;
export const lookup = lookupOf(police);

const DATASET = "https://cos-data.seattle.gov/resource/33kz-ixgy.json";
const VIEW = "https://cos-data.seattle.gov/api/views/33kz-ixgy.json";
const LABEL = "cos-data.seattle.gov";
/** The only columns asked of the source. */
export const COLUMNS = [
  "cad_event_number",
  "final_call_type",
  "initial_call_type",
  "cad_event_original_time_queued",
  "dispatch_address",
  "dispatch_neighborhood",
  "dispatch_latitude",
  "dispatch_longitude",
];
export const WINDOW_DAYS = 8;
/** At most this many pages a run (a call has a row for each unit, so eight days are a few thousand rows). */
export const MAX_PAGES = 25;

export function read(row, timeZone = "America/Los_Angeles") {
  const key = String(row.cad_event_number ?? "").trim();
  return {
    types: [row.final_call_type, row.initial_call_type],
    ref: key || null,
    address: row.dispatch_address,
    placeName: row.dispatch_neighborhood,
    lat: row.dispatch_latitude,
    lon: row.dispatch_longitude,
    startedAt: minuteOf(row.cad_event_original_time_queued, timeZone),
  };
}

export const spec = {
  source: SOURCE,
  area: "seattle",
  dispatch: true,
  namedPlaces: true,
  lookup,
  async fetch({ fetchImpl, now, area }) {
    const stampMs = await socrataStamp({ fetchImpl, label: LABEL, viewUrl: VIEW });
    const since = localStamp(now.getTime() - WINDOW_DAYS * 86400_000, area.timeZone);
    const rows = await sodaRows({
      fetchImpl,
      label: LABEL,
      url: DATASET,
      maxPages: MAX_PAGES,
      params: {
        $select: COLUMNS.join(","),
        $where: `cad_event_original_time_queued >= '${since}'`,
        $order: "cad_event_original_time_queued DESC,:id",
      },
    });
    return { rows, stampMs };
  },
  read: (row) => read(row),
};

/** Runs the job once. */
export const run = (ctx) => runNowJob(ctx, spec);
