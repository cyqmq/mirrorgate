#!/usr/bin/env node
/*
 * Overlay the monitor-station baseline onto site/data/mirrors.json.
 *
 * The Globalping baseline refresh (globalping-baseline.mjs) writes live
 * multi-vantage baselines (source="globalping", per-region regions + globalping
 * stats) for the ARCHIVE kind. The monitor station is the operator's chosen
 * AUTHORITATIVE single-point source (5-minute cadence on the fixed samples) and
 * probes RAW and RELEASE/ARCHIVE separately (kindResults).
 *
 * This overlay merges the two by KIND instead of letting one single-point
 * verdict overwrite the whole mirror:
 *   - Globalping regions are multi-vantage evidence for `archive` only; they
 *     are preserved (`regions`, `regionsKind:"archive"`) and never treated as
 *     if they described raw.
 *   - For each kind present in either source we keep a per-kind result in
 *     `baseline.kindResults` with its own source/verification.
 *   - Top-level status is derived from the kind results:
 *       all kinds usable            -> ok (or degraded if a kind is degraded)
 *       some usable, some not       -> degraded + partial:true, note
 *                                      "部分可用（raw 不可用）" (free.cn/chenc)
 *       none usable                 -> throttled (all) / failed, with the
 *                                      DNS/blocked error preserved
 *   - `verification` is "multi" only when EVERY kind was confirmed by
 *     multi-vantage Globalping; otherwise "single" (single-point precheck,
 *     "单点预检·待验证" in the console — never painted as verified green).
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

export function loadEntries(raw) {
  // Accept the map shape ({id: entry}) or the API envelope ({baseline:[entry]}).
  if (Array.isArray(raw.baseline)) {
    return new Map(raw.baseline.filter((e) => e && e.id).map((e) => [e.id, e]));
  }
  return new Map(Object.entries(raw).filter(([, e]) => e && e.status));
}

export function cacheEntry(e) {
  const out = {
    source: e.source || "monitor",
    checkedAt: e.checkedAt,
    status: e.status,
    latencyMs: e.latencyMs,
    speedBps: e.speedBps,
    reliability: e.reliability,
  };
  if (e.partial) out.partial = true;
  if (e.error) out.error = e.error;
  if (e.errorKind) out.errorKind = e.errorKind;
  if (e.note) out.note = e.note;
  if (e.kindResults) out.kindResults = e.kindResults;
  return out;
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
    for (const [id, e] of entries) cache[id] = cacheEntry(e);
    fs.mkdirSync(path.dirname(LOCAL_BASELINE), { recursive: true });
    fs.writeFileSync(LOCAL_BASELINE, JSON.stringify(cache, null, 2) + "\n");
    return entries;
  }
  if (!fs.existsSync(LOCAL_BASELINE)) return new Map();
  return loadEntries(readJSON(LOCAL_BASELINE));
}

function isAvailable(status) {
  return status === "ok" || status === "degraded";
}

// Keep only real browser-CORS evidence (yes/origin/no). "unknown" is treated as
// no evidence so a baseline without CORS data emits no cors field, keeping the
// published shape stable until the monitor has measured it.
function corsValue(c) {
  return c === "yes" || c === "origin" || c === "no" ? c : "";
}

function normKind(kind, r, defaults) {
  if (!r) return null;
  // Live monitor kindResults store the HTTP status code in `status`; merged
  // baselines store a semantic status string there. Accept both.
  let status = typeof r.status === "string" ? r.status : "";
  if (!status) {
    if (r.throttled) status = "throttled";
    else if (r.ok) status = "ok";
    else status = "failed";
  }
  const out = {
    kind,
    status,
    ok: isAvailable(status) && r.ok !== false,
    reachable: r.reachable !== undefined ? !!r.reachable : status !== "failed",
    throttled: !!r.throttled || status === "throttled",
    latencyMs: Number(r.latencyMs) || 0,
    speedBps: Number(r.speedBps) || 0,
    error: r.error || "",
    errorKind: r.errorKind || "",
    cors: corsValue(r.cors),
    source: r.source || defaults.source,
    verification: r.verification || defaults.verification,
  };
  if (r.checkedAt) out.checkedAt = r.checkedAt;
  return out;
}

// Monitor entry -> per-kind results. Live entries carry kindResults; legacy
// cache entries only have the single raw verdict, which is treated as `raw`.
export function monitorKinds(entry) {
  const out = {};
  if (!entry) return out;
  if (entry.kindResults && typeof entry.kindResults === "object" && Object.keys(entry.kindResults).length) {
    for (const kind of Object.keys(entry.kindResults)) {
      out[kind] = normKind(kind, entry.kindResults[kind], { source: "monitor", verification: "single" });
    }
    return out;
  }
  const r = normKind("raw", {
    status: entry.status,
    ok: entry.status === "ok",
    reachable: entry.status !== "failed",
    throttled: entry.status === "throttled",
    latencyMs: entry.latencyMs,
    speedBps: entry.speedBps,
    error: entry.error || "",
    errorKind: entry.errorKind || "",
  }, { source: "monitor", verification: "single" });
  if (r) out.raw = r;
  return out;
}

// Regional Globalping stats -> inline archive metrics. Globalping's national
// aggregate cannot be recovered from a legacy overlaid baseline (its top-level
// latency/status were overwritten by the monitor), but the per-region rows are
// intact; a probe-weighted mean is a faithful estimate.
function regionAggregate(regions) {
  let latSum = 0, latW = 0, speedSum = 0, speedW = 0;
  if (!regions || typeof regions !== "object") return { latencyMs: 0, speedBps: 0 };
  for (const key of Object.keys(regions)) {
    const rg = regions[key] || {};
    const w = Number(rg.probes) || Number(rg.ok) || 1;
    if (rg.latencyOk && rg.latencyMs > 0) { latSum += rg.latencyMs * w; latW += w; }
    if (rg.speedOk && rg.speedBps > 0) { speedSum += rg.speedBps * w; speedW += w; }
  }
  return {
    latencyMs: latW ? latSum / latW : 0,
    speedBps: speedW ? speedSum / speedW : 0,
  };
}

// Infer the multi-vantage archive verdict from preserved `globalping` stats
// when an older overlay overwrote the top-level baseline with the monitor's
// single-point status (e.g. free.cn: regions all ok, top-level throttled).
function globalpingVerdict(prev) {
  const gp = prev && prev.globalping;
  if (!gp || !(Number(gp.probes) > 0)) return null;
  const probes = Number(gp.probes) || 0;
  const ok = Number(gp.ok) || 0;
  const throttled = Number(gp.throttled) || 0;
  const failed = Number(gp.failed) || 0;
  const reliability = Number.isFinite(Number(gp.reliability)) ? Number(gp.reliability) : ok / probes;
  let status, okFlag;
  if (throttled / probes >= 0.5) { status = "throttled"; okFlag = false; }
  else if (reliability < 0.5) { status = "failed"; okFlag = false; }
  else if (reliability < 0.8) { status = "degraded"; okFlag = true; }
  else { status = "ok"; okFlag = true; }
  return { status, ok: okFlag, throttled, failed, probes, reliability };
}

// Previous (Globalping / earlier merged) baseline -> per-kind results.
// Globalping probes the ARCHIVE kind, so its regions/status describe archive.
export function prevKinds(prev) {
  const out = {};
  if (!prev) return out;
  if (prev.kindResults && typeof prev.kindResults === "object") {
    for (const kind of Object.keys(prev.kindResults)) {
      const kr = prev.kindResults[kind] || {};
      out[kind] = normKind(kind, kr, {
        source: kr.source || prev.source || "globalping",
        verification: kr.verification || (prev.source === "globalping" ? "multi" : "single"),
      });
    }
  }
  const hasRegions = prev.regions && typeof prev.regions === "object" && Object.keys(prev.regions).length > 0;
  // Regions are Globalping multi-vantage evidence when this baseline came from
  // Globalping directly, or when an earlier monitor overlay preserved the
  // `globalping` stats/regionsKind marker alongside them.
  const gpEvidence = prev.source === "globalping" || prev.regionsKind === "archive" || !!prev.globalping;
  if (gpEvidence && hasRegions && !out.archive) {
    const verdict = globalpingVerdict(prev) || {
      status: prev.status || "unknown",
      ok: prev.ok !== undefined ? !!prev.ok : isAvailable(prev.status),
      throttled: prev.status === "throttled" ? 1 : 0,
      failed: prev.status === "failed" ? 1 : 0,
      probes: 0,
      reliability: Number.isFinite(Number(prev.reliability)) ? Number(prev.reliability) : 0,
    };
    const agg = regionAggregate(prev.regions);
    const lat = agg.latencyMs || (prev.regions["全国"] && prev.regions["全国"].latencyMs > 0 ? prev.regions["全国"].latencyMs : 0);
    const spd = agg.speedBps || (prev.regions["全国"] && prev.regions["全国"].speedBps > 0 ? prev.regions["全国"].speedBps : 0);
    out.archive = normKind("archive", {
      status: verdict.status,
      ok: verdict.ok,
      reachable: isAvailable(verdict.status) || verdict.status === "throttled",
      throttled: verdict.throttled > 0 && verdict.probes > 0 && verdict.throttled / verdict.probes >= 0.5,
      latencyMs: lat,
      speedBps: spd,
      error: verdict.status === "failed" ? (prev.note || "多视点探测失败") : "",
      errorKind: "",
    }, { source: "globalping", verification: "multi" });
  }
  return out;
}

// Merge one kind: when Globalping (multi-vantage) has a verdict for the kind,
// it is the authoritative evidence for that kind; the monitor's single-point
// observation is kept alongside as `monitor`. Kinds only the monitor probed
// stay single-point.
export function mergeKind(prevK, monK, entry) {
  if (prevK && prevK.verification === "multi") {
    // Globalping multi-vantage evidence for this kind is authoritative; keep
    // the fresh monitor single-point observation alongside it.
    const merged = {
      ...prevK,
      latencyMs: prevK.latencyMs > 0 ? prevK.latencyMs : (monK ? monK.latencyMs : 0),
      speedBps: prevK.speedBps > 0 ? prevK.speedBps : (monK ? monK.speedBps : 0),
      errorKind: prevK.ok ? "" : (prevK.errorKind || (monK && monK.errorKind) || ""),
      error: prevK.ok ? "" : (prevK.error || (monK && monK.error) || ""),
    };
    if (monK) {
      merged.monitor = {
        status: monK.status,
        ok: monK.ok,
        throttled: monK.throttled,
        latencyMs: monK.latencyMs,
        speedBps: monK.speedBps,
        error: monK.error || "",
        errorKind: monK.errorKind || "",
        verification: "single",
        checkedAt: entry.checkedAt > 0 ? new Date(Number(entry.checkedAt)).toISOString() : undefined,
      };
    }
    return merged;
  }
  // A previous single-point verdict (an earlier monitor overlay) is stale by
  // the next 5-minute pass: the fresh monitor observation replaces it per kind.
  if (monK) {
    return {
      ...monK,
      checkedAt: entry.checkedAt > 0 ? new Date(Number(entry.checkedAt)).toISOString() : undefined,
    };
  }
  return prevK;
}

const KIND_ORDER = ["raw", "release", "archive", "web", "git", "gist", "codeload"];
// Soft kinds (repository/git/gist pages) are measured for per-kind routing but
// never drag the mirror's overall download status down.
const SOFT_KINDS = new Set(["web", "git", "gist"]);

export function overallFromKinds(kindResults, entry, prev) {
  const allKinds = Object.keys(kindResults).sort((a, b) => {
    const ia = KIND_ORDER.indexOf(a), ib = KIND_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
  // Soft kinds (web/git/gist pages) are a bonus: they participate in per-kind
  // routing (kindStatus) but never drag the mirror's download status down.
  const kinds = allKinds.filter((k) => !SOFT_KINDS.has(k));
  const effective = kinds.length ? kinds : allKinds;
  const vals = effective.map((k) => kindResults[k]);
  const available = vals.filter((v) => v.ok);
  const allAvailable = vals.length > 0 && available.length === vals.length;
  const anyAvailable = available.length > 0;
  const allThrottled = vals.length > 0 && vals.every((v) => v.throttled || v.status === "throttled");
  const allMulti = vals.length > 0 && vals.every((v) => v.verification === "multi");
  const partial = anyAvailable && !allAvailable;

  let status, note = "", error = "", errorKind = "";
  if (allAvailable) {
    const degradedKinds = kinds.filter((k) => kindResults[k].status !== "ok");
    status = degradedKinds.length ? "degraded" : "ok";
    if (degradedKinds.length) {
      const d = kindResults[degradedKinds[0]];
      note = d.error || ("部分探针不可用（" + degradedKinds.join("、") + "）");
    }
  } else if (anyAvailable) {
    status = "degraded";
    const badKinds = kinds.filter((k) => !kindResults[k].ok);
    note = "部分可用（" + badKinds.join("、") + " 不可用）";
    const bad = kindResults[badKinds[0]];
    error = bad.error || note;
    errorKind = bad.errorKind || "partial";
  } else {
    status = allThrottled ? "throttled" : "failed";
    const bad = vals.find((v) => v.error) || vals[0] || {};
    error = bad.error || "";
    errorKind = bad.errorKind || "";
    note = error;
  }

  // Metric source: the primary usable kind for partial results, otherwise raw
  // (or the first available kind), so a failing raw route cannot blank out a
  // working archive route's latency.
  const primaryKind = partial
    ? kinds.find((k) => kindResults[k].ok)
    : (kindResults.raw ? "raw" : (kinds.find((k) => kindResults[k].ok) || kinds[0]));
  const metric = (primaryKind && kindResults[primaryKind]) || {};
  let latencyMs = Number(metric.latencyMs) || 0;
  if (!(latencyMs > 0) && metric.kind === "archive" && prev && prev.regions) {
    if (prev.regions["全国"] && prev.regions["全国"].latencyMs > 0) latencyMs = prev.regions["全国"].latencyMs;
  }
  const speedBps = Number(metric.speedBps) || 0;

  // When every kind came from Globalping's multi-vantage measurement, the
  // top-level source is globalping even though the overlay's entry source is
  // the monitor (the monitor observation is kept only inside kind.monitor).
  const allGlobalping = vals.length > 0 && vals.every((v) => v.source === "globalping");
  // Best browser-CORS signal across measured kinds (yes > origin > no). No
  // evidence ("unknown") emits no cors field so the shape stays stable.
  let cors = "";
  for (const k of allKinds) {
    const c = corsValue(kindResults[k] && kindResults[k].cors);
    if (c === "yes") { cors = "yes"; break; }
    if (c === "origin" && cors !== "yes") cors = "origin";
    else if (c === "no" && cors === "") cors = "no";
  }
  const b = {
    source: allGlobalping ? "globalping" : (entry.source || "monitor"),
    ok: status === "ok",
    status,
    verification: allMulti ? "multi" : "single",
    verifiedKinds: kinds.filter((k) => kindResults[k].verification === "multi"),
    kindResults,
    cors,
    latencyOk: isAvailable(status) && latencyMs > 0,
    latencyMs,
    reliability: status === "ok" ? 1 : (status === "degraded" ? 0.5 : 0),
  };
  if (status === "degraded") b.partial = partial;
  if (partial) b.partial = true;
  if (speedBps > 0 && isAvailable(status)) {
    b.speedOk = true;
    b.speedBps = speedBps;
  }
  if (error) b.error = error;
  if (errorKind) b.errorKind = errorKind;
  if (note) b.note = note;
  if (entry.checkedAt > 0) b.checkedAt = new Date(Number(entry.checkedAt)).toISOString();

  // Preserve the Globalping per-region breakdown (archive kind) and stats.
  if (prev && prev.regions) {
    b.regions = prev.regions;
    b.regionsKind = "archive";
  }
  if (prev && prev.globalping) {
    b.globalping = { ...prev.globalping, kind: "archive" };
  }
  return b;
}

export function monitorBaseline(entry, prev) {
  const merged = {};
  const mon = monitorKinds(entry);
  const gp = prevKinds(prev);
  const allKinds = new Set([...Object.keys(gp), ...Object.keys(mon)]);
  for (const kind of allKinds) {
    const k = mergeKind(gp[kind] || null, mon[kind] || null, entry);
    if (k) merged[kind] = k;
  }
  return overallFromKinds(merged, entry, prev);
}

async function main() {
  const data = readJSON(MIRRORS_PATH);
  const entries = await monitorEntries();
  // --fetch-only: refresh the local baseline.monitor.json cache from the live
  // monitor station and stop (no overlay). The hourly workflow runs this FIRST
  // so globalping-baseline.mjs's sitegen pass ranks from the fresh monitor
  // baseline, then the overlay (without the URL) reads the just-written cache.
  if (process.argv.includes("--fetch-only")) {
    console.log(`apply-monitor-baseline: fetched ${entries.size} live monitor entries (cache updated)`);
    return;
  }
  let applied = 0;
  for (const m of data.mirrors || []) {
    if (m.offlineSince) continue;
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
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
