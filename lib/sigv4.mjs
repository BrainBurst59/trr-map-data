// AWS Signature Version 4, written with node:crypto only (no dependency), for the one thing the jobs need it
// for: signing requests to the founders' private R2 bucket, whose S3-compatible API uses region "auto" and
// service "s3". Steps as AWS documents them ("Create a signed AWS API request"): canonical request, string to
// sign, derived signing key, signature.
//
// Nothing here prints or returns the secret: the result is the headers to send. Callers must never log them.
import { createHash, createHmac } from "node:crypto";

const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 percent-encoding, as SigV4 wants it (encodeURIComponent leaves ! ' ( ) * alone). */
export const uriEncode = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** The SHA-256 of a request body (or of nothing), as lower-case hex. */
export const payloadHashOf = (body) => sha256hex(body ?? "");

/** "20150830T123600Z" for a Date. */
export const amzDate = (d) => d.toISOString().replace(/[:-]|\.\d{3}/g, "");

/**
 * Signs a request. `url` is a URL string whose path is already encoded the way it is sent. `headers` are the
 * headers to sign besides `host` (which is added from the URL); every one given is signed. `payloadHash` is the
 * SHA-256 hex of the body. Returns the headers to send: the ones given plus `x-amz-date` when it was not
 * given, and `authorization`. (`host` is left out: fetch sets it.)
 */
export function signRequest({
  method,
  url,
  headers = {},
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region,
  service,
  date,
}) {
  const u = new URL(url);
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const all = { ...headers };
  if (!Object.keys(all).some((k) => k.toLowerCase() === "x-amz-date")) all["x-amz-date"] = stamp;
  const forSigning = { host: u.host };
  for (const [k, v] of Object.entries(all))
    forSigning[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  const names = Object.keys(forSigning).sort();
  const canonicalHeaders = names.map((n) => `${n}:${forSigning[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const query = [...u.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [
    method,
    u.pathname,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    forSigning["x-amz-date"],
    scope,
    sha256hex(canonicalRequest),
  ].join("\n");
  const kSigning = hmac(
    hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service),
    "aws4_request",
  );
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
