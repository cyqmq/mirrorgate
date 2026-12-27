"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const core = require(path.join(__dirname, "..", "assets", "core.js"));

function infoOf(raw) {
  const parsed = core.parseGitHubInput(raw);
  assert.equal(parsed.ok, true, "expected parse ok for " + raw + ": " + (parsed.error || ""));
  return parsed.info;
}

test("parse: classifies the main GitHub URL kinds", () => {
  const cases = [
    {
      raw: "https://github.com/owner/repo/releases/download/v1.2.3/app.zip",
      kind: "release", owner: "owner", repo: "repo", tag: "v1.2.3", file: "app.zip", path: "v1.2.3/app.zip",
    },
    {
      raw: "https://github.com/owner/repo/releases/latest/download/app.zip",
      kind: "release", tag: "latest", file: "app.zip", path: "app.zip",
    },
    {
      raw: "https://github.com/owner/repo/releases/download/v2/app.zip?download=1",
      kind: "release", query: "download=1", path: "v2/app.zip",
    },
    {
      raw: "github.com/owner/repo/archive/refs/tags/v1.tar.gz",
      kind: "archive", path: "refs/tags/v1.tar.gz", original: "https://github.com/owner/repo/archive/refs/tags/v1.tar.gz",
    },
    {
      raw: "https://github.com/owner/repo/archive/refs/heads/feature/x.zip",
      kind: "archive", path: "refs/heads/feature/x.zip",
    },
    {
      raw: "https://github.com/owner/repo/zipball/main",
      kind: "archive", ref: "main", path: "",
    },
    {
      raw: "https://github.com/owner/repo/raw/main/docs/read me.md",
      kind: "raw", ref: "main", path: "docs/read%20me.md",
      original: "https://github.com/owner/repo/raw/main/docs/read%20me.md",
    },
    {
      raw: "https://raw.githubusercontent.com/owner/repo/main/a/b.txt",
      kind: "raw", host: "raw.githubusercontent.com", owner: "owner", repo: "repo", ref: "main", path: "a/b.txt",
    },
    { raw: "https://github.com/owner/repo.git", kind: "git", repo: "repo" },
    { raw: "https://github.com/owner/repo.git/info/refs?service=git-upload-pack", kind: "git", query: "service=git-upload-pack" },
    { raw: "https://github.com/owner/repo/info/refs?service=git-upload-pack", kind: "git" },
    { raw: "https://github.com/owner/repo", kind: "web" },
    { raw: "https://github.com/owner/repo/issues/1", kind: "web" },
    { raw: "https://gist.github.com/user/abc123", kind: "gist", owner: "user", repo: "abc123" },
    { raw: "https://gist.githubusercontent.com/user/abc123/raw/x.txt", kind: "gist" },
    { raw: "https://codeload.github.com/owner/repo/zip/refs/heads/main", kind: "codeload", owner: "owner", repo: "repo" },
    { raw: "https://api.github.com/repos/owner/repo", kind: "api", directOnly: false },
  ];
  for (const tc of cases) {
    const info = infoOf(tc.raw);
    assert.equal(info.kind, tc.kind, tc.raw + " kind");
    assert.equal(info.github, true, tc.raw + " github");
    assert.equal(info.directOnly, false, tc.raw + " directOnly");
    for (const key of ["owner", "repo", "ref", "path", "tag", "file", "query", "original", "host"]) {
      if (key in tc) assert.equal(info[key], tc[key], tc.raw + " " + key);
    }
  }
});

test("parse: normalizes github hosts to https and drops default fragments from the target", () => {
  const info = infoOf("  http://www.github.com/owner/repo?x=1#readme  ");
  assert.equal(info.original, "https://github.com/owner/repo?x=1");
  assert.equal(info.full, "https://github.com/owner/repo?x=1#readme");
  assert.equal(info.fragment, "readme");
  assert.equal(info.query, "x=1");
  assert.equal(info.host, "github.com");
  assert.equal(info.escapedPath, "/owner/repo");

  const root = infoOf("https://github.com/");
  assert.equal(root.original, "https://github.com");
  assert.equal(root.escapedPath, "");
  assert.equal(root.kind, "web");
});

test("parse: keeps Go-compatible escaping in original and escaped fields", () => {
  const plus = infoOf("https://github.com/owner/repo/archive/refs/tags/v1.0%2Bbuild.zip");
  assert.equal(plus.original, "https://github.com/owner/repo/archive/refs/tags/v1.0%2Bbuild.zip");
  assert.equal(plus.path, "refs/tags/v1.0+build.zip");

  const raw = infoOf("https://github.com/o/r/raw/main/a%20b/c%23.txt");
  assert.equal(raw.path, "a%20b/c%23.txt");
  assert.equal(raw.original, "https://github.com/o/r/raw/main/a%20b/c%23.txt");

  const weird = infoOf("https://github.com/o/r/raw/main/a+b,c;d!e(f)g'h*i.md");
  assert.equal(weird.original, "https://github.com/o/r/raw/main/a+b,c;d!e(f)g'h*i.md");
  assert.equal(weird.path, "a+b%2Cc%3Bd%21e%28f%29g%27h%2Ai.md");

  const rawHost = infoOf("https://raw.githubusercontent.com/o/r/main/a%20b.txt");
  assert.equal(rawHost.path, "a%20b.txt");
});

test("parse: .git suffix matching is case-sensitive like the Go core", () => {
  assert.equal(infoOf("https://github.com/OWNER/REPO.GIT").kind, "web");
  assert.equal(infoOf("https://github.com/OWNER/REPO.GIT").repo, "REPO.GIT");
  const codeload = infoOf("https://codeload.github.com/o/r.GIT/tar.gz/main");
  assert.equal(codeload.kind, "codeload");
  assert.equal(codeload.repo, "r.GIT");
});

test("parse: CDN and non-GitHub hosts are direct-only passthroughs", () => {
  for (const raw of [
    "https://objects.githubusercontent.com/github-production-release-asset/123",
    "https://release-assets.githubusercontent.com/x",
    "https://github-releases.githubusercontent.com/y",
  ]) {
    const info = infoOf(raw);
    assert.equal(info.kind, "other");
    assert.equal(info.github, true);
    assert.equal(info.directOnly, true);
    assert.equal(info.directReason, "cdn");
    assert.equal(info.full, raw);
  }

  const other = infoOf("https://example.com/file.zip?x=1#frag");
  assert.equal(other.kind, "other");
  assert.equal(other.github, false);
  assert.equal(other.directOnly, true);
  assert.equal(other.original, "https://example.com/file.zip?x=1");
  assert.equal(other.full, "https://example.com/file.zip?x=1#frag");
  assert.equal(other.host, "example.com");
});

test("parse: rejects empty, oversized, credential, non-http and non-standard-port input", () => {
  const bad = [
    "",
    "   ",
    "not a url",
    "ftp://github.com/a/b",
    "https://user:pass@github.com/a/b",
    "https://user@github.com/a/b",
    "https://github.com:8443/a/b",
    "http://www.github.com:80/owner/repo?x=1#readme",
    "http://github.com:80/a/b",
    "https://github.com:/a/b",
  ];
  for (const raw of bad) {
    const parsed = core.parseGitHubInput(raw);
    assert.equal(parsed.ok, false, raw + " should be rejected");
    assert.ok(parsed.error && parsed.error.length > 0, raw + " needs an error message");
  }
  assert.equal(core.parseGitHubInput("https://github.com/" + "a".repeat(2050)).ok, false);
  assert.equal(core.parseGitHubInput("https://github.com:443/a/b").ok, true);
});

test("parse: a bare non-GitHub host is rejected rather than guessed", () => {
  const parsed = core.parseGitHubInput("example.com/file.zip");
  assert.equal(parsed.ok, false);
  assert.equal(core.parseGitHubInput("raw.githubusercontent.com/o/r/main/x").ok, true);
  assert.equal(core.parseGitHubInput("www.github.com/o/r").ok, true);
});

test("mirrorURL: url-style mirrors prepend the original GitHub URL", () => {
  const m = { id: "prefix", style: "url", base: "https://gh.example/", kinds: ["release", "raw", "web"] };
  assert.equal(
    core.mirrorURL(m, infoOf("https://github.com/o/r/releases/download/v1/a%20b.zip?token=abc#frag")),
    "https://gh.example/https://github.com/o/r/releases/download/v1/a%20b.zip?token=abc#frag"
  );
  assert.equal(
    core.mirrorURL(m, infoOf("https://github.com/o/r")),
    "https://gh.example/https://github.com/o/r"
  );
  assert.equal(core.mirrorURL(m, infoOf("https://github.com/o/r.git")), null);
  assert.equal(core.mirrorURL(m, infoOf("https://example.com/a.zip")), null);
  assert.equal(core.mirrorURL({ id: "nobase", style: "url", kinds: ["web"] }, infoOf("https://github.com/o/r")), null);

  const noSlash = { id: "prefix2", style: "url", base: "https://gh.example", kinds: ["web"] };
  assert.equal(core.mirrorURL(noSlash, infoOf("https://github.com/o/r")), "https://gh.example/https://github.com/o/r");
});

test("mirrorURL: host-style (hiwiki path-prefix) mirrors get the original GitHub host + escaped path + query", () => {
  const m = { id: "host", style: "host", base: "https://host.example/", kinds: ["release", "archive", "raw"] };
  assert.equal(
    core.mirrorURL(m, infoOf("https://github.com/o/r/releases/download/v1/a%20b.zip?x=1#frag")),
    "https://host.example/github.com/o/r/releases/download/v1/a%20b.zip?x=1#frag"
  );
  assert.equal(
    core.mirrorURL(m, infoOf("https://raw.githubusercontent.com/o/r/main/a%20b.txt")),
    "https://host.example/raw.githubusercontent.com/o/r/main/a%20b.txt"
  );
  assert.equal(core.mirrorURL(m, infoOf("https://github.com/o/r")), null);
  assert.equal(core.mirrorURL(m, infoOf("https://api.github.com/repos/o/r")), null);
});

test("mirrorURL: template mirrors render placeholders and reject missing components", () => {
  const raw = { id: "raw", style: "template", template: "https://raw.example/{owner}/{repo}/{ref}/{path}", kinds: ["raw"] };
  assert.equal(
    core.mirrorURL(raw, infoOf("https://raw.githubusercontent.com/o/r/main/dir/readme.md?plain=1")),
    "https://raw.example/o/r/main/dir/readme.md?plain=1"
  );
  assert.equal(
    core.mirrorURL(raw, infoOf("https://github.com/o/r/raw/main/a%20b/c%23.txt")),
    "https://raw.example/o/r/main/a%20b/c%23.txt"
  );
  // A web URL has no {ref}: the template must fail cleanly instead of emitting //.
  assert.equal(core.mirrorURL(raw, infoOf("https://github.com/o/r")), null);

  // Go's renderTemplate leaves a static suffix after {url} untouched (the
  // original already carries its own query), so JS intentionally matches it.
  const withQuery = { id: "q", style: "template", template: "https://x.example/{url}?mirror=1", kinds: ["release"] };
  assert.equal(
    core.mirrorURL(withQuery, infoOf("https://github.com/o/r/releases/download/v1/a.zip?token=1")),
    "https://x.example/https://github.com/o/r/releases/download/v1/a.zip?token=1?mirror=1"
  );
  assert.equal(
    core.mirrorURL(withQuery, infoOf("https://github.com/o/r/releases/download/v1/a.zip")),
    "https://x.example/https://github.com/o/r/releases/download/v1/a.zip?mirror=1"
  );

  const queryPH = { id: "q2", style: "template", template: "https://x.example/{owner}/{repo}/{tag}/{file}?q={query}", kinds: ["release"] };
  assert.equal(
    core.mirrorURL(queryPH, infoOf("https://github.com/o/r/releases/download/v1/app.zip?a=1&b=2")),
    "https://x.example/o/r/v1/app.zip?q=a=1&b=2"
  );

  const unknownPH = { id: "bad", style: "template", template: "https://x.example/{nope}", kinds: ["web"] };
  assert.equal(core.mirrorURL(unknownPH, infoOf("https://github.com/o/r")), null);

  assert.equal(core.supportsKind(raw, infoOf("https://github.com/o/r")), false);
  assert.equal(core.supportsKind(raw, infoOf("https://github.com/o/r/raw/main/x")), true);
});

function mirror(id, over) {
  return Object.assign({
    id,
    name: id,
    host: id + ".example",
    style: "url",
    base: "https://" + id + ".example/",
    kinds: ["release", "archive", "raw", "web"],
    priority: 50,
    sources: ["mirrorgate"],
    baseline: { status: "ok", latencyOk: true, latencyMs: 100, speedOk: true, speedBps: 1e6, reliability: 1 },
  }, over || {});
}

function baseInput(over) {
  return Object.assign({
    mirrors: [],
    direct: { name: "GitHub 直连", baseline: null },
    info: infoOf("https://github.com/o/r/releases/download/v1/app.zip"),
    strategy: "auto",
    probes: {},
    now: 1_700_000_000_000,
  }, over || {});
}

test("rank: auto resolves to speed for downloads and latency otherwise", () => {
  assert.equal(core.resolveStrategy("auto", "release"), "speed");
  assert.equal(core.resolveStrategy("auto", "archive"), "speed");
  assert.equal(core.resolveStrategy("auto", "codeload"), "speed");
  assert.equal(core.resolveStrategy("auto", "raw"), "latency");
  assert.equal(core.resolveStrategy("auto", "web"), "latency");
  assert.equal(core.resolveStrategy("auto", "git"), "latency");
  assert.equal(core.resolveStrategy("speed", "raw"), "speed");
  assert.equal(core.resolveStrategy("nonsense", "raw"), "balanced");
  assert.equal(core.resolveStrategy("", "release"), "speed");
});

test("rank: file size tilts weights (tiny = latency, large = speed)", () => {
  const base = core.WEIGHTS.speed;
  const tiny = core.sizeAdjustedWeights("speed", 100 * 1024);
  const small = core.sizeAdjustedWeights("speed", 500 * 1024);
  const med = core.sizeAdjustedWeights("speed", 2 * 1024 * 1024);
  const large = core.sizeAdjustedWeights("speed", 20 * 1024 * 1024);
  assert.ok(tiny.speed < small.speed && small.speed < base.speed);
  assert.ok(large.speed > base.speed);
  for (const w of [tiny, small, med, large]) {
    assert.ok(Math.abs(w.lat + w.speed + w.rel - 1) < 1e-9, "weights must sum to 1");
  }
  // Unknown size keeps the base weights unchanged.
  assert.deepEqual(core.sizeAdjustedWeights("speed", 0), base);
  assert.deepEqual(core.sizeAdjustedWeights("speed", undefined), base);

  // Behavior: for a known tiny release the low-latency mirror wins; for a large
  // one the high-throughput mirror wins.
  const fastLat = mirror("fastlat", { priority: 100, baseline: { status: "ok", latencyOk: true, latencyMs: 50, speedOk: true, speedBps: 100 * 1024, reliability: 1 } });
  const fastSpeed = mirror("fastspeed", { priority: 100, baseline: { status: "ok", latencyOk: true, latencyMs: 800, speedOk: true, speedBps: 20 * 1024 * 1024, reliability: 1 } });
  const releaseInfo = infoOf("https://github.com/o/r/releases/download/v1/app.zip");
  const tinyRank = core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: releaseInfo, strategy: "speed", sizeBytes: 100 * 1024 }));
  assert.equal(tinyRank.recommended.mirror.id, "fastlat");
  const largeRank = core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: releaseInfo, strategy: "speed", sizeBytes: 20 * 1024 * 1024 }));
  assert.equal(largeRank.recommended.mirror.id, "fastspeed");
});

test("rank: latency strategy prefers low latency, speed strategy prefers high speed", () => {
  const fastLat = mirror("fastlat", { priority: 100, baseline: { status: "ok", latencyOk: true, latencyMs: 50, speedOk: true, speedBps: 100 * 1024, reliability: 1 } });
  const fastSpeed = mirror("fastspeed", { priority: 100, baseline: { status: "ok", latencyOk: true, latencyMs: 800, speedOk: true, speedBps: 20 * 1024 * 1024, reliability: 1 } });
  const releaseInfo = infoOf("https://github.com/o/r/releases/download/v1/app.zip");

  const lat = core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: releaseInfo, strategy: "latency" }));
  assert.equal(lat.effectiveStrategy, "latency");
  assert.equal(lat.recommended.mirror.id, "fastlat");
  assert.equal(lat.items[0].rank, 1);
  assert.equal(lat.items[1].rank, 2);
  assert.equal(lat.usableCount, 2);
  assert.ok(lat.items[0].score > lat.items[1].score);
  assert.equal(lat.items[0].url, "https://fastlat.example/" + releaseInfo.original);
  assert.equal(lat.recommended.score100, Math.round(lat.recommended.score * 100));
  assert.equal(lat.direct.url, releaseInfo.full);

  const speed = core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: releaseInfo, strategy: "speed" }));
  assert.equal(speed.recommended.mirror.id, "fastspeed");
  assert.ok(speed.recommended.parts.speed > speed.items[1].parts.speed);

  // auto on a release picks speed; auto on a raw file picks latency.
  assert.equal(core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: releaseInfo, strategy: "auto" })).effectiveStrategy, "speed");
  assert.equal(core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: releaseInfo, strategy: "auto" })).recommended.mirror.id, "fastspeed");
  const rawInfo = infoOf("https://github.com/o/r/raw/main/README.md");
  const autoRaw = core.rankCandidates(baseInput({ mirrors: [fastLat, fastSpeed], info: rawInfo, strategy: "auto" }));
  assert.equal(autoRaw.effectiveStrategy, "latency");
  assert.equal(autoRaw.recommended.mirror.id, "fastlat");
});

test("rank: reliability strategy prefers the historically stable mirror", () => {
  const quick = mirror("quick", { priority: 100, baseline: { status: "ok", latencyOk: true, latencyMs: 40, speedOk: true, speedBps: 30e6, reliability: 0.4 } });
  const steady = mirror("steady", { priority: 100, baseline: { status: "ok", latencyOk: true, latencyMs: 300, speedOk: true, speedBps: 3e6, reliability: 1 } });
  const r = core.rankCandidates(baseInput({ mirrors: [quick, steady], strategy: "reliability" }));
  assert.equal(r.recommended.mirror.id, "steady");
});

test("rank: priority breaks ties (tiebreak) and zero-metric rows still score deterministically", () => {
  const low = mirror("low", { priority: 10 });
  const high = mirror("high", { priority: 90 });
  const tie = core.rankCandidates(baseInput({ mirrors: [low, high], info: infoOf("https://github.com/o/r/raw/main/x") }));
  // Priority no longer contributes to the score (it is an editor preference,
  // surfaced separately as an "编辑推荐" badge); it only breaks equal scores.
  assert.equal(tie.items[0].mirror.id, "high");
  assert.ok(tie.items[0].score >= tie.items[1].score);

  const bare = mirror("bare", { priority: 20, baseline: null });
  const unprobed = core.rankCandidates(baseInput({ mirrors: [bare], strategy: "balanced" }));
  assert.equal(unprobed.items.length, 1);
  assert.equal(unprobed.items[0].health, "unknown");
  assert.equal(unprobed.items[0].usable, true);
  assert.equal(unprobed.recommended.mirror.id, "bare");
  assert.equal(unprobed.items[0].parts.lat, 0);
  assert.equal(unprobed.items[0].parts.speed, 0);
});

test("rank: baseline failure and throttling push mirrors below usable ones", () => {
  const good = mirror("good", { priority: 10, baseline: { status: "degraded", latencyOk: true, latencyMs: 400, speedOk: false, reliability: 0.55 } });
  const throttled = mirror("throttled", { priority: 100, baseline: { status: "throttled", latencyOk: false, latencyMs: 0, speedOk: false, reliability: 0.05 } });
  const failed = mirror("failed", { priority: 100, baseline: { status: "failed", reliability: 0 } });
  const r = core.rankCandidates(baseInput({ mirrors: [throttled, failed, good], info: infoOf("https://github.com/o/r/raw/main/x") }));
  assert.equal(r.recommended.mirror.id, "good");
  assert.equal(r.usableCount, 1);
  assert.equal(r.items[0].mirror.id, "good");
  assert.deepEqual(r.items.slice(1).map((x) => x.usable), [false, false]);
  assert.ok(r.items.slice(1).every((x) => x.health === "throttled" || x.health === "failed"));
  assert.ok(r.items[1].score < r.items[0].score);
});

test("rank: offline mirrors and unsupported kinds are skipped", () => {
  const offline = mirror("offline", { offlineSince: "2026-01-01", priority: 100 });
  const rawOnly = mirror("rawonly", { kinds: ["raw"], priority: 100 });
  const ok = mirror("ok", { priority: 10 });
  const r = core.rankCandidates(baseInput({ mirrors: [offline, rawOnly, ok] }));
  assert.deepEqual(r.items.map((x) => x.mirror.id), ["ok"]);

  const none = core.rankCandidates(baseInput({ mirrors: [rawOnly] }));
  assert.equal(none.recommended, null);
  assert.equal(none.items.length, 0);
  assert.equal(none.usableCount, 0);
});

test("rank: web/git/gist pages route through mirrors via the archive proxy until measured, and exclude measured failures", () => {
  const page = infoOf("https://github.com/cloudflare/workers-rs");
  // A mirror that proxies release/archive/raw (both monitor buckets ok) but
  // has no web measurement is still recommended for a repo page: the archive
  // bucket is the proxy (same origin serves both), so the link stays on a
  // mirror instead of bouncing to GitHub direct (often slower/blocked for the
  // users this station serves). It is flagged pageUnverified (risk) not hidden.
  const monlorLike = mirror("monlor", {
    kinds: ["release", "archive", "raw", "web"],
    baseline: {
      status: "ok", latencyOk: true, latencyMs: 100, speedOk: true, speedBps: 2e6, reliability: 1,
      kindResults: {
        raw: { status: "ok", ok: true },
        archive: { status: "ok", ok: true },
      },
    },
  });
  const r = core.rankCandidates(baseInput({ mirrors: [monlorLike], info: page }));
  assert.equal(r.recommended.mirror.id, "monlor");
  assert.equal(r.usableCount, 1);
  assert.equal(r.items[0].usable, true);
  assert.equal(r.items[0].health, "ok");
  assert.equal(r.items[0].pageUnverified, true);

  // With an explicit web measurement the same mirror is usable and not flagged.
  const measured = core.rankCandidates(baseInput({
    mirrors: [Object.assign({}, monlorLike, {
      baseline: Object.assign({}, monlorLike.baseline, {
        kindResults: Object.assign({}, monlorLike.baseline.kindResults, { web: { status: "ok", ok: true } }),
      }),
    })],
    info: page,
  }));
  assert.equal(measured.recommended.mirror.id, "monlor");
  assert.equal(measured.items[0].usable, true);
  assert.equal(measured.items[0].pageUnverified, false);

  // A measured failed web verdict (e.g. a mirror that 404s repo pages) must
  // NOT be recommended for the page, even though its archive bucket is fine.
  const failedWeb = core.rankCandidates(baseInput({
    mirrors: [Object.assign({}, monlorLike, {
      baseline: Object.assign({}, monlorLike.baseline, {
        kindResults: Object.assign({}, monlorLike.baseline.kindResults, { web: { status: "failed", ok: false } }),
      }),
    })],
    info: page,
  }));
  assert.equal(failedWeb.recommended, null);
  assert.equal(failedWeb.items[0].usable, false);
  assert.equal(failedWeb.items[0].health, "failed");
});

test("rank: one-click probe mode gates local overrides; local probes persist without time expiry", () => {
  const now = 1_700_000_000_000;
  const a = mirror("a", { priority: 80, baseline: { status: "ok", latencyOk: true, latencyMs: 60, speedOk: true, speedBps: 8e6, reliability: 1 } });
  const b = mirror("b", { priority: 70, baseline: { status: "ok", latencyOk: true, latencyMs: 300, speedOk: true, speedBps: 1e6, reliability: 1 } });
  const probes = {
    a: { id: "a", at: now - 2000, reachable: false, ok: false },
    b: { id: "b", at: now - 2000, reachable: true, ok: true, latencyMs: 40, speedBps: 30e6, canSpeed: true, canRead: true },
  };

  // Baseline-first when the caller disables local overrides.
  const baseline = core.rankCandidates(baseInput({ mirrors: [a, b], probes, now, useLocal: false }));
  assert.equal(baseline.recommended.mirror.id, "a");
  assert.equal(baseline.localUsedCount, 0);
  assert.equal(baseline.sourceMode, "baseline");
  assert.ok(baseline.items.every((x) => x.localUsed === false && x.latencySource === "baseline"));

  // Local mode: b's own-network measurement overturns baseline.
  const local = core.rankCandidates(baseInput({ mirrors: [a, b], probes, now, useLocal: true }));
  assert.equal(local.recommended.mirror.id, "b");
  assert.equal(local.localUsedCount, 2);
  assert.equal(local.sourceMode, "local");
  const la = local.items.find((x) => x.mirror.id === "a");
  const lb = local.items.find((x) => x.mirror.id === "b");
  assert.equal(la.usable, false);
  assert.equal(la.health, "failed");
  assert.equal(la.latencyMs, 0);
  assert.equal(lb.latencySource, "local");
  assert.equal(lb.speedSource, "local");

  // Measurements do not expire with age: year-old local records still win
  // until the catalog's baseline fingerprint changes (handled by the app).
  const oldAt = now - 365 * 24 * 60 * 60 * 1000;
  const longCached = core.rankCandidates(baseInput({
    mirrors: [a, b], now, useLocal: true,
    probes: {
      a: { ...probes.a, at: oldAt },
      b: { ...probes.b, at: oldAt },
    },
  }));
  assert.equal(longCached.recommended.mirror.id, "b");
  assert.equal(longCached.localUsedCount, 2);
  assert.equal(longCached.sourceMode, "local");
});

test("rank: fresh local probes override baselines; throttled, unreachable and speed results behave", () => {
  const now = 1_700_000_000_000;
  const a = mirror("a", { priority: 80, baseline: { status: "ok", latencyOk: true, latencyMs: 60, speedOk: true, speedBps: 8e6, reliability: 1 } });
  const b = mirror("b", { priority: 70, baseline: { status: "throttled", latencyOk: false, latencyMs: 0, speedOk: false, reliability: 0 } });

  // Baseline: only a is usable.
  assert.equal(core.rankCandidates(baseInput({ mirrors: [a, b], now })).recommended.mirror.id, "a");

  // Local probe sees a throttled and b healthy & fast: b becomes usable and wins.
  const probes = {
    a: { id: "a", at: now - 2000, reachable: true, ok: false, throttled: true, latencyMs: 120, canRead: true },
    b: { id: "b", at: now - 2000, reachable: true, ok: true, latencyMs: 90, speedBps: 12e6, canSpeed: true, canRead: true },
  };
  const local = core.rankCandidates(baseInput({ mirrors: [a, b], probes, now, strategy: "balanced" }));
  assert.equal(local.recommended.mirror.id, "b");
  const ra = local.items.find((x) => x.mirror.id === "a");
  const rb = local.items.find((x) => x.mirror.id === "b");
  assert.equal(ra.health, "throttled");
  assert.equal(ra.usable, false);
  assert.equal(ra.localUsed, true);
  assert.equal(ra.speedBps, 0);
  assert.equal(ra.latencySource, "local");
  assert.equal(rb.health, "ok");
  assert.equal(rb.localUsed, true);
  assert.equal(rb.latencyMs, 90);
  assert.equal(rb.speedBps, 12e6);
  assert.equal(rb.latencySource, "local");
  assert.equal(rb.speedSource, "local");
  assert.equal(rb.reliability, 1);

  // Unreachable locally: failed and not recommended even if the baseline was great.
  const dead = core.rankCandidates(baseInput({
    mirrors: [a, b], now,
    probes: { a: { id: "a", at: now - 1000, reachable: false, ok: false } },
  }));
  assert.equal(dead.recommended, null);
  const da = dead.items.find((x) => x.mirror.id === "a");
  assert.equal(da.health, "failed");
  assert.equal(da.latencyMs, 0);
  assert.equal(da.usable, false);

  // Latency-only local probe keeps health degraded unless the baseline was ok.
  const latencyOnly = core.rankCandidates(baseInput({
    mirrors: [a, b], now,
    probes: {
      a: { id: "a", at: now - 1000, reachable: true, ok: true, latencyMs: 30, canSpeed: false },
      b: { id: "b", at: now - 1000, reachable: true, ok: true, latencyMs: 25, canSpeed: false },
    },
  }));
  const la = latencyOnly.items.find((x) => x.mirror.id === "a");
  const lb = latencyOnly.items.find((x) => x.mirror.id === "b");
  assert.equal(la.health, "ok");
  assert.equal(lb.health, "degraded");
  // Latency-only local results keep any baseline speed as a labelled fallback
  // instead of zeroing the speed half of the score.
  assert.equal(la.speedSource, "baseline");
  assert.equal(lb.speedSource, "");
  assert.equal(la.localSpeedMeasured, false);
  assert.equal(lb.localSpeedMeasured, false);
  assert.equal(la.latencyOnlyLocal, true);
  assert.equal(lb.latencyOnlyLocal, true);
  assert.equal(la.speedBps, 8e6);
  assert.equal(lb.speedBps, 0);
  assert.equal(lb.latencyMs, 25);
  assert.ok(lb.reliability >= 0.75);
  assert.equal(latencyOnly.recommended.mirror.id, "a");
  // Download (auto -> speed weights) scores stay above the old 0.37 ceiling.
  assert.ok(la.score > 0.37, "latency-only local score should not collapse to 0.37: " + la.score);
});

test("rank: latency-only local probe (saveData/2g/3g) falls back to baseline speed and keeps a usable score", () => {
  const now = 1_700_000_000_000;
  const a = mirror("a", { priority: 80, baseline: { status: "ok", latencyOk: true, latencyMs: 120, speedOk: true, speedBps: 6e6, reliability: 0.9 } });
  const info = infoOf("https://github.com/o/r/releases/download/v1/app.zip");
  const ranking = core.rankCandidates({
    mirrors: [a],
    info,
    strategy: "auto",
    now,
    probes: {
      a: {
        id: "a", at: now - 1000, reachable: true, ok: true,
        latencyMs: 240, canRead: true, canSpeed: false, speedBps: 0,
        speedError: "省流/慢速网络下跳过速度采样",
      },
    },
  });
  const row = ranking.items[0];
  assert.equal(ranking.effectiveStrategy, "speed");
  assert.equal(row.localUsed, true);
  assert.equal(row.latencyMs, 240);
  assert.equal(row.latencySource, "local");
  assert.equal(row.speedBps, 6e6);
  assert.equal(row.speedSource, "baseline");
  assert.equal(row.latencyOnlyLocal, true);
  assert.equal(row.localSpeedMeasured, false);
  assert.ok(row.score > 0.37, "score should include the baseline speed reference: " + row.score);
});

test("rank: only invalid or future local probes are ignored; old cached probes still apply", () => {
  const now = 1_700_000_000_000;
  const a = mirror("a");

  const longAgo = now - 365 * 24 * 60 * 60 * 1000;
  const oldLocal = core.rankCandidates(baseInput({
    mirrors: [a], now,
    probes: { a: { id: "a", at: longAgo, reachable: false, ok: false } },
  }));
  assert.equal(oldLocal.recommended, null);
  assert.equal(oldLocal.items[0].localUsed, true);
  assert.equal(oldLocal.items[0].health, "failed");

  const future = core.rankCandidates(baseInput({
    mirrors: [a], now,
    probes: { a: { id: "a", at: now + 5 * 60 * 1000, reachable: false, ok: false } },
  }));
  assert.equal(future.recommended.mirror.id, "a");
  assert.equal(future.items[0].localUsed, false);

  assert.ok(core.localProbe({ a: { at: now - 10 } }, "a", now));
  assert.ok(core.localProbe({ a: { at: longAgo } }, "a", now));
  assert.ok(core.localProbe({ a: { at: now + 10 * 1000 } }, "a", now));
  assert.equal(core.localProbe({ a: { at: now + 5 * 60 * 1000 } }, "a", now), null);
  assert.equal(core.localProbe(null, "a", now), null);
  assert.equal(core.localProbe({ a: { at: "not-a-date" } }, "a", now), null);
  assert.equal(core.localHealth({ reachable: true, speedBps: 100 }, "degraded"), "ok");
  assert.equal(core.localHealth({ reachable: true, latencyMs: 30, speedBps: 0 }, "degraded"), "degraded");
  assert.equal(core.localHealth({ reachable: true, throttle: false, latencyMs: 30, canRead: false, speedBps: 0 }, "ok"), "unverified");
  assert.equal(core.localHealth({ reachable: true, throttled: true }, "ok"), "throttled");
  assert.equal(core.localHealth({ reachable: false }, "ok"), "failed");
  // A readable non-2xx/3xx result (404/500/530 from the server precheck) is a
  // definite failure, never an "ok" inherited from a healthy baseline.
  assert.equal(core.localHealth({ reachable: true, ok: false, canRead: true, latencyMs: 30, speedBps: 0, status: 530 }, "ok"), "failed");
  assert.equal(core.STATUS_LABELS.unverified, "盲测可达");

  // Opaque (no-cors) local probes cannot verify HTTP status: health must be
  // "unverified" instead of inheriting an "ok" baseline, while speed still
  // falls back to the baseline reference.
  const opaque = core.rankCandidates(baseInput({
    mirrors: [a], now,
    probes: {
      a: { id: "a", at: now - 1000, reachable: true, ok: true, latencyMs: 180, canRead: false, canSpeed: false, speedBps: 0, mode: "no-cors", speedError: "浏览器同源策略读不到响应状态与内容，只能做盲测延迟，无法测速" },
    },
  }));
  const oa = opaque.items[0];
  assert.equal(oa.health, "unverified");
  assert.equal(oa.latencyMs, 180);
  assert.equal(oa.latencySource, "local");
  assert.equal(oa.speedSource, "baseline");
  assert.equal(oa.latencyOnlyLocal, true);
  assert.equal(oa.localSpeedMeasured, false);
  // A blind/unverified result is never usable: it only proves the host answered
  // (it may be a Cloudflare 1027/403/429 page), so it must not be recommended.
  assert.equal(oa.usable, false);
});

test("rank: a blind/unverified local probe must not inherit the 0.75 reliability credit (throttled baseline stays 0, healthy verified mirror wins)", () => {
  const now = 1_700_000_000_000;
  // The mirror answers the no-cors probe but its own Cloudflare blocks real
  // reads (error 1027); the monitor baseline already flags it throttled (rel 0).
  const blind = mirror("blind", { priority: 80, baseline: { status: "throttled", latencyOk: true, latencyMs: 97, speedOk: false, speedBps: 0, reliability: 0 } });
  const healthy = mirror("healthy", { priority: 90 });
  const info = infoOf("https://github.com/o/r/raw/main/x.txt"); // raw -> auto resolves to latency
  const ranking = core.rankCandidates({
    mirrors: [blind, healthy],
    info,
    strategy: "auto",
    now,
    probes: {
      blind: {
        id: "blind", at: now - 1000, reachable: true, ok: true,
        latencyMs: 60, canRead: false, canSpeed: false, speedBps: 0,
        mode: "no-cors", speedError: "浏览器同源策略读不到响应状态与内容，只能做盲测延迟，无法测速",
      },
    },
  });
  const ob = ranking.items.find((x) => x.mirror.id === "blind");
  assert.equal(ob.health, "unverified");
  assert.equal(ob.usable, false, "a blind/unverified mirror is never usable (only proves the host answered)");
  assert.equal(ob.reliability, 0, "blind mirror on a throttled baseline must keep baseline reliability 0, not inherit 0.75");
  assert.equal(ranking.recommended.mirror.id, "healthy", "a verified healthy mirror must be recommended over a blind one");
});

test("rank: when only a blind/unverified mirror exists it is a last-resort fallback (not null)", () => {
  const now = 1_700_000_000_000;
  const blind = mirror("blind", { priority: 80, baseline: { status: "ok", latencyOk: true, latencyMs: 90, speedOk: true, speedBps: 8e6, reliability: 0.8 } });
  const info = infoOf("https://github.com/o/r/raw/main/x.txt"); // raw -> auto resolves to latency
  const ranking = core.rankCandidates({
    mirrors: [blind],
    info,
    strategy: "auto",
    now,
    probes: {
      blind: {
        id: "blind", at: now - 1000, reachable: true, ok: true,
        latencyMs: 60, canRead: false, canSpeed: false, speedBps: 0,
        mode: "no-cors", speedError: "浏览器同源策略读不到响应状态与内容，只能做盲测延迟，无法测速",
      },
    },
  });
  const ob = ranking.items.find((x) => x.mirror.id === "blind");
  assert.equal(ob.health, "unverified");
  assert.equal(ob.usable, false, "still not a verified-usable candidate");
  assert.equal(ob.fallbackUsable, true, "blind mirror stays as a last-resort fallback");
  assert.equal(ranking.usableCount, 0, "verified-usable count excludes the blind mirror");
  assert.equal(ranking.recommended.mirror.id, "blind", "with no verified mirror, the blind one is the fallback recommendation, not null");
});

test("rank: a server-verified non-2xx probe (530/404) is failed, not an inherited ok, and never recommended", () => {
  const now = 1_700_000_000_000;
  // Baseline says ok (stale snapshot), but the go. Worker /_precheck sees the
  // mirror's origin error 530 on the real URL: readable but not ok -> failed.
  const broken = mirror("broken", { priority: 80, baseline: { status: "ok", latencyOk: true, latencyMs: 50, speedOk: true, speedBps: 8e6, reliability: 1 } });
  const healthy = mirror("healthy", { priority: 90 });
  const info = infoOf("https://github.com/o/r/releases/download/v1/app.zip");
  const ranking = core.rankCandidates({
    mirrors: [broken, healthy],
    info,
    strategy: "auto",
    now,
    probes: {
      broken: {
        id: "broken", at: now - 1000, reachable: true, ok: false,
        latencyMs: 40, canRead: true, canSpeed: false, speedBps: 0,
        status: 530, mode: "server", error: "HTTP 530",
      },
    },
  });
  const rb = ranking.items.find((x) => x.mirror.id === "broken");
  assert.equal(rb.health, "failed");
  assert.equal(rb.usable, false, "a server-verified 530 must not be usable even on an ok baseline");
  assert.equal(ranking.recommended.mirror.id, "healthy");
});

test("go links: worker path form for github.com and url form for other GitHub hosts", () => {
  const rel = infoOf("https://github.com/owner/repo/releases/download/v1.2.3/app.zip?download=1#frag");
  assert.deepEqual(core.buildGoLink("https://go.example", rel, "gh-proxy-org"), {
    kind: "worker",
    href: "https://go.example/owner/repo/releases/download/v1.2.3/app.zip?download=1&via=gh-proxy-org",
  });
  assert.equal(
    core.buildGoLink("https://go.example/", infoOf("https://github.com/o/r"), "m1").href,
    "https://go.example/o/r?via=m1"
  );
  assert.equal(
    core.buildGoLink("https://go.example", infoOf("https://raw.githubusercontent.com/o/r/main/a%20b.txt"), "m1").href,
    "https://go.example/?url=" + encodeURIComponent("https://raw.githubusercontent.com/o/r/main/a%20b.txt") + "&via=m1"
  );
  assert.equal(
    core.buildGoLink("https://go.example", infoOf("https://github.com/o/r.git"), "m 1").href,
    "https://go.example/o/r.git?via=m%201"
  );
  assert.equal(core.buildGoLink("https://go.example", rel, "").href.endsWith("&via=auto"), true);
});

test("go links: static preview fallback points at go.html with url and via params", () => {
  const rel = infoOf("https://github.com/owner/repo/releases/download/v1/app.zip");
  for (const base of ["", "   "]) {
    const link = core.buildGoLink(base, rel, "m1");
    assert.equal(link.kind, "static", JSON.stringify(base));
    assert.equal(link.href, "go.html?url=" + encodeURIComponent(rel.full) + "&via=m1");
  }
});

test("commands: git clone (+depth), curl/wget/aria2c download, and shell-safe file names", () => {
  assert.equal(core.commandFor(infoOf("https://github.com/o/r.git"), "https://m.example/https://github.com/o/r.git"),
    'git clone "https://m.example/https://github.com/o/r.git"\ngit clone --depth=1 "https://m.example/https://github.com/o/r.git"');
  assert.equal(core.commandFor(infoOf("https://github.com/o/r"), "https://m.example/https://github.com/o/r"), 'curl -L "https://m.example/https://github.com/o/r"');
  const dl = core.commandFor(infoOf("https://github.com/o/r/releases/download/v1/app.zip"), "https://m.example/https://github.com/o/r/releases/download/v1/app.zip");
  assert.equal(dl.split("\n")[0], 'curl -L -C - -o "app.zip" "https://m.example/https://github.com/o/r/releases/download/v1/app.zip"');
  assert.equal(dl.split("\n")[1], 'wget -c -O "app.zip" "https://m.example/https://github.com/o/r/releases/download/v1/app.zip"');
  assert.equal(dl.split("\n")[2], 'aria2c -c -x16 -s16 -o "app.zip" "https://m.example/https://github.com/o/r/releases/download/v1/app.zip"');
  assert.equal(dl.split("\n").length, 3, "download commands are curl, wget, aria2c");
  // Shell-safe file names: the leading curl line carries the shared escaping.
  assert.equal(
    core.commandFor(infoOf("https://github.com/o/r/releases/download/v1/a%22b%60c%24d.zip"), "https://m.example/x").split("\n")[0],
    'curl -L -C - -o "a_b_c_d.zip" "https://m.example/x"'
  );
  // Shell metacharacters in the URL must be escaped inside the quotes (no
  // command substitution or quote-breaking); path separators and leading dots
  // in the -o filename are neutralized.
  assert.equal(
    core.commandFor(infoOf("https://github.com/o/r/releases/download/v1/app.zip"), "https://m.example/$(rm -rf ~)/x?t=1").split("\n")[0],
    'curl -L -C - -o "app.zip" "https://m.example/\\$(rm -rf ~)/x?t=1"'
  );
  assert.equal(
    core.commandFor(infoOf("https://github.com/o/r/releases/download/v1/app.zip"), "https://m.example/`id`/x").split("\n")[0],
    'curl -L -C - -o "app.zip" "https://m.example/\\`id\\`/x"'
  );
  assert.equal(
    core.commandFor(infoOf("https://github.com/o/r/releases/download/v1/..%2f..%2fetc.zip"), "https://m.example/x").split("\n")[0],
    'curl -L -C - -o "_.._etc.zip" "https://m.example/x"'
  );
  assert.equal(
    core.commandFor(infoOf("https://github.com/o/r/releases/download/v1/.hidden.zip"), "https://m.example/x").split("\n")[0],
    'curl -L -C - -o "hidden.zip" "https://m.example/x"'
  );
  assert.equal(core.commandFor(infoOf("https://raw.githubusercontent.com/o/r/main/README.md"), "https://m.example/x/README.md").includes('-o "README.md"'), true);
  assert.equal(core.commandFor(null, "x"), "");
});

test("formatting helpers", () => {
  assert.equal(core.formatLatency(0), "—");
  assert.equal(core.formatLatency(950), "950 ms");
  assert.equal(core.formatLatency(1234), "1.23 s");
  assert.equal(core.formatSpeed(0), "—");
  assert.equal(core.formatSpeed(512), "512 B/s");
  assert.equal(core.formatSpeed(2048), "2 KB/s");
  assert.equal(core.formatSpeed(5 * 1024 * 1024), "5.00 MB/s");
  assert.equal(core.formatBytes(1024), "1 KB");
  assert.equal(core.formatRelative(1_700_000_000_000, 1_700_000_000_000 + 30_000), "刚刚");
  assert.equal(core.formatRelative(1_700_000_000_000, 1_700_000_000_000 + 5 * 60_000), "5 分钟前");
  assert.equal(core.formatRelative(1_700_000_000_000, 1_700_000_000_000 + 3 * 3600_000), "3 小时前");
  assert.equal(core.toTime("garbage"), 0);
  assert.equal(core.fileFromURL("https://m.example/a/b%20c.zip?x=1"), "b c.zip");
  assert.equal(core.weightSummary("speed"), "延迟 16% · 速度 63% · 稳定 21%");
  assert.equal(core.mirrorKindLabel("host"), "路径前缀");
  assert.equal(core.isGitHubHost("WWW.GitHub.com."), true);
  assert.equal(core.isGitHubHost("evilgithub.com"), false);
});

test("rank: per-kind baseline verdicts (raw failed, archive ok) are respected per URL kind", () => {
  const chenc = mirror("chenc", {
    priority: 100,
    baseline: {
      status: "degraded",
      partial: true,
      verification: "single",
      reliability: 0.5,
      latencyOk: true,
      latencyMs: 200,
      speedOk: true,
      speedBps: 5e6,
      kindResults: {
        raw: { kind: "raw", status: "failed", ok: false, latencyMs: 0, errorKind: "http", verification: "single" },
        archive: { kind: "archive", status: "ok", ok: true, latencyMs: 200, speedBps: 5e6, verification: "multi" },
      },
    },
  });
  const clean = mirror("clean", {
    priority: 50,
    baseline: {
      status: "ok", verification: "multi", reliability: 1,
      latencyOk: true, latencyMs: 400, speedOk: true, speedBps: 3e6,
      kindResults: {
        raw: { kind: "raw", status: "ok", ok: true, latencyMs: 400, verification: "multi" },
        archive: { kind: "archive", status: "ok", ok: true, latencyMs: 300, speedBps: 3e6, verification: "multi" },
      },
    },
  });
  const rawRank = core.rankCandidates(baseInput({
    mirrors: [chenc, clean],
    info: infoOf("https://github.com/o/r/raw/main/README.md"),
  }));
  assert.equal(rawRank.items[0].mirror.id, "clean", "raw must not route to a mirror whose raw kind failed");
  assert.equal(rawRank.items[1].usable, false);

  const archiveRank = core.rankCandidates(baseInput({
    mirrors: [chenc, clean],
    info: infoOf("https://github.com/o/r/archive/refs/tags/v1.zip"),
  }));
  assert.equal(archiveRank.items[0].mirror.id, "chenc", "archive kind is usable for chenc");
  assert.equal(archiveRank.items[0].usable, true);
  assert.equal(archiveRank.items[0].kind, "archive");

  const releaseRank = core.rankCandidates(baseInput({
    mirrors: [chenc, clean],
    info: infoOf("https://github.com/o/r/releases/download/v1/app.zip"),
  }));
  assert.equal(releaseRank.items[0].mirror.id, "chenc", "release uses the archive bucket");
  assert.equal(releaseRank.items[0].usable, true);
});
