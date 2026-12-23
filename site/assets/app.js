/* MirrorGate routing console UI. Depends on core.js, probe.js, site-config.js. */
(function () {
  "use strict";

  const core = window.MirrorGateCore;
  const probeLib = window.MirrorGateProbe;
  const cfg = window.MIRRORGATE_CONFIG || {};
  const $ = function (id) { return document.getElementById(id); };

  const RECENT_SKIP_MS = 60 * 1000;
  const BATCH_LIMIT = 8;
  const PROBE_CONCURRENCY = 4;
  const STRATEGY_KEY = "mirrorgate:strategy";
  const AUTOPROBE_KEY = "mirrorgate:autoprobe";
  const RECOGO_KEY = "mirrorgate:recogo";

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
    ranking: null,
    deepLinkHandled: false,
    warmupDone: false,
    autoProbeAll: false,
    recoGo: true,
    goProbeMode: false,
    probeN: 8,
    probeTimeout: 4500,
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

  function connectionInfo() {
    const c = navigator.connection || {};
    const slowType = c.effectiveType === "slow-2g" || c.effectiveType === "2g";
    return { saveData: !!(c.saveData || slowType) };
  }

  function probeNoteText() {
    const range = state.autoProbeAll ? "全部候选" : "前 8 个候选";
    return "打开页面会自动实测" + range + "（约 256 KiB/个，结果只存本机 15 分钟），粘贴链接后即可按你的实测排序；也可一键测速全部。限流（429/403）的镜像进入 10 分钟冷却。" + (connectionInfo().saveData ? " 检测到省流/慢速网络：本次只测延迟，不采样速度。" : "");
  }

  /* ---------- Data loading ---------- */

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
    autoProbeWarmup();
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
    const genMs = core.toTime(data.generatedAt);
    const age = genMs ? Date.now() - genMs : Infinity;
    const generated = genMs ? core.formatDateTime(genMs) : "未知时间";
    const ageText = genMs ? core.formatRelative(genMs) : "未知时间";

    if (!genMs || age > 72 * 3600 * 1000) {
      chip.classList.add("is-bad");
      status.textContent = "基线快照已过期（生成于 " + generated + "）";
      banner.hidden = false;
      banner.classList.remove("banner-warn");
      banner.classList.add("banner-bad");
      staleText.textContent = "基线快照生成于 " + generated + "（" + ageText + "），已超过 72 小时未更新。镜像可用性与速度可能已经变化，请把排序当作参考，必要时点击“本地测速”获取实时延迟。";
    } else if (age > 24 * 3600 * 1000) {
      chip.classList.add("is-warn");
      status.textContent = "基线数据可能已过期（生成于 " + ageText + "）";
      banner.hidden = false;
      staleText.textContent = "基线快照生成于 " + generated + "（" + ageText + "），已超过 24 小时未更新。镜像可用性变化很快，建议点击“本地测速”获取你所在网络的实时结果。";
    } else {
      status.textContent = "基线更新于 " + ageText;
    }

    $("footer-meta").textContent = "数据快照生成于 " + generated + "（" + ageText + "） · 目录版本 v" + (data.catalogVersion || "?") + " · 镜像 " + data.mirrors.length + " 个";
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
    renderProbeControls();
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
    state.ranking = core.rankCandidates({
      mirrors: state.data.mirrors,
      direct: state.data.direct,
      info: state.info,
      strategy: state.strategy,
      probes: state.probes,
      now: Date.now(),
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

    if (info.directOnly) {
      metaEl.textContent = "已识别：" + info.host + "（不走镜像）";
      hintEl.textContent = "该链接不需要选择排序策略。";
      cands.hidden = true;
      renderRecoDirectOnly();
      return;
    }

    const label = core.KIND_LABELS[info.kind] || info.kind;
    const parts = [label];
    if (info.owner && info.repo) parts.push(info.owner + "/" + info.repo);
    if (info.file) parts.push(info.file);
    metaEl.textContent = "已识别：" + parts.join(" · ");

    const baseHint = state.strategy === "auto"
      ? "自动：按链接类型自动选权重（下载类偏速度，其余偏延迟）。"
      : (core.STRATEGIES[state.strategy] ? core.STRATEGIES[state.strategy].hint + "。" : "");
    if (state.ranking) {
      hintEl.textContent = baseHint + " 实际采用「" + state.ranking.strategyLabel + "」权重（" + core.weightSummary(state.ranking.effectiveStrategy) + "）。";
    } else {
      hintEl.textContent = baseHint;
    }

    if (!state.data) {
      renderReco();
      cands.hidden = true;
      return;
    }
    cands.hidden = false;
    renderReco();
    renderCandidates();
    renderDirectRow();
    renderProbeControls();
  }

  /* ---------- Recommendation ---------- */

  function pillHtml(status) {
    const label = core.STATUS_LABELS[status] || status || "未探测";
    let cls = "pill-muted";
    if (status === "ok") cls = "pill-ok";
    else if (status === "degraded") cls = "pill-warn";
    else if (status === "throttled" || status === "failed") cls = "pill-bad";
    return '<span class="pill ' + cls + '">' + esc(label) + "</span>";
  }

  function baselineSummary(b) {
    if (!b) return "尚未完成基线探测";
    const parts = [core.STATUS_LABELS[b.status] || b.status || "未探测"];
    if (b.latencyMs > 0) {
      parts.push("延迟 " + core.formatLatency(b.latencyMs) + (b.latencyOk ? "" : "（未确认）"));
    }
    if (b.speedBps > 0 && b.speedOk) {
      parts.push("速度 " + core.formatSpeed(b.speedBps));
    } else if (b.speedFallback) {
      parts.push("仅延迟探测，未测速");
    } else if (b.speedError) {
      parts.push("速度探测失败");
    }
    if (b.source === "hiwiki") parts.push("hiwiki 快照");
    if (b.checkAt || b.checkedAt) parts.push(core.formatRelative(b.checkedAt));
    return parts.join(" · ");
  }

  function localSummary(p) {
    if (!p) return "";
    if (p.throttled) {
      return "本地被限流/拒绝" + (p.latencyMs > 0 ? " · 延迟 " + core.formatLatency(p.latencyMs) : "");
    }
    if (!p.reachable) {
      return "本地不可达" + (p.error ? "（" + p.error + "）" : "");
    }
    let s = "本地可达";
    if (p.latencyMs > 0) s += " · 延迟 " + core.formatLatency(p.latencyMs);
    if (p.canSpeed && p.speedBps > 0) {
      s += " · 速度 " + core.formatSpeed(p.speedBps);
    } else if (p.ok && !p.canRead) {
      s += "（仅延迟，镜像未开放跨域读取）";
    } else if (p.ok && p.speedError) {
      s += "（" + p.speedError + "）";
    } else if (!p.ok && p.error) {
      s += "（" + p.error + "）";
    }
    return s;
  }

  function selOpt(value, label, current) {
    return '<option value="' + value + '"' + (value === current ? " selected" : "") + ">" + label + "</option>";
  }

  function probeNOptions(cur) {
    return [3, 5, 8].map(function (v) { return selOpt(v, v + " 个", cur); }).join("");
  }

  function probeTimeoutOptions(cur) {
    return [[3000, "3 秒"], [4500, "4.5 秒"], [6000, "6 秒"], [8000, "8 秒"]]
      .map(function (p) { return selOpt(p[0], p[1], cur); }).join("");
  }

  function goLinkFor(info, id) {
    const link = core.buildGoLink(configuredGoBase(), info, id);
    let href = link.href;
    try {
      href = new URL(link.href, location.href).href;
    } catch (e) { /* keep raw href */ }
    // Probe-page mode: drop the explicit via so the go. Worker serves an inline
    // page that measures each VISITOR's own latency and picks the fastest one.
    if (state.goProbeMode && link.kind === "worker") {
      try {
        const u = new URL(href);
        u.searchParams.set("via", "auto");
        u.searchParams.set("probeN", String(state.probeN));
        u.searchParams.set("probeTimeout", String(state.probeTimeout));
        href = u.href;
      } catch (e) { /* keep the via link */ }
    }
    return { kind: link.kind, href: href };
  }

  function persistGoSettings() {
    try {
      localStorage.setItem("mirrorgate:go-probe", JSON.stringify({
        on: state.goProbeMode, n: state.probeN, timeout: state.probeTimeout,
      }));
    } catch (e) { /* storage may be blocked */ }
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

    const rec = ranking.recommended;
    if (!rec) {
      const total = ranking.items.length;
      let title, desc;
      if (total === 0) {
        title = "没有镜像声明支持这种链接";
        desc = "目录里 " + state.data.mirrors.length + " 个候选都没有覆盖「" + (core.KIND_LABELS[info.kind] || info.kind) + "」类型的路由。直接使用 GitHub 原链接即可；API 与 CDN 地址本来就不应经过第三方镜像。";
      } else {
        title = "当前没有可用的候选镜像";
        desc = "支持这类链接的 " + total + " 个候选在最近一次基线中都被标记为不可用或被限流。部分镜像可能只对特定网络限流：可以点击“本地测速”在你自己的网络下重试，或直接使用 GitHub。";
      }
      const probeBtn = total > 0
        ? '<button type="button" class="btn btn-ghost" data-action="probe-batch"' + (state.probing ? " disabled" : "") + '><svg class="icon" aria-hidden="true"><use href="#i-bolt"/></svg>本地测速前 ' + Math.min(BATCH_LIMIT, total) + " 个候选</button>"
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
    const freshLocal = core.freshProbe(state.probes, m.id, now, core.LOCAL_TTL_MS);
    const subParts = [core.mirrorKindLabel(m.style)];
    const sources = m.sources || [];
    if (sources.includes("mirrorgate")) subParts.push("本站精选");
    if (sources.includes("hiwiki")) subParts.push("hiwiki 种子");
    if (m.network) subParts.push(m.network);

    const baselineText = baselineSummary(rec.baseline);
    const localText = freshLocal
      ? localSummary(freshLocal) + "（" + core.formatRelative(freshLocal.at) + "）"
      : "尚未在本地探测（点击“本地测速”或对单个镜像点击“测速”）";
    const reasonText = "策略「" + ranking.strategyLabel + "」下综合得分最高（" + rec.score100 + " 分）。权重：" + core.weightSummary(ranking.effectiveStrategy) + "。";

    const go = goLinkFor(info, m.id);
    const goAuto = goLinkFor(info, null);
    const useGoReco = state.recoGo && goAuto.kind === "worker";
    const primaryHref = safeHttp(primaryRecoHref()) || safeHttp(rec.url);
    const goLabel = go.kind === "worker" ? "分享短链（go. Worker 302）" : "静态分享短链（浏览器跳转预览）";
    const goHint = go.kind === "worker"
      ? "由已配置的 go. Worker 返回 302；via 参数让 Worker 复用这里的推荐镜像。"
      : "尚未配置 goBase：此链接指向静态 go.html，由浏览器读取同一份镜像数据后跳转，仅用于预览，不是服务端 302。";

    const cmdText = core.commandFor(info, rec.url);

    area.innerHTML =
      '<div class="reco">' +
        '<div class="reco-top">' +
          '<span class="reco-label">推荐线路</span>' +
          pillHtml(rec.health) +
          '<span class="badge badge-muted">#' + rec.rank + " / " + ranking.items.length + "</span>" +
          '<span class="reco-score">综合得分 <strong>' + rec.score100 + "</strong> / 100</span>" +
          (state.probing ? '<span class="badge badge-probing">测速中 · 按基线暂定</span>' : "") +
        "</div>" +
        '<div class="reco-title">' +
          '<span class="reco-name">' + esc(m.name || m.host || m.id) + "</span>" +
          '<span class="reco-sub">' + esc(subParts.join(" · ")) + "</span>" +
        "</div>" +
        '<div class="urlbar">' +
          "<code>" + esc(primaryHref) + "</code>" +
          '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="url" title="' + esc(useGoReco ? "复制 go. 自动路由链接" : "复制镜像链接") + '"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
        "</div>" +
        '<div class="reco-actions">' +
          '<a class="btn btn-primary" href="' + esc(primaryHref) + '" target="_blank" rel="noopener noreferrer">' + esc(useGoReco ? "打开 go. 自动路由" : "打开镜像链接") + '<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
          '<a class="btn btn-ghost" href="' + esc(safeHttp(info.full)) + '" target="_blank" rel="noopener noreferrer">GitHub 直连<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>' +
        "</div>" +
        (cmdText ? '<div class="reco-cmd">' +
          '<span class="cmd-label">命令</span>' +
          '<code>' + esc(cmdText) + "</code>" +
          '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="cmd" title="复制命令"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
        "</div>" : "") +
        (useGoReco
          ? '<div class="golink-row" title="当前推荐的具体镜像站地址；该站若失效，go. 自动路由会改选其它镜像。">' +
              '<span class="golink-label">当前具体镜像（推荐 #1，可能随镜像失效）</span>' +
              '<span class="golink-code">' + esc(rec.url) + "</span>" +
              '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="url-mirror" title="复制具体镜像链接"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
            "</div>" +
            '<p class="reco-note">主链接是 go. 自动路由：打开时会按你当前网络再选一次最佳镜像，可能与下面「当前具体镜像」不同；也可复制下面这条具体镜像地址直接打开。</p>'
          : '<div class="golink-row" title="' + esc(goHint) + '">' +
              '<span class="golink-label">' + esc(goLabel) + "</span>" +
              '<span class="golink-code">' + esc(go.href) + "</span>" +
              '<button type="button" class="btn btn-sm" data-action="copy-reco" data-kind="go" title="复制分享短链"><svg class="icon" aria-hidden="true"><use href="#i-copy"/></svg><span>复制</span></button>' +
            "</div>") +
        (goAuto.kind === "worker"
          ? '<label class="golink-opt"><input type="checkbox" data-action="reco-go-toggle"' + (state.recoGo ? " checked" : "") + '> 推荐用 go. 自动路由（每次解析当前最佳）</label>' +
            '<label class="golink-opt"><input type="checkbox" data-action="go-probe-toggle"' + (state.goProbeMode ? " checked" : "") + '> 携带测速参数（候选/超时）</label>' +
            '<span class="golink-opts" data-probe-opts' + (state.goProbeMode ? "" : " hidden") + ">" +
              '<label>候选 <select data-action="go-probe-n">' + probeNOptions(state.probeN) + "</select></label>" +
              '<label>超时 <select data-action="go-probe-timeout">' + probeTimeoutOptions(state.probeTimeout) + "</select></label>" +
            "</span>"
          : "") +
        '<div class="reco-meta">' +
          '<div class="meta-item"><span class="meta-label">站点基线</span><span class="meta-val">' + esc(baselineText) + "</span></div>" +
          '<div class="meta-item"><span class="meta-label">本地实测</span><span class="meta-val">' + esc(localText) + "</span></div>" +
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

  function localLatencyCell(p, stale) {
    let cls = "m-local";
    let text;
    if (p.throttled) {
      cls += " is-bad";
      text = "本地 " + (p.latencyMs > 0 ? core.formatLatency(p.latencyMs) + "（被限流）" : "被限流");
    } else if (!p.reachable) {
      cls += " is-bad";
      text = "本地 不可达";
    } else if (!p.ok && p.status > 0) {
      cls += " is-bad";
      text = "本地 HTTP " + p.status;
    } else if (!p.ok) {
      cls += " is-bad";
      text = "本地 失败";
    } else {
      cls += " is-ok";
      text = "本地 " + core.formatLatency(p.latencyMs);
    }
    if (stale) cls += " is-stale";
    return '<span class="' + cls + '">' + esc(text) + (stale ? "（已过期）" : "") + "</span>";
  }

  function localSpeedCell(p, stale) {
    if (p.canSpeed && p.speedBps > 0) {
      let cls = "m-local is-ok" + (stale ? " is-stale" : "");
      return '<span class="' + cls + '" title="' + esc(core.formatSpeed(p.speedBps) + "，本地采样 " + (p.speedBytes || p.bytes || 0) + " 字节") + '">本地 ' + esc(core.formatSpeed(p.speedBps)) + (stale ? "（已过期）" : "") + "</span>";
    }
    if (p.throttled || !p.reachable || !p.ok) return "";
    let note = "本地 仅延迟";
    if (p.speedError) note = "本地 未测速";
    const cls = "m-local is-stale" + (stale ? " is-stale" : "");
    return '<span class="' + cls + '" title="' + esc(p.speedError || "") + '">' + esc(note) + "</span>";
  }

  function candHref(url) {
    return safeHttp(url);
  }

  function candRowHtml(item, now, recoId) {
    const m = item.mirror;
    const base = item.baseline;
    const rawProbe = state.probes[m.id];
    const fresh = core.freshProbe(state.probes, m.id, now, core.LOCAL_TTL_MS);
    const shownProbe = fresh || (rawProbe && rawProbe.at >= now - probeLib.CACHE_MAX_AGE_MS ? rawProbe : null);
    const stale = !!shownProbe && !fresh;

    const sourceBadges = [];
    const sources = m.sources || [];
    if (sources.includes("mirrorgate")) sourceBadges.push('<span class="badge badge-accent">本站精选</span>');
    if (sources.includes("hiwiki")) sourceBadges.push('<span class="badge">hiwiki</span>');
    sourceBadges.push('<span class="badge badge-muted">' + esc(core.mirrorKindLabel(m.style)) + "</span>");

    const name = m.name || m.host || m.id;
    const hostExtra = m.host && String(m.host).toLowerCase() !== String(name).toLowerCase()
      ? '<span class="cand-host">' + esc(m.host) + "</span>"
      : "";
    const net = [m.network, m.region].filter(Boolean).join(" · ");

    const baseLat = base && base.latencyMs > 0 ? core.formatLatency(base.latencyMs) : "—";
    const baseSpeed = base && base.speedBps > 0 && base.speedOk
      ? core.formatSpeed(base.speedBps)
      : (base && base.speedFallback ? "仅延迟" : "—");

    const baseSub = base
      ? "基线 " + (core.STATUS_LABELS[base.status] || base.status || "未探测") + (base.source === "hiwiki" ? " · hiwiki 快照" : " · " + core.formatRelative(base.checkedAt))
      : "无基线数据";

    const probeDisabled = state.probing ? " disabled" : "";
    const probeTitle = "在本地浏览器探测此镜像：最多约 256 KiB 流量";

    return '<article class="cand-row" data-id="' + esc(m.id) + '"' + (recoId === m.id ? ' data-reco="true"' : "") + ">" +
      '<div class="cand-rank">#' + item.rank + "</div>" +
      '<div class="cand-main">' +
        '<div class="cand-name">' + esc(name) + "</div>" +
        '<div class="cand-meta">' + sourceBadges.join("") + hostExtra + (net ? "<span>" + esc(net) + "</span>" : "") + "</div>" +
      "</div>" +
      '<div class="health-cell">' +
        pillHtml(item.health) +
        '<span class="cell-sub">' + esc(baseSub) + "</span>" +
      "</div>" +
      '<div class="metric-cell metric-latency" title="站点基线与本地实测的延迟">' +
        '<span class="m-label">延迟</span>' +
        '<span class="m-base" title="站点基线延迟">' + esc(baseLat) + "</span>" +
        (shownProbe ? localLatencyCell(shownProbe, stale) : "") +
      "</div>" +
      '<div class="metric-cell metric-speed" title="站点基线速度与本地采样速度">' +
        '<span class="m-label">速度</span>' +
        '<span class="m-base" title="站点基线速度">' + esc(baseSpeed) + "</span>" +
        (shownProbe ? localSpeedCell(shownProbe, stale) : "") +
      "</div>" +
      '<div class="score-cell" title="' + esc("综合得分 " + item.score100 + "（延迟 " + Math.round(item.parts.lat * 100) + "% · 速度 " + Math.round(item.parts.speed * 100) + "% · 稳定 " + Math.round(item.parts.rel * 100) + "% · 优先级 " + Math.round(item.parts.prio * 100) + "%）") + '">' + item.score100 + "<small>分</small></div>" +
      '<div class="row-actions">' +
        '<a class="btn btn-sm btn-open" href="' + esc(candHref(item.url)) + '" target="_blank" rel="noopener noreferrer" title="在新标签页打开镜像链接">打开</a>' +
        '<button type="button" class="btn btn-sm" data-action="copy-cand" data-id="' + esc(m.id) + '" title="复制镜像链接">复制</button>' +
        '<button type="button" class="btn btn-sm" data-action="probe-cand" data-id="' + esc(m.id) + '" title="' + esc(probeTitle) + '"' + probeDisabled + ">测速</button>" +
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
    metaEl.textContent = "「" + label + "」类型 · 支持该类型的候选 " + items.length + " 个（基线可用 " + ranking.usableCount + " 个）· 实际策略「" + ranking.strategyLabel + "」";
    if (!items.length) {
      list.innerHTML = '<div class="empty">没有候选镜像声明支持「' + esc(label) + "」类型的链接。可直接使用下方 GitHub 直连。</div>";
      toggleWrap.hidden = true;
      return;
    }
    const visible = state.showAll ? items : items.slice(0, BATCH_LIMIT);
    const now = Date.now();
    const recoId = ranking.recommended ? ranking.recommended.mirror.id : "";
    list.innerHTML = visible.map(function (item) { return candRowHtml(item, now, recoId); }).join("");

    if (items.length > BATCH_LIMIT) {
      toggleWrap.hidden = false;
      toggleBtn.textContent = state.showAll
        ? "收起，只显示前 " + BATCH_LIMIT + " 个候选"
        : "展开其余 " + (items.length - BATCH_LIMIT) + " 个候选（含降级、限流与不可用）";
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

  function freshProbeCount(now) {
    let n = 0;
    for (const id of Object.keys(state.probes)) {
      if (core.freshProbe(state.probes, id, now, core.LOCAL_TTL_MS)) n += 1;
    }
    return n;
  }

  function renderProbeControls() {
    const btn = $("probe-btn");
    const labelEl = $("probe-btn-label");
    const allBtn = $("probe-all-btn");
    const allLabelEl = $("probe-all-label");
    const cancel = $("probe-cancel");
    const statusEl = $("probe-status");
    const noteEl = $("probe-note");
    const progress = $("probe-progress");
    const rangeSel = $("auto-probe-range");
    if (!btn || !labelEl || !cancel || !statusEl || !noteEl) return;

    const items = state.ranking && state.info && !state.info.directOnly ? state.ranking.items : [];
    const batchCount = Math.min(BATCH_LIMIT, items.length);
    const enabled = !state.probing && !!state.data && batchCount > 0;
    btn.disabled = !enabled;
    labelEl.textContent = state.probing ? "探测中…" : (batchCount > 0 ? "本地测速前 " + batchCount + " 个候选" : "本地测速");
    btn.title = state.probing
      ? "正在探测中"
      : (!state.data
          ? "镜像目录尚未加载完成，暂时无法测速"
          : (batchCount === 0 ? "没有支持该链接类型的候选可测速" : "在本地浏览器实测前 " + batchCount + " 个候选（约 256 KiB/个）"));
    if (allBtn && allLabelEl) {
      allBtn.disabled = state.probing || !state.data;
      allLabelEl.textContent = state.probing ? "测速中…" : "一键测速（全部）";
      allBtn.title = state.probing ? "正在探测中" : (state.data ? "在本地浏览器实测全部候选（约 256 KiB/个）" : "镜像目录尚未加载完成，暂时无法测速");
    }
    cancel.hidden = !state.probing;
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
    if (rangeSel) {
      rangeSel.value = state.autoProbeAll ? "all" : "8";
      rangeSel.disabled = state.probing;
    }
    noteEl.textContent = probeNoteText();

    if (state.probing) {
      statusEl.textContent = "正在本地探测 " + state.progress.done + "/" + state.progress.total + "…（可随时停止）";
    } else if (state.probeStatusText) {
      statusEl.textContent = state.probeStatusText;
    } else {
      const cached = freshProbeCount(Date.now());
      statusEl.textContent = cached > 0 ? "已载入本机缓存的 " + cached + " 条本地探测结果（15 分钟内有效）。" : (state.data ? "页面已按你的网络自动实测前 " + (state.autoProbeAll ? "全部" : "8 个") + " 候选，结果存本机 15 分钟。" : "");
    }
  }

  function setProbeStatus(text) {
    state.probeStatusText = text || "";
    const el = $("probe-status");
    if (el) el.textContent = state.probeStatusText;
  }

  function skipReason(id, now) {
    const p = state.probes[id];
    if (!p) return "";
    if (p.throttled && now - p.at < core.LOCAL_BACKOFF_MS) return "backoff";
    if (now - p.at < RECENT_SKIP_MS) return "recent";
    return "";
  }

  async function startBatchProbe() {
    if (state.probing) return;
    if (!state.data || !state.ranking || !state.info || state.info.directOnly) return;
    const top = state.ranking.items.slice(0, BATCH_LIMIT);
    if (!top.length) {
      setProbeStatus("没有可探测的候选镜像。");
      return;
    }
    const now = Date.now();
    const targets = [];
    let skippedBackoff = 0;
    for (const item of top) {
      const reason = skipReason(item.mirror.id, now);
      if (reason === "backoff") {
        skippedBackoff += 1;
        continue;
      }
      if (reason === "recent") continue;
      targets.push(item.mirror.id);
    }
    if (!targets.length) {
      setProbeStatus(skippedBackoff > 0
        ? "前 " + top.length + " 个候选刚刚探测过，或正处于限流冷却（10 分钟）中，暂不重复请求；已有本地结果仍然有效。"
        : "前 " + top.length + " 个候选刚刚探测过（1 分钟内），已有本地结果仍然有效。");
      return;
    }
    await runProbes(targets, "batch");
  }

  /**
   * Smart route: probe the top candidates from THIS visitor's browser (reusing
   * fresh local results, never re-probing within the 15-minute TTL and never
   * hitting backoff mirrors), then jump straight to the highest-scoring mirror.
   * This is the "auto-route by local score" flow the console exposes as a button.
   */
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
    if (!state.data || !state.ranking) {
      toast("镜像目录尚未就绪，请稍候再试。", "error");
      return;
    }
    const top = state.ranking.items.slice(0, BATCH_LIMIT);
    const now = Date.now();
    const need = [];
    for (const item of top) {
      if (core.freshProbe(state.probes, item.mirror.id, now, core.LOCAL_TTL_MS)) continue;
      if (skipReason(item.mirror.id, now) === "backoff") continue;
      need.push(item.mirror.id);
    }
    if (need.length) {
      setProbeStatus("智能路由：正在按你的网络实测前 " + need.length + " 个候选…");
      renderProbeControls();
      await runProbes(need, "smart");
      if (!state.info) return;
      rerankAndRender();
    }
    const rec = state.ranking && state.ranking.recommended;
    // Never navigate to a non-https target (defense-in-depth): a crafted mirror
    // base could otherwise become a javascript:/data: navigation.
    window.location.href = safeHttp((rec && rec.url) || "", state.info.full);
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

  /**
   * Auto-probe candidates once the console opens, so the visitor's own
   * latency/speed results are ready (and cached for 15 min) before they even
   * paste a link. Polite: concurrency 4, 15-min TTL, 10-min backoff, saveData
   * skips speed sampling. Range is selectable: Top 8 by default, or the whole
   * catalog via the "打开时自动测速" control. When a link is already open we
   * probe its top 8; otherwise we probe by baseline status/priority.
   */
  async function autoProbeWarmup() {
    if (state.probing || !state.data) return;
    if (state.warmupDone) return;
    state.warmupDone = true;
    const now = Date.now();
    const sorted = (state.data.mirrors || [])
      .filter(function (m) { return !m.offlineSince; })
      .slice()
      .sort(function (a, b) {
        const sa = directorySortStatus(a), sb = directorySortStatus(b);
        if (sa !== sb) return sa - sb;
        return (b.priority || 0) - (a.priority || 0);
      });
    let top;
    if (state.autoProbeAll) {
      top = sorted;
    } else if (state.ranking && state.info && !state.info.directOnly) {
      top = state.ranking.items.slice(0, BATCH_LIMIT).map(function (it) { return it.mirror; });
    } else {
      top = sorted.slice(0, BATCH_LIMIT);
    }
    const need = top.filter(function (m) {
      return !core.freshProbe(state.probes, m.id, now, core.LOCAL_TTL_MS) && skipReason(m.id, now) !== "backoff";
    }).map(function (m) { return m.id; });
    if (!need.length) return;
    setProbeStatus("正在自动按你的网络实测" + (state.autoProbeAll ? "全部" : "前 " + need.length + " 个") + "候选…");
    renderProbeControls();
    await runProbes(need, "auto");
  }

  /** Probe every candidate in the catalog (excluding offline/backoff). */
  async function startProbeAll() {
    if (state.probing) return;
    if (!state.data) return;
    const now = Date.now();
    const ids = [];
    for (const m of state.data.mirrors) {
      if (m.offlineSince) continue;
      const reason = skipReason(m.id, now);
      if (reason === "backoff" || reason === "recent") continue;
      ids.push(m.id);
    }
    if (!ids.length) {
      setProbeStatus("没有可探测的候选镜像（或全部处于限流冷却）。");
      return;
    }
    setProbeStatus("正在一键测速全部 " + ids.length + " 个候选…");
    renderProbeControls();
    await runProbes(ids, "all");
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
    const saveData = connectionInfo().saveData;
    const queue = ids.slice();
    const mirrorsById = new Map(data.mirrors.map(function (m) { return [m.id, m]; }));
    let completed = 0, okCount = 0, speedCount = 0, throttledCount = 0, failCount = 0;

    rerankAndRender();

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
          result = await probeLib.probeOne(mirror, data, core, { signal: signal, allowSpeed: !saveData });
        } catch (err) {
          if (signal.aborted) return;
          result = probeLib.failureResult(mirror, err && err.message ? err.message : "探测失败");
        }
        if (signal.aborted) return;
        state.probes[id] = result;
        probeLib.saveCache(window.localStorage, state.probes);
        state.probingIds.delete(id);
        completed += 1;
        state.progress.done = completed;
        if (result.ok) okCount += 1;
        else if (result.throttled) throttledCount += 1;
        else failCount += 1;
        if (result.canSpeed) speedCount += 1;
        rerankAndRender();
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
    rerankAndRender();

    if (aborted) {
      setProbeStatus("已停止本地探测（完成 " + completed + "/" + ids.length + " 个）。已得到的结果仍然有效。");
      return;
    }
    let msg = "本地探测完成 " + completed + "/" + ids.length + " 个：可用 " + okCount + " 个";
    if (speedCount > 0) msg += "，其中可测速 " + speedCount + " 个";
    if (throttledCount > 0) msg += "，被限流 " + throttledCount + " 个（冷却 10 分钟）";
    if (failCount > 0) msg += "，不可达或失败 " + failCount + " 个";
    msg += saveData ? "。检测到省流/慢速网络，本次未采样速度。" : "。推荐顺序已按本地实测更新。";
    setProbeStatus(msg);
    if (source === "single") {
      const r = state.probes[ids[0]];
      if (r) toast("本地探测：" + localSummary(r), r.ok ? "ok" : "error");
    }
  }

  /* ---------- Directory ---------- */

  function directorySortStatus(m) {
    const s = m.baseline && m.baseline.status ? m.baseline.status : "unknown";
    switch (s) {
      case "ok": return 0;
      case "degraded": return 1;
      case "throttled": return 3;
      case "failed": return 4;
      default: return 2;
    }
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
    let ok = 0, degraded = 0, throttled = 0, failed = 0, unknown = 0, curated = 0, hiwikiOnly = 0, speedMeasured = 0;
    for (const m of mirrors) {
      const s = m.baseline && m.baseline.status ? m.baseline.status : "unknown";
      if (s === "ok") ok += 1;
      else if (s === "degraded") degraded += 1;
      else if (s === "throttled") throttled += 1;
      else if (s === "failed") failed += 1;
      else unknown += 1;
      const src = m.sources || [];
      if (src.includes("mirrorgate")) curated += 1;
      if (src.includes("hiwiki") && !src.includes("mirrorgate")) hiwikiOnly += 1;
      if (m.baseline && m.baseline.speedBps > 0 && m.baseline.speedOk) speedMeasured += 1;
    }
    statsEl.innerHTML =
      '<span class="stat-chip"><strong>' + mirrors.length + "</strong>个镜像</span>" +
      '<span class="stat-chip is-accent" title="基线状态为可用或部分可用"><strong>' + (ok + degraded) + "</strong>基线可用</span>" +
      '<span class="stat-chip" title="基线采样到速度的镜像"><strong>' + speedMeasured + "</strong>有速度数据</span>" +
      '<span class="stat-chip"><strong>' + curated + "</strong>本站精选</span>" +
      '<span class="stat-chip"><strong>' + hiwikiOnly + "</strong>hiwiki 种子</span>" +
      (throttled > 0 ? '<span class="stat-chip is-warn"><strong>' + throttled + "</strong>被限流</span>" : "") +
      (failed > 0 ? '<span class="stat-chip is-bad"><strong>' + failed + "</strong>不可用</span>" : "") +
      (unknown > 0 ? '<span class="stat-chip"><strong>' + unknown + "</strong>未探测</span>" : "");

    const q = $("dir-search").value.trim().toLowerCase();
    const status = $("dir-status").value;
    const source = $("dir-source").value;
    const kind = $("dir-kind").value;

    const filtered = mirrors.filter(function (m) {
      if (m.offlineSince) return false;
      if (q) {
        const hay = [m.id, m.name, m.host, m.network, m.region, (m.tags || []).join(" "), (m.sources || []).join(" ")].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const s = m.baseline && m.baseline.status ? m.baseline.status : "unknown";
      if (status === "usable") {
        if (s !== "ok" && s !== "degraded") return false;
      } else if (status === "ok") {
        if (s !== "ok") return false;
      } else if (status === "degraded") {
        if (s !== "degraded") return false;
      } else if (status === "throttled") {
        if (s !== "throttled") return false;
      } else if (status === "failed") {
        if (s !== "failed") return false;
      } else if (status === "unknown") {
        if (s !== "unknown" && s !== "unprobed") return false;
      }
      if (source !== "all" && !(m.sources || []).includes(source)) return false;
      if (kind !== "all" && !(m.kinds || []).includes(kind)) return false;
      return true;
    });

    filtered.sort(function (a, b) {
      const sa = directorySortStatus(a), sb = directorySortStatus(b);
      if (sa !== sb) return sa - sb;
      if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
      return String(a.name || a.host || "").localeCompare(String(b.name || b.host || ""));
    });

    countEl.textContent = "显示 " + filtered.length + " / " + mirrors.length + " 个镜像 · 基线生成于 " + core.formatDateTime(state.data.generatedAt) + " · 按基线状态与优先级排序";

    if (!filtered.length) {
      listEl.innerHTML = '<div class="empty">没有符合筛选条件的镜像。可以放宽状态或来源条件再试。</div>';
      return;
    }

    listEl.innerHTML = filtered.map(function (m) {
      const b = m.baseline || null;
      const s = b && b.status ? b.status : "unknown";
      const src = m.sources || [];
      const badges = [];
      if (src.includes("mirrorgate")) badges.push('<span class="badge badge-accent">本站精选</span>');
      if (src.includes("hiwiki")) badges.push('<span class="badge">hiwiki</span>');
      if (b && b.source === "hiwiki") badges.push('<span class="badge badge-muted">仅 hiwiki 观测</span>');
      badges.push('<span class="badge badge-muted">' + esc(core.mirrorKindLabel(m.style)) + "</span>");
      const name = m.name || m.host || m.id;
      const hostExtra = m.host && String(m.host).toLowerCase() !== String(name).toLowerCase()
        ? '<span class="cand-host">' + esc(m.host) + "</span>"
        : "";
      const net = [m.network, m.region].filter(Boolean).join(" · ");
      const kinds = (m.kinds || []).map(function (k) { return core.KIND_LABELS[k] || k; }).join(" / ");
      const baseLat = b && b.latencyMs > 0 ? core.formatLatency(b.latencyMs) : "—";
      const baseSpeed = b && b.speedBps > 0 && b.speedOk ? core.formatSpeed(b.speedBps) : (b && b.speedFallback ? "仅延迟" : "—");
      const sub = b ? (b.source === "hiwiki" ? "hiwiki 观测 · " : "基线 · ") + core.formatRelative(b.checkedAt) : "无基线数据";
      const homepage = isHttpUrl(m.homepage) ? m.homepage : "";
      const copyAddr = homepage || (isHttpUrl(m.base) ? m.base : "https://" + (m.host || ""));
      const latTitle = b ? baselineSummary(b) : "无基线数据";
      return '<article class="cand-row dir-row" data-id="' + esc(m.id) + '">' +
        '<div class="cand-main">' +
          '<div class="cand-name">' + esc(name) + "</div>" +
          '<div class="cand-meta">' + badges.join("") + hostExtra + (net ? "<span>" + esc(net) + "</span>" : "") + "</div>" +
          '<div class="dir-extra">支持：' + esc(kinds) + (b && b.note ? " · " + esc(b.note) : "") + "</div>" +
        "</div>" +
        '<div class="health-cell">' + pillHtml(s) + '<span class="cell-sub">' + esc(sub) + "</span></div>" +
        '<div class="metric-cell metric-latency" title="' + esc(latTitle) + '"><span class="m-label">延迟</span><span class="m-base">' + esc(baseLat) + "</span></div>" +
        '<div class="metric-cell metric-speed" title="站点基线速度"><span class="m-label">速度</span><span class="m-base">' + esc(baseSpeed) + "</span></div>" +
        '<div class="row-actions">' +
          (homepage
            ? '<a class="btn btn-sm btn-open" href="' + esc(homepage) + '" target="_blank" rel="noopener noreferrer" title="打开镜像主页">主页<svg class="icon" aria-hidden="true"><use href="#i-open"/></svg></a>'
            : "") +
          '<button type="button" class="btn btn-sm" data-action="copy-dir" data-id="' + esc(m.id) + '" title="复制镜像地址" data-addr="' + esc(copyAddr) + '">复制地址</button>' +
        "</div>" +
      "</article>";
    }).join("");
  }

  /* ---------- Copy actions ---------- */

  function toast(msg, kind) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.dataset.kind = kind || "ok";
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, 2600);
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

  function recoCopyText(kind) {
    const ranking = state.ranking;
    if (!state.info) return "";
    if (kind === "direct") return state.info.full;
    if (!ranking || !ranking.recommended) return "";
    const rec = ranking.recommended;
    if (kind === "url") return primaryRecoHref() || rec.url;
    if (kind === "url-mirror") return rec.url;
    if (kind === "cmd") return core.commandFor(state.info, rec.url);
    if (kind === "go") return goLinkFor(state.info, rec.mirror.id).href;
    return "";
  }

  /**
   * The primary recommended URL. When "推荐用 go. 自动路由" is on (default)
   * this is the stable go.<domain> link with via=auto, which the edge Worker
   * re-resolves to the current best mirror on every visit (probe page for
   * browsers, instant 302 for curl/CLI). Otherwise it is the concrete mirror
   * URL for the current recommendation.
   */
  function primaryRecoHref() {
    const rec = state.ranking && state.ranking.recommended;
    if (!rec) return "";
    if (state.recoGo) {
      const g = goLinkFor(state.info, null);
      if (g.kind === "worker") return g.href;
    }
    return rec.url;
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
    updateStrategyUI();
    rerankAndRender();
  }

  function onClick(ev) {
    const t = ev.target.closest("[data-action]");
    if (!t) return;
    const action = t.dataset.action;
    if (action === "copy-reco") {
      const kind = t.dataset.kind;
      const labels = { url: "已复制镜像链接。", cmd: "已复制命令。", go: "已复制分享短链。", direct: "已复制 GitHub 链接。" };
      copyText(recoCopyText(kind), labels[kind]);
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
    } else if (action === "probe-batch") {
      startBatchProbe();
    } else if (action === "smart-route") {
      smartRoute();
    } else if (action === "go-probe-toggle") {
      state.goProbeMode = !!t.checked;
      persistGoSettings();
      renderReco();
    } else if (action === "reco-go-toggle") {
      state.recoGo = !!t.checked;
      try { localStorage.setItem(RECOGO_KEY, state.recoGo ? "go" : "mirror"); } catch (e) { /* storage may be blocked */ }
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

    $("probe-btn").addEventListener("click", function () { startBatchProbe(); });
    const allBtn = $("probe-all-btn");
    if (allBtn) allBtn.addEventListener("click", function () { startProbeAll(); });
    const rangeSel = $("auto-probe-range");
    if (rangeSel) rangeSel.addEventListener("change", function () {
      state.autoProbeAll = rangeSel.value === "all";
      try { localStorage.setItem(AUTOPROBE_KEY, state.autoProbeAll ? "all" : "8"); } catch (e) { /* storage may be blocked */ }
      renderProbeControls();
    });
    $("probe-cancel").addEventListener("click", function () {
      if (state.abort) {
        state.abort.abort();
        setProbeStatus("正在停止本地探测…");
      }
    });
    $("toggle-candidates").addEventListener("click", function () {
      state.showAll = !state.showAll;
      renderCandidates();
    });
    $("retry-data").addEventListener("click", function () { loadData(); });

    $("dir-search").addEventListener("input", renderDirectory);
    $("dir-status").addEventListener("change", renderDirectory);
    $("dir-source").addEventListener("change", renderDirectory);
    $("dir-kind").addEventListener("change", renderDirectory);

    document.addEventListener("click", onClick);
    document.addEventListener("change", function (ev) {
      const t = ev.target.closest("[data-action]");
      if (!t) return;
      const a = t.dataset.action;
      if (a === "go-probe-n" || a === "go-probe-timeout") {
        const v = parseInt(t.value, 10);
        if (a === "go-probe-n") state.probeN = v || 8;
        else state.probeTimeout = v || 4500;
        persistGoSettings();
        renderReco();
      }
    });
    const smartBtn = $("smart-route-btn");
    if (smartBtn) smartBtn.addEventListener("click", function () { smartRoute(); });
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
    try {
      const a = localStorage.getItem(AUTOPROBE_KEY);
      state.autoProbeAll = a === "all";
    } catch (e) { /* localStorage unavailable */ }
    try {
      const r = localStorage.getItem(RECOGO_KEY);
      if (r === "mirror") state.recoGo = false;
      else state.recoGo = true;
    } catch (e) { /* localStorage unavailable */ }
    try {
      const s = JSON.parse(localStorage.getItem("mirrorgate:go-probe") || "null");
      if (s) {
        state.goProbeMode = !!s.on;
        state.probeN = [3, 5, 8].indexOf(s.n) >= 0 ? s.n : 8;
        state.probeTimeout = [3000, 4500, 6000, 8000].indexOf(s.timeout) >= 0 ? s.timeout : 4500;
      }
    } catch (e) { /* storage may be blocked */ }
    updateStrategyUI();
    if (isHttpUrl(cfg.repoUrl)) {
      const repo = $("repo-link");
      if (repo) repo.href = cfg.repoUrl;
    }
    renderDeployState();
    loadData();
  }

  init();
})();
