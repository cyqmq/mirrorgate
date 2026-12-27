/*
 * Signed remote catalog support for the go. Worker.
 *
 * The embedded mirrors.generated.js remains the offline default. When
 * CATALOG_URL is configured, the Worker fetches a signed JSON envelope:
 *
 *   { "alg": "ES256", "keyId": "...", "payload": {...}, "sig": "<base64url>" }
 *
 * and verifies `sig` (ECDSA P-256 / SHA-256, IEEE P1363) against the pinned
 * public JWK over `canonicalJSON(payload)`. A tampered, unsigned, or
 * wrong-key payload is rejected and the embedded catalog stays in use, so a
 * compromised CDN/storage origin cannot inject mirrors.
 *
 * canonicalJSON sorts object keys recursively and emits no whitespace, so the
 * signer (scripts/sign-catalog.mjs) and the verifier hash the same bytes.
 */

export function canonicalJSON(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJSON(v)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJSON(value[k])).join(",") + "}";
}

export function base64UrlToBytes(s) {
  const str = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Verify a signed catalog envelope. Returns the payload object, or null. */
export async function verifySignedCatalog(envelope, publicJwk) {
  if (!envelope || typeof envelope !== "object") return null;
  if (envelope.alg !== "ES256") return null;
  if (!envelope.sig || !envelope.payload || typeof envelope.payload !== "object") return null;
  if (!publicJwk || typeof publicJwk !== "object") return null;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      publicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const data = new TextEncoder().encode(canonicalJSON(envelope.payload));
    const sig = base64UrlToBytes(envelope.sig);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, data);
    if (!ok) return null;
    return envelope.payload;
  } catch (e) {
    return null;
  }
}

/** Fetch and verify a signed catalog, returning payload (null on failure). */
export async function fetchSignedCatalog(url, publicJwk, fetchImpl, timeoutMs) {
  const r = await fetchSignedCatalogResult(url, publicJwk, fetchImpl, timeoutMs);
  return r.payload;
}

/** Like fetchSignedCatalog but also returns a short diagnostic error string. */
export async function fetchSignedCatalogResult(url, publicJwk, fetchImpl, timeoutMs) {
  if (!url) return { payload: null, error: "no-url" };
  if (!publicJwk) return { payload: null, error: "no-key" };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 4000);
  try {
    const res = await (fetchImpl || fetch)(url, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    if (!res || !res.ok) return { payload: null, error: "http-" + (res ? res.status : "error") };
    let envelope;
    try { envelope = await res.json(); } catch (e) { return { payload: null, error: "bad-json" }; }
    const payload = await verifySignedCatalog(envelope, publicJwk);
    if (!payload) return { payload: null, error: "verify-failed" };
    return { payload: payload, error: "" };
  } catch (e) {
    return { payload: null, error: "fetch-error:" + String(e && e.message || e).slice(0, 80) };
  } finally {
    clearTimeout(timer);
  }
}
