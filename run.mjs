#!/usr/bin/env node
// Runs one of the map's fetch jobs (the Sleuthr map documentation):
//
//   node run.mjs <job> [--dir <folder>] [--states WY,DE] [--years 2025] [--accept-drops] [--out <folder>]
//
//   job   world-bank | census-population | fbi-states | fbi-agencies | city-seattle | city-boston | city-dallas |
//         city-montreal | city-san-francisco | city-los-angeles | city-san-diego | city-portland | city-population |
//         census-places
//   --dir     where the untouched copies, the state and the result records are kept (default ./data).
//             Used only when no bucket is set up: with all four R2 variables below set, they are kept in the
//             founders' private bucket (D21) instead and --dir is ignored.
//   --states  only these states (a first sizing, or a test). --years  only these Return A years; each
//             year is its own run, so run again just the year that failed.
//   --accept-drops  (the city jobs only) for a founder who has looked at a refusal to load a settled month
//             that would hold more than 20% fewer incidents than we hold. Never set in the schedule.
//   --out     (census-places only) a folder for the city outline files, written once the database has taken the run.
//
// WHAT IS PRINTED. These logs are public (the jobs' repository is). A line carries a source, a status, how many
// rows were loaded and changed, the newest month and how many older figures were revised, by kind and by
// group: never a place with a count, and nothing at all about a sensitive offence. The changes themselves are
// kept in the database (map.revisions) for the founders.
//
// The settings come from the environment, which the scheduled workflow fills from its secret settings:
//   SUPABASE_URL                 the project's address
//   SUPABASE_SERVICE_ROLE_KEY    the service role key (only here; never a NEXT_PUBLIC_ variable, never in the app)
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
//                                the private bucket (all four, or none; some but not all stops the job)
//   FBI_API_KEY                  the api.data.gov key for the FBI's Explorer (the FBI jobs only)
//
// The exit code is 0 when every run succeeded or had nothing new, and 1 when any failed, so a failed run
// turns the workflow red and the founders are told.
import { fileURLToPath } from "node:url";
import { createLocalStore, liveClient } from "./load.mjs";
import { chooseStore, createR2Store } from "./lib/r2-store.mjs";

const JOBS = {
  "world-bank": async (ctx) => (await import("./world-bank.mjs")).run(ctx),
  "census-population": async (ctx) => [await (await import("./census-population.mjs")).run(ctx)],
  "fbi-states": async (ctx) => [await (await import("./fbi-cde.mjs")).runStates(ctx)],
  "fbi-agencies": async (ctx) => (await import("./fbi-cde.mjs")).runAgencies(ctx),
  "city-seattle": async (ctx) => [await (await import("./city-seattle.mjs")).run(ctx)],
  "city-boston": async (ctx) => [await (await import("./city-boston.mjs")).run(ctx)],
  "city-dallas": async (ctx) => [await (await import("./city-dallas.mjs")).run(ctx)],
  "city-population": async (ctx) => [await (await import("./city-population.mjs")).run(ctx)],
  "city-montreal": async (ctx) => [await (await import("./city-montreal.mjs")).run(ctx)],
  "city-san-francisco": async (ctx) => [await (await import("./city-san-francisco.mjs")).run(ctx)],
  "city-los-angeles": async (ctx) => [await (await import("./city-los-angeles.mjs")).run(ctx)],
  "city-san-diego": async (ctx) => [await (await import("./city-san-diego.mjs")).run(ctx)],
  "city-portland": async (ctx) => [await (await import("./city-portland.mjs")).run(ctx)],
  "census-places": async (ctx) => [await (await import("./census-places.mjs")).run(ctx)],
};

/** The words after the job's name: --dir, --states, --years, --accept-drops, --out. */
export function parseArgs(argv) {
  const [job, ...rest] = argv;
  const out = { job, dir: "data", only: undefined, years: undefined, allowDrops: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--dir") out.dir = rest[++i];
    else if (a === "--states")
      out.only = String(rest[++i])
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    else if (a === "--years")
      out.years = String(rest[++i])
        .split(",")
        .map((y) => Number(y))
        .filter((y) => Number.isInteger(y));
    else if (a === "--accept-drops") out.allowDrops = true;
    else if (a === "--out") out.outDir = rest[++i];
    else throw new Error(`unexpected argument ${a}`);
  }
  return out;
}

/** The one line printed for a result: counts by kind and group, never a place, a figure's value or a sensitive type. */
export function printable(r) {
  return JSON.stringify({
    source: r.source,
    status: r.status,
    loaded: r.loaded,
    newestMonth: r.newestMonth,
    latestMonthSet: r.latestMonthSet,
    olderFiguresRevised: {
      total: r.revisions?.total ?? 0,
      byKind: r.revisions?.by_kind ?? {},
      byGroup: r.revisions?.by_group ?? {},
    },
    error: r.error,
    storeError: r.storeError ?? null,
  });
}

/**
 * True when any run failed, or when the store could not keep a record of one (a run that did its work but whose
 * state or result could not be written still turns the workflow red, so the founders hear of it).
 */
export const anyFailed = (results) => results.some((r) => r.status === "failed" || r.storeError);

/**
 * The store the environment asks for: the bucket when all four R2 variables are set, the folder when none is.
 * Some but not all throws, naming the missing variables (never a value), before anything is fetched or kept.
 */
export function storeFor(dir, env, fetchImpl) {
  if (chooseStore(env) === "folder") return createLocalStore(dir);
  return createR2Store({
    accountId: env.R2_ACCOUNT_ID,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    bucket: env.R2_BUCKET,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!JOBS[args.job]) {
    console.error(
      `usage: node run.mjs <${Object.keys(JOBS).join(" | ")}> [--dir <folder>] [--states WY,DE] [--years 2025] [--accept-drops] [--out <folder>]`,
    );
    process.exit(2);
  }
  const store = storeFor(args.dir, process.env);
  const client = liveClient({
    url: process.env.SUPABASE_URL,
    key: process.env.SUPABASE_SERVICE_ROLE_KEY,
  });
  const results = await JOBS[args.job]({
    client,
    store,
    env: { FBI_API_KEY: process.env.FBI_API_KEY },
    only: args.only,
    years: args.years,
    allowDrops: args.allowDrops,
    outDir: args.outDir,
    now: new Date(),
    log: (m) => console.log(m),
  });
  for (const r of results) {
    // The result, without the long lists, and with counts only (see the top of this file).
    console.log(printable(r));
  }
  process.exit(anyFailed(results) ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main().catch((e) => {
    console.error(
      `the job could not start: ${e instanceof Error ? e.message : String(e)}`.replace(
        /https?:\/\/\S+/g,
        "[address]",
      ),
    );
    process.exit(1);
  });
