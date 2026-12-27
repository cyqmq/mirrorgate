import test, { before, after } from "node:test";
import assert from "node:assert/strict";

import { handleRequest, MIRRORS, MIRROR_DATA, DIRECT_URL, isBlockPage, isKeepaliveReply } from "../src/worker.js";

// handleRequest now live-pre-checks the chosen mirror before 302ing, which
// performs a fetch to the actual target URL. Stub the global fetch so the
// pre-check deterministically reports the mirror reachable (200) in tests.
const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = async () => new Response("", { status: 200 }); });
after(() => { globalThis.fetch = realFetch; });

function get(url, env) {
  return handleRequest(new Request(url), env || {});
}
function head(url, env) {
  return handleRequest(new Request(url, { method: "HEAD" }), env || {});
}

test("isBlockPage: flags Cloudflare block pages even when served as HTTP 200", () => {
  const cf1027 = '<!doctype html><html><head><title>Attention Required! | Cloudflare</title></head><body><div class="cf-error-code">1027</div><div class="cf-error-details">Request blocked.</div></body></html>';
  assert.equal(isBlockPage(cf1027), true, "error 1027 page should be flagged");
  assert.equal(isBlockPage('<html><div class="challenge-platform">Turnstile</div></html>'), true, "challenge interstitial should be flagged");
  assert.equal(isBlockPage('<title>Attention Required! | Cloudflare</title>'), true, "Attention Required title should be flagged");
  const normalHtml = '<!doctype html><html><head><title>Repo</title></head><body>Hello World</body></html>';
  assert.equal(isBlockPage(normalHtml), false, "normal HTML should pass");
  assert.equal(isBlockPage("# Hello World\nplain readme text"), false, "plain text should pass");
  assert.equal(isBlockPage(""), false, "empty body should pass");
  assert.equal(isBlockPage(null), false, "null body should pass");
});

test("isKeepaliveReply: flags short alphanumeric text/plain replies (gh.acmsz.top style)", () => {
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", "ok"), true, "'ok' keep-alive should be flagged");
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", "OK"), true, "'OK' keep-alive should be flagged");
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", "pong"), true, "'pong' keep-alive should be flagged");
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", "MirrorGate fixed latency probe sample\nhttps://github.com/cyqmq/mirrorgate\n"), false, "real probe sample must pass");
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", "Hello World"), false, "whitespace -> not a keep-alive token");
  assert.equal(isKeepaliveReply("application/octet-stream", "ok"), false, "binary content-type skips the check");
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", ""), false, "empty body passes");
  assert.equal(isKeepaliveReply("text/plain; charset=utf-8", null), false, "null body passes");
});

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
  // Every embedded mirror must carry the per-kind verdict map and a national
  // region score: routing uses kindStatus (raw vs release/archive) to keep a
  // raw request off a mirror whose raw route is measured down.
  for (const m of MIRRORS) {
    assert.ok(m.kindStatus && typeof m.kindStatus === "object", m.id + " missing kindStatus");
    assert.ok(m.regions && m.regions["全国"] && typeof m.regions["全国"].score === "number", m.id + " missing 全国 score");
    assert.equal(typeof m.score, "number", m.id + " missing score");
  }
});

function browserGet(url, ua) {
  return handleRequest(new Request(url, {
    headers: { "User-Agent": ua || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" },
  }), {});
}

test("browser auto requests get an inline probe page (per-visitor latency)", async () => {
  const res = await browserGet("https://go.example/owner/repo/releases/download/v1/app.zip");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /text\/html/);
  assert.equal(res.headers.get("X-MirrorGate-Mode"), "probe");
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
  assert.match(res.headers.get("Content-Security-Policy"), /connect-src https:/);
  const body = await res.text();
  assert.match(body, /正在测速最佳镜像/);
  const m = /var DATA=(\{[\s\S]*?\}),KEY=/.exec(body);
  assert.ok(m, "page embeds the target + mirror list");
  const data = JSON.parse(m[1]);
  assert.equal(data.url, "https://github.com/owner/repo/releases/download/v1/app.zip");
  assert.ok(Array.isArray(data.mirrors) && data.mirrors.length > 0);
  assert.ok(data.mirrors.every((x) => /^https:\/\//.test(x.url)));
  assert.ok(data.mirrors.every((x) => typeof x.id === "string" && x.id));
  assert.ok(data.mirrors.every((x) => x.url.includes("owner/repo")));
  // The page must never cache the target list in a way that breaks JSON.
  assert.equal(body.includes("<script>") || body.includes("</script>"), true);
  // The inline probe must reject non-2xx (except 429/403 throttling handled
  // separately) so a 404/500 mirror is never ranked as the fastest.
  assert.match(body, /s<200\|\|s>=400/);
  assert.match(body, /s===429\|\|s===403/);
});

test("probe page is skipped for non-browser UAs, ?probe=0, via, HEAD and CDN", async () => {
  const curl = await get("https://go.example/owner/repo/releases/download/v1/app.zip");
  assert.equal(curl.status, 302);
  assert.equal(curl.headers.get("X-MirrorGate-Mode"), "auto");

  const probe0 = await browserGet("https://go.example/owner/repo/releases/download/v1/app.zip?probe=0");
  assert.equal(probe0.status, 302);
  assert.equal(probe0.headers.get("X-MirrorGate-Mode"), "auto");

  const via = await browserGet("https://go.example/owner/repo/releases/download/v1/app.zip?via=" + MIRRORS[0].id);
  assert.equal(via.status, 302);
  assert.equal(via.headers.get("X-MirrorGate-Mode"), "via");

  const h = await handleRequest(new Request("https://go.example/owner/repo/releases/download/v1/app.zip", {
    method: "HEAD",
    headers: { "User-Agent": "Mozilla/5.0" },
  }), {});
  assert.equal(h.status, 302);

  const cdn = await browserGet("https://go.example/objects.githubusercontent.com/asset/123");
  assert.equal(cdn.status, 302);
  assert.equal(cdn.headers.get("X-MirrorGate-Reason"), "direct-only");

  const raw = await browserGet("https://go.example/?url=" + encodeURIComponent("https://raw.githubusercontent.com/o/r/main/x"));
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("X-MirrorGate-Mode"), "probe");
});

test("probe page honors bounded probeN / probeTimeout parameters", async () => {
  const small = await browserGet("https://go.example/owner/repo/releases/download/v1/app.zip?probeN=3&probeTimeout=2000");
  assert.equal(small.status, 200);
  const m = /var DATA=(\{[\s\S]*?\}),KEY=/.exec(await small.text());
  assert.ok(m);
  const d = JSON.parse(m[1]);
  assert.ok(d.mirrors.length <= 3, "probeN caps the candidate count, got " + d.mirrors.length);
  assert.equal(d.timeoutMs, 2000);

  // Out-of-range values are clamped to safe bounds.
  const clamped = await browserGet("https://go.example/owner/repo/releases/download/v1/app.zip?probeN=99&probeTimeout=99999");
  const m2 = /var DATA=(\{[\s\S]*?\}),KEY=/.exec(await clamped.text());
  const d2 = JSON.parse(m2[1]);
  assert.ok(d2.mirrors.length <= 8);
  assert.equal(d2.timeoutMs, 8000);

  const junk = await browserGet("https://go.example/owner/repo/releases/download/v1/app.zip?probeN=abc&probeTimeout=xyz");
  const m3 = /var DATA=(\{[\s\S]*?\}),KEY=/.exec(await junk.text());
  const d3 = JSON.parse(m3[1]);
  assert.equal(d3.timeoutMs, 4500);
  assert.ok(d3.mirrors.length >= 1);
});

test("git push (receive-pack) is rejected with 403; clone (upload-pack) still redirects", async () => {
  const push1 = await get("https://go.example/o/r.git/info/refs?service=git-receive-pack");
  assert.equal(push1.status, 403);
  const body = await push1.json();
  assert.equal(body.error, "git-push-disabled");

  const push2 = await get("https://go.example/o/r.git/git-receive-pack");
  assert.equal(push2.status, 403);

  const clone = await get("https://go.example/o/r.git/info/refs?service=git-upload-pack&precheck=0");
  assert.equal(clone.status, 302);
});

test("blob→raw rewrite with ?raw=1 routes the raw URL and marks the response", async () => {
  const res = await get("https://go.example/o/r/blob/main/README.md?raw=1&precheck=0");
  assert.equal(res.status, 302);
  const loc = res.headers.get("location") || "";
  assert.ok(loc.includes("raw.githubusercontent.com/o/r/main/README.md"), loc);
  assert.equal(res.headers.get("x-mirrorgate-rewritten"), "blob->raw");

  const web = await get("https://go.example/o/r/blob/main/README.md?precheck=0");
  assert.equal(web.status, 302);
  assert.notEqual(web.headers.get("x-mirrorgate-rewritten"), "blob->raw");
});

test("precheck requests force Accept-Encoding: identity", async () => {
  const realFetch = globalThis.fetch;
  let seenAE = "";
  globalThis.fetch = async (_url, init) => {
    const h = (init && init.headers) || {};
    seenAE = h["Accept-Encoding"] || h["accept-encoding"] || "";
    return new Response("", { status: 200 });
  };
  try {
    const res = await get("https://go.example/_precheck?target=" + encodeURIComponent("https://github.com/o/r"));
    assert.equal(res.status, 200);
    assert.equal(seenAE, "identity");
  } finally {
    globalThis.fetch = realFetch;
  }
});
