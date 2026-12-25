"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const core = require(path.join(__dirname, "..", "assets", "core.js"));

const ROOT = path.join(__dirname, "..", "..");
const DATA_PATH = path.join(ROOT, "site", "data", "mirrors.json");
const WORKER_PATH = path.join(ROOT, "edge", "src", "mirrors.generated.js");

const SAMPLE_URLS = {
  release: "https://github.com/owner/repo/releases/download/v1.2.3/app.zip",
  archive: "https://github.com/owner/repo/archive/refs/tags/v1.2.3.zip",
  raw: "https://github.com/owner/repo/raw/main/README.md",
  git: "https://github.com/owner/repo.git",
  web: "https://github.com/owner/repo",
  gist: "https://gist.github.com/user/abc123",
  codeload: "https://codeload.github.com/owner/repo/zip/refs/heads/main",
  api: "https://api.github.com/repos/owner/repo",
};

const VALID_STYLES = new Set(["url", "host", "template"]);
const VALID_STATUS = new Set(["ok", "degraded", "throttled", "failed", "unknown", "unprobed"]);

function loadData() {
  return JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
}

test("site data: top-level shape, probe URLs and direct baseline", () => {
  const data = loadData();
  assert.ok(data.schema >= 1);
  assert.ok(data.generatedAt && Number.isFinite(Date.parse(data.generatedAt)));
  assert.ok(Array.isArray(data.mirrors) && data.mirrors.length > 0);
  assert.ok(data.generator, "generator attribution");
  assert.ok(data.catalogVersion >= 1);

  for (const key of ["latency", "speed"]) {
    const raw = data.probeUrls[key];
    const parsed = core.parseGitHubInput(raw);
    assert.equal(parsed.ok, true, "probeUrls." + key + " must parse: " + raw);
    assert.equal(parsed.info.kind, "raw", "probeUrls." + key + " kind (fixed repository sample)");
    assert.equal(parsed.info.owner, "cyqmq");
    assert.equal(parsed.info.repo, "mirrorgate");
    assert.equal(parsed.info.ref, "main");
  }
  assert.equal(
    data.probeUrls.latency,
    "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt"
  );
  assert.equal(
    data.probeUrls.speed,
    "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-speed.bin"
  );

  // Fixed samples live in the repository (samples/), not in the deployed site/.
  const latencyFile = path.join(ROOT, "samples", "probe-latency.txt");
  const speedFile = path.join(ROOT, "samples", "probe-speed.bin");
  const latencyStat = fs.statSync(latencyFile);
  const speedStat = fs.statSync(speedFile);
  assert.ok(latencyStat.size > 0 && latencyStat.size < 4096, "latency sample should be tiny");
  assert.ok(speedStat.size >= 256 * 1024, "speed sample must cover the 256 KiB range probe");

  // core/types.go (now in the engine repo cyqmq/mirrorgate-go) holds the same
  // defaults so cmd/sitegen reproduces probeUrls. The engine is checked out at
  // <workspace>/mirrorgate-go in CI, or as a sibling checkout locally.
  const goTypesCandidates = [
    path.join(ROOT, "mirrorgate-go", "core", "types.go"),
    path.join(ROOT, "..", "mirrorgate-go", "core", "types.go"),
  ];
  const goTypesPath = goTypesCandidates.find((p) => fs.existsSync(p));
  assert.ok(goTypesPath, "engine repo core/types.go not found (check out cyqmq/mirrorgate-go)");
  const goTypes = fs.readFileSync(goTypesPath, "utf8");
  assert.ok(goTypes.includes('DefaultLatencyProbeURL = "' + data.probeUrls.latency + '"'));
  assert.ok(goTypes.includes('DefaultSpeedProbeURL   = "' + data.probeUrls.speed + '"'));

  assert.ok(data.direct && data.direct.id === "direct");
  // direct.baseline is live probe data; a probe-free reproducible build may not
  // carry it. Validate it only when present.
  if (data.direct.baseline) {
    assert.ok(VALID_STATUS.has(data.direct.baseline.status));
  }
});

test("site data: every mirror is well-formed and safe to route through", () => {
  const data = loadData();
  const ids = new Set();
  for (const m of data.mirrors) {
    assert.equal(typeof m.id, "string");
    assert.ok(m.id.length > 0 && /^[a-z0-9][a-z0-9._-]*$/.test(m.id), "mirror id " + m.id);
    assert.equal(ids.has(m.id), false, "duplicate mirror id " + m.id);
    ids.add(m.id);

    assert.ok(VALID_STYLES.has(m.style), m.id + " style " + m.style);
    assert.ok(typeof m.host === "string" && m.host.length > 0, m.id + " host");
    assert.equal(/[\/\s@?#]/.test(m.host), false, m.id + " host should be a bare hostname: " + m.host);
    assert.ok(Array.isArray(m.kinds) && m.kinds.length > 0, m.id + " kinds");
    for (const k of m.kinds) {
      assert.ok(Object.prototype.hasOwnProperty.call(core.KIND_LABELS, k), m.id + " has unknown kind " + k);
    }
    assert.ok(typeof m.priority === "number" && Number.isFinite(m.priority) && m.priority >= 0, m.id + " priority");
    assert.ok(Array.isArray(m.sources) && m.sources.length > 0, m.id + " sources");
    for (const s of m.sources) assert.ok(["mirrorgate", "hiwiki"].includes(s), m.id + " source " + s);

    if (m.style === "url" || m.style === "host") {
      assert.ok(typeof m.base === "string" && /^https:\/\/[^/\s]+\/$/.test(m.base), m.id + " base " + m.base);
    }
    if (m.style === "template") {
      assert.ok(typeof m.template === "string" && /^https:\/\//.test(m.template), m.id + " template");
      assert.equal(/\s/.test(m.template), false, m.id + " template whitespace");
    }
    // hiwiki's host-style (path prefix) entries do not cover web pages.
    if (m.style === "host") {
      assert.equal(m.kinds.includes("web"), false, m.id + " host-style mirror must not claim web");
    }
    if (m.homepage !== undefined) {
      assert.match(m.homepage, /^https?:\/\//, m.id + " homepage");
    }

    if (m.baseline) {
      const b = m.baseline;
      assert.ok(VALID_STATUS.has(b.status), m.id + " baseline status " + b.status);
      for (const key of ["latencyMs", "speedBps", "reliability", "healthScore"]) {
        if (b[key] !== undefined) {
          assert.ok(typeof b[key] === "number" && Number.isFinite(b[key]) && b[key] >= 0, m.id + " baseline." + key);
        }
      }
      if (b.healthScore !== undefined) {
        assert.ok(b.healthScore <= 100, m.id + " baseline.healthScore must be 0-100");
      }
      if (b.status === "ok") {
        assert.equal(b.latencyOk, true, m.id + " ok baseline needs latencyOk");
        assert.ok(b.latencyMs > 0, m.id + " ok baseline needs latencyMs");
        // Speed is measured on a separate hourly pass, so a latency-first
        // baseline (the monitor station) may not carry a speed sample yet.
        // Validate speed only when the source actually reports it.
        if (b.speedBps !== undefined) {
          assert.equal(b.speedOk, true, m.id + " ok baseline with speed needs speedOk");
          assert.ok(b.speedBps > 0, m.id + " ok baseline with speed needs speedBps");
        }
      }
      if (b.status === "degraded") {
        // Either latency or speed succeeded; a partial probe must say why.
        assert.ok(b.latencyMs > 0 || b.speedBps > 0, m.id + " degraded baseline needs a measured metric");
        assert.ok(b.note || b.latencyError || b.speedError, m.id + " degraded baseline needs a reason");
      }
      if (b.latencyOk) {
        assert.ok(b.latencyMs > 0, m.id + " latencyOk needs latencyMs");
      }
      if (b.speedOk) {
        assert.ok(b.speedBps > 0, m.id + " speedOk needs speedBps");
      }
      if (b.source === "hiwiki") {
        assert.ok(m.sources.includes("hiwiki"), m.id + " hiwiki baseline needs hiwiki source");
      }
      if (b.verification !== undefined) {
        assert.ok(b.verification === "single" || b.verification === "multi", m.id + " bad baseline.verification");
      }
      if (b.kindResults !== undefined) {
        assert.ok(b.kindResults && typeof b.kindResults === "object", m.id + " kindResults must be an object");
        for (const kind of Object.keys(b.kindResults)) {
          const kr = b.kindResults[kind];
          assert.ok(kr && typeof kr === "object", m.id + " kindResults." + kind);
          assert.ok(typeof kr.ok === "boolean", m.id + " kindResults." + kind + ".ok must be boolean");
          assert.ok(VALID_STATUS.has(kr.status), m.id + " kindResults." + kind + ".status " + kr.status);
        }
      }
      if (b.partial) assert.equal(b.status, "degraded", m.id + " partial baseline must be degraded");
    }
  }
});

test("site data: every declared kind renders a syntactically valid https URL for its mirror", () => {
  const data = loadData();
  for (const m of data.mirrors) {
    if (m.offlineSince) continue;
    for (const kind of m.kinds) {
      const info = core.parseGitHubInput(SAMPLE_URLS[kind]).info;
      const url = core.mirrorURL(m, info);
      assert.ok(url, m.id + " should render kind " + kind);
      const parsed = new URL(url);
      assert.equal(parsed.protocol, "https:", m.id + " " + kind + " must stay https");
      assert.equal(parsed.username, "", m.id + " must not embed credentials");
      assert.equal(parsed.password, "", m.id + " must not embed credentials");
      // The rendered target must still carry the original GitHub path.
      const expectedPath = kind === "gist" ? "/user/abc123" : "/owner/repo";
      assert.ok(url.includes(expectedPath), m.id + " " + kind + " lost the repo path: " + url);
    }
    // Kinds the mirror does not declare must not render.
    for (const kind of Object.keys(SAMPLE_URLS)) {
      if (m.kinds.includes(kind)) continue;
      const info = core.parseGitHubInput(SAMPLE_URLS[kind]).info;
      assert.equal(core.mirrorURL(m, info), null, m.id + " must not render undeclared kind " + kind);
    }
  }
});

test("site data: every online mirror can route at least one fixed probe sample", () => {
  const data = loadData();
  const samples = ["latency", "speed"].map((k) => core.parseGitHubInput(data.probeUrls[k]).info);
  for (const m of data.mirrors) {
    if (m.offlineSince) continue;
    const routable = samples.filter((info) => core.mirrorURL(m, info));
    assert.ok(routable.length > 0, m.id + " cannot route the fixed latency/speed samples");
  }
});

test("site page: one-click probe controls sit on the always-visible landing panel", () => {
  const html = fs.readFileSync(path.join(ROOT, "site", "index.html"), "utf8");
  const workspaceAt = html.indexOf('id="workspace"');
  const panelAt = html.indexOf('id="probe-panel"');
  const probeBtnAt = html.indexOf('id="probe-btn"');
  assert.ok(workspaceAt > 0, "workspace section should exist");
  assert.ok(panelAt > 0 && panelAt < workspaceAt, "probe panel must be outside the hidden workspace");
  assert.ok(probeBtnAt > panelAt && probeBtnAt < workspaceAt, "primary probe button must be visible before routing");
  assert.ok(html.includes("data-probe-trigger"), "probe button should use the shared trigger hook");
  assert.equal(html.includes('id="probe-range"'), false, "probe range selector was removed in favor of all-mirror probing");
});

test("site console: local results are persistent and labeled as local, not baseline", () => {
  const html = fs.readFileSync(path.join(ROOT, "site", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "site", "assets", "app.js"), "utf8");
  const coreJs = fs.readFileSync(path.join(ROOT, "site", "assets", "core.js"), "utf8");
  const probeJs = fs.readFileSync(path.join(ROOT, "site", "assets", "probe.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "site", "assets", "styles.css"), "utf8");
  for (const source of [html, app, coreJs, probeJs]) {
    assert.equal(/\b15\s*分钟/.test(source), false, "console copy/logic must not use a 15-minute TTL");
  }
  for (const source of [app, coreJs, probeJs]) {
    assert.equal(source.includes("LOCAL_TTL_MS"), false);
    assert.equal(source.includes("freshProbe"), false);
    assert.equal(source.includes("CACHE_MAX_AGE_MS"), false);
  }
  assert.ok(app.includes("badge-local") && app.includes("本机实测"));
  assert.ok(css.includes(".badge-local"));
  assert.ok(app.includes("reconcileProbes") && app.includes("baselineKey"));
  assert.ok(html.includes("不会按时间过期"));
  // Latency-only local results (browser saveData/2g/3g or opaque mirrors) must
  // keep the baseline speed as an explicit fallback instead of collapsing scores.
  assert.ok(coreJs.includes('speedSource = "baseline"') && coreJs.includes("latencyOnlyLocal"));
  assert.ok(app.includes("smartRoutePick") && app.includes("localSpeedMeasured"));
  assert.ok(app.includes("如果打不开，请返回本页换其它镜像或 GitHub 直连"));
  // Regression guards: clear entry, traffic budget and mobile menu a11y state.
  assert.ok(html.includes('id="probe-clear"') && html.includes("清除本机测速结果"));
  assert.ok(html.includes('id="trust-probe"') && html.includes("约 10 MB"));
  assert.ok(app.includes("clearLocalProbes") && app.includes('setAttribute("aria-label", open ? "关闭菜单" : "打开菜单")'));
  assert.ok(app.includes("未采样速度") && app.includes("仅延迟"));
  // Speed-skip detection must be transparent: name the exact API signal and
  // let the visitor override it explicitly, instead of silently saying
  // "省流/慢速网络".
  assert.ok(html.includes('id="probe-conn"') && html.includes('id="probe-force-speed"'));
  assert.ok(app.includes("navigator.connection") && app.includes("effectiveType"));
  assert.ok(app.includes("skipSpeedReason") && app.includes("仍要采样速度"));
  assert.ok(!app.includes("检测到省流/慢速网络"));
  // Force-speed override is a switch button, not a checkbox.
  assert.ok(html.includes('role="switch"') && html.includes('aria-checked="false"'));
  assert.ok(app.includes('getAttribute("aria-checked") === "true"'));
  assert.equal(html.includes('type="checkbox"'), false, "force-speed should use a switch button");
  // Directory ordering options: 镜像 / 健康 / 延迟 / 速度.
  assert.ok(html.includes('id="dir-sort"'));
  for (const v of ["name", "health", "latency", "speed"]) {
    assert.ok(html.includes('<option value="' + v + '"'), "missing directory sort option " + v);
  }
  assert.ok(app.includes("directoryLatencyOf") && app.includes("cmpHealth") && app.includes("sortBy"));
  // Opaque probes are labelled unverified, not "ok", and the wording names CORS.
  assert.ok(coreJs.includes('canRead === false') && coreJs.includes('"unverified"'));
  assert.ok(app.includes("盲测可达") && app.includes("同源策略"));
  assert.ok(probeJs.includes("盲测延迟") && probeJs.includes("同源策略"));
  // Deploy/disclaimer block: card style, no "点击展开" copy, animated reveal,
  // and a real SVG chevron instead of a text glyph that can render as "?".
  assert.equal(html.includes("点击展开"), false);
  assert.ok(html.includes('id="i-chevron"') && html.includes("deploy-chevron"));
  assert.ok(css.includes("deployReveal") && css.includes(".deploy {") && css.includes("border-radius: 20px"));
  // One CTA per action: no duplicate workspace probe row and no separate hero
  // smart-route button; the recommendation card merges test+open into one step.
  assert.equal(html.includes('id="probe-btn-workspace"'), false, "workspace duplicate probe row must stay removed");
  assert.equal(html.includes('id="smart-route-btn"'), false, "hero smart-route button must stay removed");
  assert.ok(app.includes('data-action="smart-route"') && app.includes("测速并打开最快的"));
  // The merged CTA switches to a plain open link once every candidate is
  // measured locally; both branches must exist in the actions builder.
  assert.ok(app.includes("fullLocal") && app.includes("打开推荐镜像"));
  assert.ok(app.includes("smartTitle") && app.includes("测速并打开最快的"));
  // Mobile: hide the baseline banner, keep the command area compact (curl by
  // default, wget/aria2c behind 更多命令) with a middle-truncated URL that
  // expands to wrap instead of forcing horizontal scroll, and keep secondary
  // CTA buttons visibly bordered.
  assert.match(css, /#rank-source\s*\{\s*display:\s*none;/);
  assert.match(css, /\.reco-actions \.btn:not\(\.btn-primary\)\s*\{[^}]*background:\s*var\(--bg-elev\);/s);
  assert.ok(css.includes(".reco-score-label") && css.includes(".reco-rank"));
  assert.match(css, /\.btn\s*\{[^}]*min-height:\s*44px;/s, "primary/secondary buttons need a 44px touch target");
  assert.match(css, /\.cmd-code \.cmd-short\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.cmd-code \.cmd-full\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.equal(/\.reco-cmd code\s*\{[^}]*white-space:\s*nowrap;/.test(css), false, "command area must not force a nowrap horizontal scrollbar");
  assert.ok(app.includes("更多命令") && app.includes('<details class="cmd-more">'), "wget/aria2c must be folded into 更多命令");
  // Per-kind capability labels: a mirror declares what its template supports
  // and the chips show the measured raw/archive verdict, with unmeasured
  // page/git/gist kinds marked 未验证 (still routed via the archive proxy,
  // never bounced to GitHub direct, but flagged as a risk).
  assert.ok(app.includes("kindCapability") && app.includes('class="kind-chip '), "directory/recommendation must render per-kind capability chips");
  assert.ok(app.includes("is-ok") && app.includes("is-bad") && app.includes("is-unknown"), "capability chips need ok/bad/unverified states");
  assert.ok(app.includes("能用什么") && app.includes("未验证"), "recommendation must explain what a mirror can serve");
  assert.ok(app.includes("未分测"), "unverified page kinds must show a risk badge");
  assert.ok(app.includes("proxyHostTags") && app.includes("host-tag"), "mirror must show which GitHub hosts it proxies");
  assert.ok(app.includes("fetchCrowdStats") && app.includes("maybeAutoCrowdProbe") && app.includes("autoCrowdRun"), "crowd baseline must auto-probe on load and fetch visitor stats");
  assert.ok(app.includes("crowdBadge") && app.includes("众包实测"), "directory/recommendation must surface the crowd-sourced baseline");
  assert.ok(app.includes("uploadConsent") && app.includes("granted"), "crowd upload stays consent-gated");
  // Verification-priority directory UX: green multi-vantage mirrors sort first
  // within a health band, and the status filter maps 待验证 correctly so it is
  // not dead UI (single-point precheck ok + local blind both count).
  assert.ok(app.includes("verificationRank") && app.includes("isSinglePendingOk"), "directory sorting/filtering must use verification level");
  assert.ok(html.includes("待验证（单点预检/盲测）"), "status filter must have a 待验证 option matching single-point/盲测");
  // Default 打开推荐镜像 does a light latency probe instead of blindly
  // following a stale baseline guess, so a dead line is caught pre-navigation.
  assert.ok(app.includes("openRecommendedLight") && app.includes('data-action="open-light"'), "default open must light-probe then fall back to the next usable candidate");
  assert.ok(app.includes("只更新目录、不跳转"), "smart-route tooltip must contrast with the top one-click probe");
  // go. short-link Worker health: monitor it and fall back to GitHub direct so
  // a Cloudflare rate-limited redirector never leaves the visitor on a dead link.
  assert.ok(app.includes("checkGoHealth") && app.includes("goDown"), "console must monitor the go. Worker and fall back when down");
  assert.ok(html.includes('id="go-alert"'), "go. outage banner must exist");
  // Honest catalog count: "收录 N · 可用 X · 待验证 Y · 不可用 Z" so "39 mirrors"
  // never reads as 39 working (third-party mirrors die without warning).
  assert.ok(app.includes("收录 ") && app.includes("待验证 ") && app.includes("不可用 "), "footer must split usable/pending/dead");
  assert.ok(css.includes(".kind-chip.is-ok") && css.includes(".kind-chip.is-unknown") && css.includes(".kind-list") && css.includes(".host-tag"), "capability chip + host tag styles must exist");
  assert.ok(app.includes("middleTruncate") && app.includes("cmdShortLine"), "command URL must be middle-truncated");
  assert.ok(app.includes('data-action="toggle-cmd"') && app.includes("toggleCmd") && app.includes("data-cmd-index"), "expanded command and per-command copy must exist");
  // Dead directory filters: options with zero matching rows are hidden and a
  // selected option that disappears falls back to all instead of a blank list.
  assert.ok(app.includes("syncDirStatusOptions") && app.includes("counts.blocked"), "directory status filters must be data-driven");
  assert.ok(html.includes("尚未测速 · 当前按站点基线"), "probe status should be a single action hint");
  // First-screen copy is concise; the fixed-sample/256KB/cache explanation
  // lives in title/tooltip and the FAQ instead of the hero lead.
  const lead = (html.match(/<p class="lead">([\s\S]*?)<\/p>/) || [])[1] || "";
  assert.ok(lead.includes("MirrorGate 只做路由") && lead.length < 120, "hero lead must stay 1-2 short sentences");
  assert.equal(lead.includes("与你要下载的文件无关"), false);
  assert.ok(html.includes("约 256 KB") && html.includes("固定样本"), "mechanism details must remain in tooltip/FAQ");
  // Probe honesty guards: single-point precheck is never painted as verified
  // multi-vantage green; raw vs archive partial results and DNS/blocked
  // verdicts have their own labels; completed runs upload only with consent.
  assert.ok(app.includes("单点预检·待验证") && app.includes("单点预检通过"));
  assert.ok(app.includes("部分可用（") && app.includes("DNS 污染/被阻断"));
  assert.ok(app.includes("baselineKindResult") && app.includes("kindResults"));
  assert.ok(app.includes("uploadProbeReports(runIds)"), "completed probe runs must attempt the consent-gated upload");
  assert.ok(html.includes("单点预检") && html.includes("多视点验证") && html.includes("部分可用（raw 不可用）"));
  assert.equal(css.includes("word-break: break-all"), false, "command must not break URLs mid-scheme");
  // The mobile menu a11y state, clear entry and traffic budget remain covered.
  // Asset URLs are versioned so a revalidated HTML page cannot keep running
  // stale browser-cached JS/CSS after a deployment (same reason max-age=600
  // was removed from /assets/* in site/_headers).
  for (const asset of ["styles.css", "core.js", "probe.js", "app.js"]) {
    assert.match(html, new RegExp(asset.replace(".", "\\.") + "\\?v="), "index.html should version " + asset);
  }
  const headers = fs.readFileSync(path.join(ROOT, "site", "_headers"), "utf8");
  assert.ok(!/max-age=600/.test(headers), "assets must revalidate instead of browser-caching for 10 minutes");
});

test("site data: hiwiki seeds are labeled and attribution-only hosts stay isolated", () => {
  const data = loadData();
  const hiwiki = data.mirrors.filter((m) => m.sources.includes("hiwiki"));
  const curated = data.mirrors.filter((m) => m.sources.includes("mirrorgate"));
  assert.ok(hiwiki.length > 0, "hiwiki seed mirrors should be present");
  assert.ok(curated.length > 0, "curated mirrors should be present");
  for (const m of hiwiki) {
    assert.ok(m.sources.includes("mirrorgate") ? true : m.id.startsWith("hi-"), m.id + " hiwiki-only id should be namespaced");
  }
  const h = data.sources && data.sources.hiwiki;
  if (h) {
    assert.ok(h.url, "hiwiki source url for attribution");
  }
});

test("worker generated module: mirrors are embedded, unique, usable-first and score-ordered", async () => {
  const data = loadData();
  const mod = await import(pathToFileURL(WORKER_PATH).href);
  const { MIRROR_DATA, MIRRORS, GENERATED_AT } = mod;
  assert.ok(MIRROR_DATA && Array.isArray(MIRRORS));
  assert.equal(GENERATED_AT, MIRROR_DATA.generatedAt);
  // The Worker copy truncates generatedAt to whole seconds.
  const drift = Math.abs(Date.parse(GENERATED_AT) - Date.parse(data.generatedAt));
  assert.ok(drift >= 0 && drift < 1000, "generatedAt drift " + drift + "ms");
  assert.equal(MIRROR_DATA.mirrorCount, MIRRORS.length);

  const expected = data.mirrors.filter((m) => !m.offlineSince);
  assert.equal(MIRRORS.length, expected.length, "worker should embed every online mirror");
  const dataById = new Map(data.mirrors.map((m) => [m.id, m]));
  const seen = new Set();
  let seenUnusable = false;
  let previousUsable = true;
  let previousScore = Infinity;
  for (const wm of MIRRORS) {
    assert.equal(seen.has(wm.id), false, "duplicate worker mirror " + wm.id);
    seen.add(wm.id);
    const dm = dataById.get(wm.id);
    assert.ok(dm, "worker mirror not in site data: " + wm.id);
    assert.equal(wm.style, dm.style);
    assert.equal(wm.base || "", dm.base || "");
    assert.equal(wm.template || "", dm.template || "");
    assert.deepEqual(wm.kinds, dm.kinds);
    assert.ok(VALID_STYLES.has(wm.style));
    assert.ok(wm.name && wm.host, wm.id + " name/host");
    // The Worker must never rewrite non-https bases/templates.
    if (wm.base) assert.match(wm.base, /^https:\/\//);
    if (wm.template) assert.match(wm.template, /^https:\/\//);

    const usable = wm.status === "ok" || wm.status === "degraded" || wm.status === "unknown" || wm.status === "unprobed" || !wm.status;
    if (!usable) seenUnusable = true;
    assert.equal(usable && seenUnusable, false, "usable mirrors must all sort before unusable ones: " + wm.id);
    if (usable === previousUsable && Math.abs(previousScore - wm.score) > 1e-9) {
      assert.ok(wm.score <= previousScore, "worker mirrors must be sorted by score desc: " + wm.id);
    }
    previousScore = wm.score;
    previousUsable = usable;
  }
  assert.ok(MIRRORS.some((m) => m.status === "ok"), "at least one usable worker mirror expected");
});
