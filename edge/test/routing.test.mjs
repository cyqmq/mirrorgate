import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  GITHUB_HOSTS,
  parseGitHubURL,
  parseGoRequest,
  parseBlobAsRaw,
  mirrorURL,
  resolveTarget,
  countUsableMirrors,
  goPathEscape,
} from "../src/routing.js";
import { verifyRedirect } from "../src/worker.js";

const require = createRequire(import.meta.url);
const core = require(path.join(import.meta.dirname, "..", "..", "site", "assets", "core.js"));
const data = require(path.join(import.meta.dirname, "..", "..", "site", "data", "mirrors.json"));

const FIXTURE_MIRRORS = [
  { id: "fast", name: "fast", host: "fast.example", style: "url", base: "https://fast.example/", kinds: ["release", "archive", "raw", "web", "git"], status: "ok", priority: 90, kindStatus: { raw: "ok", archive: "ok", web: "ok" } },
  { id: "slow", name: "slow", host: "slow.example", style: "url", base: "https://slow.example/", kinds: ["release", "archive", "raw"], status: "degraded", priority: 10 },
  { id: "dead", name: "dead", host: "dead.example", style: "url", base: "https://dead.example/", kinds: ["release", "raw"], status: "failed", priority: 100 },
  { id: "rawonly", name: "rawonly", host: "rawonly.example", style: "template", template: "https://rawonly.example/{owner}/{repo}/{ref}/{path}", kinds: ["raw"], status: "ok", priority: 100 },
];

function reqURL(url, via) {
  return via == null ? url : url + (url.includes("?") ? "&" : "?") + "via=" + encodeURIComponent(via);
}

function goPath(ghPath, via) {
  return reqURL("https://go.example" + ghPath, via);
}

test("parseGitHubURL: accepts only allowlisted GitHub hosts and rejects the rest", () => {
  assert.equal(parseGitHubURL("https://github.com/o/r").ok, true);
  assert.equal(parseGitHubURL("https://www.github.com/o/r").info.host, "github.com");
  assert.equal(parseGitHubURL("https://raw.githubusercontent.com/o/r/main/x").info.kind, "raw");
  assert.equal(parseGitHubURL("https://gist.github.com/u/abc").info.kind, "gist");
  assert.equal(parseGitHubURL("https://codeload.github.com/o/r/zip/head").info.kind, "codeload");
  assert.equal(parseGitHubURL("https://api.github.com/repos/o/r").info.kind, "api");

  const rejected = [
    ["https://example.com/x", "unsupported-host"],
    ["https://github.com.evil.com/x", "unsupported-host"],
    ["https://evil.github.com/x", "unsupported-host"],
    ["https://github.com:8443/o/r", "unsupported-port"],
    ["https://github.com:80/o/r", "unsupported-port"],
    ["http://github.com:80/o/r", "unsupported-port"],
    ["https://user:pass@github.com/o/r", "credentials"],
    ["ftp://github.com/o/r", "unsupported-scheme"],
    ["", "missing-url"],
    ["   ", "missing-url"],
    ["x".repeat(3000), "url-too-long"],
  ];
  for (const [raw, error] of rejected) {
    const r = parseGitHubURL(raw);
    assert.equal(r.ok, false, raw + " should be rejected");
    assert.equal(r.error, error, raw + " error code");
    assert.ok(r.message && r.message.length > 0, raw + " needs a message");
  }
});

test("parseGitHubURL: strips the fragment from the redirect target but keeps it in full", () => {
  const r = parseGitHubURL("https://github.com/o/r#readme");
  assert.equal(r.ok, true);
  assert.equal(r.info.original, "https://github.com/o/r");
  assert.equal(r.info.full, "https://github.com/o/r#readme");
  assert.equal(r.info.fragment, "readme");
});

test("parseGitHubURL: classifies and normalizes like the console core", () => {
  for (const raw of [
    "https://github.com/owner/repo/releases/download/v1.2.3/app.zip",
    "https://github.com/owner/repo/releases/latest/download/app.zip",
    "https://github.com/owner/repo/releases/download/v2/app.zip?download=1",
    "https://github.com/owner/repo/archive/refs/tags/v1.tar.gz",
    "https://github.com/owner/repo/raw/main/docs/read me.md",
    "https://github.com/owner/repo/raw/main/a%20b/c%23.txt",
    "https://raw.githubusercontent.com/owner/repo/main/a/b.txt",
    "https://github.com/owner/repo.git",
    "https://github.com/owner/repo",
    "https://gist.github.com/user/abc123",
    "https://codeload.github.com/owner/repo/zip/refs/heads/main",
    "https://api.github.com/repos/owner/repo",
  ]) {
    const w = parseGitHubURL(raw);
    const c = core.parseGitHubInput(raw);
    assert.equal(w.ok, true, raw);
    assert.equal(w.info.kind, c.info.kind, raw + " kind");
    for (const key of ["owner", "repo", "ref", "path", "tag", "file", "query", "host"]) {
      assert.equal(w.info[key] || "", c.info[key] || "", raw + " " + key);
    }
  }
});

test("parseGoRequest: path form maps to github.com and strips via from the query", () => {
  const r = parseGoRequest(goPath("/owner/repo/releases/download/v1.2.3/app.zip?download=1&via=m1"));
  assert.equal(r.ok, true);
  assert.equal(r.via, "m1");
  assert.equal(r.info.host, "github.com");
  assert.equal(r.info.kind, "release");
  assert.equal(r.info.original, "https://github.com/owner/repo/releases/download/v1.2.3/app.zip?download=1");
  assert.equal(r.info.query, "download=1");
  assert.equal(r.info.tag, "v1.2.3");
  assert.equal(r.info.file, "app.zip");
  assert.equal(r.info.full, r.info.original);

  const plain = parseGoRequest(goPath("/owner/repo"));
  assert.equal(plain.ok, true);
  assert.equal(plain.via, "");
  assert.equal(plain.info.kind, "web");
  assert.equal(plain.info.original, "https://github.com/owner/repo");
});

test("parseGoRequest: explicit github host form, url form and direct-only hosts", () => {
  const rawHost = parseGoRequest(goPath("/raw.githubusercontent.com/o/r/main/a%20b.txt"));
  assert.equal(rawHost.ok, true);
  assert.equal(rawHost.info.host, "raw.githubusercontent.com");
  assert.equal(rawHost.info.kind, "raw");
  assert.equal(rawHost.info.path, "a%20b.txt");

  const gist = parseGoRequest(goPath("/gist.github.com/u/abc"));
  assert.equal(gist.ok, true);
  assert.equal(gist.info.kind, "gist");
  assert.equal(gist.info.host, "gist.github.com");

  const urlForm = parseGoRequest("https://go.example/?url=" + encodeURIComponent("https://raw.githubusercontent.com/o/r/main/x") + "&via=m2");
  assert.equal(urlForm.ok, true);
  assert.equal(urlForm.via, "m2");
  assert.equal(urlForm.info.kind, "raw");
  assert.equal(urlForm.info.host, "raw.githubusercontent.com");

  const cdn = parseGoRequest(goPath("/objects.githubusercontent.com/asset/123"));
  assert.equal(cdn.ok, true);
  assert.equal(cdn.info.directOnly, true);
  assert.equal(cdn.info.directReason, "cdn");

  const api = parseGoRequest(goPath("/api.github.com/repos/o/r"));
  assert.equal(api.ok, true);
  assert.equal(api.info.kind, "api");
  assert.equal(api.info.directOnly, false);
});

test("parseGoRequest: scheme-prefixed full URL (ghproxy/octojet form) is accepted and validated", () => {
  // ghproxy.net / ghfast.top / octojet build node URLs as <prefix>/https://<url>.
  const gh = parseGoRequest(goPath("/https://github.com/git/git/archive/refs/tags/v2.43.0.zip"));
  assert.equal(gh.ok, true);
  assert.equal(gh.info.host, "github.com");
  assert.equal(gh.info.kind, "archive");
  assert.equal(gh.info.original, "https://github.com/git/git/archive/refs/tags/v2.43.0.zip");
  assert.equal(gh.info.full, gh.info.original);

  // Non-github.com hosts and a query, with the outer via stripped.
  const raw = parseGoRequest(goPath("/https://raw.githubusercontent.com/o/r/main/x.txt?raw=1&via=m1"));
  assert.equal(raw.ok, true);
  assert.equal(raw.via, "m1");
  assert.equal(raw.info.host, "raw.githubusercontent.com");
  assert.equal(raw.info.kind, "raw");
  assert.equal(raw.info.query, "raw=1");

  const gist = parseGoRequest(goPath("/https://gist.github.com/u/abc"));
  assert.equal(gist.ok, true);
  assert.equal(gist.info.kind, "gist");

  const codeload = parseGoRequest(goPath("/https://codeload.github.com/o/r/zip/refs/heads/main"));
  assert.equal(codeload.ok, true);
  assert.equal(codeload.info.kind, "codeload");

  // http scheme and the single-slash variant (https:/github.com) both normalize.
  assert.equal(parseGoRequest(goPath("/http://github.com/o/r")).info.host, "github.com");
  assert.equal(parseGoRequest(goPath("/https:/github.com/o/r")).info.host, "github.com");
  // Merged slashes (Cloudflare/WAF) and percent-encoded slashes normalize too.
  assert.equal(parseGoRequest(goPath("/https:%2F%2Fgithub.com/o/r")).info.kind, "web");
  assert.equal(parseGoRequest(goPath("/https:%2F%2Fgithub.com/o/r")).info.host, "github.com");
  assert.equal(parseGoRequest(goPath("//https://github.com/o/r")).info.host, "github.com");
  assert.equal(parseGoRequest(goPath("//https:/github.com/o/r")).info.kind, "web");
  // Protocol-relative already worked via the host form; keep it stable.
  assert.equal(parseGoRequest(goPath("//github.com/o/r")).info.kind, "web");

  // Rejections: never an open redirect, no credentials, no non-GitHub host.
  const rejected = [
    ["/https://example.com/x", "unsupported-host"],
    ["/https://user:pass@github.com/o/r", "credentials"],
    ["/https://github.com:8443/o/r", "unsupported-port"],
    ["/https://ftp.github.com/o/r", "unsupported-host"],
  ];
  for (const [p, error] of rejected) {
    const r = parseGoRequest(goPath(p));
    assert.equal(r.ok, false, p + " should be rejected");
    assert.equal(r.error, error, p);
  }
});

test("parseGoRequest: rejects non-GitHub, credentials, ports, dot segments and missing url", () => {
  const cases = [
    ["https://go.example/?url=" + encodeURIComponent("https://example.com/x"), "unsupported-host"],
    ["https://go.example/?url=" + encodeURIComponent("https://user:pass@github.com/o/r"), "credentials"],
    ["https://go.example/?url=" + encodeURIComponent("ftp://github.com/o/r"), "unsupported-scheme"],
    ["https://go.example/?url=" + encodeURIComponent("https://github.com:8443/o/r"), "unsupported-port"],
    ["https://go.example/", "missing-url"],
    ["https://go.example/?url=", "missing-url"],
    ["https://go.example/?via=m1", "missing-url"],
  ];
  for (const [url, error] of cases) {
    const r = parseGoRequest(url);
    assert.equal(r.ok, false, url + " should be rejected");
    assert.equal(r.error, error, url);
  }
});

test("dot and dot-dot segments are normalized away, never rewritten into a target", () => {
  // WHATWG URL normalization collapses dot segments, so any traversal is
  // neutralised before we build a mirror target. Assert no ".." survives.
  for (const raw of [
    "https://github.com/o/r/%2e%2e/x",
    "https://github.com/o/r/raw/main/../x",
    "https://github.com/o/r/%2e/x",
  ]) {
    const r = parseGitHubURL(raw);
    assert.equal(r.ok, true, raw);
    assert.equal(r.info.original.includes(".."), false, raw);
  }
  const req = parseGoRequest("https://go.example/o/r/raw/main/%2e%2e/x");
  assert.equal(req.ok, true);
  assert.equal(req.info.original.includes(".."), false);
});

test("parseGoRequest: preserves a via param inside ?url= but strips outer ones", () => {
  const inner = "https://github.com/o/r/releases/download/v1/a.zip?via=inner";
  const r = parseGoRequest("https://go.example/?url=" + encodeURIComponent(inner) + "&via=outer");
  assert.equal(r.ok, true);
  assert.equal(r.via, "outer");
  assert.equal(r.info.query, "via=inner");
  assert.equal(r.info.original, "https://github.com/o/r/releases/download/v1/a.zip?via=inner");
});

test("mirrorURL: matches the console core for every data mirror across sample URLs", () => {
  const samples = [
    "https://github.com/owner/repo/releases/download/v1.2.3/app.zip",
    "https://github.com/owner/repo/releases/latest/download/app.zip",
    "https://github.com/owner/repo/archive/refs/tags/v1.tar.gz",
    "https://github.com/owner/repo/raw/main/docs/read me.md",
    "https://github.com/owner/repo/raw/main/a%20b/c%23.txt",
    "https://raw.githubusercontent.com/owner/repo/main/a/b.txt",
    "https://github.com/owner/repo.git",
    "https://github.com/owner/repo",
    "https://gist.github.com/user/abc123",
    "https://codeload.github.com/owner/repo/zip/refs/heads/main",
    "https://api.github.com/repos/owner/repo",
  ];
  let checked = 0;
  for (const raw of samples) {
    const w = parseGitHubURL(raw);
    const c = core.parseGitHubInput(raw);
    assert.equal(w.ok, true, raw);
    for (const m of data.mirrors) {
      if (m.offlineSince) continue;
      const wu = mirrorURL(m, w.info);
      const cu = core.mirrorURL(m, c.info);
      assert.equal(wu, cu, raw + " mirror " + m.id);
      checked += 1;
    }
  }
  assert.ok(checked > 300, "expected a broad parity sweep, got " + checked);
});

test("resolveTarget: auto picks the first usable mirror, direct otherwise", () => {
  const info = parseGitHubURL("https://github.com/o/r/releases/download/v1/app.zip").info;
  const auto = resolveTarget(info, FIXTURE_MIRRORS, "");
  assert.equal(auto.mode, "auto");
  assert.equal(auto.mirror, "fast");
  assert.equal(auto.reason, "ranked-first");
  assert.equal(auto.target, "https://fast.example/https://github.com/o/r/releases/download/v1/app.zip");

  const rawInfo = parseGitHubURL("https://raw.githubusercontent.com/o/r/main/x").info;
  const raw = resolveTarget(rawInfo, FIXTURE_MIRRORS, "");
  assert.equal(raw.mode, "auto");
  assert.equal(raw.mirror, "fast");
  assert.equal(raw.target, "https://fast.example/https://raw.githubusercontent.com/o/r/main/x");

  const webInfo = parseGitHubURL("https://github.com/o/r").info;
  const web = resolveTarget(webInfo, FIXTURE_MIRRORS, "");
  assert.equal(web.mode, "auto");
  assert.equal(web.mirror, "fast");

  const api = resolveTarget(parseGitHubURL("https://api.github.com/repos/o/r").info, FIXTURE_MIRRORS, "");
  assert.equal(api.mode, "direct");
  assert.equal(api.mirror, "direct");
  assert.equal(api.reason, "no-usable-mirror");
  assert.equal(api.target, "https://api.github.com/repos/o/r");
});

test("resolveTarget: kindStatus routes raw away from a mirror whose raw kind failed while archive still works", () => {
  const mirrors = [
    { id: "partial", name: "partial", host: "partial.example", style: "url", base: "https://partial.example/", kinds: ["raw", "archive"], status: "degraded", priority: 100, kindStatus: { raw: "failed", archive: "ok" } },
    { id: "clean", name: "clean", host: "clean.example", style: "url", base: "https://clean.example/", kinds: ["raw", "archive"], status: "ok", priority: 10, kindStatus: { raw: "ok", archive: "ok" } },
  ];
  const raw = resolveTarget(parseGitHubURL("https://raw.githubusercontent.com/o/r/main/x").info, mirrors, "");
  assert.equal(raw.mirror, "clean", "raw must skip a mirror whose raw kind is failed");
  const archive = resolveTarget(parseGitHubURL("https://github.com/o/r/archive/refs/tags/v1.zip").info, mirrors, "");
  assert.equal(archive.mirror, "partial", "archive still uses the higher-priority graceful-degraded mirror");
});

test("resolveTarget: repo/gist/git pages route via the archive-proxy mirror until measured, and exclude measured failures", () => {
  // A mirror with only raw/archive measurements (e.g. gh.monlor.com) is still
  // used for a page link: the archive bucket is the proxy (same origin serves
  // both), so the user stays on a mirror instead of bouncing to GitHub direct
  // (often slower/blocked for the users this station serves).
  const mirrors = [
    { id: "monlor", name: "monlor", host: "gh.monlor.com", style: "url", base: "https://gh.monlor.com/", kinds: ["release", "archive", "raw", "web", "git", "gist"], status: "ok", priority: 100, kindStatus: { raw: "ok", archive: "ok" } },
  ];
  const page = resolveTarget(parseGitHubURL("https://github.com/cloudflare/workers-rs").info, mirrors, "");
  assert.equal(page.mirror, "monlor");
  assert.equal(page.mode, "auto");
  assert.equal(page.target, "https://gh.monlor.com/https://github.com/cloudflare/workers-rs");

  // Explicit via still honors the user's own choice (they asked for this mirror).
  const via = resolveTarget(parseGitHubURL("https://github.com/cloudflare/workers-rs").info, mirrors, "monlor");
  assert.equal(via.mirror, "monlor");
  assert.equal(via.mode, "via");

  // A measured web verdict makes the mirror usable (not a proxy).
  const measured = resolveTarget(parseGitHubURL("https://github.com/cloudflare/workers-rs").info, [
    Object.assign({}, mirrors[0], { kindStatus: { raw: "ok", archive: "ok", web: "ok" } }),
  ], "");
  assert.equal(measured.mirror, "monlor");

  // A measured failed web verdict (404 repo pages) excludes the mirror even
  // though its archive bucket is fine: fall back to GitHub direct.
  const failedWeb = resolveTarget(parseGitHubURL("https://github.com/cloudflare/workers-rs").info, [
    Object.assign({}, mirrors[0], { kindStatus: { raw: "ok", archive: "ok", web: "failed" } }),
  ], "");
  assert.equal(failedWeb.mirror, "direct");
  assert.equal(failedWeb.reason, "no-usable-mirror");
  assert.equal(failedWeb.target, "https://github.com/cloudflare/workers-rs");
});

test("resolveTarget: via overrides the mirror choice, validates it, and falls back", () => {
  const info = parseGitHubURL("https://github.com/o/r/releases/download/v1/app.zip").info;
  const via = resolveTarget(info, FIXTURE_MIRRORS, "rawonly");
  assert.equal(via.mode, "direct", "a template that cannot render this kind falls back");
  assert.equal(via.mirror, "direct");
  assert.equal(via.reason, "via-unsupported");
  assert.equal(via.target, info.full);

  const viaDead = resolveTarget(info, FIXTURE_MIRRORS, "dead");
  assert.equal(viaDead.mode, "via", "explicit via is honored even for a failed baseline mirror");
  assert.equal(viaDead.mirror, "dead");
  assert.equal(viaDead.target, "https://dead.example/https://github.com/o/r/releases/download/v1/app.zip");

  const viaUnknown = resolveTarget(info, FIXTURE_MIRRORS, "nope");
  assert.equal(viaUnknown.mode, "direct");
  assert.equal(viaUnknown.reason, "via-unknown");

  const viaHost = resolveTarget(info, FIXTURE_MIRRORS, "fast.example");
  assert.equal(viaHost.mode, "via");
  assert.equal(viaHost.mirror, "fast");

  const viaRaw = resolveTarget(parseGitHubURL("https://raw.githubusercontent.com/o/r/main/x").info, FIXTURE_MIRRORS, "rawonly");
  assert.equal(viaRaw.mode, "via");
  assert.equal(viaRaw.mirror, "rawonly");
  assert.equal(viaRaw.target, "https://rawonly.example/o/r/main/x");

  const viaDirect = resolveTarget(info, FIXTURE_MIRRORS, "direct");
  assert.equal(viaDirect.mode, "direct");
  assert.equal(viaDirect.reason, "direct-requested");
  assert.equal(viaDirect.target, info.full);

  const viaAuto = resolveTarget(info, FIXTURE_MIRRORS, "AUTO");
  assert.equal(viaAuto.mode, "auto");
});

test("resolveTarget: direct-only (CDN) URLs never go through a mirror", () => {
  const cdn = parseGitHubURL("https://objects.githubusercontent.com/asset/123").info;
  const r = resolveTarget(cdn, FIXTURE_MIRRORS, "");
  assert.equal(r.mode, "direct");
  assert.equal(r.reason, "direct-only");
  assert.equal(r.target, "https://objects.githubusercontent.com/asset/123");

  const via = resolveTarget(cdn, FIXTURE_MIRRORS, "fast");
  assert.equal(via.mode, "direct");
  assert.equal(via.reason, "direct-only");
});

test("resolveTarget: empty or unknown-via strings behave as auto", () => {
  const info = parseGitHubURL("https://github.com/o/r/releases/download/v1/app.zip").info;
  for (const v of ["", " ", "auto", "AUTO", "  Auto  "]) {
    assert.equal(resolveTarget(info, FIXTURE_MIRRORS, v).mode, "auto", JSON.stringify(v));
  }
});

test("countUsableMirrors and goPathEscape helpers", () => {
  assert.equal(countUsableMirrors(FIXTURE_MIRRORS), 3);
  assert.equal(countUsableMirrors([]), 0);
  assert.equal(countUsableMirrors(null), 0);
  assert.equal(goPathEscape("a b/c#"), "a%20b%2Fc%23");
  assert.equal(goPathEscape("a+b,c;d!e(f)g'h*i"), "a+b%2Cc%3Bd%21e%28f%29g%27h%2Ai");
  assert.equal(goPathEscape("v1.0+build"), "v1.0+build");
  assert.ok(Object.keys(GITHUB_HOSTS).length >= 10);
});

test("verifyRedirect: falls back to the next mirror when the chosen target is throttled/blocked", async () => {
  const info = {
    original: "https://github.com/o/r/archive/refs/tags/v1.zip",
    pathname: "/o/r/archive/refs/tags/v1.zip",
    kind: "archive", query: "", fragment: "", directOnly: false,
  };
  const mirrors = [
    { id: "a", host: "a.example", style: "url", base: "https://a.example/", kinds: ["archive"], status: "ok", priority: 90, score: 100 },
    { id: "b", host: "b.example", style: "url", base: "https://b.example/", kinds: ["archive"], status: "ok", priority: 80, score: 50 },
  ];
  const decision = resolveTarget(info, mirrors, "auto", "全国");
  assert.equal(decision.mirror, "a");
  let calls = 0;
  const fetchMock = async (url) => {
    calls += 1;
    if (String(url).startsWith("https://a.example/")) return { status: 429, body: { cancel: async () => {} } };
    return { status: 200, body: { cancel: async () => {} } };
  };
  const out = await verifyRedirect(info, decision, "全国", fetchMock, mirrors);
  assert.equal(out.mirror, "b", "should fall back from the throttled mirror to the next one");
  assert.ok(calls >= 2, "should pre-check more than one mirror: " + calls);
});

test("verifyRedirect: keeps the chosen mirror when the target is reachable", async () => {
  const info = {
    original: "https://github.com/o/r/archive/refs/tags/v1.zip",
    pathname: "/o/r/archive/refs/tags/v1.zip",
    kind: "archive", query: "", fragment: "", directOnly: false,
  };
  const mirrors = [
    { id: "a", host: "a.example", style: "url", base: "https://a.example/", kinds: ["archive"], status: "ok", priority: 90, score: 100 },
  ];
  const decision = resolveTarget(info, mirrors, "auto", "全国");
  const fetchMock = async () => ({ status: 206, body: { cancel: async () => {} } });
  const out = await verifyRedirect(info, decision, "全国", fetchMock, mirrors);
  assert.equal(out.mirror, "a");
  assert.equal(out.mode, "auto");
});

test("verifyRedirect: falls back when a 200 response is actually a Cloudflare block page", async () => {
  const info = {
    original: "https://github.com/o/r/archive/refs/tags/v1.zip",
    pathname: "/o/r/archive/refs/tags/v1.zip",
    kind: "archive", query: "", fragment: "", directOnly: false,
  };
  const mirrors = [
    { id: "a", host: "a.example", style: "url", base: "https://a.example/", kinds: ["archive"], status: "ok", priority: 90, score: 100 },
    { id: "b", host: "b.example", style: "url", base: "https://b.example/", kinds: ["archive"], status: "ok", priority: 80, score: 50 },
  ];
  const decision = resolveTarget(info, mirrors, "auto", "全国");
  assert.equal(decision.mirror, "a");
  let calls = 0;
  const fetchMock = async (url) => {
    calls += 1;
    if (String(url).startsWith("https://a.example/")) {
      // A 200 "伪 200" block page: status looks fine, body is a Cloudflare 1027.
      return new Response('<!doctype html><title>Attention Required! | Cloudflare</title><div class="cf-error-code">1027</div>', { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("", { status: 200 });
  };
  const out = await verifyRedirect(info, decision, "全国", fetchMock, mirrors);
  assert.equal(out.mirror, "b", "should not recommend a 伪 200 Cloudflare block page");
  assert.ok(calls >= 2, "should re-resolve after the block page: " + calls);
});

test("verifyRedirect: falls back when a 200 is a keep-alive reply (gh.acmsz.top style)", async () => {
  const info = {
    original: "https://github.com/o/r/archive/refs/tags/v1.zip",
    pathname: "/o/r/archive/refs/tags/v1.zip",
    kind: "archive", query: "", fragment: "", directOnly: false,
  };
  const mirrors = [
    { id: "a", host: "a.example", style: "url", base: "https://a.example/", kinds: ["archive"], status: "ok", priority: 90, score: 100 },
    { id: "b", host: "b.example", style: "url", base: "https://b.example/", kinds: ["archive"], status: "ok", priority: 80, score: 50 },
  ];
  const decision = resolveTarget(info, mirrors, "auto", "全国");
  assert.equal(decision.mirror, "a");
  let calls = 0;
  const fetchMock = async (url) => {
    calls += 1;
    if (String(url).startsWith("https://a.example/")) {
      // A degraded keep-alive endpoint replies "ok" to every path (HTTP 200).
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return new Response("", { status: 200 });
  };
  const out = await verifyRedirect(info, decision, "全国", fetchMock, mirrors);
  assert.equal(out.mirror, "b", "should not recommend a mirror that replies 'ok' to every path");
  assert.ok(calls >= 2, "should re-resolve after the keep-alive reply: " + calls);
});

test("verifyRedirect: passes through a direct decision unchanged", async () => {
  const info = {
    original: "https://github.com/o/r/archive/refs/tags/v1.zip",
    pathname: "/o/r/archive/refs/tags/v1.zip",
    kind: "archive", query: "", fragment: "", directOnly: false,
  };
  const direct = { target: info.original, mirror: "direct", mode: "direct", reason: "no-usable-mirror" };
  const out = await verifyRedirect(info, direct, "全国", async () => { throw new Error("should not fetch"); }, []);
  assert.equal(out.mirror, "direct");
});

test("parseBlobAsRaw: rewrites github blob URLs to raw.githubusercontent.com, rejects others", () => {
  const blob = parseGoRequest(goPath("/o/r/blob/main/src/app.js")).info;
  const raw = parseBlobAsRaw(blob);
  assert.ok(raw, "blob URL should produce a raw URL");
  assert.equal(raw.kind, "raw");
  assert.equal(raw.host, "raw.githubusercontent.com");
  assert.equal(raw.original, "https://raw.githubusercontent.com/o/r/main/src/app.js");

  // Non-blob web URLs, raw URLs and archives are untouched.
  assert.equal(parseBlobAsRaw(parseGoRequest(goPath("/o/r")).info), null);
  assert.equal(parseBlobAsRaw(parseGoRequest(goPath("/o/r/raw/main/x.txt")).info), null);
  assert.equal(parseBlobAsRaw(parseGoRequest(goPath("/o/r/archive/refs/tags/v1.zip")).info), null);
  assert.equal(parseBlobAsRaw(null), null);
});
