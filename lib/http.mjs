// Fetching for the jobs: a few tries, a clear refusal when a source says "too many requests", and
// errors that never carry a web address with a key in it or a response body.
import { JobFailure } from "../load.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The bytes a web address answers. `label` is a short name for the source, used in messages (never the
 * address, which may carry a key). Retries a server error or a dropped connection twice; a "too many
 * requests" answer is not retried (the schedule tries again later, which is what the FBI's limit needs);
 * any other refusal fails at once. `method` and `body` are for a source that is asked with a POST (Montréal's
 * SQL search); everything else is a GET. Returns { bytes, headers }.
 */
export async function getBytes(
  url,
  { fetchImpl = fetch, headers = {}, label, retries = 2, sleep = wait, range, method, body } = {},
) {
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        ...(method ? { method } : {}),
        ...(body === undefined ? {} : { body }),
        headers: range ? { ...headers, range } : headers,
      });
      if (res.status === 429)
        throw new JobFailure(`${label} said too many requests; try again later`);
      if (res.status >= 500) {
        last = new JobFailure(`${label} answered ${res.status}`);
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (!res.ok && res.status !== 206) throw new JobFailure(`${label} answered ${res.status}`);
      return { bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    } catch (e) {
      if (e instanceof JobFailure) {
        if (/too many requests/.test(e.message)) throw e;
        last = e;
        if (!/answered 5\d\d/.test(e.message)) throw e;
      } else {
        last = new JobFailure(`${label} could not be reached`);
        await sleep(500 * 2 ** attempt);
      }
    }
  }
  throw last ?? new JobFailure(`${label} could not be reached`);
}

/** The JSON a web address answers. A body that is not JSON is a failure that says so, not what it held. */
export async function getJson(url, opts) {
  const { bytes, headers } = await getBytes(url, opts);
  try {
    return { json: JSON.parse(bytes.toString("utf8")), bytes, headers };
  } catch {
    throw new JobFailure(`${opts?.label ?? "the source"} did not answer with JSON`);
  }
}
