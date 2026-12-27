import test from "node:test";
import assert from "node:assert/strict";

import { canonicalJSON, verifySignedCatalog, fetchSignedCatalog } from "../src/catalog.js";
import { handleRequest, resetCatalogCache, MIRRORS } from "../src/worker.js";

function b64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return Buffer.from(bin, "binary").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function makeKeypair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const priv = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { priv, pub };
}

async function signEnvelope(payload, priv) {
  const key = await crypto.subtle.importKey("jwk", priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(canonicalJSON(payload)));
  return { alg: "ES256", keyId: "test", payload, sig: b64url(sig) };
}

test("canonicalJSON: sorts object keys recursively, preserves arrays", () => {
  assert.equal(canonicalJSON({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}');
});

test("verifySignedCatalog: accepts a valid ES256 envelope and rejects tampering / wrong key", async () => {
  const { priv, pub } = await makeKeypair();
  const payload = { schema: 1, mirrors: [{ id: "m1" }] };
  const env = await signEnvelope(payload, priv);
  assert.deepEqual(await verifySignedCatalog(env, pub), payload);

  const tampered = { ...env, payload: { schema: 1, mirrors: [{ id: "evil" }] } };
  assert.equal(await verifySignedCatalog(tampered, pub), null);

  const other = await makeKeypair();
  assert.equal(await verifySignedCatalog(env, other.pub), null);
  assert.equal(await verifySignedCatalog({ ...env, alg: "HS256" }, pub), null);
  assert.equal(await verifySignedCatalog({ alg: "ES256", payload }, pub), null);
  assert.equal(await verifySignedCatalog(null, pub), null);
});

test("fetchSignedCatalog: returns payload on valid response, null on HTTP error or tamper", async () => {
  const { priv, pub } = await makeKeypair();
  const payload = { schema: 1, mirrors: [] };
  const env = await signEnvelope(payload, priv);
  const okFetch = async () => new Response(JSON.stringify(env), { status: 200, headers: { "content-type": "application/json" } });
  assert.deepEqual(await fetchSignedCatalog("https://x/catalog.json", pub, okFetch), payload);

  const notFound = async () => new Response("nope", { status: 404 });
  assert.equal(await fetchSignedCatalog("https://x/catalog.json", pub, notFound), null);

  const bad = { ...env, sig: env.sig.slice(0, -2) + "AA" };
  const badFetch = async () => new Response(JSON.stringify(bad), { status: 200 });
  assert.equal(await fetchSignedCatalog("https://x/catalog.json", pub, badFetch), null);
});

test("go Worker: verified remote catalog overrides embedded mirrors; tamper falls back", async () => {
  const { priv, pub } = await makeKeypair();
  const base = MIRRORS.find((m) => m.kinds && m.kinds.includes("release"));
  const remoteMirror = { ...base, id: "remote-test", name: "remote-test", host: "remote-test.example", base: "https://remote-test.example/" };
  const payload = { schema: 1, generatedAt: "2026-12-27T00:00:00.000Z", catalogVersion: 99, mirrors: [remoteMirror] };
  const env = await signEnvelope(payload, priv);
  const envs = {
    CATALOG_URL: "https://catalog.example/catalog.signed.json",
    CATALOG_PUBLIC_KEY: pub,
    FETCH_IMPL: async () => new Response(JSON.stringify(env), { status: 200 }),
  };

  resetCatalogCache();
  const health = await handleRequest(new Request("https://go.example/_health"), envs);
  const body = await health.json();
  assert.equal(body.catalogSource, "remote");
  assert.equal(body.mirrors, 1);
  assert.equal(body.catalogVersion, 99);
  assert.equal(body.generatedAt, payload.generatedAt);

  // Routing uses the remote mirror (precheck disabled to stay offline in tests).
  const req = new Request("https://go.example/o/r/releases/download/v1/app.zip?precheck=0", { headers: { "user-agent": "curl/8.0" } });
  const res = await handleRequest(req, envs);
  assert.equal(res.status, 302);
  assert.ok(String(res.headers.get("location")).startsWith("https://remote-test.example/"), res.headers.get("location"));

  // A tampered payload is rejected and the embedded catalog stays active.
  const tampered = { ...env, payload: { ...payload, mirrors: [{ ...remoteMirror, id: "evil" }] } };
  resetCatalogCache();
  const bad = await handleRequest(new Request("https://go.example/_health"), {
    ...envs,
    FETCH_IMPL: async () => new Response(JSON.stringify(tampered), { status: 200 }),
  });
  const badBody = await bad.json();
  assert.equal(badBody.catalogSource, "embedded");
  assert.ok(badBody.mirrors > 1, "embedded catalog should be used on tamper");
  resetCatalogCache();
});
