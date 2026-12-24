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

function loadEntries() {
  const url = process.env.MONITOR_BASELINE_URL;
  if (url) {
    throw new Error("MONITOR_BASELINE_URL fetch is not used by the local overlay; use the file instead");
  }
  if (!fs.existsSync(LOCAL_BASELINE)) return new Map();
  const raw = readJSON(LOCAL_BASELINE);
  // Accept the map shape ({id: entry}) or the API envelope ({baseline:[entry]}).
  if (Array.isArray(raw.baseline)) {
    return new Map(raw.baseline.filter((e) => e && e.id).map((e) => [e.id, e]));
  }
  return new Map(Object.entries(raw).filter(([, e]) => e && e.status));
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
const entries = loadEntries();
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
