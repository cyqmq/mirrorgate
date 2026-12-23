#!/usr/bin/env node
// Globalping baseline probe for MirrorGate.
//
// Replaces the single-vantage build-host probe (author/CI machine) with a
// two-stage baseline:
//
//   1. Free reachability gate ("通不通"): call the edge Worker's /_precheck,
//      which HEADs every mirror's archive probe URL from Cloudflare's edge and
//      returns status + time. Mirrors that are unreachable here (network error
//      / timeout) are dead and are marked failed WITHOUT spending any
//      Globalping quota.
//   2. Fine measurement ("快不快"): for the reachable mirrors, run a
//      Globalping http measurement from mainland-China probes (the target
//      audience), optionally adding HK/SG/JP/TW with --intl. Globalping
//      truncates the body to ~10KB so its download timing is too noisy to be a
//      speed source; we take health + latency (firstByte median) and KEEP the
//      last known speed (the visitor's own 256KB browser probe is authoritative
//      for speed).
//
// It writes site/data/mirrors.json baselines (source="globalping") and
// regenerates edge/src/mirrors.generated.js with the sitegen ranking, so the
// go. Worker routes on refreshed health.
//
// Usage:
//   node scripts/globalping-baseline.mjs             # all reachable mirrors, CN
//   node scripts/globalping-baseline.mjs --intl      # + HK/SG/JP/TW
//   node scripts/globalping-baseline.mjs --limit 12 --offset 0   # batch 1
//   node scripts/globalping-baseline.mjs --limit 12 --offset 12  # batch 2
//   node scripts/globalping-baseline.mjs --dry-run   # probe + print, no write
//   node scripts/globalping-baseline.mjs --wait-quota # wait out the hourly limit
//   GLOBALPING_TOKEN=<token> node scripts/...        # higher rate limits
//   WORKER_BASE=https://go.example.com node scripts/...
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const MIRRORS_PATH = path.join(REPO, "site/data/mirrors.json");
const WORKER_PATH = path.join(REPO, "edge/src/mirrors.generated.js");
const GP = "https://api.globalping.io";
const TOKEN = process.env.GLOBALPING_TOKEN || "";
const WORKER_BASE = (process.env.WORKER_BASE || "https://go.clc.ccwu.cc").replace(/\/+$/, "");

// The archive URL returns 200 directly (the raw/ README path 302s to
// raw.githubusercontent.com, which Globalping treats as non-2xx), so it is the
// canonical probe for both the Worker pre-check and the Globalping measurement.
const ARCHIVE_PROBE = "https://github.com/git/git/archive/refs/tags/v2.43.0.zip";
const ARCHIVE_KIND = "archive";
// Domestic probes are the main signal (the target audience). A per-location
// limit keeps the median meaningful without hammering the mirror.
const DOMESTIC = [{ country: "CN", limit: 5 }];
const INTL = [
  { country: "HK", limit: 2 },
  { country: "SG", limit: 2 },
  { country: "JP", limit: 2 },
  { country: "TW", limit: 2 },
];
const CONCURRENCY = 1;
// Anonymous Globalping is heavily rate limited (~2-5 POSTs/min), so pace far
// apart and retry with a long backoff. A GLOBALPING_TOKEN lifts this a lot.
const POST_GAP_MS = 15000;
const POLL_MAX_MS = 90000;
const RETRIES = 6;
const RETRY_BACKOFF_MS = 10000;
// With --wait-quota, an exhausted HOURLY quota is waited out (in 60s steps) up
// to this long instead of aborting the batch, so a single long background run
// can resume once the window resets.
const WAIT_QUOTA = process.argv.includes("--wait-quota");
const HOURLY_WAIT_MAX_MS = 80 * 60 * 1000;

// ---- helpers ---------------------------------------------------------------

const median = (xs) => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const authHeaders = TOKEN
  ? { "Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + TOKEN }
  : { "Content-Type": "application/json", "Accept": "application/json" };

async function gpFetch(url, opts) {
  let last;
  let hourlyWaited = 0;
  const maxTries = WAIT_QUOTA ? 100 : RETRIES;
  for (let i = 0; i < maxTries; i++) {
    let r;
    try { r = await fetch(url, opts); }
    catch (e) { last = "network: " + e.message; await sleep(RETRY_BACKOFF_MS); continue; }
    const t = await r.text();
    if (r.status === 429) {
      last = "429 rate limit" + (t ? ": " + t.slice(0, 140) : "");
      // The anonymous/hourly quota is not worth waiting out mid-batch if the
      // API says the HOURLY limit is exhausted: every subsequent POST will fail
      // too. Without --wait-quota, abort this batch cleanly (the caller stops
      // scheduling and writes what succeeded). With --wait-quota, wait for the
      // hourly window to reset and retry.
      if (/hourly/i.test(t)) {
        if (WAIT_QUOTA && hourlyWaited < HOURLY_WAIT_MAX_MS) {
          console.log("  (hourly quota exhausted; waiting 60s to reset, " + Math.round(hourlyWaited / 60000) + " min elapsed)");
          hourlyWaited += 60000;
          await sleep(60000);
          continue;
        }
        throw new Error("GLOBALPING_QUOTA: " + last);
      }
      await sleep(RETRY_BACKOFF_MS);
      continue;
    }
    if (!r.ok) { last = r.status + " " + t.slice(0, 160); await sleep(4000); continue; }
    return JSON.parse(t);
  }
  throw new Error("Globalping " + url + ": " + last);
}

async function postMeasurement(body) {
  return gpFetch(GP + "/v1/measurements", { method: "POST", headers: authHeaders, body: JSON.stringify(body) });
}

async function pollMeasurement(id) {
  const t0 = Date.now();
  while (Date.now() - t0 < POLL_MAX_MS) {
    const d = await gpFetch(GP + "/v1/measurements/" + id, { headers: authHeaders }, 1);
    if (d.status === "finished" || d.status === "failed" || d.status === "error") return d;
    await sleep(2000);
  }
  return { status: "timeout", results: [] };
}

// Mirror -> probe URL, mirroring edge/src/routing.js mirrorURL().
function probeUrl(m, info) {
  if (!m || m.offlineSince) return null;
  const kinds = m.kinds || [];
  if (!kinds.includes(info.kind)) return null;
  if (m.style === "url") {
    if (!/^https:\/\//.test(m.base || "")) return null;
    return m.base.replace(/\/+$/, "/") + info.original;
  }
  if (m.style === "host") {
    if (!/^https:\/\//.test(m.base || "")) return null;
    return m.base.replace(/\/+$/, "/") + "github.com" + (info.pathname || "");
  }
  if (m.style === "template") {
    const t = m.template || "";
    return t.replace(/__HOST__/g, "github.com").replace(/__PATH__/g, info.pathname || "").replace(/__ORIGINAL__/g, info.original);
  }
  return null;
}

function infoFor(original, kind) {
  const u = new URL(original);
  return { original, pathname: u.pathname, kind, query: "", fragment: "", directOnly: false };
}

// Aggregate one Globalping http measurement into per-mirror metrics.
function aggregate(results) {
  const lat = [];
  let probes = 0, okCount = 0, throttled = 0, failed = 0;
  for (const r of results || []) {
    const res = r && r.result;
    if (!res || !res.statusCode) continue;
    probes++;
    const code = res.statusCode;
    if (code >= 200 && code < 300) okCount++;
    else if (code === 429 || code === 403) throttled++;
    else failed++;
    if (code >= 200 && code < 300) {
      const fb = (res.timings && res.timings.firstByte) || 0;
      if (fb > 0) lat.push(fb);
    }
  }
  return {
    probes,
    okCount,
    throttled,
    failed,
    reliability: probes ? okCount / probes : 0,
    latencyMs: median(lat),
  };
}

function statusFrom(agg) {
  if (!agg.probes) return { status: "unknown", ok: false };
  const okFrac = agg.reliability;
  const throttleFrac = agg.throttled / agg.probes;
  if (throttleFrac >= 0.5) return { status: "throttled", ok: false };
  if (okFrac < 0.5) return { status: "failed", ok: false };
  if (okFrac < 0.8) return { status: "degraded", ok: true };
  return { status: "ok", ok: true };
}

// ---- ranking (port of cmd/sitegen/worker.go rankMirrorsForWorker) ----------

function rankForWorker(mirrors) {
  const entries = [];
  let minLatency = 0, maxSpeed = 0, maxPriority = 0;
  const usable = (st) => ["ok", "degraded", "unknown", "unprobed", ""].includes(st || "");
  for (const m of mirrors) {
    if (m.offlineSince) continue;
    const b = m.baseline || null;
    const rel = b ? (b.reliability || 0) : 0.3;
    const latOK = b && b.latencyOk && b.latencyMs > 0;
    const spdOK = b && b.speedOk && b.speedBps > 0;
    const u = usable(b ? b.status : "");
    if (m.priority > maxPriority) maxPriority = m.priority;
    if (latOK && (minLatency === 0 || b.latencyMs < minLatency)) minLatency = b.latencyMs;
    if (spdOK && b.speedBps > maxSpeed) maxSpeed = b.speedBps;
    entries.push({ m, b, rel, latOK, spdOK, u, latencyMs: latOK ? b.latencyMs : 0, speedBps: spdOK ? b.speedBps : 0 });
  }
  const scored = entries.map((x) => {
    let latScore = 0, speedScore = 0, prioScore = 0;
    if (x.latencyMs > 0 && minLatency > 0) latScore = minLatency / x.latencyMs;
    if (x.speedBps > 0 && maxSpeed > 0) speedScore = x.speedBps / maxSpeed;
    if (maxPriority > 0) prioScore = Math.min(1, x.m.priority / maxPriority);
    let s = 0.35 * latScore + 0.40 * speedScore + 0.20 * x.rel + 0.05 * prioScore;
    if (!x.u) s *= 0.05;
    return { x, score: Math.round(s * 10000) / 10000 };
  });
  scored.sort((a, b) => {
    if (a.x.u !== b.x.u) return a.x.u ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    if (a.x.m.priority !== b.x.m.priority) return b.x.m.priority - a.x.m.priority;
    return a.x.m.id < b.x.m.id ? -1 : a.x.m.id > b.x.m.id ? 1 : 0;
  });
  return scored.map((o) => {
    const x = o.x, m = x.m;
    return {
      id: m.id, name: m.name, host: m.host, style: m.style,
      base: m.base || "", template: m.template || "", kinds: (m.kinds || []).slice(),
      status: x.b ? (x.b.status || "") : "", priority: m.priority,
      score: o.score,
      latencyMs: Math.round(x.latencyMs * 100) / 100,
      speedBps: Math.round(x.speedBps * 100) / 100,
    };
  });
}

function writeWorkerModule(data, ranked) {
  const json = {
    generatedAt: data.generatedAt,
    catalogVersion: data.catalogVersion,
    catalogUpdatedAt: data.catalogUpdatedAt,
    generatedBy: "mirrorgate-sitegen + globalping",
    defaultDirect: "https://github.com",
    mirrorCount: ranked.length,
    mirrors: ranked,
  };
  const body = JSON.stringify(json, null, 2).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  const out = "// Code generated by cmd/sitegen + scripts/globalping-baseline.mjs; DO NOT EDIT.\n" +
    "// Source: site/data/mirrors.json (curated MirrorGate catalog + hiwiki seed + Globalping baseline).\n" +
    "// Regenerate with: go run ./cmd/sitegen\n\n" +
    "export const MIRROR_DATA = " + body + ";\n\n" +
    "export const MIRRORS = MIRROR_DATA.mirrors;\nexport const GENERATED_AT = MIRROR_DATA.generatedAt;\n";
  fs.writeFileSync(WORKER_PATH, out);
}

// ---- main ------------------------------------------------------------------

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const intl = process.argv.includes("--intl");
  const get = (name, dflt) => {
    const i = process.argv.indexOf(name);
    if (i < 0) return dflt;
    const v = parseInt(process.argv[i + 1], 10);
    return isFinite(v) ? v : dflt;
  };
  const limit = get("--limit", 0);
  const offset = get("--offset", 0);
  const locations = intl ? DOMESTIC.concat(INTL) : DOMESTIC;

  const data = JSON.parse(fs.readFileSync(MIRRORS_PATH, "utf8"));
  const mirrors = data.mirrors.filter((m) => !m.offlineSince);

  // ---- Stage 1: free Worker reachability pre-check ("通不通") ----
  let precheck = [];
  try {
    const r = await fetch(WORKER_BASE + "/_precheck", { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(60000) });
    if (r.ok) precheck = (await r.json()).results || [];
  } catch (e) {
    console.log("precheck unavailable (" + e.message + "); proceeding without it");
  }
  const preById = new Map(precheck.map((p) => [p.id, p]));
  console.log("precheck:", precheck.length, "mirrors | reachable:", precheck.filter((p) => p.reachable).length,
    "| 2xx:", precheck.filter((p) => p.ok).length);

  // ---- Stage 2: Globalping fine measurement ("快不快") ----
  const batch = mirrors.slice(offset, limit > 0 ? offset + limit : mirrors.length);
  const toMeasure = batch.filter((m) => {
    const p = preById.get(m.id);
    // Reachability gate: a mirror that Cloudflare's edge cannot reach at all is
    // dead — do not spend Globalping quota on it. Anything that returned an
    // HTTP response (even 429/5xx) is still measured, because a single edge
    // vantage 429/5xx is ambiguous and the multi-probe answer is authoritative.
    return !p || p.reachable;
  });
  console.log("batch:", batch.length, "| to measure (reachable):", toMeasure.length, "| locations:", locations.map((l) => l.country).join(","));

  const results = {};
  let done = 0;
  let quotaExhausted = false;
  const runOne = async (m) => {
    const url = probeUrl(m, infoFor(ARCHIVE_PROBE, ARCHIVE_KIND));
    if (!url) { results[m.id] = { skip: true }; done++; return; }
    try {
      const u = new URL(url);
      const post = await postMeasurement({
        type: "http",
        target: u.host,
        locations,
        measurementOptions: { request: { method: "GET", path: u.pathname } },
      });
      const d = await pollMeasurement(post.id);
      results[m.id] = { agg: aggregate(d.results) };
    } catch (e) {
      if (/GLOBALPING_QUOTA/.test(e.message || "")) { quotaExhausted = true; results[m.id] = { err: e.message, quota: true }; }
      else results[m.id] = { err: e.message };
    }
    done++;
    const r = results[m.id];
    if (r.agg) {
      const st = statusFrom(r.agg);
      console.log("  [" + done + "/" + toMeasure.length + "] " + m.id +
        " probes=" + r.agg.probes + " ok=" + r.agg.okCount + " thr=" + r.agg.throttled +
        " lat=" + Math.round(r.agg.latencyMs) + "ms -> " + st.status);
    } else if (r.quota) {
      console.log("  [" + done + "/" + toMeasure.length + "] " + m.id + " QUOTA EXHAUSTED — stopping batch");
    } else {
      console.log("  [" + done + "/" + toMeasure.length + "] " + m.id + " " + (r.skip ? "skip" : "ERR " + r.err));
    }
  };

  let queue = toMeasure.slice();
  let running = 0;
  const pump = async () => {
    while (queue.length) {
      if (quotaExhausted) { queue.length = 0; break; }
      if (running >= CONCURRENCY) { await sleep(400); continue; }
      const m = queue.shift();
      running++;
      runOne(m).catch((e) => { console.log("  ERR " + m.id + ": " + e.message); done++; }).finally(() => { running--; });
    }
  };
  await pump();
  while (done < toMeasure.length) await sleep(400);

  // ---- Stage 3: write baselines ----
  let failed = 0, updated = 0, kept = 0;
  for (const m of mirrors) {
    const p = preById.get(m.id);
    const r = results[m.id];
    // Clear-cut dead: Cloudflare's edge cannot resolve/connect at all (a DNS
    // failure or connection refused is a strong down signal). A timeout is
    // ambiguous (the mirror may just be slow for the edge), so we do not flip
    // it to failed on a single miss — we skip it and keep the previous state.
    if (p && !p.reachable && p.error !== "timeout") {
      const prev = m.baseline || {};
      m.baseline = {
        source: "globalping",
        checkedAt: new Date().toISOString(),
        status: "failed",
        ok: false,
        latencyOk: false,
        latencyMs: prev.latencyMs || 0,
        latencyStatus: 0,
        speedOk: prev.speedOk,
        speedBps: prev.speedBps || 0,
        speedStatus: prev.speedStatus,
        probes: 0,
        reliability: 0,
        globalping: { probes: 0, ok: 0, throttled: 0, failed: 1, reliability: 0, precheck: { reachable: false, status: p.status, ms: p.ms, error: p.error } },
      };
      failed++;
      continue;
    }
    // Fine measurement from Globalping (only for this batch).
    if (r && r.agg && r.agg.probes) {
      const prev = m.baseline || {};
      const st = statusFrom(r.agg);
      m.baseline = {
        source: "globalping",
        checkedAt: new Date().toISOString(),
        status: st.status,
        ok: st.ok,
        latencyOk: st.ok || st.status === "degraded",
        latencyMs: Math.round(r.agg.latencyMs * 100) / 100,
        latencyStatus: 200,
        speedOk: prev.speedOk,
        speedBps: prev.speedBps || 0,
        speedStatus: prev.speedStatus,
        probes: r.agg.probes,
        reliability: Math.round(r.agg.reliability * 100) / 100,
        globalping: {
          probes: r.agg.probes,
          ok: r.agg.okCount,
          throttled: r.agg.throttled,
          failed: r.agg.failed,
          reliability: Math.round(r.agg.reliability * 100) / 100,
          precheck: p ? { reachable: p.reachable, status: p.status, ms: p.ms } : null,
        },
      };
      updated++;
      continue;
    }
    kept++;
  }
  console.log("baselines: failed(precheck-dead)=" + failed, "| updated(globalping)=" + updated, "| kept=" + kept);
  if (quotaExhausted) console.log("NOTE: Globalping hourly quota exhausted mid-batch; run again later (or set GLOBALPING_TOKEN) to cover the rest.");

  if (dryRun) { console.log("(dry-run; not writing)"); return; }

  fs.writeFileSync(MIRRORS_PATH, JSON.stringify(data, null, 2) + "\n");
  const ranked = rankForWorker(mirrors);
  writeWorkerModule(data, ranked);
  console.log("wrote mirrors.json + mirrors.generated.js (" + ranked.length + " ranked)");
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
