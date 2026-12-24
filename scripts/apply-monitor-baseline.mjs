#!/usr/bin/env node
/*
 * Overlay the monitor-station baseline onto site/data/mirrors.json.
 *
 * The Globalping baseline refresh (globalping-baseline.mjs) writes live
 * baselines (source="globalping", with per-region regions + globalping stats).
 * The monitor station is the operator's chosen AUTHORITATIVE baseline source
 * (5-minute cadence on the same fixed samples), so after any refresh we overlay
 * source="monitor" onto every mirror that has monitor data. The globalping
 * per-region breakdown and stats are preserved under the baseline so the
 * console / routing still has them; only the headline latency/status/speed and
 * reliability come from the monitor.
 *
 * Inputs (in priority order):
 *   MONITOR_BASELINE_URL  a /api/baseline envelope ({ok, baseline:[...]})
 *   site/data/baseline.monitor.json  a map ({id: entry}) written by the
 *     monitor-station pull-baseline script
 *
 * Usage:
 *   node scripts/apply-monitor-baseline.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIRRORS_PATH = path.join(REPO, "site/data/mirrors.json");
const LOCAL_BASELINE = path.join(REPO, "site/data/baseline.monitor.json");

function readJSON(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function loadEntries(raw) {
  // Accept the map shape ({id: entry}) or the API envelope ({baseline:[entry]}).
  if (Array.isArray(raw.baseline)) {
    return new Map(raw.baseline.filter((e) => e && e.id).map((e) => [e.id, e]));
  }
  return new Map(Object.entries(raw).filter(([, e]) => e && e.status));
}

async function monitorEntries() {
  // MONITOR_BASELINE_URL points at the live monitor station /api/baseline
  // envelope ({ok, baseline:[...]}), which refreshes on a 5-minute cadence.
  // The hourly refresh must use the LIVE baseline, not a committed cache that
  // nothing refreshes automatically; we also write the cache so a later local
  // run (or a monitor-station outage) still has the last known good snapshot.
  const url = process.env.MONITOR_BASELINE_URL;
  if (url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`monitor baseline fetch failed: HTTP ${res.status}`);
    const raw = await res.json();
    const entries = loadEntries(raw);
    // Cache the live snapshot as the lean map shape ({id: entry}) the overlay
    // consumes, so a later run without the URL (or a monitor-station outage)
    // still has the last known good data.
    const cache = {};
    for (const [id, e] of entries) {
      cache[id] = {
        source: e.source || "monitor",
        checkedAt: e.checkedAt,
        status: e.status,
        latencyMs: e.latencyMs,
        speedBps: e.speedBps,
        reliability: e.reliability,
      };
    }
    fs.mkdirSync(path.dirname(LOCAL_BASELINE), { recursive: true });
    fs.writeFileSync(LOCAL_BASELINE, JSON.stringify(cache, null, 2) + "\n");
    return entries;
  }
  if (!fs.existsSync(LOCAL_BASELINE)) return new Map();
  return loadEntries(readJSON(LOCAL_BASELINE));
}

function monitorBaseline(entry, prev) {
  const status = entry.status || "unknown";
  const latencyMs = Number(entry.latencyMs) || 0;
  const speedBps = Number(entry.speedBps) || 0;
  const b = {
    source: "monitor",
    ok: status === "ok",
    status,
    latencyOk: status === "ok" && latencyMs > 0,
    latencyMs,
    reliability: Number(entry.reliability) || 0,
  };
  if (entry.checkedAt > 0) b.checkedAt = new Date(Number(entry.checkedAt)).toISOString();
  if (speedBps > 0) {
    b.speedOk = status === "ok";
    b.speedBps = speedBps;
  }
  // Preserve the globalping per-region breakdown and stats for display/routing.
  if (prev && prev.regions) b.regions = prev.regions;
  if (prev && prev.globalping) b.globalping = prev.globalping;
  return b;
}

const data = readJSON(MIRRORS_PATH);
const entries = await monitorEntries();
// --fetch-only: refresh the local baseline.monitor.json cache from the live
// monitor station and stop (no overlay). The hourly workflow runs this FIRST so
// globalping-baseline.mjs's sitegen pass ranks from the fresh monitor baseline,
// then the overlay (without the URL) reads the just-written cache.
if (process.argv.includes("--fetch-only")) {
  console.log(`apply-monitor-baseline: fetched ${entries.size} live monitor entries (cache updated)`);
  process.exit(0);
}
let applied = 0;
for (const m of data.mirrors || []) {
  const e = entries.get(m.id);
  if (!e) continue;
  const prev = m.baseline || {};
  m.baseline = monitorBaseline(e, prev);
  applied++;
}
if (applied > 0) {
  // Leave data.generatedAt untouched: the Globalping refresh set it and also
  // wrote the worker module with the same GENERATED_AT (data.test.cjs asserts
  // the two agree within 1s). Only the per-mirror baseline changes here.
  fs.writeFileSync(MIRRORS_PATH, JSON.stringify(data, null, 2) + "\n");
}
console.log(`apply-monitor-baseline: overlaid ${applied}/${(data.mirrors || []).length} mirrors`);
