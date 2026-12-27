/* MirrorGate routing console UI. Depends on core.js, probe.js, site-config.js. */
(function () {
  "use strict";

  const core = window.MirrorGateCore;
  const probeLib = window.MirrorGateProbe;
  const cfg = window.MIRRORGATE_CONFIG || {};
  const $ = function (id) { return document.getElementById(id); };

  const RECENT_SKIP_MS = 60 * 1000;
  // Candidate rows shown before "展开全部" in the advanced list. Probing is
  // NOT limited to this preview: 一键测速 covers every online mirror by default.
  const LIST_PREVIEW_LIMIT = 8;
  const PROBE_CONCURRENCY = 4;
  const STRATEGY_KEY = "mirrorgate:strategy";
  const DIR_PAGE_SIZE = 12;

  const state = {
    data: null,
    dataError: "",
    dataAbort: null,
    info: null,
    strategy: "auto",
    showAll: false,
    probes: {},
    probing: false,
    abort: null,
    probingIds: new Set(),
    progress: { done: 0, total: 0 },
    probeStatusText: "",
    baselineReplacedIds: new Set(),
    ranking: null,
    recoChanged: null,
    // Index into the usable-ranked candidates shown in the recommendation card
    // (0 = the scored recommendation; >0 = the user manually switched to the
    // next usable line, e.g. when the recommended one is blocked/1027).
    recoCursor: 0,
    deepLinkHandled: false,
    dirPage: 1,
    // Visitor's mainland-China region (华北/东北/.../西北) from /_region, or
    // "" when unknown / non-CN. Used to show the baseline measured by the
    // Globalping probes in the visitor's own region.
    region: "",
    regionReady: false,
    // Target existence verdict from a direct GitHub probe: null = unknown/not
    // verified (CORS/network limit), {exists:false,status:404} = the target URL
    // itself returns 404/410, {exists:true,status} = reachable. When the target
    // does not exist, recommending a mirror is pointless, so the workspace shows
    // a warning instead of the recommendation.
    targetExists: null,
    // Crowd-sourced upload consent: null = not yet asked (first visit shows the
    // modal once), "granted" = upload anonymized probe results, "denied" = no
    // upload. Persisted in localStorage; the panel switch can flip it anytime.
    uploadConsent: null,
    // Crowd-sourced baseline (visitor-vantage stats from the monitor station):
    // map mirrorId -> { samples, okRate, reachableRate, p50LatencyMs,
    // medianSpeedBps, ctSuspect, regions }. Loaded once per session, merged into
    // the directory/recommendation as an auxiliary health + latency signal.
    crowd: null,
    crowdLoaded: false,
    // Auto crowd probe on first load (consent-gated, latency-only, one subset
    // per visit so repeat visits rotate across the catalog).
    autoProbeDone: false,
    autoProbing: false,
    // go. short-link Worker health: null = not yet checked, {ok:true,...} =
    // reachable (with mirror/usable counts), {ok:false} = unreachable (CF
    // rate-limited / down). When down, the console falls back to GitHub direct
    // instead of emitting a dead go.<domain> redirect that spins then fails.
    go: null,
    goChecked: false,
  };

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (ch) {
      switch (ch) {
        case "&": return "&amp;";
        case "<": return "&lt;";
        case ">": return "&gt;";
        case '"': return "&quot;";
        default: return "&#39;";
      }
    });
  }

  function isHttpUrl(value) {
    if (typeof value !== "string") return false;
    try {
      const u = new URL(value);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch (e) {
      return false;
    }
  }

  function safeHttp(value, fallback) {
    return isHttpUrl(value) ? value : (fallback || "#");
  }

  function configuredGoBase() {
    const b = String(cfg.goBase || "").trim();
    if (/^https?:\/\//i.test(b)) return b;
    // Auto-derive from the page host so each mirror.<domain> pairs with its own
    // go.<domain>; on a go.<domain> host use the current origin.
    try {
      const h = String(window.location.hostname || "").toLowerCase();
      if (h.indexOf("mirror.") === 0 && h.length > 7) return "https://go." + h.slice(7);
      if (h.indexOf("go.") === 0) return window.location.origin;
    } catch (e) { /* fall through */ }
    // GitHub Pages / unknown hosts: use the configured canonical go.<domain>.
    const fb = String(cfg.goBaseFallback || "").trim();
    return /^https?:\/\//i.test(fb) ? fb : "";
  }

  function configuredMsBase() {
    const b = String(cfg.msBase || "").trim();
    if (/^https?:\/\//i.test(b)) return b;
    // Auto-derive mirror.<domain> -> ms.<domain> (the monitor station).
    try {
      const h = String(window.location.hostname || "").toLowerCase();
      if (h.indexOf("mirror.") === 0 && h.length > 7) return "https://ms." + h.slice(7);
    } catch (e) { /* fall through */ }
    const fb = String(cfg.msBaseFallback || "").trim();
    return /^https?:\/\//i.test(fb) ? fb : "";
  }

  // Upload consent is remembered in localStorage so the first-visit modal shows
  // exactly once (until the visitor chooses) and the panel switch reflects /
  // flips it at any time.
  const UPLOAD_CONSENT_KEY = "mirrorgate.uploadConsent";

  function loadUploadConsent() {
    try {
      const v = localStorage.getItem(UPLOAD_CONSENT_KEY);
      return v === "granted" ? "granted" : (v === "denied" ? "denied" : null);
    } catch (e) { return null; }
  }

  function setUploadConsent(v) {
    state.uploadConsent = v === "granted" ? "granted" : "denied";
    try { localStorage.setItem(UPLOAD_CONSENT_KEY, state.uploadConsent); } catch (e) { /* storage may be blocked */ }
    renderUploadConsentUI();
    // Granting consent enables the auto crowd probe (latency-only subset).
    if (state.uploadConsent === "granted") maybeAutoCrowdProbe();
    return state.uploadConsent;
  }

  function renderUploadConsentUI() {
    const t = $("upload-consent-toggle");
    if (t) {
      const on = state.uploadConsent === "granted";
      t.hidden = false;
      t.setAttribute("aria-checked", on ? "true" : "false");
      t.classList.toggle("is-on", on);
      t.title = on
        ? "已开启：测速结果会脱敏后发给本站做统计（不含 IP 和链接）；每次访问还会静默测一小批延迟。点击关闭。"
        : "已关闭：测速结果只保存在当前浏览器，不上传。点击开启。";
    }
    const modal = $("upload-consent-modal");
    // Show the first-visit modal only while the visitor has not chosen yet.
    if (modal && state.uploadConsent === null) modal.hidden = false;
  }

  function hideUploadConsentModal() {
    const modal = $("upload-consent-modal");
    if (modal) modal.hidden = true;
  }

  // Best-effort upload of this run's visitor-vantage probe results to the
  // monitor station (fire-and-forget: never blocks or alters the UI, and a
  // failure is silent). Reports are anonymous — the server sees only the
  // connection IP for its own rate limit, never the client identity — and are
  // aggregated server-side as an auxiliary signal (sample size, p50/p95,
  // median speed, crowd CT-suspect detections), never used to overwrite the
  // authoritative monitor/Globalping baselines.
  function uploadProbeReports(ids) {
    if (state.uploadConsent !== "granted") return;
    const ms = configuredMsBase();
    if (!ms) return;
    const reports = [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const p = state.probes[id];
      if (!p || typeof p.at !== "number") continue;
      reports.push({
        mirrorId: id,
        at: p.at,
        ok: !!p.ok,
        reachable: !!p.reachable,
        throttled: !!p.throttled,
        latencyMs: p.latencyMs || 0,
        speedBps: p.speedBps || 0,
        status: p.status || 0,
        connFailed: !!p.connFailed,
        ctSuspect: !!p.ctSuspect,
        error: String(p.error || "").slice(0, 300),
      });
    }
    if (!reports.length) return;
    fetch(ms.replace(/\/+$/, "") + "/api/probe-report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      body: JSON.stringify({ reports: reports.slice(0, 200) }),
    }).catch(function () { /* offline/slow: upload is best-effort */ });
  }

  // Load the crowd-sourced (visitor-vantage) baseline from the monitor station
  // once per session. Best-effort: on failure the directory simply falls back to
  // the monitor/Globalping baseline. state.crowd maps mirrorId -> stats.
  function fetchCrowdStats() {
    if (state.crowdLoaded) return;
    state.crowdLoaded = true;
    function apply(j) {
      if (!j || !Array.isArray(j.stats)) return false;
      const byId = {};
      for (const s of j.stats) byId[s.mirrorId] = s;
      state.crowd = byId;
      renderDirectory();
      rerankAndRender();
      return true;
    }
    function fromMonitor() {
      const ms = configuredMsBase();
      if (!ms) return;
      fetch(ms.replace(/\/+$/, "") + "/api/user-stats?days=3", {
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }).then(function (r) { return r.ok ? r.json() : null; }).then(apply)
        .catch(function () { /* crowd baseline is auxiliary: silent */ });
    }
    // Prefer the same-origin static snapshot (published by the hourly refresh)
    // so ordinary console loads never hit the monitor Worker/D1; fall back to
    // the live monitor API when the snapshot is missing.
    fetch("./data/snapshot/user-stats.json", { credentials: "omit", referrerPolicy: "no-referrer" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (!apply(j)) fromMonitor(); })
      .catch(fromMonitor);
  }

  // Check the go. short-link Worker once per session (its /_health is CORS-open
  // with Access-Control-Allow-Origin: *). When it is unreachable — e.g.
  // Cloudflare rate-limiting the redirector as an open-redirect vector — the
  // console surfaces the outage and the CTA actions fall back to GitHub direct
  // instead of emitting a go.<domain> redirect that spins and fails.
  function checkGoHealth() {
    if (state.goChecked) return;
    state.goChecked = true;
    const go = configuredGoBase();
    if (!go) return;
    const ctl = new AbortController();
    const timer = setTimeout(function () { ctl.abort(); }, 5000);
    fetch(go.replace(/\/+$/, "") + "/_health", {
      signal: ctl.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    }).then(function (r) {
      return r.ok ? r.json().catch(function () { return null; }) : null;
    }).then(function (j) {
      state.go = j && j.ok ? { ok: true, mirrors: j.mirrors, usable: j.usable } : { ok: false };
      renderGoStatus();
    }).catch(function () {
      state.go = { ok: false };
      renderGoStatus();
    }).finally(function () { clearTimeout(timer); });
  }

  function renderGoStatus() {
    const el = $("go-alert");
    if (!el) return;
    if (state.go && state.go.ok === false) {
      el.hidden = false;
    } else {
      el.hidden = true;
    }
  }

  // True when the go. short-link Worker is known down: the console must not
  // hand the visitor a redirect that cannot resolve.
  function goDown() {
    return !!(state.go && state.go.ok === false);
  }

  // Auto crowd probe: on the first visible load, latency-probe a small rotating
  // subset (consent-gated) and upload it, so every visit contributes to the
  // crowd baseline. Deliberately quiet — it never touches the probe status bar,
  // never blocks a manual 一键测速, and never measures speed.
  function maybeAutoCrowdProbe() {
    if (state.autoProbeDone || state.autoProbing) return;
    if (state.uploadConsent !== "granted") return;
    if (!state.data || !Array.isArray(state.data.mirrors)) return;
    state.autoProbeDone = true;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const pool = state.data.mirrors.filter(function (m) {
      return !m.offlineSince && m.baseline && (m.baseline.status === "ok" || m.baseline.status === "degraded");
    });
    if (!pool.length) return;
    const dayKey = Math.floor(Date.now() / 86400000);
    const n = Math.min(6, pool.length);
    const start = (dayKey * 6) % pool.length;
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(pool[(start + i) % pool.length].id);
    autoCrowdRun(ids);
  }

  async function autoCrowdRun(ids) {
    state.autoProbing = true;
    const ms = configuredMsBase();
    const reports = [];
    const byId = {};
    for (const m of state.data.mirrors) byId[m.id] = m;
    for (const id of ids) {
      const mirror = byId[id];
      if (!mirror) continue;
      try {
        const result = await probeLib.probeOne(mirror, state.data, core, {
          allowSpeed: false,
          skipSpeedReason: "自动众包实测（仅延迟）",
          serverStatus: null,
        });
        result.baseKey = probeLib.baselineKey(mirror.baseline);
        state.probes[id] = result;
        reports.push({
          mirrorId: id,
          at: result.at || Date.now(),
          ok: !!result.ok,
          reachable: !!result.reachable,
          throttled: !!result.throttled,
          latencyMs: result.latencyMs || 0,
          speedBps: 0,
          status: result.status || 0,
          connFailed: !!result.connFailed,
          ctSuspect: !!result.ctSuspect,
          error: String(result.error || "").slice(0, 300),
        });
      } catch (e) { /* skip one mirror */ }
    }
    probeLib.saveCache(window.localStorage, state.probes);
    if (reports.length && ms) {
      fetch(ms.replace(/\/+$/, "") + "/api/probe-report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        body: JSON.stringify({ reports: reports.slice(0, 200) }),
      }).catch(function () { /* best-effort */ });
    }
    state.autoProbing = false;
    renderDirectory();
    rerankAndRender();
  }

  // Baseline freshness: mirrors.json.generatedAt is sitegen's hiwiki-fallback
  // timestamp (deterministic/reproducible) and is NOT refreshed hourly, so it
  // would falsely warn "stale". The monitor baseline is overlaid onto every
  // mirror by apply-monitor-baseline.mjs on the hourly refresh, so the freshest
  // per-mirror baseline.checkedAt is the authoritative age. Fall back to
  // generatedAt when no mirror carries a parseable checkedAt.
  function baselineGeneratedMs(data) {
    const mirrors = (data && data.mirrors) || [];
    let max = 0;
    for (const m of mirrors) {
      const c = m && m.baseline ? m.baseline.checkedAt : null;
      if (!c) continue;
      const t = core.toTime(c);
      if (t > max) max = t;
    }
    return max || core.toTime(data && data.generatedAt);
  }

  function connectionInfo() {
    const c = (typeof navigator !== "undefined" && (navigator.connection || navigator.mozConnection || navigator.webkitConnection)) || {};
    const type = c.effectiveType || "";
    const slowType = type === "slow-2g" || type === "2g" || type === "3g";
    const saveData = c.saveData === true;
    const details = [];
    if (type) details.push("effectiveType=" + type);
    if (typeof c.downlink === "number" && isFinite(c.downlink)) details.push("downlink=" + c.downlink + " Mbps");
    if (typeof c.rtt === "number" && isFinite(c.rtt)) details.push("rtt=" + Math.round(c.rtt) + " ms");
    if (typeof c.saveData === "boolean") details.push("saveData=" + c.saveData);
    let reason = "";
    if (saveData && slowType) reason = "浏览器省流模式已开启（saveData=true），且网络信息 API 报告 effectiveType=" + type;
    else if (saveData) reason = "浏览器省流模式已开启（saveData=true）";
    else if (slowType) reason = "浏览器网络信息 API 报告 effectiveType=" + type + "（按定义 2G/3G 视为慢速网络）";
    return {
      saveData: saveData,
      slowType: slowType,
      effectiveType: type,
      skipSpeed: saveData || slowType,
      reason: reason,
      details: details.join(" · "),
      apiAvailable: !!(type || typeof c.saveData === "boolean"),
    };
  }

  function skipSpeedForRun() {
    const conn = connectionInfo();
    const forceEl = $("probe-force-speed");
    const forced = !!(forceEl && forceEl.getAttribute("aria-checked") === "true" && conn.skipSpeed);
    return {
      conn: conn,
      forced: forced,
      skip: conn.skipSpeed && !forced,
      reason: conn.reason + "，跳过速度采样",
    };
  }

  function probeBudgetText(count) {
    const bytes = Math.max(0, count | 0) * probeLib.SPEED_MAX_BYTES;
    if (bytes >= 1024 * 1024) return "约 " + Math.max(1, Math.round(bytes / (1024 * 1024))) + " MB";
    return "约 " + Math.round(bytes / 1024) + " KB";
  }

  function probeNoteText() {
    const count = state.data ? allProbeMirrors().length : 0;
    const run = skipSpeedForRun();
    const total = count > 0
      ? "；全部 " + count + " 个镜像合计最多" + probeBudgetText(count) + "（浏览器省流模式或报告 2G/3G 时跳过速度采样，流量更少）"
      : "";
    return "一键测速由你点击后触发：用仓库中的固定样本（samples/）对目录里全部可用镜像逐个实测，每个镜像最多请求约 256 KB 速度样本（另加 1 次延迟请求）" + total +
      "，未授权时打开页面不会自动请求镜像；授权后每次访问会静默测一小批延迟（不测速度）。结果长期保存在当前浏览器里，不会按时间过期；只有某个镜像的站点基线测试更新时，才用新基线替换该镜像的本机结果。限流（429/403）的镜像进入 10 分钟冷却。" +
      (run.conn.skipSpeed
        ? " 当前浏览器报告：" + run.conn.reason + "；" + (run.skip
            ? "本次只测延迟、不采样速度（速度列按站点基线参考；打开「仍要采样速度」开关可强制采样）。"
            : "「仍要采样速度」开关已打开，本次会正常采样速度。")
        : "");
  }

  function parseProbeSamples(data) {
    const urls = data && data.probeUrls ? data.probeUrls : {};
    const lat = core.parseGitHubInput(urls.latency || "");
    const spd = core.parseGitHubInput(urls.speed || "");
    return {
      latency: lat.ok && !lat.info.directOnly ? lat.info : null,
      speed: spd.ok && !spd.info.directOnly ? spd.info : null,
    };
  }

  // Fixed-sample support: a mirror is testable when it can route at least one
  // of the repository's fixed probe URLs (independent of the pasted link path).
  function canProbeMirror(m, samples) {
    if (!m || m.offlineSince) return false;
    const s = samples || parseProbeSamples(state.data);
    for (const info of [s.latency, s.speed]) {
      if (!info) continue;
      try {
        if (core.mirrorURL(m, info)) return true;
      } catch (e) { /* unsupported mirror definition */ }
    }
    return false;
  }

  function allProbeMirrors() {
    if (!state.data) return [];
    const samples = parseProbeSamples(state.data);
    return state.data.mirrors.filter(function (m) { return canProbeMirror(m, samples); });
  }

  function linkCandidateMirrors() {
    if (!state.data || !state.info || state.info.directOnly) return [];
    const out = [];
    for (const m of state.data.mirrors) {
      if (!m || m.offlineSince) continue;
      let url = null;
      try { url = core.mirrorURL(m, state.info); } catch (e) { url = null; }
      if (url) out.push(m);
    }
    return out;
  }

  function hasLocalForCandidates(now) {
    for (const m of linkCandidateMirrors()) {
      if (core.localProbe(state.probes, m.id, now)) return true;
    }
    return false;
  }

  // What the current order is based on: stored local measurements (if any) or
  // plain baseline. Local measurements do not expire; reconciliation against
  // the current catalog drops only entries whose mirror baseline changed.
  function rankSourceInfo(now) {
    const ref = typeof now === "number" ? now : Date.now();
    const items = (state.ranking && state.ranking.items) || [];
    let local = 0, stored = 0, latestAt = 0, latestStored = 0;
    for (const it of items) {
      const raw = state.probes[it.mirror.id];
      if (!raw) continue;
      stored += 1;
      const rawAt = typeof raw.at === "number" ? raw.at : core.toTime(raw.at);
      if (rawAt > latestStored) latestStored = rawAt;
      const p = core.localProbe(state.probes, it.mirror.id, ref);
      if (p) {
        local += 1;
        const at = typeof p.at === "number" ? p.at : core.toTime(p.at);
        if (at > latestAt) latestAt = at;
      }
    }
    const total = items.length;
    return {
      local: local,
      stored: stored,
      total: total,
      active: local > 0,
      full: total > 0 && local >= total,
      partial: local > 0 && local < total,
      latestAt: latestAt,
      latestStored: latestStored,
    };
  }

  function renderRankSource() {
    const box = $("rank-source");
    if (!box) return;
    const tagEl = $("rank-source-tag");
    const textEl = $("rank-source-text");
    if (!tagEl || !textEl) return;
    const info = state.ranking && state.info && !state.info.directOnly && state.data ? rankSourceInfo() : null;
    if (!info || info.total === 0) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    if (state.probing) {
      box.className = "rank-source is-probing";
      tagEl.textContent = "本机实测中";
      textEl.textContent = "正在用你的浏览器实测固定样本（已完成 " + (state.progress.done || 0) + "/" + (state.progress.total || 0) + "）；已得到的结果立即参与排序并写入镜像目录，未测镜像仍显示站点基线。";
      return;
    }
    if (info.active) {
      box.className = "rank-source is-local";
      tagEl.textContent = info.full
        ? "本机实测排序 · 全部 " + info.local + "/" + info.total
        : "本机实测排序 · 已测 " + info.local + "/" + info.total;
      textEl.textContent = "当前排序与镜像目录基于你的浏览器本机实测结果（" +
        (info.full ? "全部 " + info.total + " 个候选" : info.local + "/" + info.total + " 个候选已测，未测候选沿用站点基线") +
        "）。最近测于 " + core.formatRelative(info.latestAt) + "。";
      return;
    }
    box.className = "rank-source is-baseline";
    tagEl.textContent = "站点基线排序";
    textEl.textContent = "当前排序与镜像目录按站点基线参考值（不是你现在的网络），尚未本机实测。点下方「测速并打开最快的」会先实测再跳转；只想更新目录可用顶部「一键测速」。";
  }

  /* ---------- Data loading ---------- */

  // Fetch the visitor's mainland-China region from /_region (Cloudflare geo).
  // Best-effort: if it fails (or the visitor is outside CN), stay on the
  // national baseline. Once known, re-render so ranking/display use the
  // visitor's region metrics.
  async function loadRegion() {
    try {
      const r = await fetch("./_region", { cache: "no-store", signal: AbortSignal.timeout(6000) });
      if (r.ok) {
        const d = await r.json();
        if (d && d.region) state.region = d.region;
      }
    } catch (e) { /* region is a nice-to-have; fall back to national */ }
    state.regionReady = true;
    if (state.data) {
      applyBaselineLabeling();
      rerankAndRender();
      renderDirectory();
    }
  }

  // Local measurements are kept indefinitely; when the catalog's baseline for
  // a mirror has a different fingerprint from the one its local record was
  // measured under, drop only that mirror's local record (the new baseline
  // replaces it) and persist the reconciliation.
  function syncProbesWithCatalog() {
    if (!state.data) return { probes: state.probes, replaced: [], removed: [] };
    const rec = probeLib.reconcileProbes(state.probes, state.data.mirrors || []);
    state.probes = rec.probes;
    if (rec.replaced.length || rec.removed.length) {
      probeLib.saveCache(window.localStorage, state.probes);
    }
    return rec;
  }

  async function loadData() {
    // Guard against overlapping loads (retry spam / double init): cancel the
    // previous request so a stale response can never overwrite a fresh one.
    if (state.dataAbort) state.dataAbort.abort();
    const abort = new AbortController();
    state.dataAbort = abort;
    state.dataError = "";
    state.data = null;
    renderFreshness();
    renderDirectory();
    try {
      const res = await fetch("./data/mirrors.json", { cache: "no-cache", signal: abort.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      if (!data || !Array.isArray(data.mirrors) || !data.probeUrls || !data.probeUrls.latency) {
        throw new Error("数据格式无效");
      }
      if (state.dataAbort !== abort) return; // a newer load superseded us
      state.data = data;
      state.dirPage = 1;
      const reconciled = syncProbesWithCatalog();
      state.baselineReplacedIds = new Set(reconciled.replaced);
      if (reconciled.replaced.length) {
        state.probeStatusText = "站点基线已更新：已用新基线替换 " + reconciled.replaced.length +
          " 个镜像的旧本机实测结果（" + reconciled.replaced.join("、") + "）；其余镜像的本机结果继续保留。";
      }
      setParseMessage("", "error");
    } catch (err) {
      if (abort.signal.aborted || state.dataAbort !== abort) return;
      state.data = null;
      state.dataError = "无法加载镜像目录数据（" + (err && err.message ? err.message : "网络错误") + "）。";
      if (state.info) setParseMessage(state.dataError + " 你仍然可以直接打开 GitHub 原链接。", "error");
    }
    renderFreshness();
    renderDirectory();
    rerankAndRender();

    // Crowd baseline: fetch the visitor-vantage stats and, if the visitor opted
    // in, latency-probe a small rotating subset and upload it (both best-effort,
    // never block the UI).
    fetchCrowdStats();
    maybeAutoCrowdProbe();
    checkGoHealth();

    if (!state.deepLinkHandled) {
      state.deepLinkHandled = true;
      try {
        const q = new URLSearchParams(location.search).get("url");
        if (q) {
          $("url-input").value = q;
          handleRoute({ scroll: false });
        }
      } catch (e) { /* malformed query is simply ignored */ }
    }
  }

  function renderFreshness() {
    const chip = document.querySelector(".data-chip");
    const status = $("data-status");
    const banner = $("stale-banner");
    const staleText = $("stale-text");
    const retry = $("retry-data");
    if (!chip || !status || !banner) return;

    chip.classList.remove("is-warn", "is-bad");
    banner.hidden = true;
    banner.classList.remove("banner-bad");
    banner.classList.add("banner-warn");
    retry.hidden = true;

    if (state.dataError) {
      chip.classList.add("is-bad");
      status.textContent = "镜像目录加载失败";
      banner.hidden = false;
      banner.classList.remove("banner-warn");
      banner.classList.add("banner-bad");
      staleText.textContent = state.dataError + " 请检查网络后重试；在此之前仍可使用 GitHub 直连。";
      retry.hidden = false;
      $("footer-meta").textContent = "数据快照加载失败";
      return;
    }
    if (!state.data) {
      status.textContent = "正在加载镜像目录…";
      $("footer-meta").textContent = "正在读取数据快照…";
      return;
    }

    const data = state.data;
    applyBaselineLabeling();
    const genMs = baselineGeneratedMs(data);
    const age = genMs ? Date.now() - genMs : Infinity;
    const generated = genMs ? core.formatDateTime(genMs) : "未知时间";
    const ageText = genMs ? core.formatRelative(genMs) : "未知时间";

    if (!genMs || age > 72 * 3600 * 1000) {
      chip.classList.add("is-bad");
      status.textContent = "基线快照已过期（生成于 " + generated + "）";
      banner.hidden = false;
      banner.classList.remove("banner-warn");
      banner.classList.add("banner-bad");
      staleText.textContent = "基线快照生成于 " + generated + "（" + ageText + "），已超过 72 小时未更新。镜像可用性与速度可能已经变化，请把排序当作参考，必要时点击“一键测速”获取实时延迟。";
    } else if (age > 24 * 3600 * 1000) {
      chip.classList.add("is-warn");
      status.textContent = "基线数据可能已过期（生成于 " + ageText + "）";
      banner.hidden = false;
      staleText.textContent = "基线快照生成于 " + generated + "（" + ageText + "），已超过 24 小时未更新。镜像可用性变化很快，建议点击“一键测速”获取你所在网络的实时结果。";
    } else {
      status.textContent = "基线更新于 " + ageText;
    }

    // Honest catalog count: "39 mirrors" reads as 39 usable if the footer does
    // not split verified / pending / dead. Real third-party mirrors die
    // without warning, so the count must never overstate what works.
    let usable = 0, pending = 0, dead = 0;
    for (const m of data.mirrors) {
      if (m.offlineSince) { dead += 1; continue; }
      const b = m.baseline || {};
      if (b.status === "ok" || b.status === "degraded") {
        if (b.verification === "multi") usable += 1;
        else pending += 1;
      } else if (b.status === "failed" || b.status === "throttled") {
        dead += 1;
      } else {
        pending += 1; // unmeasured / unknown stays in the "not confirmed" bucket
      }
    }
    $("footer-meta").textContent = "数据快照生成于 " + generated + "（" + ageText + "） · 目录版本 v" + (data.catalogVersion || "?") +
      " · 收录 " + data.mirrors.length + " 个（可用 " + usable + " · 待验证 " + pending + " · 不可用 " + dead + "）";
  }

  function renderDeployState() {
    const el = $("deploy-state");
    if (!el) return;
    const go = configuredGoBase();
    if (go) {
      el.innerHTML = "已配置 <code>goBase</code>：<code>" + esc(go) + "</code>。控制台生成的分享短链会指向该 Worker 做服务端 302 跳转，并通过 <code>via</code> 参数复用这里的排序结果；Worker 本身不代理响应体。";
    }
  }

  /* ---------- Parse message & workspace orchestration ---------- */

  function setParseMessage(text, kind) {
    const el = $("parse-message");
    if (!text) {
      el.hidden = true;
      el.textContent = "";
      return;
    }
    el.hidden = false;
    el.dataset.kind = kind || "error";
    el.textContent = text;
  }

  function hideWorkspace() {
    $("workspace").hidden = true;
    state.ranking = null;
    const rs = $("rank-source");
    if (rs) rs.hidden = true;
    renderProbeControls();
  }

  // Probe the original GitHub URL directly (browser vantage, the same one that
  // will open the recommended link). A definite 404/410 means the target does
  // not exist (typo, deleted repo/file, or a private resource), so recommending
  // a mirror is pointless. 429/403 and network/CORS failures are "cannot
  // verify" (null) and never block the recommendation (avoid false negatives).
  async function verifyTargetExists(url) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(function () { ctl.abort(); }, 5000);
      const res = await fetch(url, {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        credentials: "omit",
        redirect: "follow",
        referrerPolicy: "no-referrer",
        headers: { Range: "bytes=0-0", Accept: "*/*" },
        signal: ctl.signal,
      });
      clearTimeout(timer);
      try { await (res.body && res.body.cancel()); } catch (e) { /* ignore */ }
      const s = res.status;
      if (s === 404 || s === 410) return { exists: false, status: s };
      if (s === 429 || s === 403) return { exists: null, status: s };
      return { exists: true, status: s };
    } catch (e) {
      return { exists: null, status: 0 };
    }
  }

  let targetCheckToken = 0;
  async function checkTargetExists(info) {
    const token = ++targetCheckToken;
    const url = info && (info.original || info.full);
    if (!info || info.directOnly || !url) {
      state.targetExists = null;
      return;
    }
    state.targetExists = null;
    const result = await verifyTargetExists(url);
    if (token !== targetCheckToken) return; // superseded by a newer input
    state.targetExists = result;
    rerankAndRender({ skipTargetCheck: true });
  }

  function handleRoute(opts) {
    opts = opts || {};
    const input = $("url-input");
    const raw = input.value;
    if (!raw.trim()) {
      state.info = null;
      setParseMessage("请先粘贴一个 GitHub 链接。", "error");
      hideWorkspace();
      return;
    }
    const parsed = core.parseGitHubInput(raw);
    if (!parsed.ok) {
      state.info = null;
      setParseMessage(parsed.error, "error");
      hideWorkspace();
      return;
    }
    state.info = parsed.info;
    // Verify the target itself exists before recommending a mirror line (a
    // 404 typo/deleted target makes every line pointless). Non-blocking.
    checkTargetExists(parsed.info);
    // A different link resets any "your network changed the result" note; the
    // same link re-routed keeps it (the measurement is still the explanation).
    if (state.recoChanged && parsed.info.full !== (state._prevFull || "")) {
      state.recoChanged = null;
    }
    // A new route also resets any manual "switch line" cursor.
    state.recoCursor = 0;
    state._prevFull = parsed.info.full;
    if (!state.data && !state.dataError) {
      setParseMessage("链接已识别，正在等待镜像目录加载…", "info");
    } else {
      setParseMessage("", "error");
    }
    rerankAndRender();
    if (opts.scroll) maybeScrollToWorkspace();
  }

  function maybeScrollToWorkspace() {
    window.requestAnimationFrame(function () {
      const ws = $("workspace");
      if (ws.hidden) return;
      const top = ws.getBoundingClientRect().top;
      if (top > window.innerHeight * 0.4 || top < 60) {
        ws.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }

  function rerankAndRender(opts) {
    if (!state.info) {
      hideWorkspace();
      return;
    }
    if (state.info.directOnly) {
      state.ranking = null;
      $("workspace").hidden = false;
      renderWorkspace();
      return;
    }
    if (!state.data) {
      state.ranking = null;
      $("workspace").hidden = false;
      renderWorkspace();
      return;
    }
    const now = Date.now();
    state.ranking = core.rankCandidates({
      mirrors: state.data.mirrors,
      direct: state.data.direct,
      info: state.info,
      strategy: state.strategy,
      probes: state.probes,
      useLocal: hasLocalForCandidates(now),
      now: now,
      region: state.region || undefined,
    });
    $("workspace").hidden = false;
    renderWorkspace(opts || {});
  }

  function updateStrategyUI() {
    document.querySelectorAll(".seg").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.dataset.strategy === state.strategy ? "true" : "false");
    });
  }

  function renderWorkspace() {
    updateStrategyUI();
    const info = state.info;
    const hintEl = $("strategy-hint");
    const metaEl = $("route-meta");
    const cands = $("cands-area");
    const advanced = $("advanced");

    // The target URL itself returns 404/410 (typo, deleted repo/file, or a
    // private resource): recommending a mirror line is pointless because every
    // line would 404 too. Show a warning instead of the recommendation.
    if (state.targetExists && state.targetExists.exists === false) {
      metaEl.textContent = "已识别：" + (info ? info.host : "") + " · 目标不存在（HTTP " + state.targetExists.status + "）";
      hintEl.textContent = "该 GitHub 地址返回 " + state.targetExists.status + "，可能是拼写错误、仓库/文件已删除或私有资源。已暂停推荐镜像线路——请检查链接后重试。";
      cands.hidden = true;
      if (advanced) advanced.hidden = true;
      const rs = $("rank-source");
      if (rs) rs.hidden = true;
      const reco = $("reco-area");
      if (reco) reco.innerHTML = '<div class="reco-note" role="alert"><strong>目标不存在</strong>（HTTP ' + state.targetExists.status + '）：该 GitHub 地址没有对应内容，任何镜像线路都无法加速一个不存在的资源。请检查链接拼写，或确认仓库/文件未被删除。</div>';
      const dirRow = $("direct-row");
      if (dirRow) dirRow.hidden = true;
      renderProbeControls();
      return;
    }

    if (info.directOnly) {
      metaEl.textContent = "已识别：" + info.host + "（不走镜像）";
      hintEl.textContent = "该链接不需要选择排序策略。";
      cands.hidden = true;
      if (advanced) advanced.hidden = true;
      const rs = $("rank-source");
      if (rs) rs.hidden = true;
      renderRecoDirectOnly();
      renderProbeControls();
      return;
    }
    if (advanced) advanced.hidden = false;

    const label = core.KIND_LABELS[info.kind] || info.kind;
    const parts = [label];
    if (info.owner && info.repo) parts.push(info.owner + "/" + info.repo);
    if (info.file) parts.push(info.file);
    metaEl.textContent = "已识别：" + parts.join(" · ");

    const baseHint = state.strategy === "auto"
      ? "自动：按链接类型自动选权重（下载类偏速度，其余偏延迟）。"
      : (core.STRATEGIES[state.strategy] ? core.STRATEGIES[state.strategy].hint + "。" : "");
    if (state.ranking) {
      // "自动" is the mode; explain which weights it resolved to for THIS link
      // so the control and the explanation never look contradictory.
      hintEl.textContent = state.strategy === "auto"
        ? "自动：按链接类型自动选权重（下载类偏速度，其余偏延迟）。本链接类型按「" + state.ranking.strategyLabel + "」权重计分。"
        : baseHint;
    } else {
      hintEl.textContent = baseHint;
    }

    if (!state.data) {
      renderReco();
      cands.hidden = true;
      const rs = $("rank-source");
      if (rs) rs.hidden = true;
      renderProbeControls();
      return;
    }
    cands.hidden = false;
    renderReco();
    renderCandidates();
    renderDirectRow();
    renderProbeControls();
  }

  /* ---------- Recommendation ---------- */

  function editBadge(priority) {
    return (priority || 0) >= 70
      ? '<span class="badge badge-star"><svg class="icon" aria-hidden="true"><use href="#i-star"/></svg>编辑推荐</span>'
      : "";
  }

  function pillHtml(status) {
    const label = core.STATUS_LABELS[status] || status || "未探测";
    let cls = "pill-muted";
    if (status === "ok") cls = "pill-ok";
    else if (status === "degraded") cls = "pill-warn";
    else if (status === "unverified") cls = "pill-warn";
    else if (status === "throttled") cls = "pill-warn";
    else if (status === "failed") cls = "pill-bad";
    return '<span class="pill ' + cls + '">' + esc(label) + "</span>";
  }

  // ---- baseline verdict honesty (single-point vs multi-vantage, kind split) ----
  // The console must never paint a single-point precheck "ok" the same green as
  // a multi-vantage Globalping ok, and must show per-kind partial results
  // (e.g. chenc/free.cn: downloads/archives work, raw does not) and DNS/blocked
  // verdicts explicitly.
  function baselineUsableStatus(s) {
    return s === "ok" || s === "degraded";
  }

  function baselineKindLabel(k) {
    return core.KIND_LABELS[k] || k;
  }

  function partialKindsOf(b) {
    const kr = b && b.kindResults;
    if (!kr) return { okKinds: [], badKinds: [] };
    const okKinds = [], badKinds = [];
    for (const k of Object.keys(kr)) {
      const r = kr[k] || {};
      if (r.ok || baselineUsableStatus(r.status)) okKinds.push(k);
      else badKinds.push(k);
    }
    return { okKinds, badKinds };
  }

  function partialLabel(b) {
    const p = partialKindsOf(b);
    if (!p.badKinds.length) return "部分可用";
    return "部分可用（" + p.badKinds.join("、") + " 不可用）";
  }

  function isBlockedBaselineError(errKind, errText) {
    return errKind === "dns" || errKind === "blocked" || /DNS 污染|被阻断/.test(String(errText || ""));
  }

  function singlePendingPill(title) {
    return '<span class="pill pill-warn" title="' + esc(title || "Cloudflare 单点预检通过，尚未经 Globalping 多视点验证；不代表多视点确认可用") + '">单点预检·待验证</span>';
  }

  function baselineKindResult(b, kind) {
    if (!b || !b.kindResults || !kind) return null;
    let bucket = kind;
    if (bucket === "release" || bucket === "codeload") bucket = "archive";
    return b.kindResults[bucket] || null;
  }

  // kind: optional URL kind for candidate rows (uses that kind's own result).
  // hasLocal: local browser probe supersedes the baseline verdict.
  function baselinePillHtml(status, b, kind, hasLocal) {
    if (hasLocal || !b) return pillHtml(status);
    const kr = baselineKindResult(b, kind);
    if (kr) {
      const ek = kr.errorKind || "";
      if (isBlockedBaselineError(ek, kr.error)) {
        return '<span class="pill pill-bad" title="' + esc((kind || "") + "：" + (kr.error || "DNS 污染/被阻断")) + '">DNS 污染/被阻断</span>';
      }
      if (kr.ok || baselineUsableStatus(kr.status)) {
        const multi = kr.verification === "multi" || (kr.verification !== "single" && b.verification === "multi");
        if (kr.status === "ok") {
          return multi ? pillHtml("ok") : singlePendingPill(kind + " 单点预检通过，尚未经 Globalping 多视点验证");
        }
        return '<span class="pill pill-warn" title="' + esc(kind + " 基线降级：" + (kr.error || "部分探针不可用")) + '">' + esc(core.STATUS_LABELS[kr.status] || kr.status || "降级") + "</span>";
      }
      if (kr.throttled || kr.status === "throttled") {
        return '<span class="pill pill-warn" title="' + esc(kind + "：" + (kr.error || "HTTP 429/403 限流")) + '">限流</span>';
      }
      return '<span class="pill pill-bad" title="' + esc(kind + "：" + (kr.error || "该类型不可用")) + '">不可用</span>';
    }
    // Overall baseline (directory rows / legacy baselines without kind data).
    if (isBlockedBaselineError(b.errorKind, b.error)) {
      return '<span class="pill pill-bad" title="' + esc(b.error || "DNS 污染/被阻断") + '">DNS 污染/被阻断</span>';
    }
    const partial = b.partial || (status === "degraded" && partialKindsOf(b).badKinds.length > 0);
    if (partial) {
      return '<span class="pill pill-warn" title="' + esc((b.note || partialLabel(b)) + "；raw 与 release/archive 分开判定") + '">' + esc(partialLabel(b)) + "</span>";
    }
    if (status === "ok" && b.verification === "single") {
      return singlePendingPill("该镜像当前仅为 Cloudflare 单点预检通过（单点结论），尚未经 Globalping 多视点验证");
    }
    return pillHtml(status);
  }

  function baselineVerificationBadge(b) {
    if (!b) return "";
    if (b.verification === "multi") {
      return '<span class="badge badge-ok" title="该 kind 已由 Globalping 多视点（全球探针，含中国大陆）验证">多视点验证</span>';
    }
    if (b.verification === "single") {
      return '<span class="badge badge-unmeasured" title="仅 Cloudflare 单点预检（5 分钟一次），尚未经 Globalping 多视点验证">单点预检·待验证</span>';
    }
    return "";
  }

  // The per-region baseline metrics for the visitor's region (or the national
  // aggregate when the visitor's region is unknown / has no probes).
  function regionBaseline(b) {
    if (!b || !b.regions) return null;
    if (state.region && state.region !== "全国") {
      const rg = b.regions[state.region];
      if (rg && (rg.latencyOk || (typeof rg.reliability === "number" && rg.reliability > 0))) return rg;
    }
    return b.regions["全国"] || null;
  }

  // Region-aware speed for a mirror baseline: prefer the visitor's region probes
  // (when they measured a speed) and fall back to the national aggregate. The src
  // label always tells the visitor WHERE this speed was measured (honesty): the
  // speed is a rough proxy (Globalping samples only ~10 KB), never the visitor's
  // own throughput — the local probe remains the authority.
  function regionSpeedOf(b) {
    if (!b) return { bps: 0, ok: false, src: "" };
    const region = state.region && state.region !== "全国" ? state.region : "";
    const regionRg = region && b.regions ? b.regions[region] : null;
    const usingRegion = !!(regionRg && regionRg.speedOk && regionRg.speedBps > 0);
    const bps = usingRegion ? regionRg.speedBps : b.speedBps;
    const ok = usingRegion ? true : b.speedOk;
    const src = b.source === "globalping"
      ? (usingRegion ? "（" + region + "探针代理）" : "（全国探针代理）")
      : "";
    return { bps: bps, ok: ok, src: src };
  }

  function baselineSummary(b) {
    if (!b) return "尚未完成基线探测";
    const parts = [];
    if (isBlockedBaselineError(b.errorKind, b.error)) {
      parts.push("DNS 污染/被阻断" + (b.error ? "：" + b.error : ""));
    } else if (b.partial) {
      parts.push(partialLabel(b));
    } else {
      parts.push(core.STATUS_LABELS[b.status] || b.status || "未探测");
    }
    if (b.verification === "single") {
      parts.push("单点预检（待多视点验证）");
    } else if (b.verification === "multi") {
      parts.push("多视点验证");
    }
    // Per-kind verdicts: raw and release/archive are measured separately.
    if (b.kindResults && typeof b.kindResults === "object") {
      const ks = Object.keys(b.kindResults);
      for (const k of ks) {
        const r = b.kindResults[k] || {};
        let s;
        if (r.ok || baselineUsableStatus(r.status)) s = r.status === "degraded" ? "降级可用" : "可用";
        else if (isBlockedBaselineError(r.errorKind, r.error)) s = "DNS 污染/被阻断";
        else if (r.throttled || r.status === "throttled") s = "限流";
        else s = "不可用";
        parts.push(k + " " + s);
      }
    }
    const rb = regionBaseline(b);
    // Prefer the visitor's region metrics (measured by Globalping probes in
    // that region) over the national ones.
    const latMs = rb && rb.latencyOk && rb.latencyMs > 0 ? rb.latencyMs : b.latencyMs;
    if (latMs > 0) {
      parts.push("延迟 " + core.formatLatency(latMs) + (b.latencyOk ? "" : "（未确认）"));
    }
    const spd = regionSpeedOf(b);
    if (spd.bps > 0 && spd.ok) {
      parts.push("速度 " + core.formatSpeed(spd.bps) + spd.src);
    } else if (b.speedFallback) {
      parts.push("仅延迟探测，未测速");
    } else if (b.speedError) {
      parts.push("速度探测失败");
    }
    if (b.healthScore != null) parts.push("健康分 " + b.healthScore + "/100");
    if (b.retestAfter) {
      const rt = Date.parse(b.retestAfter);
      if (rt > Date.now()) {
        const d = rt - Date.now();
        const min = Math.floor(d / 60000);
        const when = min < 60 ? min + " 分钟后" : (min < 1440 ? Math.floor(min / 60) + " 小时后" : Math.floor(min / 1440) + " 天后");
        parts.push("冷却 " + when + "复测");
      } else {
        parts.push("冷却已过，等待复测");
      }
    }
    if (b.source === "globalping") parts.push("Globalping 探针" + (b.probes ? " · " + b.probes + " 点" : "") + (b.regionsKind === "archive" || b.regions ? "（archive）" : ""));
    if (b.source === "hiwiki") parts.push("hiwiki 快照");
    if (b.error && b.status === "failed" && !isBlockedBaselineError(b.errorKind, b.error)) parts.push(b.error);
    if (b.checkAt || b.checkedAt) parts.push(core.formatRelative(b.checkedAt));
    return parts.join(" · ");
  }

  // Honest description of what a per-mirror baseline actually is. The console
  // must never claim "Globalping" before the data really is Globalping, so the
  // phrase is keyed off the real source in the data (see applyBaselineLabeling).
  function baselineSourcePhrase(src) {
    if (src === "globalping") return "Globalping 全球探针（含中国大陆）从多视点测的 archive 下载参考值，不是你现在的网络；以本机实测为准";
    if (src === "monitor") return "Cloudflare 单点预检（5 分钟一次，raw 与 archive 分开探测，待 Globalping 多视点验证），不是你现在的网络；以本机实测为准";
    if (src === "hiwiki") return "hiwiki 快照参考值，不是你现在的网络；以本机实测为准";
    if (src === "mirrorgate-probe" || src === "probe" || src === "buildhost") return "构建主机（作者/CI 网络）单视点测的参考值，不是你现在的网络；以本机实测为准";
    return "基线参考值（来源未标注），以本机实测为准";
  }

  // Directory-wide legend / subtitle / FAQ describe the baseline as a whole, so
  // they must reflect the DOMINANT source actually present in the data rather
  // than a hard-coded claim. Runs after each load; updates the static text in
  // place so a stale "Globalping" label can never outlive non-Globalping data.
  // A mirror has a usable baseline only when some probe actually responded and
  // left a metric. failed/throttled/unknown baselines have reliability 0 and no
  // latency/speed — they must NOT be counted as "measured" (a legacy
  // mirrorgate-probe label on a dead mirror is not a build-host measurement).
  function hasUsableBaseline(b) {
    return !!b && b.reliability > 0 && (b.latencyMs > 0 || b.speedBps > 0);
  }

  function applyBaselineLabeling() {
    if (!state.data || !Array.isArray(state.data.mirrors)) return;
    let gp = 0, bh = 0, hw = 0, mon = 0, other = 0, total = 0;
    for (const m of state.data.mirrors) {
      if (m.offlineSince) continue;
      total++;
      const b = m.baseline;
      const src = (b && b.source) || "";
      if (!hasUsableBaseline(b)) continue;
      if (src === "globalping") gp++;
      else if (src === "hiwiki") hw++;
      else if (src === "mirrorgate-probe" || src === "probe" || src === "buildhost") bh++;
      else if (src === "monitor") mon++;
      else other++;
    }
    // Mirrors that have no usable baseline (failed/throttled/unknown/legacy-dead)
    // are NOT a measurement source — call them out separately, never "混合测得".
    const dead = total - gp - bh - hw - mon - other;
    const keepRule = "本机测速结果长期保存在当前浏览器，不会按时间过期；当某个镜像的站点基线更新时，只用新基线替换该镜像的旧本机结果，其他镜像的本机结果保留。";
    const regionPrefix = state.region && gp > 0 ? "（当前地区：" + state.region + "）" : "";
    // Directory subtitle: exactly two sentences; cache / replacement policy
    // lives only in the FAQ and the probe tooltip.
    const sub = "这里展示站点基线快照与你的本机实测" + regionPrefix + "：有本机实测的镜像优先显示并标注「本机实测」，其余为站点基线参考值。点「一键测速」可用仓库固定样本实测全部可用镜像并更新目录。";
    let legend, faq;
    if (!total || other >= total) {
      legend = "站点基线来源未标注，仅作参考；有本机实测时优先展示本机结果（非站点基线）。";
      faq = "基线是参考值（来源未标注），可能已经过期；本机一键测速结果只保存在当前浏览器里，仅代表你当前网络下的一次采样。" + keepRule;
    } else if (gp > 0 && bh === 0 && hw === 0 && mon === 0 && dead === 0) {
      legend = "站点基线来自 Globalping 全球探针（含中国大陆）的定期多视点测速（archive 下载），仅作参考；有本机实测时优先展示本机结果（非站点基线）。";
      faq = "基线是 Globalping 探针（含中国大陆）定期多视点测的快照（archive 下载），可能已经过期；本机一键测速结果只保存在当前浏览器里，仅代表你当前网络下的一次采样。" + keepRule;
    } else if (mon > 0 && gp === 0 && bh === 0 && hw === 0 && other === 0) {
      legend = "站点基线来自 Cloudflare 单点预检（5 分钟一次，raw 与 archive 分开判定），单点结论待 Globalping 多视点验证，仅作参考；有本机实测时优先展示本机结果（非站点基线）。";
      faq = "基线是 Cloudflare 单点预检的快照（单点视点，非多视点验证），raw 与 release/archive 分别记 ok/fail；可能已经过期。本机一键测速结果只保存在当前浏览器里，仅代表你当前网络下的一次采样。" + keepRule;
    } else if (bh > 0 && gp === 0 && hw === 0 && mon === 0 && other === 0 && dead === 0) {
      legend = "站点基线来自构建主机（作者/CI 网络）的单视点测速，仅作参考；有本机实测时优先展示本机结果（非站点基线）。";
      faq = "基线是构建时单视点探测的快照，可能已经过期；本机一键测速结果只保存在当前浏览器里，仅代表你当前网络下的一次采样。" + keepRule;
    } else if (gp === 0 && bh === 0 && hw === 0 && mon === 0 && other === 0) {
      // No usable baseline from any recognized source.
      legend = "站点基线暂无有效测量（" + dead + " 个镜像均失败/未测）；有本机实测时优先展示本机结果（非站点基线）。";
      faq = "基线无有效测量，可能已经过期；本机一键测速结果只保存在当前浏览器里，仅代表你当前网络下的一次采样。" + keepRule;
    } else {
      const parts = [];
      if (gp > 0) parts.push("Globalping 多视点（含 archive， " + gp + " 个镜像）");
      if (mon > 0) parts.push("Cloudflare 单点预检（待多视点验证，" + mon + " 个镜像）");
      if (hw > 0) parts.push("hiwiki 快照（" + hw + " 个镜像）");
      if (bh > 0) parts.push("构建主机单视点（" + bh + " 个镜像）");
      const who = parts.join("，") || "无有效基线来源";
      const deadPart = dead > 0 ? "；另有 " + dead + " 个镜像无有效基线（失败/限流/未测，不参与排序）" : "";
      legend = "站点基线参考值由 " + who + " 测得" + deadPart + "，仅作参考；有本机实测时优先展示本机结果（非站点基线）。";
      faq = "基线参考值由 " + who + " 测得" + deadPart + "，可能已经过期；本机一键测速结果只保存在当前浏览器里，仅代表你当前网络下的一次采样。" + keepRule;
    }
    const legendEl = document.querySelector(".metric-legend");
    if (legendEl) legendEl.textContent = "延迟 · 越低越好 · 速度 · 越高越好 · 推荐指数 · 越高越好（相对本批候选）。" + legend;
    const subEl = document.querySelector(".section-sub");
    if (subEl) subEl.textContent = sub;
    const faqEl = document.querySelector("#faq-baseline");
    if (faqEl) faqEl.innerHTML = "<strong>可用性随时变化。</strong>" + faq;
  }

  function localSummary(p) {
    if (!p) return "";
    if (p.throttled) {
      return "本机实测被限流" + (p.latencyMs > 0 ? " · 延迟 " + core.formatLatency(p.latencyMs) : "");
    }
    if (!p.reachable) {
      return "本机实测不可达" + (p.error ? "：" + p.error : "");
    }
    if (!p.ok) {
      return "本机实测失败" + (p.error ? "：" + p.error : "");
    }
    if (p.canRead === false) {
      const parts = ["仅确认可达（盲测）"];
      if (p.latencyMs > 0) parts.push("延迟 " + core.formatLatency(p.latencyMs));
      parts.push("浏览器同源策略读不到 HTTP 状态与内容，无法测速");
      return parts.join(" · ");
    }
    const parts = ["本机实测可访问"];
    if (p.latencyMs > 0) parts.push("延迟 " + core.formatLatency(p.latencyMs));
    if (p.canSpeed && p.speedBps > 0) {
      parts.push("速度 " + core.formatSpeed(p.speedBps));
    } else if (p.latencyMs > 0) {
      parts.push(p.speedError || "跳过速度采样");
    }
    return parts.join(" · ");
  }

  // Compact "how fast on MY network" label for a mirror, preferring a fresh
  // local probe and falling back to the baseline (clearly marked) when there
  // is no local measurement yet.
  function rateTextFor(id) {
    const p = state.probes[id];
    if (p) {
      if (p.throttled) return "本机实测被限流";
      if (!p.reachable) return "本机实测不可达";
      if (p.canRead === false) return "本机盲测延迟 " + core.formatLatency(p.latencyMs) + "（读不到 HTTP 状态与内容）";
      if (p.speedBps > 0) return "本机实测速度 " + core.formatSpeed(p.speedBps);
      if (p.latencyMs > 0) return "本机实测延迟 " + core.formatLatency(p.latencyMs) + "（跳过速度采样）";
      return "本机实测可访问";
    }
    const item = state.ranking && state.ranking.items.find(function (x) { return x.mirror.id === id; });
    const b = item && item.baseline;
    if (b) {
      const spd = regionSpeedOf(b);
      if (spd.bps > 0 && spd.ok) return "基线速度 " + core.formatSpeed(spd.bps) + spd.src;
      if (b.latencyMs > 0) return "基线延迟 " + core.formatLatency(b.latencyMs);
    }
    return "无数据";
  }

  // Build a "报告镜像" GitHub issue URL from the visitor's OWN local probe result
  // plus the baseline — so a real-network observation feeds back to the maintainer
  // (a dead mirror that comes back, or a healthy one that drops). Opens the issue
  // creation page prefilled; the visitor just hits submit.
  function reportUrl(id) {
    const m = state.data && state.data.mirrors.find(function (x) { return x.id === id; });
    const p = state.probes[id];
    const b = m && m.baseline;
    const name = m ? (m.name || m.id) : id;
    const verdict = p
      ? (p.reachable ? (p.throttled ? "本机实测限流（但仍可达）" : "本机实测可达/恢复正常") : "本机实测不可达/疑似死亡")
      : "本机实测未测速（主观报告）";
    const title = "报告：" + name + "（" + verdict + "）";
    let body = "## 镜像\n`" + id + "`（" + name + "）\n\n";
    body += "## 访问地区\n" + (state.region || "未知") + "\n\n";
    body += "## 本机实测（浏览器）\n";
    if (p) {
      body += "- 可达：" + (p.reachable ? "是" : "否") + (p.throttled ? "（限流）" : "") + "\n";
      if (p.latencyMs > 0) body += "- 延迟：" + core.formatLatency(p.latencyMs) + "\n";
      if (p.speedBps > 0) body += "- 速度：" + core.formatSpeed(p.speedBps) + "\n";
      body += "- 实测时间：" + (p.at || new Date().toISOString()) + "\n";
    } else {
      body += "- 未测速（用户直接报告）\n";
    }
    body += "\n## 基线（Globalping）\n";
    if (b) {
      body += "- 状态：" + (b.status || "无") + "\n";
      body += "- 健康分：" + (b.healthScore != null ? b.healthScore : "?") + "/100\n";
      body += "- 可靠性：" + (b.reliability != null ? Math.round(b.reliability * 100) + "%" : "无") + "\n";
    } else {
      body += "- 无基线\n";
    }
    body += "\n## 报告时间\n" + new Date().toISOString() + "\n";
    body += "\n> 请维护者核对后：若确认死亡，镜像会进入 7 天冷却后再测；若恢复，会尽快重新验证。\n";
    return "https://github.com/cyqmq/mirrorgate/issues/new?title=" + encodeURIComponent(title) + "&body=" + encodeURIComponent(body);
  }

  // Build the "your network changed the result" line after a local probe
  // re-ranks the recommendation away from the baseline guess.
  function changeNoteText(fromId, fromName, toId, toName) {
    return "实测后推荐由 " + fromName + " 改为 " + toName +
      "：你的网络下 " + fromName + " " + rateTextFor(fromId) +
      "，" + toName + " " + rateTextFor(toId) + "。";
  }

  function goLinkFor(info, id) {
    const link = core.buildGoLink(configuredGoBase(), info, id);
    let href = link.href;
    try {
      href = new URL(link.href, location.href).href;
    } catch (e) { /* keep raw href */ }
    return { kind: link.kind, href: href };
  }

  function scoreBarClass() {
    // 推荐指数 is normalized within the current batch, so a low value means
    // "relatively weakest in this batch", NOT "absolutely bad". Red/yellow bars
    // implied absolute quality; keep the bar length-only (neutral accent).
    return "";
  }

  // Middle-truncate long text for display only: both the scheme/host head
  // and the file tail stay visible, while the copy button always copies the
  // full original command.
  function middleTruncate(text, max) {
    const s = String(text || "");
    if (s.length <= max) return s;
    const head = Math.max(1, Math.ceil((max - 1) * 0.55));
    const tail = Math.max(1, max - 1 - head);
    return s.slice(0, head) + "…" + s.slice(s.length - tail);
  }

  function cmdShortLine(line) {
    const urls = String(line || "").match(/https?:\/\/[^\s"']+/g);
    if (urls && urls.length) {
      // Short form shows the target URL middle-truncated; the tool name is the
      // row label and the full command (flags + filename) expands on click.
      return middleTruncate(urls[urls.length - 1], 34);
    }
    return middleTruncate(String(line || "").trim(), 40);
  }

  function cmdRowHtml(line, idx) {
    const first = (String(line || "").trim().split(/\s+/)[0] || "cmd");
    const shortLine = cmdShortLine(line);
    const needsExpand = shortLine !== String(line || "").trim();
    return '<div class="cmd-row">' +
      '<span class="cmd-label">' + esc(first) + "</span>" +
      '<button type="button" class="cmd-code" data-action="toggle-cmd" aria-expanded="false" title="点击展开完整命令">' +
        '<span class="cmd-short">' + esc(shortLine) + "</span>" +
        '<span class="cmd-full" hidden>' + esc(line) + "</span>" +
        '<span class="cmd-expand-hint" aria-hidden="true">展开</span>' +
      "</button>" +
      '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="cmd" data-cmd-index="' + idx + '" title="复制完整命令"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
    "</div>";
  }

  function renderReco() {
    const area = $("reco-area");
    const info = state.info;

    if (!state.data) {
      if (state.dataError) {
        area.innerHTML = '<div class="reco-fallback">' +
          '<span class="fallback-icon" aria-hidden="true"><svg class="icon"><use href="#i-route"/></svg></span>' +
          '<div class="fallback-body"><h3>镜像目录暂时不可用</h3>' +
          '<p>' + esc(state.dataError) + " 你仍然可以直接打开 GitHub 原链接，或稍后重试加载。</p>" +
          '<div class="fallback-actions">' +
          '<a class="btn btn-primary" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">打开 GitHub 原链接<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
          '<button type="button" class="btn" data-action="copy-direct"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>复制原链接</button>' +
          '<button type="button" class="btn btn-ghost" data-action="retry"><svg class="icon" aria-hidden="true"><use href="#i-refresh"/></svg>重试加载</button>' +
          "</div></div></div>";
        return;
      }
      area.innerHTML = '<div class="empty">正在加载镜像目录，准备候选线路…</div>';
      return;
    }

    const ranking = state.ranking;
    if (!ranking) {
      area.innerHTML = '<div class="empty">暂无可展示的线路。</div>';
      return;
    }

    const usableRows = ranking.items.filter(function (r) { return r.usable; });
    const rec = currentReco();
    if (!rec) {
      const total = ranking.items.length;
      let title, desc;
      if (total === 0) {
        title = "没有镜像声明支持这种链接";
        desc = "目录里 " + state.data.mirrors.length + " 个候选都没有覆盖「" + (core.KIND_LABELS[info.kind] || info.kind) + "」类型的路由。直接使用 GitHub 原链接即可；API 与 CDN 地址本来就不应经过第三方镜像。";
      } else {
        title = "当前没有可用的候选镜像";
        desc = "支持这类链接的 " + total + " 个候选在最近一次基线中都被标记为不可用或被限流。部分镜像可能只对特定网络限流：可以点击“一键测速”在你自己的网络下重试，或直接使用 GitHub。";
      }
      const probeLabel = "一键测速全部 " + total + " 个候选";
      const probeBtn = total > 0
        ? '<button type="button" class="btn btn-ghost" data-action="probe-batch"' + (state.probing ? " disabled" : "") + '><svg class="icon" aria-hidden="true"><use href="#i-bolt"/></svg>' + esc(probeLabel) + "</button>"
        : "";
      area.innerHTML = '<div class="reco-fallback">' +
        '<span class="fallback-icon" aria-hidden="true"><svg class="icon"><use href="#i-shield"/></svg></span>' +
        '<div class="fallback-body"><h3>' + esc(title) + "</h3>" +
        "<p>" + esc(desc) + "</p>" +
        '<div class="fallback-actions">' +
        '<a class="btn btn-primary" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">GitHub 直连<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
        '<button type="button" class="btn" data-action="copy-direct"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>复制原链接</button>' +
        probeBtn +
        "</div></div></div>";
      return;
    }

    const m = rec.mirror;
    const now = Date.now();
    const local = core.localProbe(state.probes, m.id, now);
    const subParts = [core.mirrorKindLabel(m.style)];
    const sources = m.sources || [];
    if (sources.includes("mirrorgate")) subParts.push("本站精选");
    if (sources.includes("hiwiki")) subParts.push("hiwiki 种子");
    if (m.network) subParts.push(m.network);

    const baselineText = baselineSummary(rec.baseline);
    const source = rankSourceInfo(now);
    const localActive = source.active;
    const fullLocal = source.full;
    const localText = local
      ? localSummary(local) + " · 测于 " + core.formatRelative(local.at, now)
      : "尚未本机测速";
    let reasonText;
    if (localActive) {
      if (fullLocal && local) {
        reasonText = "本机已测全部 " + source.local + "/" + source.total + " 个候选，综合得分最高。";
      } else if (local) {
        reasonText = "本机已测 " + source.local + "/" + source.total + " 个候选，该镜像已实测，其余按站点基线。";
      } else {
        reasonText = "本机已测 " + source.local + "/" + source.total + " 个候选，该镜像尚未本机实测。";
      }
    } else {
      reasonText = "按站点基线排序，尚未本机实测。";
    }
    if (rec.health === "ok" && rec.baseline && rec.baseline.verification === "single") {
      reasonText += "仅为单点预检，待多视点验证。";
    } else if (rec.health !== "ok") {
      reasonText += "当前" + (core.STATUS_LABELS[rec.health] || rec.health) + "。";
    }
    if (state.recoCursor > 0) {
      reasonText = "手动切换到第 " + (state.recoCursor + 1) + " 条可用候选（排序第 " + rec.rank + "）。" + reasonText;
    }
    const changed = state.recoChanged && state.recoChanged.toId === rec.mirror.id ? state.recoChanged : null;

    let sourceBadge;
    if (state.probing) {
      sourceBadge = '<span class="badge badge-probing">测速中</span>';
    } else if (localActive) {
      if (local) {
        sourceBadge = '<span class="badge badge-accent">' + (fullLocal
          ? "本机实测 · 全部 " + source.local + "/" + source.total
          : "本机实测 · " + source.local + "/" + source.total) + "</span>";
      } else {
        sourceBadge = '<span class="badge badge-muted">本机已测 ' + source.local + "/" + source.total + "</span>";
      }
    } else {
      sourceBadge = '<span class="badge badge-unmeasured" title="尚未本机实测，当前排序与速度来自站点基线参考值">按基线预估</span>';
    }

    const goAuto = goLinkFor(info, null);
    const primaryHref = safeHttp(rec.url);
    const goHint = goAuto.kind === "worker"
      ? "go. Worker 返回 302：打开时按访问者当前网络再选一次最佳镜像，适合分享给他人。"
      : "静态 go.html 预览：由浏览器读取同一份镜像数据后跳转，仅用于预览，不是服务端 302。";

    const cmdText = core.commandFor(info, rec.url);
    const cmdLines = cmdText ? cmdText.split("\n").filter(function (l) { return l.trim(); }) : [];
    let cmdHtml = "";
    if (cmdLines.length) {
      const moreLines = cmdLines.slice(1);
      cmdHtml = cmdRowHtml(cmdLines[0], 0) +
        (moreLines.length
          ? '<details class="cmd-more"><summary>更多命令（' + moreLines.length + '）</summary><div class="cmd-more-body">' +
            moreLines.map(function (line, i) { return cmdRowHtml(line, i + 1); }).join("") +
            "</div></details>"
          : "");
    }

    // Decision-first CTA: until a full local measurement exists, the primary
    // action runs the fixed-sample probe and then opens the best mirror (the
    // former standalone "smart route" entry, now merged here). Once all
    // candidates are measured locally, the primary action opens directly.
    const poolCount = allProbeMirrors().length;
    let actions;
    if (state.probing) {
      actions = '<button type="button" class="btn btn-primary" disabled>测速中…<svg class="icon" aria-hidden="true"><use href="#i-bolt"/></svg></button>' +
        '<a class="btn" href="' + esc(primaryHref) + '" target="_blank" rel="noopener noreferrer" title="测速进行中：已测结果立即参与排序，完成前其余候选仍按站点基线">打开推荐镜像<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
        '<a class="btn btn-ghost" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">GitHub 直连<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>';
    } else if (fullLocal) {
      actions = '<a class="btn btn-primary" href="' + esc(primaryHref) + '" target="_blank" rel="noopener noreferrer">打开推荐镜像<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
        '<a class="btn btn-ghost" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">GitHub 直连<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>';
    } else {
      const smartTitle = "先测你网络下最快（" + poolCount + " 个可用镜像，每个最多约 256 KB），再跳转；顶部「一键测速」只更新目录、不跳转";
      const lightTitle = "先轻量探活推荐镜像（只测延迟，约几百毫秒）：连得上就打开，连不上自动换下一条可用候选，全失败才走 GitHub 直连";
      const smartBtn = poolCount > 0
        ? '<button type="button" class="btn btn-primary" data-action="smart-route" title="' + esc(smartTitle) + '">测速并打开最快的<svg class="icon" aria-hidden="true"><use href="#i-route"/></svg></button>'
        : "";
      // Default path: 打开推荐镜像 does a light latency probe first (never a
      // blind "click → spin → leave"), so a stale baseline guess is caught
      // before navigation instead of dumping the visitor on a dead line.
      const openBtn = poolCount > 0
        ? '<button type="button" class="btn" data-action="open-light" title="' + esc(lightTitle) + '">打开推荐镜像<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></button>'
        : '<a class="btn btn-primary" href="' + esc(primaryHref) + '" target="_blank" rel="noopener noreferrer">打开推荐镜像<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>';
      actions = smartBtn + openBtn +
        '<a class="btn btn-ghost" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">GitHub 直连<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>';
    }

    // "换一条线路": the scored recommendation can still be unusable in practice
    // (a blind probe only proves the host *answered* — e.g. a Cloudflare
    // 1027/403 page), so let the visitor walk through the remaining usable
    // candidates instead of being stuck on a broken line.
    let switchRow = "";
    if (usableRows.length > 1) {
      switchRow = '<div class="reco-switch">' +
        '<button type="button" class="btn btn-sm btn-ghost" data-action="switch-line" title="当前线路不可用时（如被 1027/403/超时等拦截），切换到下一条可用候选">换一条线路<svg class="icon" aria-hidden="true"><use href="#i-refresh"/></svg></button>' +
        (state.recoCursor > 0
          ? '<button type="button" class="btn btn-sm btn-ghost" data-action="switch-reset" title="回到得分最高的推荐线路">回到推荐</button>'
          : "") +
        '<span class="switch-note">' + (state.recoCursor > 0
          ? "已切换：第 " + (state.recoCursor + 1) + " 条可用候选 / 共 " + usableRows.length + " 条"
          : "按当前策略排序，共 " + usableRows.length + " 条可用候选") + "</span>" +
        "</div>";
    }

    area.innerHTML =
      '<div class="reco">' +
        '<div class="reco-title">' +
          '<span class="reco-name">' + esc(m.name || m.host || m.id) + "</span>" +
          editBadge(m.priority) +
          '<span class="reco-sub">' + esc(subParts.join(" · ")) + "</span>" +
        "</div>" +
        '<div class="reco-top">' +
          '<span class="reco-label">' + (state.recoCursor > 0 ? "候选线路" : "推荐线路") + "</span>" +
          (state.recoCursor > 0 ? '<span class="badge badge-muted">手动切换 · 第 ' + (state.recoCursor + 1) + " 条可用</span>" : "") +
          baselinePillHtml(rec.health, rec.baseline, rec.kind, !!local) +
          '<span class="badge badge-muted reco-rank">#' + rec.rank + " / " + ranking.items.length + "</span>" +
          (rec.pageUnverified ? '<span class="badge badge-unmeasured" title="仓库/网页、Git、Gist 尚无监测站实测，当前按该镜像的下载能力（archive/raw 桶）代理路由——仍会走镜像，但若它不提供仓库/网页会 404，请以 GitHub 直连为备选">' + esc(core.KIND_LABELS[rec.kind] || rec.kind) + " 未分测</span>" : "") +
          '<span class="reco-score" title="推荐指数：在本批已测/基线候选内相对归一，不代表全网绝对最快"><span class="reco-score-label">推荐指数</span> <strong>' + rec.score100 + "</strong><small class=\"reco-scale\">/ 100</small><span class=\"score-bar\" aria-hidden=\"true\"><i class=\"" + scoreBarClass(rec.score100) + "\" style=\"width:" + rec.score100 + "%\"></i></span></span>" +
          sourceBadge +
        "</div>" +
        '<div class="urlbar">' +
          "<code>" + esc(primaryHref) + "</code>" +
          '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="url" title="复制推荐镜像链接"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
        "</div>" +
        '<div class="reco-actions">' +
          actions +
        "</div>" +
        switchRow +
        (changed ? '<div class="reco-change">' + esc(changed.text) + "</div>" : "") +
        (cmdHtml ? '<div class="reco-cmd">' + cmdHtml + "</div>" : "") +
        '<div class="golink-row" title="' + esc(goHint) + '">' +
          '<span class="golink-label">分享链接</span>' +
          '<span class="golink-code">' + esc(goAuto.href) + "</span>" +
          '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="go" title="复制分享链接"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
        "</div>" +
        '<div class="reco-meta">' +
          '<div class="meta-item"><span class="meta-label" title="该镜像声明支持的链接类型，及当前实测可用性：raw 与 release/archive 分开判定（monitor 分测）；仓库/网页、Git、Gist 尚无监测站实测，按下载能力代理路由并标为未验证">能用什么</span><span class="meta-val kind-list">' + kindCapability(m) + "</span></div>" +
          '<div class="meta-item"><span class="meta-label" title="该镜像模板能代理的 GitHub 主机：github.com（网页/发布/归档/Git）、raw.githubusercontent.com（原始文件）、codeload.github.com、gist.github.com。api.github.com 不在代理范围（直连）">代理主机</span><span class="meta-val kind-list">' + proxyHostTags(m) + "</span></div>" +
          '<div class="meta-item"><span class="meta-label" title="浏览器能否直接 fetch 读取该镜像内容：镜像响应带 Access-Control-Allow-Origin 时才能绕过 CORS；否则本页的本机实测只能确认可达、读不到内容">浏览器直读</span><span class="meta-val kind-list">' + corsBadge(m) + "</span></div>" +
          '<div class="meta-item"><span class="meta-label" title="授权用户浏览器的实测汇总：样本数、可用率、可达率、中位延迟，作为辅助健康/延迟信号，不覆盖下载权威基线（术语见 FAQ）">众包实测</span><span class="meta-val kind-list">' + (crowdBadge(m) || '<span class="host-tag is-unknown" title="尚无授权用户上传的实测样本">暂无众包样本</span>') + "</span></div>" +
          '<div class="meta-item"><span class="meta-label" title="' + esc(baselineSourcePhrase(rec.baseline && rec.baseline.source)) + '">站点基线</span><span class="meta-val">' + esc(baselineText) + "</span></div>" +
          '<div class="meta-item"><span class="meta-label" title="本机实测 = 你的浏览器用仓库固定样本实测，非站点基线；长期缓存在当前浏览器，仅当该镜像站点基线更新时由新基线替换">本机实测</span><span class="meta-val">' + esc(localText) + "</span></div>" +
          '<div class="meta-item"><span class="meta-label">为何推荐</span><span class="meta-val">' + esc(reasonText) + "</span></div>" +
        "</div>" +
      "</div>";
  }

  function renderRecoDirectOnly() {
    const info = state.info;
    let title, desc;
    if (info.directReason === "cdn") {
      title = "GitHub CDN 地址，直接访问即可";
      desc = "这个链接由 GitHub 自己的 CDN（objects / release-assets 等）提供，第三方镜像通常不支持，也不应该改写它。请直接打开原链接。";
    } else {
      title = "这不是 GitHub 地址，直接打开原链接";
      desc = "MirrorGate 只路由 GitHub 公开链接（github.com、raw.githubusercontent.com、codeload.github.com 等）。为了避免成为任意站点的开放重定向入口，这个地址不会生成镜像线路或 go 短链。";
    }
    $("reco-area").innerHTML =
      '<div class="reco-fallback">' +
        '<span class="fallback-icon" aria-hidden="true"><svg class="icon"><use href="#i-shield"/></svg></span>' +
        '<div class="fallback-body"><h3>' + esc(title) + "</h3>" +
        "<p>" + esc(desc) + "</p>" +
        '<div class="fallback-actions">' +
        '<a class="btn btn-primary" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">打开原链接<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
        '<button type="button" class="btn" data-action="copy-direct"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>复制原链接</button>' +
        "</div>" +
        '<p class="fallback-extra">已拒绝内嵌用户名/密码的链接；不会把非白名单域名交给任何镜像或 Worker。</p>' +
        "</div>" +
      "</div>";
  }

  /* ---------- Candidate rows ---------- */

  function localLatencyCell(p) {
    let cls = "m-local";
    let text;
    if (p.throttled) {
      cls += " is-bad";
      text = (p.latencyMs > 0 ? core.formatLatency(p.latencyMs) + "（限流）" : "限流");
    } else if (!p.reachable) {
      cls += " is-bad";
      text = p.ctSuspect ? "CT 可疑" : "不可达";
    } else if (!p.ok && p.status > 0) {
      cls += " is-bad";
      text = "HTTP " + p.status;
    } else if (!p.ok) {
      cls += " is-bad";
      text = "失败";
    } else {
      text = core.formatLatency(p.latencyMs);
    }
    return '<span class="' + cls + '">' + esc(text) + "</span>";
  }

  function localSpeedCell(p) {
    if (p.canSpeed && p.speedBps > 0) {
      return '<span class="m-local" title="' + esc("本机实测速度：采样 " + probeLib.SPEED_MAX_BYTES / 1024 + " KiB 固定样本范围内，非站点基线") + '">' + esc(core.formatSpeed(p.speedBps)) + "</span>";
    }
    if (p.throttled) return '<span class="m-local is-bad">限流</span>';
    if (!p.reachable) return '<span class="m-local is-bad">' + (p.ctSuspect ? "CT 可疑" : "不可达") + "</span>";
    if (!p.ok) return '<span class="m-local is-bad">失败</span>';
    // Reachable but no speed sample (browser saveData / 2g / 3g skipped the
    // speed request, or the mirror does not permit a browser speed read).
    // Do not label this "未测速": latency WAS measured locally. Show "仅延迟"
    // and explain in the tooltip that scoring falls back to the baseline speed.
    const reason = p.speedError || "本机只测了延迟，跳过速度采样";
    return '<span class="m-local is-muted" title="' + esc("本机未采样速度：" + reason + "；速度列对照与综合得分按站点基线参考") + '">仅延迟</span>';
  }

  function candHref(url) {
    return safeHttp(url);
  }

  function candRowHtml(item, now, recoId) {
    const m = item.mirror;
    const base = item.baseline;
    const shownProbe = core.localProbe(state.probes, m.id, now);

    const sourceBadges = [];
    if (shownProbe) sourceBadges.push('<span class="badge badge-local" title="来自当前浏览器用固定样本的本机实测，非站点基线">本机实测</span>');
    if (shownProbe && shownProbe.ctSuspect) {
      sourceBadges.push('<span class="badge badge-unmeasured" title="本机浏览器连不上（非超时），但服务端基线/预检显示该镜像可达——可能因证书透明度(CT)策略被浏览器拒绝（如 ERR_CERTIFICATE_TRANSPARENCY_REQUIRED），或浏览器侧证书/网络问题。可在其它网络环境复测确认。">CT 可疑</span>');
    }
    const sources = m.sources || [];
    if (sources.includes("mirrorgate")) sourceBadges.push('<span class="badge badge-accent">本站精选</span>');
    if (sources.includes("hiwiki")) sourceBadges.push('<span class="badge">hiwiki</span>');
    sourceBadges.push('<span class="badge badge-muted">' + esc(core.mirrorKindLabel(m.style)) + "</span>");

    const name = m.name || m.host || m.id;
    const hostExtra = m.host && String(m.host).toLowerCase() !== String(name).toLowerCase()
      ? '<span class="cand-host">' + esc(m.host) + "</span>"
      : "";
    const net = [m.network, m.region].filter(Boolean).join(" · ");

    // Region-aware baseline reference: the visitor's region metrics when the
    // data has a per-region breakdown, else the national ones.
    const rb = regionBaseline(base);
    const baseLatMs = rb && rb.latencyOk && rb.latencyMs > 0 ? rb.latencyMs : (base && base.latencyMs > 0 ? base.latencyMs : 0);
    const baseSpd = rb && rb.speedOk && rb.speedBps > 0 ? rb.speedBps : (base && base.speedBps > 0 ? base.speedBps : 0);
    const baseLat = baseLatMs > 0 ? core.formatLatency(baseLatMs) : "—";
    const baseSpeed = baseSpd > 0 ? core.formatSpeed(baseSpd) : (base && base.speedFallback ? "仅延迟" : "—");

    const baseSub = shownProbe
      ? "本机实测 · 测于 " + core.formatRelative(shownProbe.at)
      : (base
          ? "基线 " + (base.partial ? partialLabel(base) : (core.STATUS_LABELS[base.status] || base.status || "未探测")) +
            (base.verification === "single" ? " · 单点待验证" : "") +
            (base.source === "hiwiki" ? " · hiwiki 快照" : " · " + core.formatRelative(base.checkedAt))
          : "无基线数据");

    const probeDisabled = state.probing ? " disabled" : "";
    const probeTitle = "在当前浏览器探测此镜像：约 256 KB/个（很小流量）";

    const localLat = shownProbe ? localLatencyCell(shownProbe) : "";
    const localSpeed = shownProbe ? localSpeedCell(shownProbe) : "";
    const latRef = shownProbe ? '<span class="m-ref">基线 ' + esc(baseLat) + "</span>" : "";
    const speedRef = shownProbe ? '<span class="m-ref">基线 ' + esc(baseSpeed) + "</span>" : "";

    return '<article class="cand-row" data-id="' + esc(m.id) + '"' + (recoId === m.id ? ' data-reco="true"' : "") + ">" +
      '<div class="cand-rank">#' + item.rank + "</div>" +
      '<div class="cand-main">' +
        '<div class="cand-name">' + (recoId === m.id ? '<span class="badge badge-accent"><svg class="icon" aria-hidden="true"><use href="#i-star"/></svg>推荐</span> ' : "") + esc(name) + "</div>" +
        '<div class="cand-meta">' + sourceBadges.join("") + editBadge(m.priority) + (base && !shownProbe ? baselineVerificationBadge(base) : "") + hostExtra + (net ? "<span>" + esc(net) + "</span>" : "") + "</div>" +
      "</div>" +
      '<div class="health-cell">' +
        baselinePillHtml(item.health, base, item.kind, !!shownProbe) +
        '<span class="cell-sub">' + esc(baseSub) + "</span>" +
      "</div>" +
      '<div class="metric-cell metric-latency" title="延迟越低越好。本机实测=你的浏览器用固定样本实测（非站点基线）；基线=' + baselineSourcePhrase(m.baseline && m.baseline.source) + '">' +
        '<span class="m-label">延迟 <small class="m-dir">↓</small></span>' +
        (shownProbe
          ? '<span class="m-main">' + localLat + "</span>" + latRef
          : '<span class="m-main is-ref">' + esc(baseLat) + " <small>参考</small></span>") +
      "</div>" +
      '<div class="metric-cell metric-speed" title="下载速度越高越好。本机实测=你的浏览器用固定样本实测（非站点基线）；基线=' + baselineSourcePhrase(m.baseline && m.baseline.source) + '">' +
        '<span class="m-label">速度 <small class="m-dir">↑</small></span>' +
        (shownProbe
          ? '<span class="m-main">' + localSpeed + "</span>" + speedRef
          : '<span class="m-main is-ref">' + esc(baseSpeed) + " <small>参考</small></span>") +
      "</div>" +
      '<div class="score-cell" title="推荐指数：越高越好（相对本批候选归一，不含编辑偏好）"><span class="score-num">' + item.score100 + "<small>指数</small></span><span class=\"score-bar\" aria-hidden=\"true\"><i class=\"" + scoreBarClass(item.score100) + "\" style=\"width:" + item.score100 + "%\"></i></span></div>" +
      '<div class="row-actions">' +
        '<a class="btn btn-sm btn-open" href="' + esc(candHref(item.url)) + '" target="_blank" rel="noopener noreferrer" title="在新标签页打开镜像链接">打开</a>' +
        '<button type="button" class="btn btn-sm" data-action="copy-cand" data-id="' + esc(m.id) + '" title="复制镜像链接">复制</button>' +
        '<button type="button" class="btn btn-sm" data-action="probe-cand" data-id="' + esc(m.id) + '" title="' + esc(probeTitle) + '"' + probeDisabled + ">测速</button>" +
        '<button type="button" class="btn btn-sm btn-ghost" data-action="report" data-id="' + esc(m.id) + '" title="报告该镜像死亡/恢复（自动带上你的实测结果）">报告</button>' +
      "</div>" +
    "</article>";
  }

  function renderCandidates() {
    const list = $("candidate-list");
    const metaEl = $("ranking-meta");
    const toggleWrap = $("toggle-wrap");
    const toggleBtn = $("toggle-candidates");
    const ranking = state.ranking;
    if (!ranking || !state.info || state.info.directOnly) {
      list.innerHTML = "";
      toggleWrap.hidden = true;
      return;
    }
    const items = ranking.items;
    const label = core.KIND_LABELS[state.info.kind] || state.info.kind;
    metaEl.textContent = "「" + label + "」类型 · 支持该类型的候选 " + items.length + " 个（当前可用 " + ranking.usableCount + " 个" +
      (ranking.localUsedCount > 0
        ? (ranking.localUsedCount >= items.length ? "，全部为本机实测" : "，其中本机实测 " + ranking.localUsedCount + " 个")
        : "，尚未本机实测") +
      "）· 实际策略「" + ranking.strategyLabel + "」";
    if (!items.length) {
      list.innerHTML = '<div class="empty">没有候选镜像声明支持「' + esc(label) + "」类型的链接。可直接使用下方 GitHub 直连。</div>";
      toggleWrap.hidden = true;
      return;
    }
    const visible = state.showAll ? items : items.slice(0, LIST_PREVIEW_LIMIT);
    const now = Date.now();
    const recoId = ranking.recommended ? ranking.recommended.mirror.id : "";
    list.innerHTML = visible.map(function (item) { return candRowHtml(item, now, recoId); }).join("");

    if (items.length > LIST_PREVIEW_LIMIT) {
      toggleWrap.hidden = false;
      toggleBtn.textContent = state.showAll
        ? "收起，只显示前 " + LIST_PREVIEW_LIMIT + " 个候选"
        : "展开其余 " + (items.length - LIST_PREVIEW_LIMIT) + " 个候选（含降级、限流与不可用）";
    } else {
      toggleWrap.hidden = true;
    }
  }

  function renderDirectRow() {
    const el = $("direct-row");
    const info = state.info;
    const data = state.data;
    if (!info || info.directOnly || !data) {
      el.innerHTML = "";
      return;
    }
    const db = data.direct && data.direct.baseline ? data.direct.baseline : null;
    const status = db && db.status ? db.status : "unknown";
    const meta = baselineSummary(db) + " · 不经过任何第三方镜像";
    el.innerHTML = '<div class="direct-inner">' +
      '<div class="direct-main">' +
        '<div class="direct-name">GitHub 直连 ' + pillHtml(status) + "</div>" +
        '<div class="direct-meta">' + esc(meta) + "</div>" +
      "</div>" +
      '<div class="direct-actions">' +
        '<a class="btn btn-sm btn-ghost" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">打开原链接<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
        '<button type="button" class="btn btn-sm btn-ghost" data-action="copy-direct"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg>复制原链接</button>' +
      "</div>" +
    "</div>";
  }

  /* ---------- Probe controls ---------- */

  function renderProbeControls() {
    const triggers = Array.prototype.slice.call(document.querySelectorAll("[data-probe-trigger]"));
    const cancels = Array.prototype.slice.call(document.querySelectorAll("[data-probe-cancel]"));
    const statusEl = $("probe-status");
    const progress = $("probe-progress");
    if (!statusEl) return;

    const poolCount = allProbeMirrors().length;
    const enabled = !state.probing && !!state.data && poolCount > 0;
    const title = state.probing
      ? "正在测速中"
      : (!state.data
          ? "镜像目录尚未加载完成，暂时无法测速"
          : (poolCount === 0
              ? "没有可探测的候选镜像"
              : "用你的浏览器实测仓库中的固定样本，覆盖全部 " + poolCount + " 个可用镜像（每个最多约 256 KB，合计最多" + probeBudgetText(poolCount) + "；结果长期保存在当前浏览器，对应镜像站点基线更新时由新基线替换）"));
    triggers.forEach(function (btn) {
      btn.disabled = !enabled;
      btn.title = title;
      const labelEl = btn.querySelector("[data-probe-label]");
      if (labelEl) labelEl.textContent = state.probing ? "测速中…" : "一键测速";
    });
    cancels.forEach(function (cancel) { cancel.hidden = !state.probing; });
    const clearBtn = $("probe-clear");
    if (clearBtn) {
      clearBtn.hidden = Object.keys(state.probes || {}).length === 0;
      clearBtn.disabled = state.probing;
    }
    const conn = connectionInfo();
    const forceInput = $("probe-force-speed");
    if (forceInput) {
      forceInput.hidden = !conn.skipSpeed;
      forceInput.disabled = state.probing;
    }
    const forceOn = !!(forceInput && forceInput.getAttribute("aria-checked") === "true");
    const connEl = $("probe-conn");
    if (connEl) {
      if (conn.skipSpeed) {
        connEl.hidden = false;
        connEl.textContent = "当前浏览器判定跳过速度采样：" + conn.reason +
          (conn.details ? "（API 返回值：" + conn.details + "）" : "") +
          "。" + (forceOn
            ? "「仍要采样速度」开关已打开，本次会强制采样（全部镜像合计最多" + probeBudgetText(poolCount) + "）。"
            : "默认只测延迟、不采样速度；打开「仍要采样速度」开关可强制采样（全部镜像合计最多" + probeBudgetText(poolCount) + "）。");
        connEl.title = "判定来源：浏览器 Network Information API（navigator.connection）。仅当 saveData=true，或 effectiveType 为 slow-2g/2g/3g 时跳过速度采样；不是站点设置，也不是根据镜像延迟推断的。";
      } else {
        connEl.hidden = true;
        connEl.textContent = "";
      }
    }
    const trustProbe = $("trust-probe");
    if (trustProbe && poolCount > 0) {
      trustProbe.textContent = "一键测速只在你点击后触发，用仓库固定样本实测全部可用镜像";
      trustProbe.title = "每个镜像最多约 256 KB 速度样本（当前 " + poolCount + " 个，合计最多" + probeBudgetText(poolCount) +
        "）；浏览器省流模式或报告 2G/3G 时跳过速度采样，流量更少。结果长期保存在当前浏览器，仅当该镜像站点基线更新时替换。";
    }
    if (progress) {
      if (state.probing) {
        progress.hidden = false;
        progress.max = Math.max(1, state.progress.total || 1);
        progress.value = state.progress.done || 0;
      } else {
        progress.hidden = true;
        progress.value = 0;
      }
    }
    statusEl.title = probeNoteText();

    if (state.probing) {
      statusEl.textContent = "正在一键测速 " + state.progress.done + "/" + state.progress.total + "…（可随时停止）";
    } else if (state.probeStatusText) {
      statusEl.textContent = state.probeStatusText;
    } else if (state.data && state.info && !state.info.directOnly && state.ranking) {
      const info = rankSourceInfo();
      if (info.active) {
        statusEl.textContent = "本机实测已生效（" + info.local + "/" + info.total + " 个候选）";
      } else {
        statusEl.textContent = "尚未测速 · 当前按站点基线";
      }
    } else if (state.data) {
      const now = Date.now();
      let localCount = 0;
      for (const m of allProbeMirrors()) {
        if (core.localProbe(state.probes, m.id, now)) localCount += 1;
      }
      if (!poolCount) {
        statusEl.textContent = "没有可探测的可用镜像";
      } else if (localCount > 0) {
        statusEl.textContent = "本机已有 " + localCount + "/" + poolCount + " 个镜像的实测结果";
      } else {
        statusEl.textContent = "尚未测速 · 当前按站点基线";
      }
    } else {
      statusEl.textContent = "";
    }

    renderRankSource();
  }

  function setProbeStatus(text) {
    state.probeStatusText = text || "";
    const el = $("probe-status");
    if (el) el.textContent = state.probeStatusText;
  }

  function clearLocalProbes() {
    if (state.probing) {
      toast("测速进行中，请先停止再清除本机结果。", "error");
      return;
    }
    state.probes = {};
    state.baselineReplacedIds = new Set();
    state.probeStatusText = "";
    state.recoChanged = null;
    try { window.localStorage.removeItem(probeLib.STORAGE_KEY); } catch (e) { /* storage may be blocked */ }
    rerankAndRender();
    renderDirectory();
    renderProbeControls();
    toast("已清除本机测速结果，恢复站点基线展示。");
  }

  function skipReason(id, now) {
    const p = state.probes[id];
    if (!p) return "";
    if (p.throttled && now - p.at < core.LOCAL_BACKOFF_MS) return "backoff";
    if (now - p.at < RECENT_SKIP_MS) return "recent";
    return "";
  }

  async function startLocalProbe() {
    if (state.probing) return;
    if (!state.data) return;
    const pool = allProbeMirrors();
    if (!pool.length) {
      setProbeStatus("没有可探测的候选镜像（仓库固定样本未被任何在线镜像支持）。");
      return;
    }
    const now = Date.now();
    const targets = [];
    let skippedBackoff = 0;
    for (const m of pool) {
      const reason = skipReason(m.id, now);
      if (reason === "backoff") {
        skippedBackoff += 1;
        continue;
      }
      if (reason === "recent") continue;
      targets.push(m.id);
    }
    if (!targets.length) {
      setProbeStatus(skippedBackoff > 0
        ? "全部 " + pool.length + " 个可用镜像刚刚探测过，或正处于限流冷却（10 分钟）中，暂不重复请求；已有本机结果长期保留。"
        : "全部 " + pool.length + " 个可用镜像刚刚探测过（1 分钟内），已有本机结果长期保留。");
      return;
    }
    setProbeStatus("正在一键测速全部 " + targets.length + " 个可用镜像…");
    renderProbeControls();
    await runProbes(targets, "all");
  }

  /**
   * Smart route: probe every usable mirror from THIS visitor's browser with the
   * fixed samples (reusing cached local results indefinitely until the mirror's
   * baseline changes, and never hitting backoff mirrors), then jump straight to
   * the highest-scoring mirror.
   */
  // Smart route destination: among usable candidates prefer one whose speed
  // was actually measured locally. A latency-only opaque probe cannot confirm
  // download/speed, so it must not be pushed as the "fastest" mirror while any
  // speed-measured candidate exists.
  function smartRoutePick(ranking) {
    const items = ranking && ranking.items ? ranking.items : [];
    const usable = items.filter(function (it) { return it.usable; });
    if (!usable.length) return null;
    const measured = usable.filter(function (it) { return it.localSpeedMeasured; });
    return measured.length ? measured[0] : usable[0];
  }

  async function smartRoute() {
    if (state.probing) {
      toast("正在测速中，请稍候再试。");
      return;
    }
    if (!state.info) {
      handleRoute({ scroll: false });
      if (!state.info) return;
    }
    if (state.info.directOnly) {
      window.location.href = state.info.full;
      return;
    }
    if (goDown()) {
      toast("短链服务当前不可用（可能被限流），已改用 GitHub 直连。", "ok");
      window.location.href = state.info.full;
      return;
    }
    if (!state.data || !state.ranking) {
      toast("镜像目录尚未就绪，请稍候再试。", "error");
      return;
    }
    const pool = allProbeMirrors();
    const now = Date.now();
    const need = [];
    for (const item of pool) {
      if (core.localProbe(state.probes, item.id, now)) continue;
      if (skipReason(item.id, now) === "backoff") continue;
      need.push(item.id);
    }
    if (need.length) {
      setProbeStatus("测速并打开：正在按你的网络实测全部 " + pool.length + " 个可用镜像（待测 " + need.length + " 个）…");
      renderProbeControls();
      await runProbes(need, "smart");
      if (!state.info) return;
      rerankAndRender();
    }
    const rec = smartRoutePick(state.ranking);
    // Never navigate to a non-https target (defense-in-depth): a crafted mirror
    // base could otherwise become a javascript:/data: navigation.
    const dest = safeHttp((rec && rec.url) || "", state.info.full);
    const backHint = " 如果打不开，请返回本页换其它镜像或 GitHub 直连。";
    let navDelay = 1500;
    if (rec) {
      const name = rec.mirror.name || rec.mirror.host || rec.mirror.id;
      const changed = state.recoChanged && state.recoChanged.toId === rec.mirror.id ? state.recoChanged : null;
      if (changed) {
        // The visitor's own network overturned the baseline guess: show the
        // before/after comparison and give it enough time to read.
        toast(changed.text + " 正在打开" + name + "…" + backHint, "ok", 3200);
        navDelay = 2400;
      } else if (rec.localSpeedMeasured) {
        toast("已选择 " + name + "（本机实测速度 " + core.formatSpeed(rec.speedBps) + "），正在打开…" + backHint, "ok", 3000);
      } else {
        const speedNote = rec.speedBps > 0
          ? "本机仅测得延迟，速度按站点基线参考 " + core.formatSpeed(rec.speedBps) + "（本机跳过速度采样）"
          : "本机仅测得延迟，跳过速度采样";
        toast("已选择 " + name + "（" + speedNote + "），正在打开…" + backHint, "ok", 3400);
        navDelay = 2400;
      }
    } else {
      toast("已选择 GitHub 直连，正在打开…", "ok");
    }
    setTimeout(function () { window.location.href = dest; }, navDelay);
  }

  // Light-weight "打开推荐镜像": instead of blindly following a possibly stale
  // baseline guess, latency-probe the usable candidates in ranking order and
  // open the first one that answers; only if every candidate fails do we fall
  // back to GitHub direct. Never samples speed, never probes the whole catalog.
  async function openRecommendedLight() {
    if (state.probing) {
      toast("正在测速中，请稍候再试。");
      return;
    }
    if (!state.info) {
      handleRoute({ scroll: false });
      if (!state.info) return;
    }
    if (state.info.directOnly) {
      window.location.href = state.info.full;
      return;
    }
    if (goDown()) {
      toast("短链服务当前不可用（可能被限流），已改用 GitHub 直连。", "ok");
      window.location.href = state.info.full;
      return;
    }
    if (!state.data || !state.ranking) {
      toast("镜像目录尚未就绪，请稍候再试。", "error");
      return;
    }
    const items = (state.ranking.items || []).filter(function (it) { return it.usable && it.mirror; });
    const fallback = safeHttp("", state.info.full);
    if (!items.length) {
      window.location.href = fallback;
      return;
    }
    state.probing = true;
    setProbeStatus("正在轻量探活推荐镜像（仅延迟，按可用候选顺序）…");
    renderProbeControls();
    let opened = null;
    let lastErr = "";
    for (const it of items) {
      const m = it.mirror;
      if (!m || skipReason(m.id, Date.now()) === "backoff") continue;
      let r = null;
      try {
        r = await probeLib.probeOne(m, state.data, core, {
          allowSpeed: false,
          skipSpeedReason: "轻量探活（仅延迟）",
          serverStatus: null,
        });
        r.baseKey = probeLib.baselineKey(m.baseline);
        state.probes[m.id] = r;
      } catch (e) {
        lastErr = String((e && e.message) || e || "");
        continue;
      }
      // A throttled / failed answer (1027/403 page, timeout) is not a usable
      // line; walk to the next candidate.
      if (r && (r.ok || (r.reachable && !r.throttled))) {
        opened = it;
        break;
      }
      lastErr = String(r && (r.error || "") || "");
    }
    probeLib.saveCache(window.localStorage, state.probes);
    rerankAndRender();
    state.probing = false;
    renderProbeControls();
    if (opened) {
      const name = opened.mirror.name || opened.mirror.host || opened.mirror.id;
      const dest = safeHttp((opened.url || ""), fallback);
      toast("已轻量探活并选择 " + name + "（" + core.formatLatency((state.probes[opened.mirror.id] && state.probes[opened.mirror.id].latencyMs) || 0) + "），正在打开… 如果打不开请返回换一条线路。", "ok", 2600);
      setTimeout(function () { window.location.href = dest; }, 1100);
    } else {
      toast("推荐镜像均探活失败" + (lastErr ? "（" + lastErr + "）" : "") + "，已选择 GitHub 直连，正在打开…", "ok", 2800);
      setTimeout(function () { window.location.href = fallback; }, 1200);
    }
  }

  async function probeSingle(id) {
    if (state.probing) return;
    const mirror = state.data && state.data.mirrors.find(function (m) { return m.id === id; });
    if (!mirror) return;
    const reason = skipReason(id, Date.now());
    if (reason === "backoff") {
      toast("这个镜像刚刚返回限流（429/403），冷却中，请约 10 分钟后再试。", "error");
      setProbeStatus("该镜像处于限流冷却中（约 10 分钟），暂不重复请求。");
      return;
    }
    if (reason === "recent") {
      toast("刚刚已探测过这个镜像，已有结果仍然有效。");
      return;
    }
    await runProbes([id], "single");
  }

  async function runProbes(ids, source) {
    if (state.probing) return;
    const data = state.data;
    if (!data) return;
    state.probing = true;
    state.abort = new AbortController();
    const signal = state.abort.signal;
    state.progress = { done: 0, total: ids.length };
    state.probeStatusText = "";
    state.probingIds = new Set(ids);
    // Remember the pre-probe recommendation so we can tell the user when their
    // own network overturns the baseline guess.
    const beforeRec = state.ranking && state.ranking.recommended ? state.ranking.recommended : null;
    const skipInfo = skipSpeedForRun();
    const skipSpeed = skipInfo.skip;
    const queue = ids.slice();
    const mirrorsById = new Map(data.mirrors.map(function (m) { return [m.id, m]; }));
    let completed = 0, okCount = 0, speedCount = 0, throttledCount = 0, failCount = 0, ctSuspectCount = 0;
    const runIds = [];

    rerankAndRender();

    // Server-side curl-like reachability precheck (go. Worker /_precheck), so a
    // mirror that returns a Cloudflare block page (1027/403/429) is marked
    // throttled instead of "盲测可达" during one-click speed test. Best-effort:
    // if the Worker is unreachable the probe falls back to the browser's blind
    // (opaque) latency probe.
    let serverStatus = null;
    try {
      const goBase = configuredGoBase();
      const latencyUrl = data.probeUrls && data.probeUrls.latency;
      if (goBase && latencyUrl) {
        // Only precheck the mirrors this run is about to probe (a single-mirror
        // probe is 1 subrequest, not all 39), so the Worker's per-invocation
        // subrequest budget is never spent on mirrors we are not measuring.
        const precheckUrl = goBase.replace(/\/+$/, "") + "/_precheck?target=" + encodeURIComponent(latencyUrl)
          + "&timeout=3000&ids=" + encodeURIComponent(ids.join(","));
        const pr = await fetch(precheckUrl, { signal: signal, credentials: "omit" });
        if (pr.ok) {
          const pj = await pr.json();
          if (pj && Array.isArray(pj.results)) {
            serverStatus = {};
            for (const e of pj.results) {
              serverStatus[e.id] = { status: e.status, ok: e.ok, ms: e.ms };
            }
          }
        }
      }
    } catch (e) { /* Worker unreachable: browser blind probe is the fallback */ }

    const worker = async function () {
      while (queue.length && !signal.aborted) {
        const id = queue.shift();
        const mirror = mirrorsById.get(id);
        if (!mirror) {
          completed += 1;
          state.progress.done = completed;
          continue;
        }
        let result;
        try {
          result = await probeLib.probeOne(mirror, data, core, {
            signal: signal,
            allowSpeed: !skipSpeed,
            skipSpeedReason: skipInfo.reason,
            serverStatus: serverStatus ? serverStatus[id] : null,
          });
        } catch (err) {
          if (signal.aborted) return;
          result = probeLib.failureResult(mirror, err && err.message ? err.message : "探测失败");
        }
        if (signal.aborted) return;
        // Browser-side connection failure (non-timeout, no response at all)
        // while the server-side precheck / baseline says the mirror IS
        // reachable is the CT-suspect signature: the browser refuses a
        // certificate the server side accepts (Certificate Transparency
        // rejection, or another client-side TLS/certificate problem). A
        // timeout (slow/unresponsive) or a server-side "down" verdict never
        // qualifies — those are not certificate problems.
        if (result.connFailed) {
          const sv = serverStatus ? serverStatus[id] : null;
          const serverReachable = (sv && sv.status >= 200 && sv.status < 400) ||
            (mirror.baseline && (mirror.baseline.status === "ok" || mirror.baseline.status === "degraded"));
          if (serverReachable) {
            result.ctSuspect = true;
            ctSuspectCount += 1;
          }
        }
        // Tie this measurement to the mirror's current baseline fingerprint;
        // a later baseline refresh changes the fingerprint and replaces only
        // this mirror's local result on the next catalog load.
        result.baseKey = probeLib.baselineKey(mirror.baseline);
        state.probes[id] = result;
        runIds.push(id);
        if (state.baselineReplacedIds) state.baselineReplacedIds.delete(id);
        probeLib.saveCache(window.localStorage, state.probes);
        state.probingIds.delete(id);
        completed += 1;
        state.progress.done = completed;
        if (result.ok) okCount += 1;
        else if (result.throttled) throttledCount += 1;
        else failCount += 1;
        if (result.canSpeed) speedCount += 1;
        rerankAndRender();
        renderDirectory();
      }
    };

    const workers = [];
    for (let i = 0; i < Math.min(PROBE_CONCURRENCY, ids.length); i++) workers.push(worker());
    await Promise.all(workers);

    const aborted = signal.aborted;
    state.probing = false;
    state.abort = null;
    state.probingIds = new Set();
    state.progress = { done: completed, total: ids.length };

    // Detect whether the visitor's own network overturned the baseline guess
    // BEFORE re-rendering, so the comparison note appears in the same paint.
    const afterRec = state.ranking && state.ranking.recommended ? state.ranking.recommended : null;
    const afterId = afterRec ? afterRec.mirror.id : null;
    const beforeId = beforeRec ? beforeRec.mirror.id : null;
    if (beforeId && afterId && beforeId !== afterId) {
      const fromName = beforeRec.mirror.name || beforeRec.mirror.host || beforeRec.mirror.id;
      const toName = afterRec.mirror.name || afterRec.mirror.host || afterRec.mirror.id;
      state.recoChanged = {
        fromId: beforeId,
        toId: afterId,
        text: changeNoteText(beforeId, fromName, afterId, toName),
      };
    } else if (state.recoChanged && state.recoChanged.toId !== afterId) {
      // The recommendation drifted away from the previously flagged change.
      state.recoChanged = null;
    }

    rerankAndRender();

    // Crowd-sourced uplift (consent-gated, anonymous, fire-and-forget): upload
    // this run's completed visitor-vantage results as an auxiliary signal. It
    // never blocks the UI, never overwrites the authoritative monitor/Globalping
    // baselines, and is skipped entirely unless the visitor opted in.
    uploadProbeReports(runIds);

    if (aborted) {
      renderDirectory();
      setProbeStatus("已停止本机测速（完成 " + completed + "/" + ids.length + " 个）。已得到的结果已写入本机缓存和镜像目录。");
      return;
    }
    const coverage = rankSourceInfo();
    let msg = (source === "all" ? "一键测速完成 " : (source === "smart" ? "测速并打开完成 " : "本机测速完成 ")) +
      completed + "/" + ids.length + " 个：可用 " + okCount + " 个";
    if (speedCount > 0) msg += "，其中可测速 " + speedCount + " 个";
    if (throttledCount > 0) msg += "，被限流 " + throttledCount + " 个（冷却 10 分钟）";
    if (failCount > 0) msg += "，不可达或失败 " + failCount + " 个";
    if (ctSuspectCount > 0) {
      msg += "；" + ctSuspectCount + " 个镜像本机连不上但服务端可达——可能因证书透明度(CT)策略被浏览器拒绝（详见目录「CT 可疑」标注）";
    }
    if (skipSpeed) {
      msg += "。检测到" + skipInfo.conn.reason + "，本次只测延迟、不采样速度；速度列与综合得分按站点基线参考，结果已写入镜像目录。";
    } else if (coverage.total > 0 && coverage.full) {
      msg += "。全部 " + coverage.total + " 个候选已按本机实测重排并更新镜像目录。";
    } else if (coverage.total > 0) {
      msg += "。已测 " + coverage.local + "/" + coverage.total + " 个候选按本机实测，其余沿用站点基线。";
    } else {
      msg += "。结果已写入镜像目录。";
    }
    setProbeStatus(msg);
    renderDirectory();
    if (source === "single") {
      const r = state.probes[ids[0]];
      if (r) toast("本机测速：" + localSummary(r).replace(/^本机实测/, ""), r.ok ? "ok" : "error");
    }
  }

  /* ---------- Directory ---------- */

  // Per-kind availability chips: a mirror declares what its template supports
  // (m.kinds) and the monitor measures raw + release/archive separately. For
  // download kinds use the measured bucket (release/codeload -> archive);
  // web/git/gist have no monitor measurement yet, so they are shown as
  // 未验证 and (see core.rankCandidates) never recommended for those links.
  function kindCapability(m) {
    const b = m.baseline || null;
    const kr = b && b.kindResults ? b.kindResults : null;
    return (m.kinds || []).map(function (k) {
      let key = k;
      if (key === "release" || key === "codeload") key = "archive";
      const r = kr && kr[key] ? kr[key] : null;
      let s = r ? (r.status || (r.ok ? "ok" : r.throttled ? "throttled" : "failed")) : "unverified";
      if (r && r.status === "unknown") s = "unverified";
      const label = core.KIND_LABELS[k] || k;
      const cls = s === "ok" || s === "degraded" ? "is-ok" : (s === "failed" || s === "throttled" ? "is-bad" : "is-unknown");
      const stateText = s === "ok" || s === "degraded" ? "可用"
        : s === "failed" ? "不可用"
        : s === "throttled" ? "限流" : "未验证";
      const why = s === "unverified"
        ? "；监测站尚无该类型实测，当前按下载能力（archive/raw 桶）代理路由——仍会走镜像，但若该镜像不提供仓库/网页会 404，请以 GitHub 直连为备选"
        : "";
      return '<span class="kind-chip ' + cls + '" title="' + esc(label + "：" + stateText + why) + '">' +
        esc(label) + '<i class="kind-dot" aria-hidden="true"></i></span>';
    }).join("");
  }

  // Which GitHub hosts a mirror actually proxies, derived from the template's
  // kinds declaration and the per-kind measured verdicts. api.github.com is
  // never proxied (routed direct), so it is not listed here.
  const HOST_KIND_MAP = {
    "github.com": ["web", "release", "archive", "git"],
    "raw.githubusercontent.com": ["raw"],
    "codeload.github.com": ["codeload"],
    "gist.github.com": ["gist"],
  };

  function proxyHostTags(m) {
    const b = m.baseline || null;
    const kr = b && b.kindResults ? b.kindResults : null;
    const chips = [];
    for (const host of Object.keys(HOST_KIND_MAP)) {
      const declared = (HOST_KIND_MAP[host] || []).filter(function (k) { return (m.kinds || []).includes(k); });
      if (!declared.length) continue;
      let measured = 0, okCount = 0, badCount = 0;
      for (const k of declared) {
        let key = k;
        if (key === "release" || key === "codeload") key = "archive";
        const r = kr && kr[key] ? kr[key] : null;
        if (!r) continue;
        measured++;
        const s = r.status || (r.ok ? "ok" : r.throttled ? "throttled" : "failed");
        if (s === "ok" || s === "degraded") okCount++;
        else if (s === "failed" || s === "throttled") badCount++;
      }
      let state = "unknown", stText = "未验证";
      if (measured > 0) {
        if (badCount > 0 && okCount > 0) { state = "partial"; stText = "部分可用"; }
        else if (badCount > 0) { state = "bad"; stText = "不可用"; }
        else { state = "ok"; stText = "可用"; }
      }
      const cls = state === "ok" ? "is-ok" : state === "bad" ? "is-bad" : state === "partial" ? "is-partial" : "is-unknown";
      chips.push('<span class="host-tag ' + cls + '" title="' + esc(host + "：" + stText + "（由模板声明的 kind 与该 kind 实测判定）") + '">' +
        esc(host) + '<i class="kind-dot" aria-hidden="true"></i></span>');
    }
    return chips.join("");
  }

  // CORS support for browser reads: the monitor records whether a mirror's
  // response carries Access-Control-Allow-Origin. Without it the console's
  // in-browser probe cannot read the body even when the server is reachable.
  function corsBadge(m) {
    const b = m.baseline || null;
    const kr = b && b.kindResults ? b.kindResults : null;
    let cors = b && b.cors ? b.cors : "";
    if (!cors && kr) {
      const any = Object.keys(kr).map((k) => kr[k]).find((r) => r && r.cors);
      if (any) cors = any.cors;
    }
    if (cors === "yes") return '<span class="host-tag is-ok" title="浏览器可直接 fetch 读取该镜像内容（响应带 Access-Control-Allow-Origin: *）">CORS 支持<i class="kind-dot" aria-hidden="true"></i></span>';
    if (cors === "origin") return '<span class="host-tag is-partial" title="响应带 Access-Control-Allow-Origin，但非通配符，仅特定来源可读">CORS 受限<i class="kind-dot" aria-hidden="true"></i></span>';
    if (cors === "no") return '<span class="host-tag is-bad" title="响应无 Access-Control-Allow-Origin：浏览器 fetch 会被 CORS 拦截，无法在本页直接读取">无 CORS<i class="kind-dot" aria-hidden="true"></i></span>';
    return '<span class="host-tag is-unknown" title="监测站尚未记录 CORS 头">CORS 未验证<i class="kind-dot" aria-hidden="true"></i></span>';
  }

  // Crowd-sourced (visitor-vantage) baseline signal: real users' browsers have
  // measured this mirror. Auxiliary — never overrides the authoritative monitor
  // /Globalping baseline, but surfaces a contradiction (crowd consistently
  // fails a mirror the server side calls usable) as a health check.
  function crowdBadge(m) {
    const c = state.crowd && state.crowd[m.id];
    if (!c || !(c.samples > 0)) return "";
    const okPct = Math.round((c.okRate || 0) * 100);
    const rePct = Math.round((c.reachableRate || 0) * 100);
    const lat = c.p50LatencyMs > 0 ? " · 中位延迟 " + core.formatLatency(c.p50LatencyMs) : "";
    const cls = okPct >= 80 ? "is-ok" : (okPct >= 50 ? "is-partial" : "is-bad");
    const fail = okPct < 50 && c.samples >= 5;
    const title = "众包实测（授权用户浏览器视点）：" + c.samples + " 个样本 · 可用率 " + okPct + "% · 可达率 " + rePct + "%" + lat +
      (fail ? "；众包反馈该镜像对真实用户不可用，但服务端基线判定可用——请以本机实测为准" : "；作为辅助信号并入健康/延迟参考，不覆盖下载权威基线");
    return '<span class="host-tag ' + cls + (fail ? " is-bad" : "") + '" title="' + esc(title) + '">众包 ' + c.samples + ' 样本 · 可用 ' + okPct + '%' + lat + (fail ? "（众包不可用）" : "") + '<i class="kind-dot" aria-hidden="true"></i></span>';
  }

  function directoryStatusOf(m, now) {
    const baseStatus = m.baseline && m.baseline.status ? m.baseline.status : "unknown";
    const p = core.localProbe(state.probes, m.id, now);
    return p ? core.localHealth(p, baseStatus) : baseStatus;
  }

  // Count visible directory results per status filter. Options whose count is
  // zero are hidden (except 全部状态 / 当前可用): a filter that can only ever
  // show an empty list is dead UI. If the currently selected option disappears
  // (e.g. after probing changed a mirror's local status), fall back to all.
  function syncDirStatusOptions(mirrors, now) {
    const sel = $("dir-status");
    if (!sel) return;
    const counts = { all: mirrors.length, usable: 0, ok: 0, degraded: 0, unverified: 0, throttled: 0, blocked: 0, failed: 0, unknown: 0 };
    for (const m of mirrors) {
      if (m.offlineSince) continue;
      const s = directoryStatusOf(m, now);
      if (s === "ok") {
        counts.ok += 1;
        // 单点预检·待验证（黄色）计入「待验证」桶，与本地盲测并列。
        if (isSinglePendingOk(m, now)) counts.unverified += 1;
      }
      else if (s === "degraded") counts.degraded += 1;
      else if (s === "unverified") counts.unverified += 1;
      else if (s === "throttled") counts.throttled += 1;
      else if (s === "failed") counts.failed += 1;
      else counts.unknown += 1;
      if (s === "ok" || s === "degraded") counts.usable += 1;
      if (s === "failed") {
        const bb = m.baseline || {};
        if (isBlockedBaselineError(bb.errorKind, bb.error)) counts.blocked += 1;
      }
    }
    const always = { all: true, usable: true };
    for (const opt of Array.prototype.slice.call(sel.options)) {
      const v = opt.value;
      const hide = !always[v] && !(counts[v] > 0);
      opt.hidden = hide;
      opt.disabled = hide;
    }
    const current = sel.options[sel.selectedIndex];
    if (!current || current.hidden || current.disabled) {
      sel.value = "all";
    }
  }

  function directorySortStatus(s) {
    switch (s) {
      case "ok": return 0;
      case "degraded": return 1;
      case "unverified": return 2;
      case "throttled": return 4;
      case "failed": return 5;
      default: return 3;
    }
  }

  // Verification level of the authoritative baseline: "multi" (Globalping
  // multi-vantage, the only one painted green) sorts first within a health
  // band so "verified" mirrors float to the top instead of drowning in a wall
  // of single-point "pending verification" yellow.
  function baselineVerificationOf(m) {
    return (m && m.baseline && m.baseline.verification) || "";
  }

  function verificationRank(m) {
    const v = baselineVerificationOf(m);
    if (v === "multi") return 0;
    if (v === "single") return 1;
    return 2;
  }

  // True when the directory status is "单点预检·待验证" (baseline single-ok,
  // rendered as the yellow pending pill) — distinct from local 盲测可达.
  function isSinglePendingOk(m, now) {
    return directoryStatusOf(m, now) === "ok" && baselineVerificationOf(m) === "single";
  }

  function directoryBaselineLatency(m) {
    const b = m && m.baseline;
    if (!b) return 0;
    const rb = regionBaseline(b);
    if (rb && rb.latencyOk && rb.latencyMs > 0) return rb.latencyMs;
    return b.latencyMs > 0 ? b.latencyMs : 0;
  }

  function directoryLatencyOf(m, now) {
    const p = core.localProbe(state.probes, m.id, now);
    if (p) {
      if (p.throttled || !p.reachable || !p.ok) return 0;
      return p.latencyMs > 0 ? p.latencyMs : 0;
    }
    return directoryBaselineLatency(m);
  }

  function directoryBaselineSpeed(m) {
    const b = m && m.baseline;
    if (!b) return 0;
    const rb = regionBaseline(b);
    if (rb && rb.speedOk && rb.speedBps > 0) return rb.speedBps;
    return b.speedOk && b.speedBps > 0 ? b.speedBps : 0;
  }

  function directorySpeedOf(m, now) {
    const p = core.localProbe(state.probes, m.id, now);
    if (p) {
      if (p.canSpeed && p.speedBps > 0) return p.speedBps;
      if (p.throttled || !p.reachable || !p.ok) return 0;
      // Latency-only local row: scoring/fallback uses the baseline speed.
      return directoryBaselineSpeed(m);
    }
    return directoryBaselineSpeed(m);
  }

  function renderDirectory() {
    const statsEl = $("dir-stats");
    const countEl = $("dir-count");
    const listEl = $("directory-list");
    statsEl.innerHTML = "";
    if (!state.data) {
      countEl.textContent = "";
      listEl.innerHTML = state.dataError
        ? '<div class="empty">' + esc(state.dataError) + " 请点击上方提示里的“重试加载”。</div>"
        : '<div class="empty">正在加载镜像目录…</div>';
      return;
    }

    const mirrors = state.data.mirrors || [];
    const now = Date.now();
    let ok = 0, degraded = 0, unverified = 0, throttled = 0, failed = 0, unknown = 0, curated = 0, hiwikiOnly = 0, localCount = 0;
    for (const m of mirrors) {
      const s = directoryStatusOf(m, now);
      if (s === "ok") ok += 1;
      else if (s === "degraded") degraded += 1;
      else if (s === "unverified") unverified += 1;
      else if (s === "throttled") throttled += 1;
      else if (s === "failed") failed += 1;
      else unknown += 1;
      const src = m.sources || [];
      if (src.includes("mirrorgate")) curated += 1;
      if (src.includes("hiwiki") && !src.includes("mirrorgate")) hiwikiOnly += 1;
      if (core.localProbe(state.probes, m.id, now)) localCount += 1;
    }
    statsEl.innerHTML =
      '<span class="stat-chip"><strong>' + mirrors.length + "</strong>个镜像</span>" +
      '<span class="stat-chip is-accent" title="当前展示结果（有本机实测按本机实测，否则按站点基线）为可用或部分可用；盲测可达未验证，不计入当前可用"><strong>' + (ok + degraded) + "</strong>当前可用</span>" +
      (localCount > 0 ? '<span class="stat-chip" title="目录中已展示本机实测结果（非站点基线）的镜像"><strong>' + localCount + "</strong>本机实测</span>" : "") +
      (unverified > 0 ? '<span class="stat-chip is-warn" title="浏览器只能做不透明（no-cors）延迟探测：确认镜像有网络响应，但读不到 HTTP 状态与内容，因此不判定为可用"><strong>' + unverified + "</strong>盲测可达</span>" : "") +
      '<span class="stat-chip"><strong>' + curated + "</strong>本站精选</span>" +
      '<span class="stat-chip"><strong>' + hiwikiOnly + "</strong>hiwiki 种子</span>" +
      (throttled > 0 ? '<span class="stat-chip is-warn"><strong>' + throttled + "</strong>暂时限流</span>" : "") +
      (failed > 0 ? '<span class="stat-chip is-bad"><strong>' + failed + "</strong>不可用</span>" : "") +
      (unknown > 0 ? '<span class="stat-chip"><strong>' + unknown + "</strong>未探测</span>" : "") +
      '<span class="dir-stats-note">本站精选 / hiwiki 种子是来源口径（同一镜像可属多个来源）；延迟、速度与健康按当前展示结果统计' +
      (localCount > 0
        ? (localCount >= mirrors.length ? "：全部为本机实测。" : "：本机实测优先，其余为站点基线。")
        : "，当前均为站点基线。") + "</span>";

    syncDirStatusOptions(mirrors, now);
    const q = $("dir-search").value.trim().toLowerCase();
    const status = $("dir-status").value;
    const source = $("dir-source").value;
    const kind = $("dir-kind").value;
    const sortEl = $("dir-sort");
    const sortBy = sortEl && /^(name|health|latency|speed)$/.test(sortEl.value) ? sortEl.value : "health";

    const filtered = mirrors.filter(function (m) {
      if (m.offlineSince) return false;
      if (q) {
        const hay = [m.id, m.name, m.host, m.network, m.region, (m.tags || []).join(" "), (m.sources || []).join(" ")].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const s = directoryStatusOf(m, now);
      if (status === "usable") {
        if (s !== "ok" && s !== "degraded") return false;
      } else if (status === "ok") {
        // "完全可用" = 所有基线判定可用的镜像（含单点预检；多视点验证的
        // 绿色由排序优先 + 目录徽章区分）。
        if (s !== "ok") return false;
      } else if (status === "degraded") {
        if (s !== "degraded") return false;
      } else if (status === "unverified") {
        // "待验证" = 本地盲测可达 或 单点预检·待验证（baseline single ok）。
        if (s !== "unverified" && !isSinglePendingOk(m, now)) return false;
      } else if (status === "throttled") {
        if (s !== "throttled") return false;
      } else if (status === "blocked") {
        const bb = m.baseline || {};
        if (s !== "failed" || !isBlockedBaselineError(bb.errorKind, bb.error)) return false;
      } else if (status === "failed") {
        if (s !== "failed") return false;
      } else if (status === "unknown") {
        if (s !== "unknown" && s !== "unprobed") return false;
      }
      if (source !== "all" && !(m.sources || []).includes(source)) return false;
      if (kind !== "all" && !(m.kinds || []).includes(kind)) return false;
      return true;
    });

    const nameOf = function (m) { return String(m.name || m.host || m.id || ""); };
    const cmpName = function (a, b) {
      return nameOf(a).localeCompare(nameOf(b), "zh-CN", { numeric: true, sensitivity: "base" }) ||
        String(a.id || "").localeCompare(String(b.id || ""));
    };
    const cmpHealth = function (a, b) {
      const sa = directorySortStatus(directoryStatusOf(a, now));
      const sb = directorySortStatus(directoryStatusOf(b, now));
      if (sa !== sb) return sa - sb;
      // Green (multi-vantage verified) floats first within a health band.
      const vra = verificationRank(a);
      const vrb = verificationRank(b);
      if (vra !== vrb) return vra - vrb;
      const va = directorySpeedOf(a, now);
      const vb = directorySpeedOf(b, now);
      if (vb !== va) return vb - va;
      return cmpName(a, b);
    };
    filtered.sort(function (a, b) {
      if (sortBy === "name") return cmpName(a, b);
      if (sortBy === "latency") {
        const la = directoryLatencyOf(a, now), lb = directoryLatencyOf(b, now);
        if (la === 0 && lb !== 0) return 1;
        if (lb === 0 && la !== 0) return -1;
        if (la !== lb) return la - lb;
        return cmpHealth(a, b);
      }
      if (sortBy === "speed") {
        const sa = directorySpeedOf(a, now), sb = directorySpeedOf(b, now);
        if (sa === 0 && sb !== 0) return 1;
        if (sb === 0 && sa !== 0) return -1;
        if (sb !== sa) return sb - sa;
        return cmpHealth(a, b);
      }
      return cmpHealth(a, b);
    });

    const sourceMix = localCount <= 0
      ? "当前均为站点基线"
      : (localCount >= mirrors.length
          ? "全部为本机实测"
          : "其中 " + localCount + " 个展示本机实测、其余 " + (mirrors.length - localCount) + " 个为站点基线");
    const sortLabels = { name: "镜像名称", health: "健康", latency: "延迟（低→高）", speed: "速度（高→低）" };
    const countBase = "显示 " + filtered.length + " / " + mirrors.length + " 个镜像 · 基线生成于 " +
      core.formatDateTime(baselineGeneratedMs(state.data)) + " · " + sourceMix + " · 按" + (sortLabels[sortBy] || "健康") + "排序";
    countEl.textContent = countBase;

    if (!filtered.length) {
      listEl.innerHTML = '<div class="empty">没有符合筛选条件的镜像。可以放宽状态或来源条件再试。</div>';
      const pagerEl = $("dir-pager");
      if (pagerEl) pagerEl.innerHTML = "";
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / DIR_PAGE_SIZE));
    if (state.dirPage > totalPages) state.dirPage = totalPages;
    if (state.dirPage < 1) state.dirPage = 1;
    const pageStart = (state.dirPage - 1) * DIR_PAGE_SIZE;
    const pageItems = filtered.slice(pageStart, pageStart + DIR_PAGE_SIZE);

    listEl.innerHTML = pageItems.map(function (m) {
      const b = m.baseline || null;
      const baseStatus = b && b.status ? b.status : "unknown";
      const p = core.localProbe(state.probes, m.id, now);
      const s = p ? core.localHealth(p, baseStatus) : baseStatus;
      const src = m.sources || [];
      const badges = [];
      if (p) badges.push('<span class="badge badge-local" title="延迟、速度与健康来自当前浏览器用仓库固定样本的本机实测，非站点基线">本机实测</span>');
      if (state.baselineReplacedIds && state.baselineReplacedIds.has(m.id)) {
        badges.push('<span class="badge badge-unmeasured" title="该镜像的站点基线已更新：已用新基线结果替换其旧的本机实测结果">基线已更新</span>');
      }
      if (src.includes("mirrorgate")) badges.push('<span class="badge badge-accent">本站精选</span>');
      if (src.includes("hiwiki")) badges.push('<span class="badge">hiwiki</span>');
      if (b && b.source === "hiwiki") badges.push('<span class="badge badge-muted">仅 hiwiki 观测</span>');
      if (b) badges.push(baselineVerificationBadge(b));
      if (p && p.ctSuspect) {
        badges.push('<span class="badge badge-unmeasured" title="本机浏览器连不上（非超时），但服务端基线/预检显示该镜像可达——可能因证书透明度(CT)策略被浏览器拒绝（如 ERR_CERTIFICATE_TRANSPARENCY_REQUIRED），或浏览器侧证书/网络问题。可在其它网络环境复测确认。">CT 可疑</span>');
      }
      badges.push('<span class="badge badge-muted">' + esc(core.mirrorKindLabel(m.style)) + "</span>");
      const name = m.name || m.host || m.id;
      const hostExtra = m.host && String(m.host).toLowerCase() !== String(name).toLowerCase()
        ? '<span class="cand-host">' + esc(m.host) + "</span>"
        : "";
      const net = [m.network, m.region].filter(Boolean).join(" · ");
      const capChips = kindCapability(m);
      let kindBadge = "";
      if (capChips) {
        const allLabels = (m.kinds || []).map(function (k) { return core.KIND_LABELS[k] || k; }).join(" / ");
        kindBadge = '<span class="dir-kinds" tabindex="0" role="button" aria-expanded="false" data-action="dir-kinds" aria-label="支持类型：' + esc(allLabels) + '">' + capChips + "</span>";
      }
      const rb = regionBaseline(b);
      const baseLat = rb && rb.latencyOk && rb.latencyMs > 0 ? core.formatLatency(rb.latencyMs) : (b && b.latencyMs > 0 ? core.formatLatency(b.latencyMs) : "—");
      const baseSpeed = rb && rb.speedOk && rb.speedBps > 0 ? core.formatSpeed(rb.speedBps) : (b && b.speedBps > 0 && b.speedOk ? core.formatSpeed(b.speedBps) : (b && b.speedFallback ? "仅延迟" : "—"));
      const sub = p
        ? "本机实测 · 测于 " + core.formatRelative(p.at)
        : (b ? (b.source === "hiwiki" ? "hiwiki 观测 · " : "基线 · ") + core.formatRelative(b.checkedAt) : "无基线数据");
      const healthTitle = p && p.canRead === false
        ? "浏览器只能做不透明（no-cors）延迟探测：确认镜像有网络响应，但同源策略读不到 HTTP 状态与内容，因此显示「盲测可达」而不判定为可用；速度与综合得分按站点基线参考。"
        : "";
      const homepage = isHttpUrl(m.homepage) ? m.homepage : "";
      const openAddr = homepage || (isHttpUrl(m.base) ? m.base : "https://" + (m.host || ""));
      const copyAddr = homepage || (isHttpUrl(m.base) ? m.base : "https://" + (m.host || ""));
      const latTitle = p
        ? "本机实测延迟（仓库固定样本，当前浏览器）：" + localSummary(p) + "。非站点基线。"
        : (b ? "站点基线延迟：" + baselineSummary(b) : "无基线数据");
      const speedTitle = p
        ? "本机实测速度（仓库固定样本，最多采样约 256 KiB，当前浏览器）：" + localSummary(p) + "。非站点基线。"
        : (b ? "站点基线速度：" + baselineSummary(b) : "无基线数据");
      const latencyHtml = p
        ? '<span class="m-label">延迟</span>' + localLatencyCell(p) + '<span class="m-ref">基线 ' + esc(baseLat) + "</span>"
        : '<span class="m-label">延迟</span><span class="m-base">' + esc(baseLat) + "</span>";
      const speedHtml = p
        ? '<span class="m-label">速度</span>' + localSpeedCell(p) + '<span class="m-ref">基线 ' + esc(baseSpeed) + "</span>"
        : '<span class="m-label">速度</span><span class="m-base">' + esc(baseSpeed) + "</span>";
      return '<article class="cand-row dir-row' + (p ? " is-local" : "") + '" data-id="' + esc(m.id) + '">' +
        '<div class="cand-main">' +
          '<div class="cand-name">' + esc(name) + "</div>" +
          '<div class="cand-meta">' + badges.join("") + hostExtra + kindBadge + '<span class="dir-hosttags">' + proxyHostTags(m) + corsBadge(m) + crowdBadge(m) + "</span>" + (net ? "<span>" + esc(net) + "</span>" : "") + "</div>" +
          (!p && b && b.note ? '<div class="dir-extra">' + esc(b.note) + "</div>" : "") +
        "</div>" +
        '<div class="health-cell"' + (healthTitle ? ' title="' + esc(healthTitle) + '"' : "") + ">" + baselinePillHtml(s, b, null, !!p) + '<span class="cell-sub">' + esc(sub) + "</span></div>" +
        '<div class="metric-cell metric-latency" title="' + esc(latTitle) + '">' + latencyHtml + "</div>" +
        '<div class="metric-cell metric-speed" title="' + esc(speedTitle) + '">' + speedHtml + "</div>" +
        '<div class="row-actions">' +
          (openAddr
            ? '<a class="btn btn-sm btn-open" href="' + esc(openAddr) + '" target="_blank" rel="noopener noreferrer" title="打开该镜像站点">打开镜像<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>'
            : "") +
          '<button type="button" class="btn btn-sm" data-action="probe-cand" data-id="' + esc(m.id) + '" title="在当前浏览器实测该镜像（更新本机结果）">测速</button>' +
          '<button type="button" class="btn btn-sm" data-action="copy-dir" data-id="' + esc(m.id) + '" title="复制镜像地址" data-addr="' + esc(copyAddr) + '">复制地址</button>' +
          '<button type="button" class="btn btn-sm btn-ghost" data-action="report" data-id="' + esc(m.id) + '" title="报告该镜像死亡/恢复（自动带上你的实测结果）">报告</button>' +
        "</div>" +
      "</article>";
    }).join("");

    const pagerEl = $("dir-pager");
    if (pagerEl) {
      if (totalPages > 1) {
        let ph = '<button type="button" class="btn btn-sm" data-action="dir-page" data-page="' + (state.dirPage - 1) + '"' + (state.dirPage <= 1 ? " disabled" : "") + ">‹ 上一页</button>";
        ph += '<span class="dir-pageinfo">第 ' + state.dirPage + " / " + totalPages + " 页</span>";
        ph += '<button type="button" class="btn btn-sm" data-action="dir-page" data-page="' + (state.dirPage + 1) + '"' + (state.dirPage >= totalPages ? " disabled" : "") + ">下一页 ›</button>";
        pagerEl.innerHTML = ph;
      } else {
        pagerEl.innerHTML = "";
      }
    }
  }

  /* ---------- Copy actions ---------- */

  function toast(msg, kind, durationMs) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.dataset.kind = kind || "ok";
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, typeof durationMs === "number" ? durationMs : 2600);
  }
  let toastTimer = null;

  function fallbackCopy(text) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.className = "sr-only";
    ta.setAttribute("aria-hidden", "true");
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(ta);
    if (!ok) throw new Error("copy failed");
  }

  async function copyText(text, okMessage) {
    if (!text) {
      toast("没有可复制的内容。", "error");
      return;
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function" && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        fallbackCopy(text);
      }
      toast(okMessage || "已复制到剪贴板。");
    } catch (err) {
      try {
        fallbackCopy(text);
        toast(okMessage || "已复制到剪贴板。");
      } catch (err2) {
        toast("复制失败，请手动选择文本复制。", "error");
      }
    }
  }

  // The recommendation card's currently displayed candidate. Normally the
  // scored recommendation (first usable line); when the user manually switched
  // lines (state.recoCursor > 0) it follows that cursor, clamped to the usable
  // candidates so a re-probe that shrinks the pool never leaves it dangling.
  function currentReco() {
    const ranking = state.ranking;
    if (!ranking) return null;
    const usable = ranking.items.filter(function (r) { return r.usable; });
    if (usable.length === 0) return ranking.recommended || null;
    const idx = ((state.recoCursor || 0) % usable.length + usable.length) % usable.length;
    return usable[idx] || ranking.recommended || null;
  }

  function recoCopyText(kind) {
    const ranking = state.ranking;
    if (!state.info) return "";
    if (kind === "direct") return state.info.full;
    if (!ranking || !ranking.recommended) return "";
    const rec = currentReco() || ranking.recommended;
    if (kind === "url") return rec.url;
    if (kind === "url-mirror") return rec.url;
    if (kind === "cmd") return core.commandFor(state.info, rec.url);
    if (kind === "go") return goLinkFor(state.info, null).href;
    return "";
  }

  /**
   * The primary recommended URL: always the concrete mirror for this visit.
   * The go. short link (which re-resolves on the Worker) is a secondary
   * "share link", never the primary action.
   */
  function primaryRecoHref() {
    const rec = currentReco();
    return rec ? rec.url : "";
  }

  /* ---------- Events ---------- */

  function onSubmit(ev) {
    ev.preventDefault();
    handleRoute({ scroll: true });
  }

  async function onPasteClick() {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
        throw new Error("unsupported");
      }
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        toast("剪贴板是空的。", "error");
        return;
      }
      $("url-input").value = text.trim();
      handleRoute({ scroll: true });
    } catch (err) {
      $("url-input").focus();
      toast("浏览器不允许读取剪贴板，请直接粘贴（Ctrl+V / ⌘V）。", "error");
    }
  }

  function onClear() {
    $("url-input").value = "";
    state.info = null;
    setParseMessage("", "error");
    hideWorkspace();
    $("url-input").focus();
  }

  function selectStrategy(strategy) {
    if (!core.STRATEGIES[strategy]) return;
    state.strategy = strategy;
    try { localStorage.setItem(STRATEGY_KEY, strategy); } catch (e) { /* storage may be blocked */ }
    state.recoCursor = 0;
    updateStrategyUI();
    rerankAndRender();
  }

  function toggleCmd(t) {
    const expanded = t.getAttribute("aria-expanded") === "true";
    const next = !expanded;
    t.setAttribute("aria-expanded", next ? "true" : "false");
    const shortEl = t.querySelector(".cmd-short");
    const fullEl = t.querySelector(".cmd-full");
    const hint = t.querySelector(".cmd-expand-hint");
    if (shortEl) shortEl.hidden = next;
    if (fullEl) fullEl.hidden = !next;
    if (hint) hint.textContent = next ? "收起" : "展开";
  }

  function toggleDirKinds(t) {
    const expanded = t.getAttribute("aria-expanded") === "true";
    t.setAttribute("aria-expanded", expanded ? "false" : "true");
    const full = t.querySelector(".kind-full");
    if (full) full.hidden = expanded;
  }

  function onClick(ev) {
    const t = ev.target.closest("[data-action]");
    if (!t) return;
    const action = t.dataset.action;
    if (action === "dir-kinds") {
      toggleDirKinds(t);
    } else if (action === "toggle-cmd") {
      toggleCmd(t);
    } else if (action === "copy-reco") {
      const kind = t.dataset.kind;
      const labels = { url: "已复制镜像链接。", cmd: "已复制命令。", go: "已复制分享链接。", direct: "已复制 GitHub 链接。" };
      let text = recoCopyText(kind);
      if (kind === "cmd" && t.dataset.cmdIndex !== undefined && state.info) {
        const rec = currentReco() || (state.ranking && state.ranking.recommended);
        const lines = rec ? core.commandFor(state.info, rec.url).split("\n") : [];
        const picked = lines[parseInt(t.dataset.cmdIndex, 10) || 0];
        if (picked) text = picked;
      }
      copyText(text, labels[kind]);
    } else if (action === "copy-cand") {
      const id = t.dataset.id;
      const item = state.ranking && state.ranking.items.find(function (x) { return x.mirror.id === id; });
      if (item) copyText(item.url, "已复制镜像链接。");
    } else if (action === "copy-direct") {
      copyText(state.info ? state.info.full : "", "已复制 GitHub 链接。");
    } else if (action === "copy-dir") {
      copyText(t.dataset.addr || "", "已复制镜像地址。");
    } else if (action === "probe-cand") {
      probeSingle(t.dataset.id);
    } else if (action === "report") {
      const url = reportUrl(t.dataset.id);
      if (url) window.open(url, "_blank", "noopener");
    } else if (action === "probe-batch") {
      startLocalProbe();
    } else if (action === "smart-route") {
      smartRoute();
    } else if (action === "open-light") {
      openRecommendedLight();
    } else if (action === "dir-page") {
      const p = parseInt(t.dataset.page, 10);
      if (!isNaN(p) && p >= 1) {
        state.dirPage = p;
        renderDirectory();
      }
    } else if (action === "switch-line") {
      state.recoCursor = (state.recoCursor || 0) + 1;
      renderReco();
    } else if (action === "switch-reset") {
      state.recoCursor = 0;
      renderReco();
    } else if (action === "retry") {
      loadData();
    }
  }

  function bindEvents() {
    $("route-form").addEventListener("submit", onSubmit);
    $("clear-btn").addEventListener("click", onClear);
    $("paste-btn").addEventListener("click", onPasteClick);

    const input = $("url-input");
    input.addEventListener("input", function () {
      const pm = $("parse-message");
      if (!pm.hidden && pm.dataset.kind === "error") setParseMessage("", "error");
    });
    input.addEventListener("paste", function () {
      // Let the browser insert the pasted text first, then route it.
      setTimeout(function () {
        if (input.value.trim()) handleRoute({ scroll: true });
      }, 0);
    });

    document.querySelectorAll("[data-example]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        input.value = btn.dataset.example || "";
        handleRoute({ scroll: true });
      });
    });

    document.querySelectorAll(".seg").forEach(function (btn) {
      btn.addEventListener("click", function () { selectStrategy(btn.dataset.strategy); });
    });

    const navToggle = $("nav-toggle");
    const nav = $("site-nav");
    if (navToggle && nav) {
      const setNavOpen = function (open) {
        nav.classList.toggle("open", open);
        navToggle.setAttribute("aria-expanded", open ? "true" : "false");
        navToggle.setAttribute("aria-label", open ? "关闭菜单" : "打开菜单");
      };
      navToggle.addEventListener("click", function () {
        setNavOpen(!nav.classList.contains("open"));
      });
      nav.addEventListener("click", function (ev) {
        if (ev.target.closest("a")) setNavOpen(false);
      });
    }

    document.querySelectorAll("[data-probe-trigger]").forEach(function (btn) {
      btn.addEventListener("click", function () { startLocalProbe(); });
    });
    document.querySelectorAll("[data-probe-cancel]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (state.abort) {
          state.abort.abort();
          setProbeStatus("正在停止本机测速…");
        }
      });
    });
    const probeClear = $("probe-clear");
    if (probeClear) probeClear.addEventListener("click", clearLocalProbes);
    const forceSpeedBtn = $("probe-force-speed");
    if (forceSpeedBtn) {
      forceSpeedBtn.addEventListener("click", function () {
        if (state.probing) return;
        const on = forceSpeedBtn.getAttribute("aria-checked") === "true";
        forceSpeedBtn.setAttribute("aria-checked", on ? "false" : "true");
        renderProbeControls();
      });
    }
    $("toggle-candidates").addEventListener("click", function () {
      state.showAll = !state.showAll;
      renderCandidates();
    });
    // The summary promises "查看全部候选" — opening the details must actually
    // show all of them, not just the default first 8.
    const advancedDetails = $("advanced");
    if (advancedDetails) {
      advancedDetails.addEventListener("toggle", function () {
        if (advancedDetails.open && !state.showAll) {
          state.showAll = true;
          renderCandidates();
        }
      });
    }
    $("retry-data").addEventListener("click", function () { loadData(); });

    $("dir-search").addEventListener("input", function () { state.dirPage = 1; renderDirectory(); });
    $("dir-status").addEventListener("change", function () { state.dirPage = 1; renderDirectory(); });
    $("dir-source").addEventListener("change", function () { state.dirPage = 1; renderDirectory(); });
    $("dir-kind").addEventListener("change", function () { state.dirPage = 1; renderDirectory(); });
    const dirSort = $("dir-sort");
    if (dirSort) dirSort.addEventListener("change", function () { state.dirPage = 1; renderDirectory(); });

    document.addEventListener("click", onClick);
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        const openNav = $("site-nav");
        const navBtn = $("nav-toggle");
        if (openNav && openNav.classList.contains("open")) {
          openNav.classList.remove("open");
          if (navBtn) {
            navBtn.setAttribute("aria-expanded", "false");
            navBtn.setAttribute("aria-label", "打开菜单");
            navBtn.focus();
          }
        }
        return;
      }
      if (ev.key !== "Enter" && ev.key !== " ") return;
      const t = ev.target.closest ? ev.target.closest('[data-action="dir-kinds"]') : null;
      if (!t) return;
      ev.preventDefault();
      toggleDirKinds(t);
    });
    window.addEventListener("pagehide", function () {
      if (state.abort) state.abort.abort();
    });
  }

  function init() {
    bindEvents();
    try {
      const saved = localStorage.getItem(STRATEGY_KEY);
      if (saved && core.STRATEGIES[saved]) state.strategy = saved;
    } catch (e) { /* localStorage unavailable */ }
    state.probes = probeLib.loadCache(window.localStorage);
    updateStrategyUI();
    // Upload consent: restore the saved choice (or show the first-visit modal
    // when the visitor has not decided yet). The panel switch / modal buttons
    // below are bound once here.
    state.uploadConsent = loadUploadConsent();
    renderUploadConsentUI();
    const upYes = $("upload-consent-yes");
    if (upYes) upYes.addEventListener("click", function () { setUploadConsent("granted"); hideUploadConsentModal(); });
    const upNo = $("upload-consent-no");
    if (upNo) upNo.addEventListener("click", function () { setUploadConsent("denied"); hideUploadConsentModal(); });
    const upToggle = $("upload-consent-toggle");
    if (upToggle) upToggle.addEventListener("click", function () {
      // Choosing via the switch also settles a first-visit modal (either way).
      setUploadConsent(state.uploadConsent === "granted" ? "denied" : "granted");
      hideUploadConsentModal();
    });
    if (isHttpUrl(cfg.repoUrl)) {
      const repo = $("repo-link");
      if (repo) repo.href = cfg.repoUrl;
    }
    renderDeployState();
    loadData();
    loadRegion();
  }

  init();
})();
