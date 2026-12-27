/*
 * MirrorGate go.<domain> redirect Worker.
 *
 * GET /owner/repo/...                 -> 302 to the best ranked mirror (or GitHub)
 * GET /?url=<encoded GitHub URL>&via= -> 302, for non-github.com GitHub hosts
 * GET /_health                        -> JSON health and embedded data version
 * GET /robots.txt                     -> disallow crawling of the redirector
 *
 * The Worker never proxies response bodies and never accepts non-GitHub
 * targets. Ranking is baked in at build time by cmd/sitegen.
 */

import { MIRRORS as ALL_MIRRORS, MIRROR_DATA } from "./mirrors.generated.js";
import { CATALOG_PUBLIC_KEY, CATALOG_KEY_ID } from "./catalog.pub.js";
import { fetchSignedCatalogResult } from "./catalog.js";
import { parseGoRequest, parseGitHubURL, parseBlobAsRaw, resolveTarget, countUsableMirrors, mirrorURL, DIRECT_URL } from "./routing.js";
import { regionForCf } from "./regions.js";

// Offline mirrors never participate in routing, precheck or ranking.
const MIRRORS = ALL_MIRRORS.filter((m) => !m.offlineSince);

// Signed remote catalog cache (per isolate). When CATALOG_URL is configured the
// Worker prefers a verified remote payload so mirror-list updates do not need a
// redeploy; any fetch/verify failure falls back to the embedded catalog.
const CATALOG_TTL_MS = 5 * 60 * 1000;
let catalogCache = { url: "", at: 0, mirrors: null, data: null };
let catalogDiag = "";

export function resetCatalogCache() {
  catalogCache = { url: "", at: 0, mirrors: null, data: null };
  catalogDiag = "";
}

export async function getActiveMirrors(env) {
  env = env || {};
  const url = typeof env.CATALOG_URL === "string" ? env.CATALOG_URL.trim() : "";
  const pinned = env.CATALOG_PUBLIC_KEY && typeof env.CATALOG_PUBLIC_KEY === "object" ? env.CATALOG_PUBLIC_KEY : CATALOG_PUBLIC_KEY;
  if (!url || !pinned) return { mirrors: MIRRORS, data: MIRROR_DATA, source: "embedded" };
  const now = Date.now();
  if (catalogCache.url === url && catalogCache.mirrors && now - catalogCache.at < CATALOG_TTL_MS) {
    return { mirrors: catalogCache.mirrors, data: catalogCache.data, source: "remote" };
  }
  // Allow a longer first-fetch budget on the edge (a cold same-zone subrequest
  // can take a couple of seconds); the result is cached for CATALOG_TTL_MS.
  const result = await fetchSignedCatalogResult(url, pinned, env.FETCH_IMPL, 8000);
  const payload = result.payload;
  if (payload && Array.isArray(payload.mirrors) && payload.mirrors.length) {
    catalogDiag = "";
    const mirrors = payload.mirrors.filter((m) => m && !m.offlineSince);
    const data = {
      generatedAt: payload.generatedAt || "",
      catalogVersion: payload.catalogVersion || 0,
      catalogUpdatedAt: payload.catalogUpdatedAt || "",
      catalogKeyId: CATALOG_KEY_ID,
    };
    catalogCache = { url: url, at: now, mirrors: mirrors, data: data };
    return { mirrors: mirrors, data: data, source: "remote" };
  }
  // Keep the last verified catalog if we have one; otherwise embedded.
  catalogDiag = result.error || "empty-payload";
  if (catalogCache.url === url && catalogCache.mirrors) {
    return { mirrors: catalogCache.mirrors, data: catalogCache.data, source: "remote" };
  }
  return { mirrors: MIRRORS, data: MIRROR_DATA, source: "embedded" };
}

const DEFAULT_HOME_URL = "https://github.com/cyqmq/mirrorgate";
const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
const EXPOSE_HEADERS = "X-MirrorGate-Mirror, X-MirrorGate-Mode, X-MirrorGate-Kind, X-MirrorGate-Reason, X-MirrorGate-Rewritten";
// Canonical archive used by the /_precheck reachability gate and by the
// Globalping baseline probe (it returns 200 directly, unlike the raw/ path
// which 302s to raw.githubusercontent.com).
const ARCHIVE_PROBE = "https://github.com/git/git/archive/refs/tags/v2.43.0.zip";
// Successful 302s are deterministic for a given (path, via), so let BROWSERS
// cache them: repeat clicks of the same go.<domain> link within 5 minutes are
// served from the browser HTTP cache and never re-invoke the Worker. This is
// the single biggest quota saver available in code. Note: Cloudflare does NOT
// CDN-cache top-level Worker responses (verified: a Cache Everything rule on
// the zone still yields no cf-cache-status for this route, unlike static
// assets), and the Cache API does not help because it still invokes the Worker
// to look up the entry. Staleness is bounded to 5 minutes; a mirror-list
// redeploy changes the bundle, and the console re-probes locally.
const REDIRECT_CACHE_CONTROL = "public, max-age=300";

function baseHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": EXPOSE_HEADERS,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

function jsonResponse(status, payload, extraHeaders, head) {
  const headers = Object.assign(baseHeaders(), { "Content-Type": "application/json; charset=utf-8" }, extraHeaders || {});
  const body = head ? null : JSON.stringify(payload) + "\n";
  return new Response(body, { status, headers });
}

function textResponse(status, text, contentType, extraHeaders, head) {
  const headers = Object.assign(baseHeaders(), { "Content-Type": contentType }, extraHeaders || {});
  return new Response(head ? null : text, { status, headers });
}

function safeHomeURL(env) {
  const candidate = env && typeof env.HOME_URL === "string" ? env.HOME_URL.trim() : "";
  if (!candidate) return DEFAULT_HOME_URL;
  try {
    const u = new URL(candidate);
    // Only a clean https URL is an acceptable 302 target; http:// or
    // credentialed URLs would violate the "Location is https" invariant.
    if (u.protocol === "https:" && !u.username && !u.password) return u.href;
  } catch (e) { /* fall through to the default */ }
  return DEFAULT_HOME_URL;
}

function isHttpsTarget(value) {
  if (typeof value !== "string" || !value || /[\r\n]/.test(value)) return false;
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || !u.host) return false;
    // Defense-in-depth: a redirect target must never carry credentials, and a
    // trailing-dot host is an IDN/alternate-root confusion risk.
    if (u.username || u.password) return false;
    if (u.hostname.endsWith(".")) return false;
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Turn a resolveTarget() decision into a 302 response. Anything that is not a
 * clean https URL falls back to the original GitHub URL.
 */
export function redirectResponse(info, decision, head) {
  let target = decision.target;
  let mirror = decision.mirror;
  let mode = decision.mode;
  let reason = decision.reason;

  if (!isHttpsTarget(target)) {
    target = info.full;
    mirror = "direct";
    mode = "direct";
    reason = "invalid-target";
  }
  if (!isHttpsTarget(target)) {
    // Should be unreachable because info.full is built from an allowlisted host.
    return jsonResponse(502, { ok: false, error: "invalid-target", message: "could not build a safe redirect target" }, {}, head);
  }

  const headers = Object.assign(baseHeaders(), {
    Location: target,
    "Cache-Control": REDIRECT_CACHE_CONTROL,
    "X-MirrorGate-Mirror": String(mirror || "direct"),
    "X-MirrorGate-Mode": String(mode || "direct"),
    "X-MirrorGate-Kind": String(info.kind || "other"),
    "X-MirrorGate-Reason": String(reason || ""),
  });
  return new Response(null, { status: 302, headers });
}

// Inline probe page served to browsers for auto (no via) requests. It measures
// each candidate mirror from the VISITOR'S OWN browser (the only endpoint that
// determines their real download latency), picks the fastest one, and redirects
// there. The chosen mirror is cached in localStorage for 15 minutes keyed by the
// target URL; the page itself is browser-cached for 5 minutes (see
// PROBE_CACHE_CONTROL), so a repeat visit to the same go.<domain> link neither
// re-invokes the Worker for the probe nor re-probes the mirrors.
const PROBE_PAGE_TEMPLATE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MirrorGate · 正在选择最佳线路</title><style>html,body{height:100%}body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#0b1220;color:#e6edf3;display:flex;align-items:center;justify-content:center;margin:0}.box{text-align:center;padding:24px;max-width:560px}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#3b82f6;margin-right:8px;animation:p 1s infinite ease-in-out}@keyframes p{50%{opacity:.25}}.muted{color:#8b949e;font-size:13px;line-height:1.6}</style></head><body><div class="box"><p><span class="dot"></span>正在测速最佳镜像…</p><p class="muted">测速在您的浏览器内完成（并发 4、每镜像最多 4.5 秒、最多 8 个候选），本站不托管文件。结果仅存本机 15 分钟；同链接的重复访问会直接使用上次测得的最佳线路。</p></div><script>(function(){
var DATA=__DATA__,KEY="mirrorgate:go:v1:"+DATA.url,TTL=15*60*1000;
function jump(id){for(var i=0;i<DATA.mirrors.length;i++){if(DATA.mirrors[i].id===id){location.replace(DATA.mirrors[i].url);return;}}location.replace(DATA.url);}
function cached(){try{var c=JSON.parse(localStorage.getItem(KEY)||"null");if(c&&c.id&&typeof c.t==="number"&&(Date.now()-c.t)<TTL)return c.id;}catch(e){}return "";}
var c=cached();if(c){jump(c);return;}
var list=DATA.mirrors.slice(0,8),out=[],i=0;
function timeFetch(url,mode,ms){var ctl=new AbortController(),timer=setTimeout(function(){ctl.abort();},ms),t0=performance.now();return fetch(url,{mode:mode,cache:"no-store",credentials:"omit",redirect:"follow",referrerPolicy:"no-referrer",signal:ctl.signal}).then(function(res){clearTimeout(timer);var el=performance.now()-t0;if(mode==="cors"){var s=res.status;if(s===429||s===403||s<200||s>=400)return{ok:false,ms:el};}return{ok:true,ms:el};},function(){clearTimeout(timer);return{ok:false,ms:performance.now()-t0};});}
function timeOne(m){return timeFetch(m.url,"cors",DATA.timeoutMs).then(function(r){if(r.ok)return{id:m.id,ok:true,ms:r.ms};return timeFetch(m.url,"no-cors",DATA.timeoutMs).then(function(o){return{id:m.id,ok:o.ok,ms:o.ms};});});}
function run(){if(i>=list.length)return Promise.resolve();var idx=i++;return timeOne(list[idx]).then(function(r){out.push(r);return run();});}
Promise.all([run(),run(),run(),run()]).then(function(){out.sort(function(a,b){var am=a.ok?a.ms:1e12,bm=b.ok?b.ms:1e12;return am-bm;});var best=null;for(var j=0;j<out.length;j++){if(out[j].ok){best=out[j];break;}}if(best){try{localStorage.setItem(KEY,JSON.stringify({id:best.id,t:Date.now()}));}catch(e){}jump(best.id);}else{location.replace(DATA.url);}});
})();</script></body></html>`;

// Browser user agents always carry a "Mozilla/" token; curl/wget/scripts do not.
const BROWSER_UA_RE = /(^|\s)Mozilla\//;
// The probe page is browser-cached for 5 minutes (same as the 302) so a repeat
// visit to the same go.<domain> link is served without invoking the Worker.
const PROBE_CACHE_CONTROL = "public, max-age=300";

function isBrowserRequest(request) {
  const ua = String((request.headers && request.headers.get("User-Agent")) || "");
  return BROWSER_UA_RE.test(ua) || /AppleWebKit\//.test(ua) || /Gecko\//.test(ua);
}

function toBoundedInt(raw, dflt, min, max) {
  const v = parseInt(raw, 10);
  if (!isFinite(v)) return dflt;
  return Math.max(min, Math.min(max, v));
}

/**
 * Build the inline probe page for an auto request. The Worker pre-computes the
 * full mirror URL for every usable candidate (mirrorURL() needs the parsed info
 * object), so the page only has to fetch and time them - it does not re-parse
 * the GitHub URL. Returns null when no mirror can serve this kind of target.
 * opts.n (1..8) and opts.timeoutMs (1000..8000) bound how many mirrors are
 * probed and how long each may take; the console can tune these per link.
 */
function buildProbePage(info, head, opts, mirrors) {
  opts = opts || {};
  const n = toBoundedInt(opts.n, 8, 1, 8);
  const timeoutMs = toBoundedInt(opts.timeoutMs, 4500, 1000, 8000);
  const pool = Array.isArray(mirrors) ? mirrors : MIRRORS;
  const list = [];
  for (const m of pool) {
    if (m.offlineSince) continue;
    const st = m.status;
    if (st && st !== "ok" && st !== "degraded" && st !== "unknown" && st !== "unprobed") continue;
    const url = mirrorURL(m, info);
    if (!url) continue;
    list.push({ id: m.id, url: url });
    if (list.length >= n) break;
  }
  if (!list.length) return null;
  // Escape <, > and & so a malicious mirror/URL string can never break out of
  // the inline <script> (JSON.stringify keeps \u003c valid for JSON.parse).
  const payload = JSON.stringify({ url: info.full, mirrors: list, timeoutMs: timeoutMs })
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  const html = PROBE_PAGE_TEMPLATE.replace("__DATA__", payload);
  const headers = Object.assign(baseHeaders(), {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": PROBE_CACHE_CONTROL,
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src https:",
    "X-MirrorGate-Mode": "probe",
    "X-MirrorGate-Kind": String(info.kind || "other"),
  });
  return new Response(head ? null : html, { status: 200, headers });
}

/**
 * Free reachability pre-check ("通不通"): HEAD/GET each usable mirror's URL for
 * the given target (default: the archive probe) from the Worker's edge
 * (Cloudflare network), returning the HTTP status and time-to-headers. This is
 * the cheap gate used before spending Globalping quota on the fine
 * multi-region measurement ("快不快"), and the "curl preprocessing" the console
 * calls during one-click speed test so a mirror that 1027/429s is marked
 * throttled instead of "盲测可达". It runs the fetches concurrently (a Worker
 * request has a wall-clock budget) and cancels each body as soon as the headers
 * arrive. Returns null when targetRaw is present but not a public GitHub URL.
 */
async function runPrecheck(targetRaw, timeoutMs, ids, mirrors) {
  let info;
  if (targetRaw) {
    const parsed = parseGitHubURL(targetRaw);
    if (!parsed.ok) return null;
    info = parsed.info;
  } else {
    info = {
      original: ARCHIVE_PROBE,
      pathname: "/git/git/archive/refs/tags/v2.43.0.zip",
      kind: "archive",
      query: "",
      fragment: "",
      directOnly: false,
    };
  }
  const perHostTimeout = typeof timeoutMs === "number" ? Math.max(1000, Math.min(8000, timeoutMs)) : 6000;
  const idSet = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  const pool = Array.isArray(mirrors) ? mirrors : MIRRORS;
  const targets = [];
  for (const m of pool) {
    if (m.offlineSince) continue;
    if (idSet && !idSet.has(m.id)) continue;
    const url = mirrorURL(m, info);
    if (url) targets.push({ id: m.id, host: m.host, url });
  }
  const results = await Promise.allSettled(targets.map(async (t) => {
    const t0 = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), perHostTimeout);
    try {
      // redirect:"manual" — a mirror that 3xxes (e.g. to GitHub or a CDN) is
      // reachable, and NOT following the hop avoids burning an extra subrequest
      // per mirror against the Worker's per-invocation subrequest budget.
      const res = await fetch(t.url, { method: "GET", redirect: "manual", signal: ctl.signal, headers: { "Accept": "*/*", "Accept-Encoding": "identity" } });
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const status = res.status;
      const ok = status >= 200 && status < 400;
      // A 2xx can still be a Cloudflare block/interstitial page (e.g. error
      // 1027 "Attention Required" or a 429 challenge served with 200). Sniff
      // the leading bytes so a "伪 200" mirror is marked not-ok here instead
      // of being reported as "盲测可达" by the console. 3xx = reachable hop,
      // no body to sniff.
      const blocked = status >= 200 && status < 300 ? await sniffBlockPage(res) : false;
      if (!blocked) { try { await (res.body && res.body.cancel()); } catch (e) { /* ignore */ } }
      return { id: t.id, host: t.host, reachable: true, status, ok: ok && !blocked, ms, ...(blocked ? { error: "blocked" } : {}) };
    } catch (e) {
      clearTimeout(timer);
      return { id: t.id, host: t.host, reachable: false, status: 0, ok: false, ms: Date.now() - t0, error: e && e.name === "AbortError" ? "timeout" : "unreachable" };
    }
  }));
  return results.map((r) => r.status === "fulfilled" ? r.value : { id: "?", host: "", reachable: false, status: 0, ok: false, ms: 0, error: "worker-error" });
}

// Live reachability gate for the ACTUAL redirect target ("curl 预处理").
// The ranking (mirrors.generated.js) is baked in at build time and can go
// stale: a mirror that passed the fixed-sample probe can still be throttled
// (429) or blocked (Cloudflare 1027/403) on a real asset. Before 302ing to a
// mirror, GET-Range the actual target URL from the Worker's edge; if it is not
// 2xx/3xx, fall back to the next usable mirror, then to GitHub direct.
const TARGET_PRECHECK_TIMEOUT_MS = 2500;
const TARGET_PRECHECK_MAX_ATTEMPTS = 2;

// How many leading bytes of a 2xx response we read to sniff for a Cloudflare /
// proxy block page before accepting the mirror as usable.
const BLOCK_PAGE_SNIFF_BYTES = 2048;

/**
 * True when the first bytes of a textual response carry the tell-tale markers
 * of a Cloudflare (or similar) error / interstitial / challenge page. These
 * are sometimes served with an HTTP 200 (e.g. error 1027 "Attention Required",
 * a 429 challenge, or a Turnstile interstitial), so a status-only check would
 * wrongly recommend such a mirror — the exact "伪 200" failure mode.
 * Only textual (HTML/plain) bodies are inspected; a binary download (zip,
 * tarball, ...) is never a block page and skips the check entirely.
 */
export function isBlockPage(text) {
  if (!text) return false;
  return /cf-error-code|Attention Required|Cloudflare Ray ID|cf-error-details|error code 10\d\d|data-translate=["']error_code|challenge-platform|cf-chl-/i.test(text);
}

/**
 * A degraded keep-alive / health endpoint replies a 2-4 byte token ("ok",
 * "pong") to EVERY path, including real GitHub URLs. Detect this "伪 200" so
 * such a mirror is not recommended. Only very short, alphanumeric textual
 * replies match; real text files (README, the probe sample) are longer or
 * contain whitespace/punctuation, and binary downloads are never text/plain.
 */
export function isKeepaliveReply(contentType, text) {
  if (!text || !contentType || !contentType.includes("text/plain")) return false;
  const t = String(text).trim();
  if (t.length === 0 || t.length > 16) return false;
  return /^[a-z0-9_-]+$/i.test(t);
}

// Read up to maxBytes of a response body (then cancel the reader) so a block
// page can be sniffed without downloading a potentially large asset.
async function readTextPrefix(res, maxBytes) {
  if (!res || !res.body || typeof res.body.getReader !== "function") return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.length;
      if (total >= maxBytes) break;
    }
  } catch (e) { /* ignore read errors: treat as empty */ }
  try { await reader.cancel(); } catch (e) { /* ignore */ }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

// Sniff a response for a block page. Returns true only when it is a textual
// body matching isBlockPage(); never throws and never penalises on ambiguity
// (the Worker's edge is a different vantage from the visitor's).
async function sniffBlockPage(res) {
  try {
    const ct = String((res.headers && res.headers.get && res.headers.get("content-type")) || "").toLowerCase();
    if (!ct.includes("text/html") && !ct.includes("text/plain")) {
      try { await (res.body && res.body.cancel()); } catch (e) { /* ignore */ }
      return false;
    }
    const text = await readTextPrefix(res, BLOCK_PAGE_SNIFF_BYTES);
    return isBlockPage(text) || isKeepaliveReply(ct, text);
  } catch (e) {
    try { await (res.body && res.body.cancel()); } catch (e2) { /* ignore */ }
    return false;
  }
}

async function targetReachable(url, fetchImpl) {
  const f = fetchImpl || fetch;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TARGET_PRECHECK_TIMEOUT_MS);
  try {
    const res = await f(url, {
      method: "GET",
      headers: { Range: "bytes=0-" + (BLOCK_PAGE_SNIFF_BYTES - 1), "Accept": "*/*", "Accept-Encoding": "identity", "User-Agent": "Mozilla/5.0 (compatible; MirrorGate/1.0)" },
      redirect: "follow",
      signal: ctl.signal,
    });
    const status = res.status;
    // A definite block/throttle/error from the mirror (403, 404, 429, 5xx —
    // e.g. Cloudflare 1027's 403) is a real signal the mirror is unusable.
    if (status >= 200 && status < 400) {
      // A 2xx can still be a Cloudflare block/interstitial page (1027/429
      // served with 200): sniff the leading bytes so a "伪 200" mirror is not
      // recommended. Never penalise on read failure (edge vantage ambiguity).
      if (await sniffBlockPage(res)) return false;
      try { await (res.body && res.body.cancel()); } catch (e) { /* ignore */ }
      return true;
    }
    try { await (res.body && res.body.cancel()); } catch (e) { /* ignore */ }
    return false;
  } catch (e) {
    // Network error / timeout / abort: the Worker's edge is a DIFFERENT vantage
    // from the visitor, so an unreachable-from-the-Worker mirror may still be
    // fine for the visitor. Do not penalise on ambiguity.
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify the resolved 302 target is actually reachable before redirecting. If
 * the chosen mirror is dead/throttled, re-resolve with it excluded and try the
 * next usable mirror (auto ranking), then fall back to GitHub direct. Returns
 * the final (possibly improved) decision. Pass a fetchImpl for tests.
 */
export async function verifyRedirect(info, decision, region, fetchImpl, mirrors) {
  const pool = Array.isArray(mirrors) ? mirrors : MIRRORS;
  if (!decision || decision.mode === "direct") return decision;
  const exclude = new Set();
  let current = decision;
  for (let i = 0; i < TARGET_PRECHECK_MAX_ATTEMPTS; i++) {
    const ok = await targetReachable(current.target, fetchImpl);
    if (ok) return current;
    if (current.mirror && current.mirror !== "direct") exclude.add(current.mirror);
    const remaining = pool.filter((m) => !exclude.has(m.id));
    const next = resolveTarget(info, remaining, "auto", region);
    if (next.mode === "direct") return next; // no usable mirror left -> GitHub direct
    current = next;
  }
  return current;
}

export async function handleRequest(request, env) {
  env = env || {};
  const method = String(request.method || "GET").toUpperCase();
  const head = method === "HEAD";
  let requestURL;
  try {
    requestURL = new URL(request.url);
  } catch (e) {
    return jsonResponse(400, { ok: false, error: "invalid-request", message: "request URL is malformed" }, {}, head);
  }
  const pathname = requestURL.pathname || "/";
  // Fixed endpoints are matched case-insensitively and tolerate a trailing
  // slash so /_HEALTH and /robots.txt/ do not fall through to GitHub routing.
  const endpoint = (pathname.replace(/\/+$/, "") || "/").toLowerCase();

  if (method === "OPTIONS") {
    const headers = Object.assign(baseHeaders(), {
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Allow: "GET, HEAD, OPTIONS",
    });
    return new Response(null, { status: 204, headers });
  }
  if (method !== "GET" && method !== "HEAD") {
    return jsonResponse(
      405,
      { ok: false, error: "method-not-allowed", message: "only GET and HEAD are supported" },
      { Allow: "GET, HEAD, OPTIONS" },
      head
    );
  }

  if (endpoint === "/robots.txt") {
    return textResponse(200, ROBOTS_TXT, "text/plain; charset=utf-8", { "Cache-Control": "public, max-age=3600" }, head);
  }

  if (endpoint === "/_health") {
    const active = await getActiveMirrors(env);
    return jsonResponse(200, {
      ok: true,
      service: "mirrorgate-go",
      mirrors: active.mirrors.length,
      usable: countUsableMirrors(active.mirrors),
      generatedAt: active.data.generatedAt,
      catalogVersion: active.data.catalogVersion,
      catalogSource: active.source,
      catalogUrl: String(env.CATALOG_URL || ""),
      catalogDiag: catalogDiag || "",
    }, {}, head);
  }

  // Free reachability gate used by scripts/globalping-baseline.mjs (no target)
  // and by the console's one-click speed test (?target=<github sample URL>,
  // optional ?ids=<mirror id list> to check only the mirrors being probed):
  // no quota, single Cloudflare-edge vantage. Mirrors that are unreachable here
  // are dead and are not worth spending Globalping quota on (or, for the
  // console, should be marked throttled instead of "盲测可达").
  if (endpoint === "/_precheck") {
    const target = requestURL.searchParams.get("target") || "";
    const timeoutMs = toBoundedInt(requestURL.searchParams.get("timeout"), 6000, 1000, 8000);
    const idsRaw = (requestURL.searchParams.get("ids") || "").slice(0, 1000);
    const ids = idsRaw ? idsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const active = await getActiveMirrors(env);
    const results = await runPrecheck(target, timeoutMs, ids, active.mirrors);
    if (results === null) {
      return jsonResponse(400, { ok: false, error: "invalid-target", message: "target must be a public GitHub URL" }, {}, head);
    }
    const ok = results.filter((r) => r.ok).length;
    return jsonResponse(200, {
      ok: true,
      service: "mirrorgate-go",
      generatedAt: active.data.generatedAt,
      catalogSource: active.source,
      mirrors: results.length,
      reachable: results.filter((r) => r.reachable).length,
      ok,
      results,
    }, {}, head);
  }

  // Visitor's mainland-China region (华北/东北/.../西北), derived from
  // Cloudflare request.cf geo metadata, used for region-aware routing and by
  // the console to show the baseline measured by probes in the visitor's region.
  if (endpoint === "/_region") {
    const cf = request.cf || {};
    return jsonResponse(200, {
      ok: true,
      ip: request.headers.get("CF-Connecting-IP") || "",
      country: cf.country || "",
      region: regionForCf(cf) || "",
      province: cf.region || "",
      provinceCode: cf.regionCode || "",
      city: cf.city || "",
      timezone: cf.timezone || "",
      colo: cf.colo || "",
      asn: cf.asn || 0,
      asOrganization: cf.asOrganization || "",
    }, {}, head);
  }

  // Bare root without ?url=: send people to the console (or the project home).
  if ((pathname === "/" || pathname === "") && !requestURL.searchParams.has("url")) {
    const headers = Object.assign(baseHeaders(), {
      Location: safeHomeURL(env),
      "Cache-Control": REDIRECT_CACHE_CONTROL,
      "X-MirrorGate-Mode": "home",
    });
    return new Response(null, { status: 302, headers });
  }

  const parsed = parseGoRequest(request.url);
  if (!parsed.ok) {
    return jsonResponse(400, { ok: false, error: parsed.error, message: parsed.message }, {}, head);
  }

  // Git push (receive-pack) is never proxied through third-party mirrors: a
  // mirror is untrusted for writes. Reject explicitly rather than letting the
  // request reach a mirror. (Credentials are never forwarded: this Worker only
  // issues 302s and strips any header/URL credential.)
  if (parsed.info.kind === "git" && /git-receive-pack/i.test(String(parsed.info.original || ""))) {
    return jsonResponse(403, {
      ok: false,
      error: "git-push-disabled",
      message: "git push is not allowed through MirrorGate; push directly to GitHub",
    }, { "Cache-Control": "no-store" }, head);
  }

  // Optional blob→raw rewrite (?raw=1 / ?blobraw=1): github.com/.../blob/...
  // becomes the raw.githubusercontent.com URL, useful for proxy-type mirrors
  // that serve raw files but not HTML pages.
  let rewritten = "";
  if (requestURL.searchParams.get("raw") === "1" || requestURL.searchParams.get("blobraw") === "1") {
    const rawInfo = parseBlobAsRaw(parsed.info);
    if (rawInfo) {
      parsed.info = rawInfo;
      rewritten = "blob->raw";
    }
  }

  // Browser + auto (no explicit via): serve the inline probe page so each
  // visitor picks the mirror that is fastest FOR THEM, measured from their own
  // browser. curl/wget and other non-browser UAs, ?probe=0 and HEAD always get
  // the plain 302 so the Worker stays usable from the command line.
  const viaLower = String(parsed.via || "").toLowerCase();
  const isAuto = !viaLower || viaLower === "auto";
  const active = await getActiveMirrors(env);
  if (!head && isAuto && !parsed.info.directOnly &&
      requestURL.searchParams.get("probe") !== "0" && isBrowserRequest(request)) {
    const probe = buildProbePage(parsed.info, false, {
      n: toBoundedInt(requestURL.searchParams.get("probeN"), 8, 1, 8),
      timeoutMs: toBoundedInt(requestURL.searchParams.get("probeTimeout"), 4500, 1000, 8000),
    }, active.mirrors);
    if (probe) return probe;
  }

  const visitorRegion = regionForCf(request.cf || {}) || "全国";
  const decision = resolveTarget(parsed.info, active.mirrors, parsed.via, visitorRegion);
  // Live "curl 预处理": verify the actual target before 302ing, so a mirror
  // that went dead/throttled after the last baseline refresh is skipped.
  // ?precheck=0 disables it (e.g. an automated caller that wants the pure 302).
  const precheck = requestURL.searchParams.get("precheck") !== "0";
  const finalDecision = precheck ? await verifyRedirect(parsed.info, decision, visitorRegion, undefined, active.mirrors) : decision;
  const response = redirectResponse(parsed.info, finalDecision, head);
  if (rewritten) response.headers.set("X-MirrorGate-Rewritten", rewritten);
  return response;
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env || {});
  },
};

export { MIRRORS, MIRROR_DATA, DIRECT_URL };
