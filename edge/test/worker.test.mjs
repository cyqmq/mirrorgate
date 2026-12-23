import test from "node:test";
import assert from "node:assert/strict";

import { handleRequest, MIRRORS, MIRROR_DATA, DIRECT_URL } from "../src/worker.js";

function get(url, env) {
  return handleRequest(new Request(url), env || {});
}
function head(url, env) {
  return handleRequest(new Request(url, { method: "HEAD" }), env || {});
}

test("GET /owner/repo/releases/... redirects to a usable mirror with metadata headers", async () => {
  const res = await get("https://go.example/owner/repo/releases/download/v1.2.3/app.zip");
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.protocol, "https:");
  assert.ok(loc.host !== "github.com", "should not pick GitHub direct when a mirror exists: " + loc.href);
  assert.match(loc.href, /github\.com\/owner\/repo\/releases\/download\/v1\.2\.3\/app\.zip/);
  assert.equal(res.headers.get("X-MirrorGate-Mode"), "auto");
  assert.equal(res.headers.get("X-MirrorGate-Kind"), "release");
  assert.ok(res.headers.get("X-MirrorGate-Mirror"));
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  const body = await res.text();
  assert.equal(body, "", "302 has no body");
});

test("HEAD /... behaves like GET with no body", async () => {
  const res = await head("https://go.example/owner/repo/releases/download/v1/app.zip");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("X-MirrorGate-Mode"), "auto");
  assert.equal((await res.text()), "");
});

test("via=direct bypasses mirrors; via=<id> and via=<host> are honored", async () => {
  const direct = await get("https://go.example/owner/repo?via=direct");
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.get("Location"), "https://github.com/owner/repo");
  assert.equal(direct.headers.get("X-MirrorGate-Mode"), "direct");
  assert.equal(direct.headers.get("X-MirrorGate-Reason"), "direct-requested");

  const id = await get("https://go.example/owner/repo/releases/download/v1/app.zip?via=" + MIRRORS[0].id);
  assert.equal(id.status, 302);
  assert.equal(id.headers.get("X-MirrorGate-Mode"), "via");
  assert.equal(id.headers.get("X-MirrorGate-Mirror"), MIRRORS[0].id);
  assert.ok(id.headers.get("Location").startsWith(MIRRORS[0].base || "https://"));

  const host = await get("https://go.example/owner/repo/releases/download/v1/app.zip?via=" + encodeURIComponent(MIRRORS[0].host));
  assert.equal(host.status, 302);
  assert.equal(host.headers.get("X-MirrorGate-Mode"), "via");

  const unknown = await get("https://go.example/owner/repo?via=no-such-mirror");
  assert.equal(unknown.status, 302);
  assert.equal(unknown.headers.get("Location"), "https://github.com/owner/repo");
  assert.equal(unknown.headers.get("X-MirrorGate-Reason"), "via-unknown");
});

test("url= form works for non-github.com hosts and rejects non-GitHub targets", async () => {
  const rawURL = "https://raw.githubusercontent.com/o/r/main/a%20b.txt";
  const res = await get("https://go.example/?url=" + encodeURIComponent(rawURL));
  assert.equal(res.status, 302);
  assert.match(res.headers.get("Location"), /githubusercontent\.com\/o\/r\/main\/a%20b\.txt|rawonly\.example/);
  assert.equal(res.headers.get("X-MirrorGate-Kind"), "raw");

  const bad = await get("https://go.example/?url=" + encodeURIComponent("https://example.com/x"));
  assert.equal(bad.status, 400);
  const json = await bad.json();
  assert.equal(json.error, "unsupported-host");

  const creds = await get("https://go.example/?url=" + encodeURIComponent("https://user:pass@github.com/o/r"));
  assert.equal(creds.status, 400);
  assert.equal((await creds.json()).error, "credentials");

  const port = await get("https://go.example/?url=" + encodeURIComponent("https://github.com:8443/o/r"));
  assert.equal(port.status, 400);
  assert.equal((await port.json()).error, "unsupported-port");
});

test("CDN and API URLs never go through a mirror", async () => {
  const cdn = await get("https://go.example/objects.githubusercontent.com/asset/123");
  assert.equal(cdn.status, 302);
  assert.equal(cdn.headers.get("Location"), "https://objects.githubusercontent.com/asset/123");
  assert.equal(cdn.headers.get("X-MirrorGate-Mode"), "direct");
  assert.equal(cdn.headers.get("X-MirrorGate-Reason"), "direct-only");

  const api = await get("https://go.example/api.github.com/repos/o/r");
  assert.equal(api.status, 302);
  assert.equal(api.headers.get("Location"), "https://api.github.com/repos/o/r");
  assert.equal(api.headers.get("X-MirrorGate-Reason"), "no-usable-mirror");
});

test("dot segments are normalized away instead of being rewritten", async () => {
  const res = await get("https://go.example/o/r/raw/main/%2e%2e/x");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location").includes(".."), false);
  assert.equal(res.headers.get("X-MirrorGate-Kind"), "web");
});

test("/_health returns service metadata; HEAD omits the body", async () => {
  const res = await get("https://go.example/_health");
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.service, "mirrorgate-go");
  assert.equal(json.mirrors, MIRRORS.length);
  assert.ok(json.usable > 0);
  assert.ok(Number.isFinite(Date.parse(json.generatedAt)));
  assert.equal(json.catalogVersion, MIRROR_DATA.catalogVersion);

  const h = await head("https://go.example/_health");
  assert.equal(h.status, 200);
  assert.equal(await h.text(), "");
});

test("robots.txt disallows crawling; OPTIONS preflights cleanly", async () => {
  const robots = await get("https://go.example/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get("Content-Type"), /text\/plain/);
  assert.match(await robots.text(), /Disallow:\s*\//);

  const options = await handleRequest(new Request("https://go.example/o/r", { method: "OPTIONS" }), {});
  assert.equal(options.status, 204);
  assert.match(options.headers.get("Allow"), /GET/);
  assert.match(options.headers.get("Access-Control-Allow-Methods"), /HEAD/);
});

test("unsupported methods get 405 with an Allow header", async () => {
  const res = await handleRequest(new Request("https://go.example/o/r", { method: "POST" }), {});
  assert.equal(res.status, 405);
  assert.equal((await res.json()).error, "method-not-allowed");
  assert.match(res.headers.get("Allow"), /GET/);
});

test("bare root redirects to the configured HOME_URL (or the default)", async () => {
  const res = await get("https://go.example/", { HOME_URL: "https://mirror.example.com/" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "https://mirror.example.com/");
  assert.equal(res.headers.get("X-MirrorGate-Mode"), "home");

  const fallback = await get("https://go.example/", {});
  assert.equal(fallback.status, 302);
  assert.equal(fallback.headers.get("Location"), "https://github.com/cyqmq/mirrorgate");

  const bad = await get("https://go.example/?url=", {});
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "missing-url");
});

test("worker exports the embedded data for tooling", () => {
  assert.ok(Array.isArray(MIRRORS) && MIRRORS.length > 0);
  assert.ok(MIRROR_DATA.generatedAt);
  assert.equal(DIRECT_URL, "https://github.com");
});
