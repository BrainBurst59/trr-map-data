// The founders' private Cloudflare R2 bucket (decision D21) as the jobs' store: the same methods as the
// folder store in load.mjs (createLocalStore), with the same layout of keys:
//   raw/<source>/<day>/<name>       exactly what the source answered, kept as it came
//   state/<source>.json             what the last success loaded
//   runs/<source>/<time>.json       the result of each run
//
// Talks to R2's S3-compatible API at https://<account>.r2.cloudflarestorage.com/<bucket>/<key>, signed with
// Signature Version 4 (region "auto", service "s3") by lib/sigv4.mjs, using the built-in fetch.
//
// WHAT IS NEVER PRINTED OR THROWN. These logs are public. Nothing here logs. An error says only the status R2
// answered and R2's own error code ("R2 answered 403 (SignatureDoesNotMatch)"), or that R2 could not be
// reached: never a key, a signature, a header, an address, a response body or anything about an object.
import { JobFailure, isoDay, sha256 } from "../load.mjs";
import { payloadHashOf, signRequest, uriEncode } from "./sigv4.mjs";

export const R2_VARIABLES = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
];

/**
 * Which store the environment asks for: "r2" when all four R2 variables are set, "folder" when none is, and
 * a thrown JobFailure naming the missing variables (names only, never a value) when only some are.
 */
export function chooseStore(env) {
  const set = R2_VARIABLES.filter((n) => typeof env[n] === "string" && env[n].trim() !== "");
  if (set.length === 0) return "folder";
  if (set.length === R2_VARIABLES.length) return "r2";
  const missing = R2_VARIABLES.filter((n) => !set.includes(n));
  throw new JobFailure(
    `the bucket is only partly set up: missing ${missing.join(", ")} (set all four, or none to use the folder)`,
  );
}

const encodeKey = (key) => key.split("/").map(uriEncode).join("/");

/** R2's error code from an error body: letters and digits only, or nothing. */
function errorCode(text) {
  const m = /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(text ?? "");
  return m ? m[1] : null;
}

// A value pasted into a secret setting often carries a trailing newline or space.
const trimmed = (v) => (typeof v === "string" ? v.trim() : v);

export function createR2Store({
  accountId: rawAccountId,
  accessKeyId: rawAccessKeyId,
  secretAccessKey: rawSecretAccessKey,
  bucket: rawBucket,
  fetchImpl = fetch,
  clock = () => new Date(),
}) {
  const accountId = trimmed(rawAccountId);
  const accessKeyId = trimmed(rawAccessKeyId);
  const secretAccessKey = trimmed(rawSecretAccessKey);
  const bucket = trimmed(rawBucket);
  if (!/^[A-Za-z0-9-]{1,64}$/.test(accountId ?? ""))
    throw new JobFailure("R2_ACCOUNT_ID is not a valid account id");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket ?? ""))
    throw new JobFailure("R2_BUCKET is not a valid bucket name");
  if (!accessKeyId) throw new JobFailure("R2_ACCESS_KEY_ID is not set");
  if (!secretAccessKey) throw new JobFailure("R2_SECRET_ACCESS_KEY is not set");
  const origin = `https://${accountId}.r2.cloudflarestorage.com`;

  /** One signed request. Returns the Response when ok, or when `allow` lists its status; throws otherwise. */
  async function send(method, key, { query, body, headers = {}, allow = [] } = {}) {
    const path = key === undefined ? `/${bucket}` : `/${bucket}/${encodeKey(key)}`;
    const qs = query
      ? "?" +
        Object.entries(query)
          .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
          .join("&")
      : "";
    const payloadHash = payloadHashOf(body);
    const signed = signRequest({
      method,
      url: `${origin}${path}${qs}`,
      headers: { ...headers, "x-amz-content-sha256": payloadHash },
      payloadHash,
      accessKeyId,
      secretAccessKey,
      region: "auto",
      service: "s3",
      date: clock(),
    });
    let res;
    try {
      // A redirect would carry the signed request somewhere else: R2 never redirects, so refuse one.
      res = await fetchImpl(`${origin}${path}${qs}`, {
        method,
        headers: signed,
        body,
        redirect: "error",
      });
    } catch {
      throw new JobFailure("R2 could not be reached");
    }
    if (res.ok || allow.includes(res.status)) return res;
    let code = null;
    try {
      code = errorCode(await res.text());
    } catch {
      /* the status is what we have */
    }
    throw new JobFailure(`R2 answered ${res.status}${code ? ` (${code})` : ""}`);
  }

  const exists = async (key) => (await send("HEAD", key, { allow: [404] })).status !== 404;
  const put = (key, body, contentType) =>
    send("PUT", key, { body, headers: { "content-type": contentType } });

  return {
    dir: undefined,
    async keepRaw(source, name, bytes, now) {
      const day = `raw/${source}/${isoDay(now)}`;
      const stamp = now.toISOString().slice(11, 19).replace(/:/g, "");
      // Never overwrite what was kept: the plain name, then with the time, then with the time and a counter.
      let key = `${day}/${name}`;
      if (await exists(key)) {
        key = `${day}/${stamp}-${name}`;
        for (let n = 2; await exists(key); n++) key = `${day}/${stamp}-${n}-${name}`;
      }
      await put(key, bytes, "application/octet-stream");
      return { path: key, sha256: sha256(bytes), bytes: bytes.length };
    },
    async readState(source) {
      const res = await send("GET", `state/${source}.json`, { allow: [404] });
      if (res.status === 404) return null;
      try {
        return JSON.parse(await res.text());
      } catch {
        return null;
      }
    },
    async writeState(source, state) {
      await put(`state/${source}.json`, JSON.stringify(state, null, 2) + "\n", "application/json");
    },
    async writeResult(source, now, result) {
      // Results written at the same instant (the agencies' batches share one clock) each get their own key.
      const stem = `runs/${source}/${now.toISOString().replace(/[:.]/g, "-")}`;
      let key = `${stem}.json`;
      for (let n = 2; await exists(key); n++) key = `${stem}-${n}.json`;
      await put(key, JSON.stringify(result, null, 2) + "\n", "application/json");
      return key;
    },
    // The bucket never deletes: its purpose is that any figure can be traced back to what the source said
    // (the folder's pruning exists only until the bucket does). Kept so runSource's call is unchanged.
    async prune() {},
  };
}
