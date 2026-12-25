/*
 * MirrorGate polite browser probing helpers.
 *
 * Everything here runs only after an explicit user action. Latency probes
 * send a small GET (CORS first, opaque no-cors as a latency-only fallback);
 * speed probes request at most 256 KiB with a Range header and stop early,
 * matching the MirrorGate probe budget. Results live in localStorage until
 * the mirror's site baseline changes (no time-based expiry), so a visitor's
 * own measurements keep driving ranking and the directory.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.MirrorGateProbe = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const STORAGE_KEY = "mirrorgate:probe:v1";
  const LATENCY_TIMEOUT_MS = 5000;
  const NO_CORS_TIMEOUT_MS = 4500;
  const SPEED_TIMEOUT_MS = 8000;
  const SPEED_MAX_BYTES = 256 * 1024;
  const SPEED_READ_CAP_MS = 2000;
  const CACHE_MAX_ENTRIES = 80;
  let seq = 0;

  function now() {
    return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  }

  function abortError() {
    const e = new Error("probe aborted");
    e.name = "AbortError";
    return e;
  }

  function withCacheBust(url) {
    seq += 1;
    const sep = url.includes("?") ? "&" : "?";
    return url + sep + "mgcb=" + Date.now() + "-" + seq;
  }

  function cancelBody(res) {
    try {
      if (res && res.body && typeof res.body.cancel === "function") {
        const p = res.body.cancel();
        if (p && typeof p.catch === "function") p.catch(function () {});
      }
    } catch (e) { /* body may already be locked or consumed */ }
  }

  // Performs only the request/headers phase and hands back the controller so
  // the caller can stop any body transfer.
  async function fetchHeaders(url, mode, timeoutMs, external) {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(function () {
      timedOut = true;
      ctl.abort();
    }, timeoutMs);
    const onAbort = function () { ctl.abort(); };
    if (external) {
      if (external.aborted) ctl.abort();
      else external.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = function () {
      clearTimeout(timer);
      if (external) external.removeEventListener("abort", onAbort);
    };
    const started = now();
    try {
      const res = await fetch(url, {
        mode: mode,
        cache: "no-store",
        credentials: "omit",
        redirect: "follow",
        referrerPolicy: "no-referrer",
        signal: ctl.signal,
      });
      cleanup();
      return { ok: true, res: res, elapsed: now() - started, timedOut: false };
    } catch (err) {
      cleanup();
      return {
        ok: false,
        aborted: !!(external && external.aborted),
        timedOut: timedOut,
        elapsed: now() - started,
      };
    }
  }

  async function probeLatency(url, external, serverStatus) {
    const cors = await fetchHeaders(url, "cors", LATENCY_TIMEOUT_MS, external);
    if (cors.aborted) throw abortError();
    if (cors.ok) {
      const res = cors.res;
      cancelBody(res);
      const status = res.status;
      const throttled = status === 429 || status === 403;
      const okStatus = !throttled && status >= 200 && status < 400;
      let error = "";
      if (throttled) {
        error = status === 429 ? "HTTP 429（被限流）" : "HTTP 403（被拒绝）";
      } else if (!okStatus) {
        error = "HTTP " + status;
      }
      return {
        reachable: true,
        ok: okStatus,
        latencyMs: cors.elapsed,
        status: status,
        throttled: throttled,
        canRead: true,
        mode: "cors",
        error: error,
      };
    }

    // CORS/network failure. An opaque no-cors request can still tell us the
    // host answered and roughly how long it took, but not its status code — so
    // a mirror that returns a Cloudflare block page (1027/403/429) would be
    // misread as "盲测可达". When the caller has a server-side curl-like
    // precheck result (go. Worker /_precheck?target=), that real HTTP status is
    // authoritative for reachability/throttle; the browser only keeps its own
    // latency. Without it we fall back to the opaque (host answered) verdict.
    const opaque = await fetchHeaders(url, "no-cors", NO_CORS_TIMEOUT_MS, external);
    if (opaque.aborted) throw abortError();
    const latencyMs = opaque.ok ? opaque.elapsed : 0;
    const ss = serverStatus && typeof serverStatus.status === "number" ? serverStatus : null;
    if (ss && ss.status > 0) {
      const status = ss.status;
      const throttled = status === 429 || status === 403;
      const blocked = ss.ok === false;
      const okStatus = !throttled && status >= 200 && status < 400 && !blocked;
      let error = "";
      if (throttled) {
        error = status === 429 ? "HTTP 429（被限流）" : "HTTP 403（被拒绝）";
      } else if (blocked) {
        error = "服务端判定该镜像不可用（被拦截或限流）";
      } else if (!okStatus) {
        error = "HTTP " + status;
      }
      return {
        reachable: true,
        ok: okStatus,
        latencyMs: latencyMs,
        status: status,
        throttled: throttled,
        canRead: true,
        mode: "server",
        error: error,
      };
    }
    if (opaque.ok) {
      return {
        reachable: true,
        ok: true,
        latencyMs: latencyMs,
        status: 0,
        throttled: false,
        canRead: false,
        mode: "no-cors",
        error: "",
      };
    }
    return {
      reachable: false,
      ok: false,
      latencyMs: 0,
      status: 0,
      throttled: false,
      canRead: false,
      mode: "",
      // A non-timeout connection failure (TypeError: Failed to fetch, no
      // response at all) is the browser-side signature of a TLS/certificate
      // problem — including Certificate Transparency rejection — as opposed to
      // a slow/unresponsive peer (timedOut) or an HTTP status the host sent.
      // Callers combine this with the server-side reachability verdict to
      // flag a CT-suspect mirror (the browser refuses what the server sees).
      connFailed: !opaque.timedOut,
      error: opaque.timedOut ? "超时（5 秒内无响应）" : "无法连接（网络或浏览器限制）",
    };
  }

  async function probeSpeed(url, external) {
    const ctl = new AbortController();
    let timedOut = false;
    const hardTimeout = setTimeout(function () {
      timedOut = true;
      ctl.abort();
    }, SPEED_TIMEOUT_MS);
    const onAbort = function () { ctl.abort(); };
    if (external) {
      if (external.aborted) ctl.abort();
      else external.addEventListener("abort", onAbort, { once: true });
    }
    const cleanup = function () {
      clearTimeout(hardTimeout);
      if (external) external.removeEventListener("abort", onAbort);
    };
    const started = now();
    try {
      let res;
      try {
        res = await fetch(url, {
          mode: "cors",
          cache: "no-store",
          credentials: "omit",
          redirect: "follow",
          referrerPolicy: "no-referrer",
          headers: { Range: "bytes=0-" + (SPEED_MAX_BYTES - 1) },
          signal: ctl.signal,
        });
      } catch (err) {
        if (external && external.aborted) throw abortError();
        return {
          canSpeed: false,
          throttled: false,
          status: 0,
          speedBps: 0,
          error: timedOut ? "测速请求超时" : "浏览器读不到镜像响应，测不了速",
        };
      }
      const status = res.status;
      if (status === 429 || status === 403) {
        return { canSpeed: false, throttled: true, status: status, speedBps: 0, error: "HTTP " + status + "（被限流）" };
      }
      if (!res.ok) {
        return { canSpeed: false, throttled: false, status: status, speedBps: 0, error: "HTTP " + status };
      }
      if (!res.body || typeof res.body.getReader !== "function") {
        return { canSpeed: false, throttled: false, status: status, speedBps: 0, error: "浏览器不支持流式读取" };
      }

      const reader = res.body.getReader();
      let bytes = 0;
      let lastTick = now();
      let stalled = false;
      let readError = "";
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (chunk.value) bytes += chunk.value.byteLength;
          const t = now();
          const elapsed = t - started;
          if (bytes >= SPEED_MAX_BYTES) break;
          if (elapsed >= SPEED_READ_CAP_MS) break;
          if (elapsed >= 500 && bytes >= 64 * 1024) break;
          if (t - lastTick > 3000) {
            stalled = true;
            break;
          }
          lastTick = t;
        }
      } catch (readErr) {
        if (external && external.aborted) throw abortError();
        readError = timedOut ? "测速读取超时" : "读取中断";
      } finally {
        try {
          const p = reader.cancel();
          if (p && typeof p.catch === "function") p.catch(function () {});
        } catch (e) { /* already closed */ }
      }
      const elapsedMs = Math.max(1, now() - started);
      if (bytes < 1024) {
        return {
          canSpeed: false,
          throttled: false,
          status: status,
          bytes: bytes,
          speedBps: 0,
          error: readError || (stalled ? "测速读取超时" : "响应数据过少，无法测速"),
        };
      }
      return {
        canSpeed: true,
        throttled: false,
        status: status,
        bytes: bytes,
        elapsedMs: Math.round(elapsedMs),
        speedBps: bytes / (elapsedMs / 1000),
        error: "",
      };
    } finally {
      cleanup();
    }
  }

  function round1(v) {
    return Math.round(v * 10) / 10;
  }

  function baseResult(mirror, at) {
    return {
      id: mirror.id,
      name: mirror.name || mirror.host || mirror.id,
      host: mirror.host || "",
      at: typeof at === "number" ? at : Date.now(),
      reachable: false,
      ok: false,
      latencyMs: 0,
      status: 0,
      throttled: false,
      canRead: false,
      canSpeed: false,
      speedBps: 0,
      speedStatus: 0,
      speedError: "",
      error: "",
      mode: "",
    };
  }

  /**
   * Probe one mirror. options: { signal, allowSpeed=true, now, serverStatus }.
   * serverStatus (optional, per-mirror) is the go. Worker's /_precheck result
   * {status, ok, ms} for this mirror; when the browser cannot read the HTTP
   * status (no CORS) it is authoritative for reachability/throttle instead of
   * the blind (opaque) guess.
   * Resolves to a plain result object; rejects with AbortError if cancelled.
   */
  async function probeOne(mirror, data, core, options) {
    options = options || {};
    const signal = options.signal;
    const nowFn = typeof options.now === "function" ? options.now : Date.now;
    const result = baseResult(mirror, nowFn());
    result.name = mirror.name || mirror.host || mirror.id;
    result.host = mirror.host || "";

    const probeUrls = data && data.probeUrls ? data.probeUrls : {};
    const latencyParsed = core.parseGitHubInput(probeUrls.latency || "");
    const speedParsed = core.parseGitHubInput(probeUrls.speed || "");
    const latencyInfo = latencyParsed.ok ? latencyParsed.info : null;
    const speedInfo = speedParsed.ok ? speedParsed.info : null;
    const latencyURL = latencyInfo && !latencyInfo.directOnly ? core.mirrorURL(mirror, latencyInfo) : null;
    const speedURL = speedInfo && !speedInfo.directOnly ? core.mirrorURL(mirror, speedInfo) : null;
    // A mirror that cannot serve the raw latency probe URL may still be able
    // to serve the archive speed URL; fetch headers for that first.
    const headersURL = latencyURL || speedURL;
    if (!headersURL) {
      result.error = "该镜像不支持用于探测的链接类型";
      return result;
    }

    const latency = await probeLatency(withCacheBust(headersURL), signal, options.serverStatus);
    result.reachable = latency.reachable;
    result.ok = latency.ok;
    result.latencyMs = latency.latencyMs > 0 ? round1(latency.latencyMs) : 0;
    result.status = latency.status;
    result.throttled = latency.throttled;
    result.canRead = latency.canRead;
    result.mode = latency.mode;
    result.connFailed = !!latency.connFailed;
    result.error = latency.error;
    if (!latency.ok) return result;

    if (options.allowSpeed === false) {
      result.speedError = typeof options.skipSpeedReason === "string" && options.skipSpeedReason
        ? options.skipSpeedReason
        : "省流/慢速网络下跳过速度采样";
      return result;
    }
    if (!latency.canRead || latency.mode === "server") {
      result.speedError = latency.mode === "server"
        ? "服务端已验证镜像可达（HTTP " + latency.status + "），但浏览器同源策略读不到内容，无法测速"
        : "浏览器同源策略读不到响应状态与内容，只能做盲测延迟，无法测速";
      return result;
    }
    if (!speedURL) {
      result.speedError = "该镜像没有可用于测速的归档路由";
      return result;
    }

    const speed = await probeSpeed(withCacheBust(speedURL), signal);
    result.speedStatus = speed.status || 0;
    result.speedBps = speed.canSpeed ? round1(speed.speedBps) : 0;
    if (speed.canSpeed) {
      result.canSpeed = true;
      result.speedBytes = speed.bytes || 0;
    } else {
      result.speedError = speed.error || "";
      if (speed.throttled) {
        result.throttled = true;
        result.ok = false;
        result.error = speed.error || "HTTP 429（被限流）";
      }
    }
    return result;
  }

  function failureResult(mirror, message, nowMs) {
    const r = baseResult(mirror, typeof nowMs === "number" ? nowMs : Date.now());
    r.error = message || "探测失败";
    return r;
  }

  function num(v) {
    return typeof v === "number" && isFinite(v) && v >= 0 ? v : 0;
  }

  function str(v) {
    return typeof v === "string" ? v.slice(0, 200) : "";
  }

  function sanitizeProbe(p) {
    return {
      id: String(p.id),
      name: str(p.name),
      host: str(p.host),
      at: num(p.at),
      baseKey: str(p.baseKey),
      reachable: !!p.reachable,
      ok: !!p.ok,
      latencyMs: num(p.latencyMs),
      status: num(p.status),
      throttled: !!p.throttled,
      canRead: !!p.canRead,
      canSpeed: !!p.canSpeed,
      speedBps: num(p.speedBps),
      speedStatus: num(p.speedStatus),
      speedError: str(p.speedError),
      error: str(p.error),
      mode: str(p.mode),
    };
  }

  function stableStringify(v) {
    if (v === null || typeof v !== "object") {
      const s = JSON.stringify(v);
      return s === undefined ? "null" : s;
    }
    if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
    return "{" + Object.keys(v).sort().map(function (k) {
      return JSON.stringify(k) + ":" + stableStringify(v[k]);
    }).join(",") + "}";
  }

  // Fingerprint of a mirror's site baseline. Keyed on the full baseline object
  // (stable key order) so any refreshed probe result (checkedAt, status,
  // latency/speed, regions, reliability...) changes the fingerprint.
  function baselineKey(baseline) {
    const text = stableStringify(baseline === undefined ? null : baseline);
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    }
    return "b1-" + text.length.toString(36) + "-" + h1.toString(36) + "-" + h2.toString(36);
  }

  // Reconcile persisted local measurements against the current catalog:
  // entries whose mirror baseline still has the same fingerprint are kept
  // indefinitely; for a mirror whose baseline test changed (or a legacy entry
  // with no fingerprint), only that mirror's local entry is dropped so the new
  // baseline result replaces it. Entries for mirrors no longer in the catalog
  // are also dropped.
  function reconcileProbes(probes, mirrors) {
    const byId = new Map();
    for (const m of (Array.isArray(mirrors) ? mirrors : [])) {
      if (m && m.id) byId.set(String(m.id), m);
    }
    const next = {};
    const replaced = [];
    const removed = [];
    for (const id of Object.keys(probes || {})) {
      const p = probes[id];
      if (!p || typeof p !== "object" || p.id !== id) continue;
      const m = byId.get(id);
      if (!m) {
        removed.push(id);
        continue;
      }
      if (p.baseKey === baselineKey(m.baseline)) {
        next[id] = p;
      } else {
        replaced.push(id);
      }
    }
    return { probes: next, replaced, removed };
  }

  function loadCache(storage) {
    try {
      if (!storage) return {};
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return {};
      const out = {};
      const realNow = Date.now();
      let count = 0;
      for (const id of Object.keys(parsed)) {
        const p = parsed[id];
        if (!p || typeof p !== "object" || p.id !== id) continue;
        if (typeof p.at !== "number" || p.at < 0 || p.at > realNow + 60000) continue;
        // Bound the number of restored entries (matches saveCache's cap) so an
        // oversized/corrupt cache cannot inflate memory or render work.
        if (count >= CACHE_MAX_ENTRIES) break;
        out[id] = sanitizeProbe(p);
        count += 1;
      }
      return out;
    } catch (e) {
      return {};
    }
  }

  function saveCache(storage, probes) {
    try {
      if (!storage) return false;
      const realNow = Date.now();
      const out = {};
      let count = 0;
      for (const id of Object.keys(probes || {})) {
        const p = probes[id];
        if (!p || typeof p.at !== "number" || p.at < 0 || p.at > realNow + 60000) continue;
        if (count >= CACHE_MAX_ENTRIES) break;
        out[id] = sanitizeProbe(p);
        count += 1;
      }
      storage.setItem(STORAGE_KEY, JSON.stringify(out));
      return true;
    } catch (e) {
      return false;
    }
  }

  return {
    STORAGE_KEY,
    LATENCY_TIMEOUT_MS,
    SPEED_MAX_BYTES,
    CACHE_MAX_ENTRIES,
    baselineKey,
    reconcileProbes,
    probeOne,
    failureResult,
    loadCache,
    saveCache,
  };
});
