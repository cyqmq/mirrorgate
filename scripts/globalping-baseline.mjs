#!/usr/bin/env node
// Globalping baseline probe for MirrorGate.
//
// Replaces the single-vantage build-host probe (author/CI machine) with a
// two-stage, region-aware baseline:
//
//   1. Free reachability gate ("通不通"): call the edge Worker's /_precheck,
//      which HEADs every mirror's archive probe URL from Cloudflare's edge and
//      returns status + time. Mirrors that are unreachable here (network error
//      / timeout) are dead and are marked failed WITHOUT spending any
//      Globalping quota.
//   2. Fine measurement ("快不快"): for the reachable mirrors, run ONE
//      Globalping http measurement per mirror that requests probes in the key
//      cities of each mainland-China region (华北/东北/华东/华中/华南/西南/
//      西北). The results are aggregated PER REGION (a visitor in 华东 sees the
//      baseline measured by 华东 probes), plus a national aggregate as fallback.
//      Globalping truncates the body to ~10KB so its download timing is too
//      noisy to be a speed source; we take health + latency (firstByte median)
//      and KEEP the last known speed (the visitor's own 256KB browser probe is
//      authoritative for speed).
//
// GET /v1/limits is called before the batch as a free self-check of the current
// IP's rate limit (it does not consume quota), so the script can wait for the
// hourly window to reset instead of burning retries.
//
// It writes site/data/mirrors.json baselines (source="globalping", with a
// per-region breakdown in baseline.regions) and regenerates
// edge/src/mirrors.generated.js with per-region scores so the go. Worker can
// route a visitor to the mirror that is best for THEIR region.
//
// Usage:
//   node scripts/globalping-baseline.mjs             # all reachable mirrors, CN regions
//   node scripts/globalping-baseline.mjs --intl      # + HK/SG/JP/TW probes
//   node scripts/globalping-baseline.mjs --limit 12 --offset 0   # batch 1
//   node scripts/globalping-baseline.mjs --limit 12 --offset 12  # batch 2
//   node scripts/globalping-baseline.mjs --dry-run   # probe + print, no write
//   node scripts/globalping-baseline.mjs --wait-quota # wait out the hourly limit
//   node scripts/globalping-baseline.mjs --no-check-limits # skip the limits self-check
//   GLOBALPING_TOKEN=<token> node scripts/...        # higher rate limits
//   WORKER_BASE=https://go.example.com node scripts/...
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { REGION_ORDER, REGION_PROBE_CITIES, regionForProbeCity } from "../edge/src/regions.js";
import { overallFromKinds } from "./apply-monitor-baseline.mjs";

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
// Raw kind sample (the fixed latency probe in the mirrorgate repo). Raw is
// probed separately from archive: many mirrors serve archives/downloads while
// their raw route 403/429/503s (or is DNS-poisoned in mainland China). One
// measurement per mirror from 3 mainland cities is enough to tell a clean raw
// route from a blocked/broken one without exhausting the hourly quota.
const RAW_PROBE = "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt";
const RAW_KIND = "raw";
const RAW_LOCATIONS = [
  { city: "Beijing", limit: 1 },
  { city: "Shanghai", limit: 1 },
  { city: "Guangzhou", limit: 1 },
];
// Mainland DNS-poisoning sinkholes commonly answer with Facebook-owned IPs.
// A failed multi-vantage measurement whose probes resolved to different
// addresses (or into these ranges) is DNS pollution / blocked, not a down
// origin: treat it as blocked so the console says so instead of painting green.
const FACEBOOK_V4_RANGES = [
  ["31.13.24.0", 21], ["31.13.64.0", 18], ["31.13.96.0", 19],
  ["66.220.144.0", 20], ["69.63.176.0", 20], ["69.171.224.0", 19],
  ["74.119.76.0", 22], ["102.132.96.0", 20], ["103.4.96.0", 22],
  ["157.240.0.0", 16], ["173.252.64.0", 18], ["179.60.192.0", 22],
  ["185.60.216.0", 22], ["199.59.148.0", 22], ["204.15.20.0", 22],
];
function ipv4ToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || "").trim());
  if (!m) return null;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}
function isFacebookIp(ip) {
  const n = ipv4ToInt(ip);
  if (n == null) return false;
  for (const [base, bits] of FACEBOOK_V4_RANGES) {
    const b = ipv4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === ((b & mask) >>> 0)) return true;
  }
  return false;
}

// Probe budget per region: request the region's key cities (see
// edge/src/regions.js REGION_PROBE_CITIES) so the measurement covers every
// region in ONE POST. 东北 has no CN probes today, but its cities are requested
// anyway in case probes appear; a region with no results simply falls back to
// the national aggregate at the consumer.
const PER_CITY_LIMIT = 2;
const INTL_LOCATIONS = [
  { country: "HK", limit: 2 },
  { country: "SG", limit: 2 },
  { country: "JP", limit: 2 },
  { country: "TW", limit: 2 },
];

const CONCURRENCY = 1;
// Anonymous Globalping is heavily rate limited, so pace far apart and retry
// with a long backoff. A GLOBALPING_TOKEN lifts this a lot.
const POST_GAP_MS = 15000;
const POLL_MAX_MS = 90000;
const RETRIES = 6;
const RETRY_BACKOFF_MS = 10000;
// With --wait-quota, an exhausted HOURLY quota is waited out (in 60s steps) up
// to this long instead of aborting the batch, so a single long background run
// can resume once the window resets.
const WAIT_QUOTA = process.argv.includes("--wait-quota");
const CHECK_LIMITS = !process.argv.includes("--no-check-limits");
const HOURLY_WAIT_MAX_MS = 80 * 60 * 1000;
// Hard cap on one Globalping request (incl. body read). CONCURRENCY=1 means a
// single stuck request would otherwise stall the whole batch forever; this
// bounds it so a hung connection retries instead.
const GP_FETCH_TIMEOUT_MS = 120000;
// Second vantage: curl the mirrors from the GitHub-Actions runner (free). Only
// enabled with --gh-precheck (passed by CI, not on a dev machine). GitHub is
// the control; the runner must reach it or no down judgment is made.
const GH_PRE = process.argv.includes("--gh-precheck");
const GH_CONTROL_TIMEOUT_MS = 20000;
const GH_MIRROR_TIMEOUT_MS = 15000;

// Third vantage: mirrors that BOTH overseas vantages (Cloudflare edge + GitHub
// runner) missed, while GitHub is up, are adjudicated with ONE random mainland
// probe (1 Globalping location = ~1 unit of the 250/h quota). This is the
// cheapest way to tell "really dead" from "mainland-only and healthy".
const GP_CN_CITIES = [].concat(...REGION_ORDER.map((r) => REGION_PROBE_CITIES[r] || []));
const GP_DEAD = new Set();  // ids the mainland probe confirmed dead (3 vantages + GitHub up)

// A mirror confirmed dead (failStreak crossed) is NOT re-measured every round —
// that would burn Globalping quota on a likely-dead mirror. It cools down, then
// is retested once. Only after ANOTHER confirmation is it re-marked dead (so a
// transient outage never kills it permanently, and a recovery is caught when the
// cooldown expires or a vantage sees it alive again). Users can always test it
// locally from the console; it is never deleted.
const RETEST_COOLDOWN_MS = 7 * 24 * 3600 * 1000;  // 7 days

// Transparent 0-100 health score shown in the console. reliability 40%, latency
// 30% (1000ms→0, faster→more), speed 20% (2MB/s full), precheck-clean 10%. A
// confirmed-dead mirror scores near 0 (no metric), is demoted in ranking but
// KEPT (users can still test it). The ranking itself uses the per-region
// relative score in rankForWorker(); this is the human-readable absolute one.
function healthScore(b) {
  if (!b) return 0;
  if (b.status === "failed") return Math.round(Math.max(0, (b.reliability || 0) * 30));
  let s = 40 * (b.reliability || 0);
  if (b.latencyOk && b.latencyMs > 0) s += 30 * Math.min(1, 1000 / b.latencyMs);
  if (b.speedOk && b.speedBps > 0) s += 20 * Math.min(1, b.speedBps / 2_000_000);
  if ((b.precheckFails || 0) === 0) s += 10;
  return Math.round(Math.max(0, Math.min(100, s)));
}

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

// Free self-check: GET /v1/limits does not consume measurement quota and tells
// us exactly how many POSTs the current IP may still create and when the window
// resets. Returns the create limit object or null.
async function checkLimits() {
  try {
    const r = await fetch(GP + "/v1/limits", { headers: { "Accept": "application/json" } });
    if (!r.ok) return null;
    const d = await r.json();
    const c = d && d.rateLimit && d.rateLimit.measurements && d.rateLimit.measurements.create;
    if (c) console.log("limits: type=" + c.type + " limit=" + c.limit + " remaining=" + c.remaining + " reset=" + Math.round((c.reset || 0) / 60) + "min");
    return c;
  } catch (e) {
    console.log("limits unavailable:", e.message.slice(0, 80));
    return null;
  }
}

// Wait for the hourly window to reset (poll /v1/limits every 60s) when the
// caller opted into --wait-quota and the remaining quota is 0.
async function waitForQuota(limits) {
  let l = limits;
  while (l && l.remaining <= 0 && l.reset > 0) {
    const wait = Math.min(60000, (l.reset || 60) * 1000);
    console.log("  (hourly quota exhausted; waiting " + Math.round(wait / 60000) + "min for reset, remaining=" + l.remaining + ")");
    await sleep(wait);
    l = await checkLimits();
    if (!l) return;
  }
}

async function gpFetch(url, opts) {
  let last;
  let hourlyWaited = 0;
  const maxTries = WAIT_QUOTA ? 100 : RETRIES;
  for (let i = 0; i < maxTries; i++) {
    let r;
    // Hard per-request timeout: a half-open TCP connection to the Globalping
    // API must never hang the batch forever (CONCURRENCY=1 means one stuck
    // request stalls the whole queue). AbortSignal.timeout also aborts the
    // body read, so r.text() below cannot hang either.
    try { r = await fetch(url, { ...opts, signal: AbortSignal.timeout(GP_FETCH_TIMEOUT_MS) }); }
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
    // Keep the original host (raw.githubusercontent.com for raw probes) like
    // routing.js does; collapsing raw to github.com/.../raw would probe a
    // different route than the console actually routes visitors through.
    const q = info.query ? "?" + info.query : "";
    return m.base.replace(/\/+$/, "/") + (info.host || "github.com") + (info.pathname || "") + q;
  }
  if (m.style === "template") {
    const t = m.template || "";
    return t.replace(/__HOST__/g, info.host || "github.com").replace(/__PATH__/g, info.pathname || "").replace(/__ORIGINAL__/g, info.original);
  }
  return null;
}

function infoFor(original, kind) {
  const u = new URL(original);
  return { original, host: u.host, pathname: u.pathname, kind, query: u.search ? u.search.slice(1) : "", fragment: "", directOnly: false };
}

// The locations array for a measurement: one entry per region city, so a single
// POST covers every region. Optional --intl appends HK/SG/JP/TW probes.
function buildLocations(intl) {
  const locs = [];
  for (const r of REGION_ORDER) {
    for (const city of (REGION_PROBE_CITIES[r] || [])) {
      locs.push({ city: city, limit: PER_CITY_LIMIT });
    }
  }
  if (intl) locs.push(...INTL_LOCATIONS);
  return locs;
}

// Aggregate one Globalping http measurement into per-region + national metrics.
// Each probe result carries its location FLATTENED onto result.probe (per the
// OpenAPI MeasurementResultItem: probe = allOf[ProbeLocation, {tags,resolvers}]),
// so the city is result.probe.city — there is NO probe.location sub-object
// (verified against the API: probe = {continent,region,country,state,city,asn,...}).
//
// Speed is a rough proxy from the response-body download timing, because
// Globalping cannot measure download throughput; the visitor's own 256KB
// browser probe remains the authoritative speed.
//
// The probe downloads AT MOST DOWNLOAD_LIMIT = 10,000 bytes of the response body
// (jsdelivr/globalping-probe src/command/handlers/http/undici.ts: onHttpData
// accumulates rawBody up to 10,000 chars, sets truncated, then handleSuccess()
// records timings.download). rawBody is exactly the sampled body (the API also
// returns it truncated to 10,000 chars), so its byte length is the real
// downloaded size — not a fixed constant, and certainly not the 2 MB AUP cap (a
// ceiling the probe never reaches; our multi-MB zip URL always yields a
// truncated 10 KB sample). Per-probe throughput = real bytes / (download ms/1000).
const SPEED_MIN_DL_MS = 1;   // sub-1 ms fetch of a ~10 KB body is timing noise
function aggregateRegions(results, kind) {
  const buckets = {};
  const nat = { probes: 0, ok: 0, throttled: 0, failed: 0, lats: [], speeds: [], failedResolved: [] };
  for (const r of results || []) {
    const res = r && r.result;
    if (!res) continue;
    // Location fields are on probe directly (probe.city); keep the nested
    // probe.location.city fallback in case the API shape ever changes back.
    const city = r.probe && (r.probe.city || (r.probe.location && r.probe.location.city));
    const region = regionForProbeCity(city) || null;
    // A failed connection has statusCode=null (DNS pollution / TCP timeout /
    // TLS reset) — count it as a failed probe instead of silently dropping it,
    // otherwise an all-blocked mirror looks like "no probes".
    // Globalping does not follow redirects, so a 3xx answer only proves the
    // mirror route itself is alive. For archive (same convention as the monitor,
    // which follows redirects) accept 3xx. For raw, a redirect hands the visitor
    // to raw.githubusercontent.com (unreachable in mainland China), so only a
    // direct 2xx counts as a usable raw route.
    const code = Number(res.statusCode) || 0;
    const isOk = code >= 200 && (code < 300 || (kind === "archive" && code < 400));
    const fb = isOk ? ((res.timings && res.timings.firstByte) || 0) : 0;
    const dl = isOk ? ((res.timings && res.timings.download) || 0) : 0;
    const bytes = isOk && res.rawBody ? Buffer.byteLength(res.rawBody) : 0;
    const spd = bytes > 0 && dl >= SPEED_MIN_DL_MS ? bytes / (dl / 1000) : 0;
    nat.probes++;
    if (isOk) nat.ok++;
    else if (code === 429 || code === 403) nat.throttled++;
    else {
      nat.failed++;
      if (res.resolvedAddress) nat.failedResolved.push(String(res.resolvedAddress));
    }
    if (isOk && fb > 0) nat.lats.push(fb);
    if (spd > 0) nat.speeds.push(spd);
    if (region) {
      const g = buckets[region] || (buckets[region] = { probes: 0, ok: 0, throttled: 0, failed: 0, lats: [], speeds: [], failedResolved: [] });
      g.probes++;
      if (isOk) g.ok++;
      else if (code === 429 || code === 403) g.throttled++;
      else {
        g.failed++;
        if (res.resolvedAddress) g.failedResolved.push(String(res.resolvedAddress));
      }
      if (isOk && fb > 0) g.lats.push(fb);
      if (spd > 0) g.speeds.push(spd);
    }
  }
  const summarize = (g) => {
    const latMs = median(g.lats);
    const speedBps = median(g.speeds);
    return {
      probes: g.probes,
      ok: g.ok,
      throttled: g.throttled,
      failed: g.failed,
      reliability: g.probes ? g.ok / g.probes : 0,
      latencyMs: latMs,
      latencyOk: g.probes ? g.ok / g.probes >= 0.8 : false,
      speedBps: speedBps,
      speedOk: speedBps > 0,
      failedResolved: g.failedResolved || [],
    };
  };
  const regions = {};
  for (const r of REGION_ORDER) {
    if (buckets[r] && buckets[r].probes) regions[r] = summarize(buckets[r]);
  }
  return { national: summarize(nat), regions };
}

// A failed multi-vantage measurement is DNS pollution / blocked when probes
// resolved to inconsistent addresses (classic GFW injection) or into Facebook
// sinkhole ranges. Generic origin-down failures stay generic `failed`.
function dnsPollution(agg) {
  const addrs = Array.from(new Set(((agg && agg.failedResolved) || []).filter(Boolean)));
  if (addrs.some(isFacebookIp)) return true;
  return addrs.length >= 2;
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

// Round a region summary for persistence.
function roundRegion(g) {
  return {
    probes: g.probes,
    ok: g.ok,
    throttled: g.throttled,
    failed: g.failed,
    reliability: Math.round(g.reliability * 100) / 100,
    latencyMs: Math.round(g.latencyMs * 100) / 100,
    latencyOk: g.latencyOk,
    speedBps: Math.round(g.speedBps * 100) / 100,
    speedOk: g.speedOk,
  };
}

// ---- ranking (port of cmd/sitegen/worker.go rankMirrorsForWorker, region-aware)
//
// Each mirror gets a score per region (latency/reliability from that region's
// probes) plus a "全国" (national) score used as fallback when the visitor's
// region is unknown or has no probes. Speed is global (kept from the last
// measurement) because Globalping cannot measure download speed reliably.

function rankForWorker(mirrors) {
  const usable = (st) => ["ok", "degraded", "unknown", "unprobed", ""].includes(st || "");
  const entries = [];
  let maxPriority = 0;
  const regionMinLat = {};
  const regionMaxSpeed = {};
  const speedOf = (b, regs, r) => {
    if (r !== "全国") {
      const rg = regs[r];
      if (rg && rg.speedOk && rg.speedBps > 0) return rg.speedBps;
    }
    return b && b.speedOk && b.speedBps > 0 ? b.speedBps : 0;
  };
  for (const m of mirrors) {
    if (m.offlineSince) continue;
    const b = m.baseline || null;
    const u = usable(b ? b.status : "");
    if (m.priority > maxPriority) maxPriority = m.priority;
    const regs = (b && b.regions) || {};
    if (b && b.latencyOk && b.latencyMs > 0 && (regionMinLat["全国"] === undefined || b.latencyMs < regionMinLat["全国"])) {
      regionMinLat["全国"] = b.latencyMs;
    }
    for (const r of REGION_ORDER) {
      const rg = regs[r];
      if (rg && rg.latencyOk && rg.latencyMs > 0 && (regionMinLat[r] === undefined || rg.latencyMs < regionMinLat[r])) {
        regionMinLat[r] = rg.latencyMs;
      }
      const spd = speedOf(b, regs, r);
      if (spd > 0 && (regionMaxSpeed[r] === undefined || spd > regionMaxSpeed[r])) regionMaxSpeed[r] = spd;
    }
    const natSpd = speedOf(b, regs, "全国");
    if (natSpd > 0 && (regionMaxSpeed["全国"] === undefined || natSpd > regionMaxSpeed["全国"])) regionMaxSpeed["全国"] = natSpd;
    entries.push({ m, b, u, regs, speed: (key) => speedOf(b, regs, key) });
  }
  const out = entries.map((e) => {
    const { m, b, u, regs, speed } = e;
    const natRel = b ? (b.reliability || 0) : 0.3;
    const prioScore = maxPriority > 0 ? Math.min(1, m.priority / maxPriority) : 0;
    const regions = {};
    for (const r of REGION_ORDER.concat(["全国"])) {
      let latOK, latMs, rel, spd;
      if (r === "全国") {
        latOK = !!(b && b.latencyOk && b.latencyMs > 0);
        latMs = b ? (b.latencyMs || 0) : 0;
        rel = natRel;
        spd = speed("全国");
      } else {
        const rg = regs[r];
        latOK = !!(rg && rg.latencyOk && rg.latencyMs > 0);
        latMs = rg ? (rg.latencyMs || 0) : 0;
        rel = rg ? (rg.reliability || 0) : 0;
        spd = speed(r);
      }
      const minLat = regionMinLat[r] != null ? regionMinLat[r] : (regionMinLat["全国"] || 0);
      const maxSpd = regionMaxSpeed[r] || regionMaxSpeed["全国"] || 0;
      const latScore = latOK && latMs > 0 && minLat > 0 ? Math.min(1, minLat / latMs) : 0;
      const speedScore = spd > 0 && maxSpd > 0 ? Math.min(1, spd / maxSpd) : 0;
      let s = 0.35 * latScore + 0.40 * speedScore + 0.20 * rel + 0.05 * prioScore;
      if (!u) s *= 0.05;
      regions[r] = {
        latencyMs: Math.round(latMs * 100) / 100,
        latencyOk: latOK,
        speedBps: Math.round(spd * 100) / 100,
        speedOk: spd > 0,
        score: Math.round(s * 10000) / 10000,
      };
    }
    const kindStatus = {};
    if (b && b.kindResults && typeof b.kindResults === "object") {
      for (const k of Object.keys(b.kindResults)) {
        const kr = b.kindResults[k];
        if (kr && kr.status) kindStatus[k] = kr.status;
      }
    }
    return {
      id: m.id, name: m.name, host: m.host, style: m.style,
      base: m.base || "", template: m.template || "", kinds: (m.kinds || []).slice(),
      status: b ? (b.status || "") : "", priority: m.priority,
      kindStatus: kindStatus,
      score: regions["全国"].score,
      latencyMs: regions["全国"].latencyMs,
      speedBps: regions["全国"].speedBps,
      regions: regions,
    };
  });
  out.sort((a, b) => {
    const ua = usable(a.status), ub = usable(b.status);
    if (ua !== ub) return ua ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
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

// Write the current mirrors.json + mirrors.generated.js snapshot. Called after
// every completed mirror so a run that is interrupted (timeout, quota window,
// kill) never loses the mirrors it already measured.
function persist(data, mirrors) {
  // The snapshot timestamp must track when we actually wrote it, not the last
  // sitegen build: the console shows "基线更新于 X" from this field. A re-measure
  // that refreshes per-mirror checkedAt but leaves generatedAt stale makes the
  // UI claim the whole snapshot is old even though the data is fresh.
  data.generatedAt = new Date().toISOString();
  fs.writeFileSync(MIRRORS_PATH, JSON.stringify(data, null, 2) + "\n");
  const ranked = rankForWorker(mirrors);
  writeWorkerModule(data, ranked);
  return ranked.length;
}

// Mark a mirror failed because the Cloudflare edge could not resolve/connect at
// all (a strong down signal). A timeout is ambiguous and is NOT handled here.
function applyPrecheckFailed(m, p) {
  const prev = m.baseline || {};
  const now = Date.now();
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
    precheckFails: prev.precheckFails || 0,
    failStreak: (prev.failStreak || 0) + 1,
    // Cooldown: don't re-measure this mirror until 7 days pass (unless a vantage
    // sees it alive again, which re-qualifies it immediately). A transient blip
    // therefore only costs one confirmation, never a permanent skip.
    retestAfter: new Date(now + RETEST_COOLDOWN_MS).toISOString(),
    healthScore: 0,
    note: "源站不可达（CF 预检失败）" + (prev.failStreak ? "，连续 " + (prev.failStreak + 1) + " 次确认" : ""),
    regions: prev.regions || {},
    globalping: { probes: 0, ok: 0, throttled: 0, failed: 1, reliability: 0, regions: prev.regions || {}, precheck: p ? { reachable: p.reachable, status: p.status, ms: p.ms, error: p.error } : null },
  };
}

// One Globalping kind aggregate -> a per-kind baseline result. `raw` and
// `archive` are measured separately so a working archive route never hides a
// broken/throttled raw route (and vice versa).
function kindFromAgg(kind, agg) {
  const nat = agg && agg.national;
  if (!nat || !nat.probes) return null;
  const st = statusFrom(nat);
  const polluted = st.status === "failed" && dnsPollution(nat);
  let note = "";
  if (st.status === "degraded") note = "部分探针不可用（成功率 " + Math.round(nat.reliability * 100) + "%）";
  else if (st.status === "throttled") note = "镜像限流/拒绝（" + nat.throttled + "/" + nat.probes + " 探针）";
  else if (st.status === "failed") {
    note = polluted
      ? "DNS 污染/被阻断（多视点解析不一致，疑似 DNS 污染）"
      : "多视点探测失败（" + nat.failed + "/" + nat.probes + " 探针失败）";
  }
  return {
    kind,
    status: st.status,
    ok: st.ok,
    reachable: st.ok || st.status === "throttled",
    throttled: st.status === "throttled",
    latencyMs: Math.round(nat.latencyMs * 100) / 100,
    speedBps: Math.round(nat.speedBps * 100) / 100,
    error: st.status === "ok" ? "" : note,
    errorKind: polluted ? "dns" : (st.status === "throttled" ? "throttled" : (st.status === "failed" ? "http" : "")),
    source: "globalping",
    verification: "multi",
    probes: nat.probes,
    reliability: Math.round(nat.reliability * 100) / 100,
  };
}

// Apply completed Globalping measurements to a mirror's baseline. `agg` is the
// archive measurement; `rawAgg` is the separate raw measurement (optional).
// Previous multi-vantage kinds are preserved when a kind was not re-measured
// this round; the overall verdict is derived from ALL kinds (like the monitor
// overlay does), so raw and archive can disagree -> degraded + partial.
function applyMeasured(m, p, agg, rawAgg) {
  const prev = m.baseline || {};
  const kinds = {};
  if (prev.kindResults && typeof prev.kindResults === "object") {
    for (const k of Object.keys(prev.kindResults)) {
      const kr = prev.kindResults[k];
      if (kr && kr.verification === "multi") kinds[k] = kr;
    }
  }
  const archiveKind = agg ? kindFromAgg("archive", agg) : null;
  if (archiveKind) kinds.archive = archiveKind;
  const rawKind = rawAgg ? kindFromAgg("raw", rawAgg) : null;
  if (rawKind) kinds.raw = rawKind;
  if (!Object.keys(kinds).length) return;

  const regions = {};
  if (agg) for (const k of Object.keys(agg.regions)) regions[k] = roundRegion(agg.regions[k]);
  else if (prev.regions && typeof prev.regions === "object") Object.assign(regions, prev.regions);

  const base = overallFromKinds(kinds, { checkedAt: Date.now(), source: "globalping" }, prev);
  base.source = "globalping";
  base.verifiedKinds = Object.keys(kinds).filter((k) => kinds[k].verification === "multi");
  if (agg) {
    base.probes = agg.national.probes;
    base.regions = regions;
    base.regionsKind = "archive";
    base.globalping = {
      probes: agg.national.probes,
      ok: agg.national.ok,
      throttled: agg.national.throttled,
      failed: agg.national.failed,
      reliability: Math.round(agg.national.reliability * 100) / 100,
      regions,
      precheck: p ? { reachable: p.reachable, status: p.status, ms: p.ms } : null,
    };
  } else if (prev.globalping) {
    base.probes = prev.probes;
    base.regions = regions;
    base.regionsKind = "archive";
    base.globalping = prev.globalping;
  }
  base.latencyStatus = 200;
  base.speedStatus = base.speedOk ? 200 : 0;
  base.precheckFails = 0;
  // Death lifecycle. A Globalping failed verdict re-confirms death: extend the
  // fail streak and cool down again. Any responding status is a recovery.
  if (base.status === "failed") {
    base.failStreak = (prev.failStreak || 0) + 1;
    base.retestAfter = new Date(Date.now() + RETEST_COOLDOWN_MS).toISOString();
  } else {
    base.failStreak = 0;
    delete base.retestAfter;
  }
  base.healthScore = healthScore(base);
  m.baseline = base;
}

// ---- queue / curl-gate -----------------------------------------------------
//
// The anonymous Globalping quota is limited (~250 probe-locations/hour), so it
// should only be spent on mirrors that are likely alive. The free edge curl
// (/ _precheck) answers "通不通" for every mirror at zero quota cost; a mirror
// that does not answer at all (timeout / network error) is moved to the end of
// the round's queue and NOT measured — it gets a strike instead, and only after
// PRECHECK_FAILS_THRESHOLD consecutive misses is it marked failed (a single
// transient edge blip must never falsely kill a mirror).

// Classify a /_precheck result for one mirror.
function classifyPrecheck(p) {
  if (!p) return "none";                        // no precheck data: measure anyway
  if (p.reachable && p.ok) return "alive";      // 2xx: definitely worth quota
  if (p.reachable) {
    // HTTP 5xx (incl. a Cloudflare error page such as 1027 = origin
    // unreachable / 回源失败) means the ORIGIN is down even though the edge
    // answered. A broken origin is not worth Globalping quota, so treat it as
    // dead, not warn. Only <5xx (4xx = path/rate-limit, host alive) is "warn".
    if (p.status && p.status >= 500) return "dead";
    return "warn";                               // 4xx/5xx? (5xx handled above)
  }
  if (p.error === "timeout") return "timeout";  // no answer, ambiguous
  return "dead";                                // DNS/refused: strong down signal
}

// Combine the Cloudflare-edge curl (/_precheck) and, when enabled, the
// GitHub-Actions-runner curl into one decision for a mirror.
//   ghView: null        -> --gh-precheck not enabled (CF vantage only)
//           "down"      -> GitHub control unreachable: NO down judgments this round
//           Map(id->gh) -> runner vantage results for the CF-ambiguous mirrors
// Returns { q: measure?, w: strike-weight }.
//   q=true  -> measure with Globalping (any vantage confirmed reachable).
//   w>=2    -> double-dead (CF and runner both down) but STILL measured: it gets
//              one Globalping verification so a mainland-only mirror that blocks
//              both overseas vantages is not falsely killed.
//   w===1   -> single-vantage miss (CF only, no runner data): deferred + strike.
//   w===0   -> control down: leave the mirror as-is (no judgment).
function finalClass(p, ghView, id) {
  const cf = classifyPrecheck(p);
  if (cf === "alive" || cf === "warn" || cf === "none") return { q: true, w: 0 };
  if (ghView === null) return { q: false, w: 1 };
  if (ghView === "down") return { q: false, w: 0 };
  const gh = ghView.get(id);
  if (gh && gh.reachable) return { q: true, w: 0 };  // runner vantage says alive
  if (gh) return { q: false, w: 2 };                 // both vantages down
  return { q: false, w: 1 };                         // no runner data: CF-only
}

// Whether a mirror should get a Globalping measurement this round.
// Qualified: any vantage answered (2xx / 4xx / 5xx / no data), OR the mirror is
// double-dead (both overseas vantages miss) AND has NOT been confirmed dead by
// the third vantage (a single mainland probe) — an unverified double-dead gets
// measured normally, only a confirmed-dead one is skipped. Recently-healthy
// mirrors also get benefit of the doubt (a CN-reachable mirror may block
// overseas vantages, so a curl negative is never trusted over a good baseline).
function isQualified(m, p, ghView) {
  const fc = finalClass(p, ghView, m.id);
  if (fc.q) return true;  // any vantage answered: measure (recovery or new mirror)
  const b = m.baseline || null;
  // A confirmed-dead mirror cools down before being re-measured (saves Globalping
  // quota on a likely-dead mirror). It re-qualifies when the cooldown expires so
  // it is re-confirmed / can be caught recovering; until then it is skipped, but
  // a vantage seeing it alive (fc.q above) overrides the cooldown immediately.
  if (b && b.status === "failed") {
    const rt = b.retestAfter ? Date.parse(b.retestAfter) : 0;
    return rt <= Date.now();
  }
  if (fc.w >= 2) return !GP_DEAD.has(m.id);
  return b ? (b.status === "ok" || b.status === "degraded") : false;
}

// Count a miss (weight: 1 = single vantage, 2 = double-dead) for a deferred
// mirror. Returns true if this miss crosses the threshold and the mirror is
// newly marked failed.
function strikeMirror(m, p, cls, weight) {
  const b = m.baseline || (m.baseline = {});
  const next = (b.precheckFails || 0) + (weight || 1);
  b.precheckFails = next;
  // Network errors are a strong signal (threshold 2); timeouts are ambiguous
  // (threshold 3) so a slow-but-alive mirror gets more chances.
  const threshold = cls === "dead" ? 2 : 3;
  if (next >= threshold && b.status !== "failed") {
    applyPrecheckFailed(m, p);
    return true;
  }
  return false;
}

// Second vantage: curl from the GitHub-Actions runner (free, no Globalping
// quota). GitHub itself is the control — if the runner cannot reach GitHub,
// this round's vantage is unreliable and NO mirror is judged down (a healthy
// mirror would fail too, so blaming it would be a false kill). Only mirrors the
// CF edge already calls timeout/dead are re-checked, to keep this cheap.
async function ghPrecheck(mirrors, preById) {
  let ghUp = false;
  try {
    const r = await fetch("https://github.com", { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(GH_CONTROL_TIMEOUT_MS) });
    ghUp = r.ok || (r.status >= 300 && r.status < 400);
  } catch { /* control unreachable */ }
  if (!ghUp) {
    console.log("gh-precheck: GitHub control UNREACHABLE — NOT judging any mirror down this round");
    return "down";
  }
  const gh = new Map();
  let double = 0;
  for (const m of mirrors) {
    const p = preById.get(m.id);
    const cf = classifyPrecheck(p);
    if (cf !== "timeout" && cf !== "dead") continue;  // only re-check ambiguous
    const url = probeUrl(m, infoFor(ARCHIVE_PROBE, ARCHIVE_KIND));
    if (!url) continue;
    const t0 = Date.now();
    try {
      const r = await fetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(GH_MIRROR_TIMEOUT_MS) });
      await r.text().catch(() => {});  // drain so the socket is released
      // 5xx (incl. a Cloudflare error page like 1027 = origin down) is NOT a
      // reachable mirror: the origin is broken even though some edge answered.
      gh.set(m.id, { reachable: r.status < 500, ok: r.ok, status: r.status, ms: Date.now() - t0 });
    } catch (e) {
      gh.set(m.id, { reachable: false, error: e.name === "TimeoutError" ? "timeout" : e.message });
      double++;
    }
  }
  console.log("gh-precheck: GitHub up; re-checked " + gh.size + " CF-ambiguous mirrors | double-dead: " + double);
  return gh;
}

// Third vantage (final adjudication): a mirror that BOTH overseas vantages
// missed, while GitHub is up, is curled by ONE random mainland Globalping probe
// (1 location = ~1 quota unit). A mainland probe reaching it means the mirror
// is alive for CN users (measured normally); no response means three
// independent vantages + a healthy GitHub all disagree -> confirmed dead (no
// full ~20-probe measurement wasted on it). On quota exhaustion we stop and
// leave the rest unverified, so they fall back to a normal measurement.
async function gpCnVerify(doubleDead, preById) {
  let measured = 0, confirmed = 0;
  for (const m of doubleDead) {
    const url = probeUrl(m, infoFor(ARCHIVE_PROBE, ARCHIVE_KIND));
    if (!url) continue;
    const u = new URL(url);
    const city = GP_CN_CITIES[Math.floor(Math.random() * GP_CN_CITIES.length)];
    try {
      const post = await postMeasurement({
        type: "http",
        target: u.host,
        locations: [{ city: city, limit: 1 }],
        measurementOptions: { request: { method: "GET", path: u.pathname } },
      });
      const d = await pollMeasurement(post.id);
      const res = d.results && d.results[0] && d.results[0].result;
      const code = res && res.statusCode;
      // A probe response <500 means the origin served something (2xx/4xx):
      // alive. 5xx (or no response) means the origin is down -> confirmed dead.
      if (code && code > 0 && code < 500) {
        console.log("  gp-cn verify " + m.id + " @" + city + " status=" + code + " -> alive (mainland-only), measuring normally");
      } else {
        console.log("  gp-cn verify " + m.id + " @" + city + (code ? " status=" + code + " (origin down)" : " no response") + " -> confirmed dead (3 vantages + GitHub up)");
        GP_DEAD.add(m.id);
        applyPrecheckFailed(m, null);
        confirmed++;
      }
      measured++;
    } catch (e) {
      if (/GLOBALPING_QUOTA/.test(e.message || "")) {
        console.log("  gp-cn verify " + m.id + ": quota hit — stopping adjudication (rest fall back to normal measurement)");
        break;
      }
      console.log("  gp-cn verify " + m.id + ": " + e.message + " — leaving unverified");
    }
  }
  if (measured) console.log("gp-cn verify: " + measured + " double-dead adjudicated, " + confirmed + " confirmed dead");
  return confirmed;
}

// Order the round's queue: mirrors that will be measured (isQualified) first,
// deferred ones last; within a tier, oldest baseline first so every mirror gets
// a turn over successive rounds (fair rotation).
function queueOrder(mirrors, preById, ghView) {
  const rank = { alive: 0, warn: 1, none: 2, timeout: 3, dead: 4 };
  return mirrors.slice().sort((a, b) => {
    const qa = isQualified(a, preById.get(a.id), ghView);
    const qb = isQualified(b, preById.get(b.id), ghView);
    if (qa !== qb) return qa ? -1 : 1;
    const ca = classifyPrecheck(preById.get(a.id));
    const cb = classifyPrecheck(preById.get(b.id));
    if (rank[ca] !== rank[cb]) return rank[ca] - rank[cb];
    const ta = a.baseline && a.baseline.checkedAt ? Date.parse(a.baseline.checkedAt) : 0;
    const tb = b.baseline && b.baseline.checkedAt ? Date.parse(b.baseline.checkedAt) : 0;
    if (ta !== tb) return (ta || 1e15) - (tb || 1e15);
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

// ---- main ------------------------------------------------------------------

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const intl = process.argv.includes("--intl");
  // Rebuild edge/src/mirrors.generated.js from the current mirrors.json
  // (e.g. after apply-monitor-baseline.mjs) without spending Globalping quota.
  if (process.argv.includes("--rewrite-only")) {
    const data = JSON.parse(fs.readFileSync(MIRRORS_PATH, "utf8"));
    const mirrors = data.mirrors.filter((m) => !m.offlineSince);
    const n = persist(data, mirrors);
    console.log("rewrote mirrors.json + mirrors.generated.js (" + n + " ranked)");
    return;
  }
  const get = (name, dflt) => {
    const i = process.argv.indexOf(name);
    if (i < 0) return dflt;
    const v = parseInt(process.argv[i + 1], 10);
    return isFinite(v) ? v : dflt;
  };
  const limit = get("--limit", 0);
  const offset = get("--offset", 0);
  // --only id1,id2 limits the measured queue to named mirrors (useful for a
  // targeted re-measure). Non-selected mirrors are untouched and still ranked.
  const onlyIdx = process.argv.indexOf("--only");
  const onlyIds = onlyIdx >= 0 && process.argv[onlyIdx + 1]
    ? new Set(process.argv[onlyIdx + 1].split(",").map((s) => s.trim()).filter(Boolean))
    : null;
  const locations = buildLocations(intl);

  // ---- Stage 0: free rate-limit self-check (GET /v1/limits) ----
  let limits = null;
  if (CHECK_LIMITS) {
    limits = await checkLimits();
    if (WAIT_QUOTA && limits && limits.remaining <= 0) await waitForQuota(limits);
  }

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
  const locsDesc = locations.map((l) => l.city || l.country).join(",");
  console.log("precheck:", precheck.length, "mirrors | reachable:", precheck.filter((p) => p.reachable).length,
    "| 2xx:", precheck.filter((p) => p.ok).length);

  // Second vantage (GitHub-Actions runner curl), when enabled. GitHub is the
  // control: if it is unreachable the whole vantage is unreliable and NO mirror
  // is judged down this round (a healthy mirror would fail too).
  const ghView = GH_PRE ? await ghPrecheck(mirrors, preById) : null;

  // Third vantage: mirrors both overseas vantages missed (and GitHub is up) are
  // adjudicated by ONE random mainland probe. This distinguishes "really dead"
  // from "mainland-only and healthy" at ~1 quota unit per mirror, instead of
  // spending a full ~20-probe measurement on a likely-dead mirror.
  let gpConfirmedDead = 0;
  if (ghView && ghView !== "down") {
    const doubleDead = mirrors.filter((m) => finalClass(preById.get(m.id), ghView, m.id).w >= 2);
    if (doubleDead.length) gpConfirmedDead = await gpCnVerify(doubleDead, preById);
  }

  // ---- Stage 2: queue + Globalping fine measurement ("快不快") ----
  // Strike non-qualified mirrors (timeout / network error) from the free curl
  // so the limited Globalping quota is only spent on likely-alive mirrors.
  // Deferred mirrors are re-checked by the free curl on a later round (they
  // stay at the end of the age queue), and only a mirror with enough
  // consecutive misses is marked failed — a transient blip never kills it.
  let failed = 0, updated = 0, kept = 0;
  for (const m of mirrors) {
    if (GP_DEAD.has(m.id)) continue;  // already confirmed dead by the 3rd vantage
    const p = preById.get(m.id);
    const fc = finalClass(p, ghView, m.id);
    if (isQualified(m, p, ghView)) {
      // Qualified (or recently-healthy / unverified double-dead given the
      // doubt): measure.
      if (m.baseline) m.baseline.precheckFails = 0;
    } else if (fc.w > 0) {
      // Deferred: strike toward failed; re-checked by the free curl next round.
      if (strikeMirror(m, p, classifyPrecheck(p), fc.w)) failed++;
    }
    // fc.w === 0 (control down): leave the mirror exactly as-is.
  }
  if (!dryRun && failed) persist(data, mirrors);

  // Order the queue and measure the mirrors that passed the gate (any vantage
  // answered / recently-healthy / unverified double-dead), oldest baseline first
  // so every mirror takes a turn over successive rounds.
  const ordered = queueOrder(mirrors, preById, ghView);
  const qualified = ordered.filter((m) => isQualified(m, preById.get(m.id), ghView) && (!onlyIds || onlyIds.has(m.id)));
  const toMeasure = limit > 0 ? qualified.slice(offset, offset + limit) : qualified.slice(offset);
  console.log("queue:", ordered.length, "| qualified:", qualified.length, "| deferred:", ordered.length - qualified.length,
    "| to measure:", toMeasure.length, "| locations:", locsDesc);
  if (gpConfirmedDead) console.log("NOTE: " + gpConfirmedDead + " mirror(s) confirmed dead by the mainland probe (3 vantages + GitHub up).");

  const results = {};
  let done = 0;
  let quotaExhausted = false;

  async function measureUrl(url, locs, kind) {
    const u = new URL(url);
    const post = await postMeasurement({
      type: "http",
      target: u.host,
      locations: locs,
      measurementOptions: { request: { method: "GET", path: u.pathname } },
    });
    const d = await pollMeasurement(post.id);
    return aggregateRegions(d.results, kind);
  }

  const runOne = async (m) => {
    const url = probeUrl(m, infoFor(ARCHIVE_PROBE, ARCHIVE_KIND));
    if (!url) { results[m.id] = { skip: true }; done++; return; }
    try {
      const agg = await measureUrl(url, locations, ARCHIVE_KIND);
      // Raw kind is measured separately (3 mainland cities) so a raw route
      // that is blocked/403/5xx in China cannot hide behind a working archive.
      let rawAgg = null, rawErr = "";
      const rawUrl = probeUrl(m, infoFor(RAW_PROBE, RAW_KIND));
      if (rawUrl) {
        try { rawAgg = await measureUrl(rawUrl, RAW_LOCATIONS, RAW_KIND); }
        catch (e) {
          rawErr = e.message;
          if (/GLOBALPING_QUOTA/.test(e.message || "")) quotaExhausted = true;
        }
      }
      results[m.id] = { agg, rawAgg, rawErr };
      const st = statusFrom(agg.national);
      const regs = Object.keys(agg.regions).map((k) => k + ":" + agg.regions[k].probes).join(" ");
      let rawDesc = rawUrl ? "skip" : "n/a";
      if (rawAgg) {
        const rst = statusFrom(rawAgg.national);
        const rk = kindFromAgg("raw", rawAgg);
        rawDesc = "probes=" + rawAgg.national.probes + " ok=" + rawAgg.national.ok + " -> " + rst.status + (rk && rk.errorKind ? "(" + rk.errorKind + ")" : "");
      } else if (rawErr) rawDesc = "ERR " + rawErr.slice(0, 80);
      console.log("  [" + done + "/" + toMeasure.length + "] " + m.id +
        " archive probes=" + agg.national.probes + " ok=" + agg.national.ok + " lat=" + Math.round(agg.national.latencyMs) + "ms -> " + st.status +
        " | raw " + rawDesc + " | " + regs);
      applyMeasured(m, preById.get(m.id), agg, rawAgg);
      updated++;
      // Incremental persist: a run killed mid-way keeps everything so far.
      if (!dryRun) persist(data, mirrors);
      if (quotaExhausted) console.log("  [" + done + "/" + toMeasure.length + "] QUOTA EXHAUSTED during raw measurement — stopping batch");
    } catch (e) {
      if (/GLOBALPING_QUOTA/.test(e.message || "")) { quotaExhausted = true; results[m.id] = { err: e.message, quota: true }; }
      else results[m.id] = { err: e.message };
      if (results[m.id].quota) console.log("  [" + done + "/" + toMeasure.length + "] " + m.id + " QUOTA EXHAUSTED — stopping batch");
      else console.log("  [" + done + "/" + toMeasure.length + "] " + m.id + " ERR " + e.message);
    }
    done++;
  };

  let queue = toMeasure.slice();
  let running = 0;
  const pump = async () => {
    while (queue.length) {
      if (quotaExhausted) {
        // Mirrors still queued were never measured. Count them as done so the
        // "while (done < toMeasure.length)" wait below cannot spin forever:
        // without this, a quota abort mid-queue leaves done short of the target
        // and the run hangs on sleep(400) indefinitely.
        done += queue.length;
        queue.length = 0;
        break;
      }
      if (running >= CONCURRENCY) { await sleep(400); continue; }
      const m = queue.shift();
      running++;
      runOne(m).catch((e) => { console.log("  ERR " + m.id + ": " + e.message); done++; }).finally(() => { running--; });
      if (running === 0 && queue.length) await sleep(POST_GAP_MS);
    }
  };
  await pump();
  while (done < toMeasure.length) await sleep(400);

  // ---- Stage 3: summary. Baselines were applied incrementally in runOne and
  // for struck-failed mirrors; here we only count the mirrors we left as-is.
  for (const m of mirrors) {
    const r = results[m.id];
    if (m.baseline && m.baseline.status === "failed") continue; // struck to failed
    if (r && r.agg && r.agg.national && r.agg.national.probes) continue; // already updated
    kept++;
  }
  console.log("baselines: failed(struck)=" + failed, "| updated(globalping)=" + updated, "| kept=" + kept);
  if (quotaExhausted) console.log("NOTE: Globalping hourly quota exhausted mid-batch; run again later (or set GLOBALPING_TOKEN) to cover the rest.");

  if (dryRun) { console.log("(dry-run; not writing)"); return; }

  const n = persist(data, mirrors);
  console.log("wrote mirrors.json + mirrors.generated.js (" + n + " ranked)");
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
