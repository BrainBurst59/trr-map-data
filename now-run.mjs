// The request handler of the Now jobs' Edge Function (the Now jobs' Edge Function is a thin entry that calls
// this). The database's scheduler asks it, as an HTTP POST, to run one job once:
//
//   POST   { "source": "now-seattle-fire" | "now-seattle-police" | "now-nws-alerts" }
//   header x-now-secret: the function's NOW_RUN_SECRET setting
//   answer { "ok": true | false, "line": "<the job's one public line>" }
//
// A request without the right secret is answered 401 and nothing else, before the body is read. The secret, the
// service key and anything a source sent are never logged or answered; the only text out is the job's own line,
// which carries counts by kind and a short reason (lib/now-feed.mjs).
import { liveClient } from "./load.mjs";

/** The jobs a request may name, loaded only when asked for. */
export const JOBS = {
  "now-seattle-fire": () => import("./now-seattle-fire.mjs"),
  "now-seattle-police": () => import("./now-seattle-police.mjs"),
  "now-nws-alerts": () => import("./now-nws-alerts.mjs"),
};

/** Equal strings, compared in time that does not depend on where they differ. */
export function sameSecret(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string" || expected === "") return false;
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

const answer = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/**
 * Handles one request. `env(name)` reads the function's settings (NOW_RUN_SECRET, SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY); the rest is for tests.
 */
export async function handleNowRun(
  request,
  { env, jobs = JOBS, client, fetchImpl = fetch, now = () => new Date(), log = console.log },
) {
  if (!sameSecret(request.headers.get("x-now-secret"), env("NOW_RUN_SECRET")))
    return answer(401, { ok: false, line: "not allowed" });
  if (request.method !== "POST") return answer(405, { ok: false, line: "use POST" });
  let source;
  try {
    source = (await request.json())?.source;
  } catch {
    return answer(400, { ok: false, line: "the request is not JSON" });
  }
  if (typeof source !== "string" || !Object.hasOwn(jobs, source))
    return answer(400, { ok: false, line: "unknown source" });
  let db = client;
  if (!db) {
    try {
      db = liveClient({ url: env("SUPABASE_URL"), key: env("SUPABASE_SERVICE_ROLE_KEY") });
    } catch {
      return answer(500, { ok: false, line: "the function's database settings are not set" });
    }
  }
  const job = await jobs[source]();
  const result = await job.run({ client: db, now: now(), fetchImpl, log });
  return answer(result.ok ? 200 : 502, { ok: result.ok, line: result.line });
}
