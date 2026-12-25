const test = require("node:test");
const assert = require("node:assert/strict");
let mod;
async function overlay() {
  if (!mod) mod = await import("../../scripts/apply-monitor-baseline.mjs");
  return mod;
}

test("monitor overlay: raw failed + archive ok is partial and keeps archive multi regions", async () => {
  const { monitorBaseline } = await overlay();
  const prev = {
    source: "monitor",
    status: "throttled",
    ok: false,
    latencyMs: 356,
    speedBps: 0,
    reliability: 0,
    checkedAt: "2026-12-25T02:35:29.005Z",
    regions: {
      "华北": { probes: 2, ok: 2, throttled: 0, failed: 0, reliability: 1, latencyMs: 568.5, latencyOk: true, speedBps: 2409172.3, speedOk: true },
      "华东": { probes: 4, ok: 4, throttled: 0, failed: 0, reliability: 1, latencyMs: 610, latencyOk: true, speedBps: 74938.52, speedOk: true },
    },
    globalping: { probes: 6, ok: 6, throttled: 0, failed: 0, reliability: 1, regions: {} },
  };
  const entry = {
    source: "monitor",
    status: "degraded",
    partial: true,
    verification: "single",
    error: "部分可用（raw 不可用）",
    errorKind: "http",
    note: "部分可用（raw 不可用）",
    latencyMs: 600,
    speedBps: 100000,
    reliability: 0.5,
    checkedAt: 1798187000000,
    kindResults: {
      raw: { kind: "raw", status: "failed", ok: false, reachable: true, throttled: false, latencyMs: 0, speedBps: 0, status: 403, error: "HTTP 403（被拒绝）", errorKind: "http" },
      archive: { kind: "archive", status: "ok", ok: true, reachable: true, throttled: false, latencyMs: 300, speedBps: 0, status: 200, error: "", errorKind: "" },
    },
  };

  const b = monitorBaseline(entry, prev);
  assert.equal(b.status, "degraded");
  assert.equal(b.partial, true);
  assert.equal(b.ok, false, "partial is not top-level ok");
  assert.match(b.note, /部分可用（raw 不可用）/);
  assert.equal(b.verification, "single", "raw is only monitor single-point");
  assert.equal(b.kindResults.raw.ok, false);
  assert.equal(b.kindResults.raw.verification, "single");
  assert.equal(b.kindResults.archive.ok, true);
  assert.equal(b.kindResults.archive.verification, "multi", "Globalping archive regions are multi-vantage evidence");
  assert.equal(b.regionsKind, "archive");
  assert.equal(b.regions["华北"].ok, 2);
  // The partial metric comes from the usable archive kind, not the failed raw route.
  // Archive latency is the Globalping weighted mean (not the old monitor value).
  const weighted = (568.5 * 2 + 610 * 4) / 6;
  assert.ok(Math.abs(b.latencyMs - weighted) < 0.01);
  assert.ok(Math.abs(b.kindResults.archive.latencyMs - weighted) < 0.01);
});

test("monitor overlay: legacy globalping baseline (no kindResults) becomes archive multi", async () => {
  const { monitorBaseline } = await overlay();
  const prev = {
    source: "globalping",
    status: "ok",
    ok: true,
    latencyMs: 320,
    speedBps: 2000000,
    reliability: 1,
    regions: { "全国": { latencyMs: 320, latencyOk: true, speedBps: 2000000, speedOk: true, reliability: 1 } },
  };
  const entry = {
    source: "monitor",
    status: "ok",
    latencyMs: 100,
    speedBps: 5000000,
    reliability: 1,
    checkedAt: 1798187000000,
    kindResults: {
      raw: { kind: "raw", status: "ok", ok: true, reachable: true, latencyMs: 100, speedBps: 5000000, status: 200 },
      archive: { kind: "archive", status: "ok", ok: true, reachable: true, latencyMs: 400, speedBps: 0, status: 200 },
    },
  };
  const b = monitorBaseline(entry, prev);
  assert.equal(b.status, "ok");
  assert.equal(b.partial, undefined);
  assert.equal(b.verification, "single", "only archive is multi; raw is a single-point precheck");
  assert.deepEqual(b.verifiedKinds, ["archive"]);
  assert.equal(b.kindResults.archive.source, "globalping");
  assert.equal(b.kindResults.archive.verification, "multi");
  assert.equal(b.kindResults.archive.monitor.verification, "single");
  assert.equal(b.kindResults.raw.verification, "single");
  assert.equal(b.regionsKind, "archive");
});

test("monitor overlay: fresh monitor ok supersedes stale single-point kinds but keeps multi archive", async () => {
  const { monitorBaseline } = await overlay();
  const prev = {
    source: "monitor",
    status: "failed",
    ok: false,
    verification: "single",
    kindResults: {
      raw: { kind: "raw", status: "failed", ok: false, reachable: true, latencyMs: 1478, error: "HTTP 503", errorKind: "http", source: "monitor", verification: "single" },
      archive: { kind: "archive", status: "failed", ok: false, reachable: false, latencyMs: 0, error: "测速请求超时", errorKind: "timeout", source: "monitor", verification: "single" },
    },
  };
  const entry = {
    source: "monitor",
    status: "ok",
    latencyMs: 1928,
    speedBps: 0,
    reliability: 1,
    checkedAt: 1798188929779,
    kindResults: {
      raw: { kind: "raw", status: 200, ok: true, reachable: true, throttled: false, latencyMs: 1928, speedBps: 0, error: "", errorKind: "" },
      archive: { kind: "archive", status: 200, ok: true, reachable: true, throttled: false, latencyMs: 1567, speedBps: 0, error: "", errorKind: "" },
    },
  };
  const b = monitorBaseline(entry, prev);
  assert.equal(b.status, "ok");
  assert.equal(b.ok, true);
  assert.equal(b.partial, undefined);
  assert.equal(b.kindResults.raw.ok, true);
  assert.equal(b.kindResults.archive.ok, true);
  assert.equal(b.checkedAt, "2026-12-25T08:55:29.779Z");
});

test("monitor overlay: both kinds blocked DNS keep DNS 污染/被阻断 errorKind", async () => {
  const { monitorBaseline } = await overlay();
  const entry = {
    status: "failed",
    error: "DNS 污染/被阻断（域名 x.example NXDOMAIN）",
    errorKind: "dns",
    checkedAt: 1798187000000,
    kindResults: {
      raw: { kind: "raw", status: "failed", ok: false, reachable: false, latencyMs: 0, speedBps: 0, error: "DNS 污染/被阻断（域名 x.example NXDOMAIN）", errorKind: "dns" },
      archive: { kind: "archive", status: "failed", ok: false, reachable: false, latencyMs: 0, speedBps: 0, error: "DNS 污染/被阻断（域名 x.example NXDOMAIN）", errorKind: "dns" },
    },
  };
  const b = monitorBaseline(entry, null);
  assert.equal(b.status, "failed");
  assert.equal(b.errorKind, "dns");
  assert.match(b.error, /DNS 污染\/被阻断/);
  assert.equal(b.verification, "single");
});

test("monitor overlay: legacy monitor cache entry is treated as raw single-point", async () => {
  const { monitorKinds, prevKinds } = await overlay();
  const mon = monitorKinds({ status: "ok", latencyMs: 951, speedBps: 0, reliability: 1, checkedAt: 1 });
  assert.deepEqual(Object.keys(mon), ["raw"]);
  assert.equal(mon.raw.verification, "single");
  const gp = prevKinds({ source: "globalping", status: "ok", regions: { "全国": { latencyMs: 500, latencyOk: true } } });
  assert.deepEqual(Object.keys(gp), ["archive"]);
  assert.equal(gp.archive.verification, "multi");
});

test("monitor overlay: soft web failure never degrades downloads; cors propagates", async () => {
  const { monitorBaseline } = await overlay();
  const entry = {
    source: "monitor", status: "ok", checkedAt: 1798187000000,
    kindResults: {
      raw: { kind: "raw", status: "ok", ok: true, reachable: true, throttled: false, latencyMs: 90, speedBps: 0, cors: "yes" },
      archive: { kind: "archive", status: "ok", ok: true, reachable: true, throttled: false, latencyMs: 80, speedBps: 0, cors: "yes" },
      web: { kind: "web", status: "failed", ok: false, reachable: true, throttled: false, latencyMs: 0, speedBps: 0, status: 404, error: "HTTP 404", cors: "yes" },
    },
  };
  const b = monitorBaseline(entry, null);
  // Downloads (raw+archive) fine: a web 404 must not degrade the overall status.
  assert.equal(b.status, "ok");
  assert.equal(b.ok, true);
  assert.equal(b.partial, undefined, "soft web failure must not mark partial");
  assert.equal(b.kindResults.web.status, "failed", "web verdict stays recorded per-kind");
  assert.equal(b.kindResults.web.ok, false);
  assert.equal(b.cors, "yes", "top-level cors should come from kinds");
  assert.equal(b.kindResults.raw.cors, "yes");
});
