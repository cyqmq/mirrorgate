/*
 * MirrorGate edge routing (pure functions, no platform APIs).
 *
 * The Worker is deliberately narrow: it only ever accepts public GitHub hosts
 * from a fixed allowlist, rewrites them through mirrors embedded at build time
 * (from site/data/mirrors.json), and otherwise falls back to GitHub direct.
 * It never proxies response bodies, never reads cookies/auth headers, and
 * never redirects to an arbitrary host.
 */

export const GITHUB_HOSTS = Object.freeze({
  "github.com": "github.com",
  "www.github.com": "github.com",
  "raw.githubusercontent.com": "raw.githubusercontent.com",
  "codeload.github.com": "codeload.github.com",
  "gist.github.com": "gist.github.com",
  "gist.githubusercontent.com": "gist.githubusercontent.com",
  "api.github.com": "api.github.com",
  "objects.githubusercontent.com": "objects.githubusercontent.com",
  "release-assets.githubusercontent.com": "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com": "github-releases.githubusercontent.com",
});

export const CDN_ONLY_HOSTS = new Set([
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export const MAX_URL_LENGTH = 2048;
export const MAX_VIA_LENGTH = 120;
export const DIRECT_URL = "https://github.com";

const TEMPLATE_RE = /\{([^{}]*)\}/g;
const KNOWN_PLACEHOLDERS = new Set([
  "url", "owner", "repo", "ref", "path", "tag", "file", "query", "scheme", "host",
]);
const RAW_FIELDS = new Set(["owner", "repo", "ref", "tag", "file"]);
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function fail(error, message) {
  return { ok: false, error, message };
}

/** Matches Go's url.PathEscape for one path segment. */
export function goPathEscape(seg) {
  return encodeURIComponent(seg)
    .replace(/%(24|26|2B|3A|3D|40)/gi, function (_, hex) {
      return String.fromCharCode(parseInt(hex, 16));
    })
    .replace(/[!'()*]/g, function (ch) {
      return "%" + ch.charCodeAt(0).toString(16).toUpperCase();
    });
}

function stripTrailingSlashes(p) {
  return p.replace(/\/+$/, "");
}

function classifyGitHubCom(info, segs) {
  info.kind = "web";
  if (segs.length === 0) return;
  info.owner = segs[0];
  if (segs.length >= 2) {
    const repoRaw = segs[1];
    const dotGit = repoRaw.endsWith(".git");
    info.repo = dotGit ? repoRaw.slice(0, -4) : repoRaw;
    if (dotGit) {
      info.kind = "git";
      return;
    }
  }
  if (segs.length < 3) return;
  const third = segs[2];

  if (third === "info" && segs.length >= 4 && segs[3] === "refs") {
    info.kind = "git";
    return;
  }
  if (third === "git-upload-pack" || third === "git-receive-pack") {
    info.kind = "git";
    return;
  }

  if (third === "releases") {
    if (segs.length >= 5 && segs[3] === "download") {
      info.kind = "release";
      info.tag = segs.slice(4, segs.length - 1).join("/");
      info.file = segs[segs.length - 1];
      info.path = segs.slice(4).map(goPathEscape).join("/");
      return;
    }
    if (segs.length >= 6 && segs[3] === "latest" && segs[4] === "download") {
      info.kind = "release";
      info.tag = "latest";
      info.file = segs[segs.length - 1];
      info.path = segs.slice(5).map(goPathEscape).join("/");
      return;
    }
  } else if (third === "archive") {
    info.kind = "archive";
    info.path = segs.slice(3).map(goPathEscape).join("/");
    return;
  } else if (third === "tarball" || third === "zipball") {
    info.kind = "archive";
    if (segs.length >= 4) {
      info.ref = segs[3];
      info.path = segs.slice(4).map(goPathEscape).join("/");
    }
    return;
  } else if (third === "raw") {
    if (segs.length >= 5) {
      info.kind = "raw";
      info.ref = segs[3];
      info.path = segs.slice(4).map(goPathEscape).join("/");
      return;
    }
  }
}

function classifyRawHost(info, segs) {
  info.kind = "web";
  if (segs.length === 0) return;
  info.owner = segs[0];
  if (segs.length >= 2) info.repo = segs[1];
  if (segs.length >= 3) {
    info.kind = "raw";
    info.ref = segs[2];
    info.path = segs.slice(3).map(goPathEscape).join("/");
  }
}

/**
 * Parse and validate a user-supplied URL (the `?url=` form). Only GitHub
 * hosts from the allowlist are accepted; everything else is an error so the
 * Worker can never act as an open redirector.
 *
 * Returns {ok:true, info} or {ok:false, error, message}.
 */
export function parseGitHubURL(raw) {
  if (typeof raw !== "string") return fail("invalid-url", "url parameter is required");
  let s = raw.trim();
  if (!s) return fail("missing-url", "url parameter is required");
  if (s.length > MAX_URL_LENGTH) return fail("url-too-long", "URL exceeds " + MAX_URL_LENGTH + " characters");
  if (CONTROL_CHARS_RE.test(s)) return fail("invalid-url", "URL contains control characters");

  if (!s.includes("://")) {
    const lower = s.toLowerCase();
    const bare = Object.keys(GITHUB_HOSTS).find(
      (h) => lower === h || lower.startsWith(h + "/") || lower.startsWith(h + "?") || lower.startsWith(h + "#")
    );
    if (!bare) return fail("unsupported-host", "only public GitHub hosts are accepted");
    s = "https://" + s;
  }

  const head = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(s);
  if (!head) return fail("invalid-url", "URL is malformed");
  const scheme = head[1].toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return fail("unsupported-scheme", "only http and https URLs are supported");
  }
  const authority = head[2];
  if (!authority) return fail("invalid-url", "URL is missing a host");
  if (authority.includes("@")) {
    return fail("credentials", "credentials in URLs are not allowed");
  }
  const portMatch = /^(\[[^\]]+\]|[^:]+):(\d*)$/.exec(authority);
  const hostRaw = portMatch ? portMatch[1] : authority;
  const port = portMatch ? portMatch[2] : "";
  const hostKey = hostRaw.toLowerCase().replace(/\.$/, "");
  if (!Object.prototype.hasOwnProperty.call(GITHUB_HOSTS, hostKey)) {
    return fail("unsupported-host", "only public GitHub hosts are accepted");
  }
  if (portMatch && port !== "443") {
    return fail("unsupported-port", "GitHub URLs must use the default HTTPS port");
  }

  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return fail("invalid-url", "URL is malformed");
  }
  if (u.username || u.password) return fail("credentials", "credentials in URLs are not allowed");
  if (u.port) return fail("unsupported-port", "GitHub URLs must use the default HTTPS port");

  const canonical = GITHUB_HOSTS[hostKey];
  if (CDN_ONLY_HOSTS.has(canonical)) {
    const p = stripTrailingSlashes(u.pathname);
    const query = u.search ? u.search.slice(1) : "";
    const original = "https://" + canonical + p + (query ? "?" + query : "");
    return {
      ok: true,
      info: {
        kind: "other", host: canonical, github: true, directOnly: true, directReason: "cdn",
        original, full: original, query, fragment: "",
        owner: "", repo: "", ref: "", path: "", tag: "", file: "",
        pathname: p,
      },
    };
  }

  const pathNoSlash = stripTrailingSlashes(u.pathname);
  let decodedSegs;
  try {
    decodedSegs = pathNoSlash.split("/").filter(Boolean).map((seg) => decodeURIComponent(seg));
  } catch (e) {
    return fail("invalid-path", "URL path contains invalid percent-encoding");
  }
  if (decodedSegs.some((seg) => seg === "." || seg === "..")) {
    return fail("invalid-path", "URL path must not contain . or .. segments");
  }
  const canonicalPath = pathNoSlash ? "/" + decodedSegs.map(goPathEscape).join("/") : "";
  const query = u.search ? u.search.slice(1) : "";
  const fragment = u.hash ? u.hash.slice(1) : "";
  const original = "https://" + canonical + canonicalPath + (query ? "?" + query : "");

  const info = {
    kind: "other", host: canonical, github: true, directOnly: false, directReason: "",
    original, full: fragment ? original + "#" + fragment : original,
    query, fragment, owner: "", repo: "", ref: "", path: "", tag: "", file: "",
    pathname: canonicalPath,
  };
  switch (canonical) {
    case "github.com":
      classifyGitHubCom(info, decodedSegs);
      break;
    case "raw.githubusercontent.com":
      classifyRawHost(info, decodedSegs);
      break;
    case "codeload.github.com":
      info.kind = "codeload";
      if (decodedSegs.length >= 1) info.owner = decodedSegs[0];
      if (decodedSegs.length >= 2) info.repo = decodedSegs[1].replace(/\.git$/, "");
      break;
    case "gist.github.com":
    case "gist.githubusercontent.com":
      info.kind = "gist";
      if (decodedSegs.length >= 1) info.owner = decodedSegs[0];
      if (decodedSegs.length >= 2) info.repo = decodedSegs[1];
      break;
    case "api.github.com":
      info.kind = "api";
      break;
    default:
      return fail("unsupported-host", "only public GitHub hosts are accepted");
  }
  return { ok: true, info };
}

/**
 * Phase 3 blob→raw rewrite: a github.com /owner/repo/blob/<ref>/<path> URL is
 * converted to the equivalent raw.githubusercontent.com URL (for proxy-type
 * mirrors that serve raw files but not HTML pages). Returns null for any other
 * URL. The result is validated by parseGitHubURL like any other URL.
 */
export function parseBlobAsRaw(info) {
  if (!info || info.kind !== "web" || info.host !== "github.com") return null;
  const m = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(String(info.pathname || ""));
  if (!m) return null;
  const rawURL = "https://raw.githubusercontent.com/" + m[1] + "/" + m[2] + "/" + m[3] + "/" + m[4];
  const parsed = parseGitHubURL(rawURL);
  if (!parsed.ok) return null;
  return parsed.info;
}

/**
 * Build a GitHub info object from a go.<domain> request URL.
 *
 * Accepted shapes (all GET/HEAD):
 *   /owner/repo/...                     -> https://github.com/owner/repo/...
 *   /<known github host>/path/...       -> https://<host>/path/...
 *   /?url=<encoded GitHub URL>          -> that URL (allowlisted hosts only)
 *
 * Returns {ok:true, info, via} or {ok:false, error, message}.
 */
export function parseGoRequest(requestUrl) {
  let u;
  try {
    u = new URL(requestUrl);
  } catch (e) {
    return fail("invalid-request", "request URL is malformed");
  }
  const params = new URLSearchParams(u.search);
  const rawVia = params.get("via");
  const via = rawVia == null ? "" : rawVia.trim();
  if (via.length > MAX_VIA_LENGTH) {
    return fail("invalid-via", "via parameter is too long");
  }
  if (/[\u0000-\u001f\u007f]/.test(via)) {
    return fail("invalid-via", "via parameter is malformed");
  }

  // /?url=... form (also accepts /index.html?url=...)
  const pathname = u.pathname || "/";
  if (pathname === "/" || pathname === "" || pathname === "/index.html") {
    const rawURL = params.get("url");
    if (rawURL == null || rawURL.trim() === "") {
      return fail("missing-url", "provide a GitHub path such as /owner/repo or a ?url= parameter");
    }
    const parsed = parseGitHubURL(rawURL);
    if (!parsed.ok) return parsed;
    return { ok: true, info: parsed.info, via };
  }

  // Path forms. Strip every `via` occurrence from the query; keep the rest.
  const kept = new URLSearchParams();
  for (const [k, v] of params) {
    if (k.toLowerCase() === "via") continue;
    kept.append(k, v);
  }
  const query = kept.toString();
  const fragment = "";

  const rawPath = stripTrailingSlashes(pathname);
  const rawSegs = rawPath.split("/").filter(Boolean);
  let decodedSegs;
  try {
    decodedSegs = rawSegs.map((seg) => decodeURIComponent(seg));
  } catch (e) {
    return fail("invalid-path", "request path contains invalid percent-encoding");
  }
  if (decodedSegs.some((seg) => seg === "." || seg === "..")) {
    return fail("invalid-path", "request path must not contain . or .. segments");
  }
  if (!decodedSegs.length) {
    return fail("missing-url", "provide a GitHub path such as /owner/repo or a ?url= parameter");
  }

  // ghproxy-compatible scheme-prefixed form, including Cloudflare/WAF merged
  // slashes and percent-encoded slashes:
  //   /https://github.com/o/r      /https:/github.com/o/r
  //   /https:%2F%2Fgithub.com/o/r  //https://github.com/o/r
  // The first path segment is a bare scheme ("https:" / "http:"), so it is
  // never a real GitHub owner. Reassemble the embedded absolute URL and
  // validate it through the same allowlist as ?url= so the Worker can never act
  // as an open redirector. The non-via query is appended, matching the path
  // forms.
  const joinedPath = decodedSegs.join("/");
  const schemeMatch = /^(https?):\/+([\s\S]+)$/i.exec(joinedPath);
  if (schemeMatch) {
    const rest = schemeMatch[2].replace(/^\/+/, "");
    if (!rest) {
      return fail("invalid-path", "URL is missing a host");
    }
    const embedded = schemeMatch[1].toLowerCase() + "://" + rest.split("/").map(goPathEscape).join("/");
    const target = embedded + (query ? "?" + query : "");
    const parsed = parseGitHubURL(target);
    if (!parsed.ok) return parsed;
    return { ok: true, info: parsed.info, via };
  }

  // /<github host>/... form. GitHub usernames cannot contain dots, so a first
  // segment such as "raw.githubusercontent.com" is never a real owner name.
  let hostKey = "github.com";
  let restRaw = rawSegs;
  let restDecoded = decodedSegs;
  const firstLower = decodedSegs[0].toLowerCase().replace(/\.$/, "");
  if (Object.prototype.hasOwnProperty.call(GITHUB_HOSTS, firstLower)) {
    hostKey = firstLower;
    restRaw = rawSegs.slice(1);
    restDecoded = decodedSegs.slice(1);
  }
  const canonical = GITHUB_HOSTS[hostKey];
  const canonicalPath = restRaw.length ? "/" + restDecoded.map(goPathEscape).join("/") : "";
  // The ?url= form caps the input URL; do the same for the path form so an
  // oversized path cannot produce a multi-kilobyte Location header.
  if (canonicalPath.length > MAX_URL_LENGTH || query.length > MAX_URL_LENGTH) {
    return fail("url-too-long", "URL exceeds " + MAX_URL_LENGTH + " characters");
  }

  if (CDN_ONLY_HOSTS.has(canonical)) {
    const original = "https://" + canonical + canonicalPath + (query ? "?" + query : "");
    return {
      ok: true,
      via,
      info: {
        kind: "other", host: canonical, github: true, directOnly: true, directReason: "cdn",
        original, full: original, query, fragment,
        owner: "", repo: "", ref: "", path: "", tag: "", file: "",
        pathname: canonicalPath,
      },
    };
  }

  const info = {
    kind: "other", host: canonical, github: true, directOnly: false, directReason: "",
    original: "https://" + canonical + canonicalPath + (query ? "?" + query : ""),
    full: "https://" + canonical + canonicalPath + (query ? "?" + query : "") + (fragment ? "#" + fragment : ""),
    query, fragment, owner: "", repo: "", ref: "", path: "", tag: "", file: "",
    pathname: canonicalPath,
  };
  switch (canonical) {
    case "github.com":
      classifyGitHubCom(info, restDecoded);
      break;
    case "raw.githubusercontent.com":
      classifyRawHost(info, restDecoded);
      break;
    case "codeload.github.com":
      info.kind = "codeload";
      if (restDecoded.length >= 1) info.owner = restDecoded[0];
      if (restDecoded.length >= 2) info.repo = restDecoded[1].replace(/\.git$/, "");
      break;
    case "gist.github.com":
    case "gist.githubusercontent.com":
      info.kind = "gist";
      if (restDecoded.length >= 1) info.owner = restDecoded[0];
      if (restDecoded.length >= 2) info.repo = restDecoded[1];
      break;
    case "api.github.com":
      info.kind = "api";
      break;
    default:
      return fail("unsupported-host", "only public GitHub hosts are accepted");
  }
  return { ok: true, info, via };
}

function renderTemplate(tpl, info) {
  if (!tpl) return null;
  const needed = [];
  let usesURL = false;
  let hasQueryPH = false;
  let m;
  TEMPLATE_RE.lastIndex = 0;
  while ((m = TEMPLATE_RE.exec(tpl)) !== null) {
    const name = m[1];
    if (!KNOWN_PLACEHOLDERS.has(name)) return null;
    needed.push(name);
    if (name === "url") usesURL = true;
    if (name === "query") hasQueryPH = true;
  }
  const values = {
    url: info.original,
    owner: info.owner || "",
    repo: info.repo || "",
    ref: info.ref || "",
    path: info.path || "",
    tag: info.tag || "",
    file: info.file || "",
    query: info.query || "",
    scheme: "https",
    host: info.host || "github.com",
  };
  for (const name of needed) {
    if (RAW_FIELDS.has(name) && !values[name]) return null;
  }
  let out = tpl.replace(TEMPLATE_RE, function (_, name) {
    const v = values[name];
    if (RAW_FIELDS.has(name) || name === "query") return goPathEscape(v);
    return v;
  });
  // Same rule as core.js/url.go: {url} already carries the original query.
  if (!usesURL && info.query && !hasQueryPH) {
    out += (out.includes("?") ? "&" : "?") + info.query;
  }
  if (info.fragment) out += "#" + info.fragment;
  return validateBuiltURL(out);
}

function ensureTrailingSlash(s) {
  if (!s) return s;
  return s.endsWith("/") ? s : s + "/";
}

/** Validate a built mirror URL: absolute, https, no credentials, real host. */
function validateBuiltURL(out) {
  try {
    const u = new URL(out);
    if (!u.host || u.protocol !== "https:" || u.username || u.password) return null;
    return out;
  } catch (e) {
    return null;
  }
}

/** Build the mirror URL for info, or null when this mirror cannot serve it. */
export function mirrorURL(mirror, info) {
  if (!mirror || !info || info.directOnly) return null;
  const kinds = mirror.kinds || [];
  if (!kinds.includes(info.kind)) return null;
  const fragment = info.fragment || "";
  if (mirror.style === "url") {
    if (typeof mirror.base !== "string" || !/^https:\/\//.test(mirror.base)) return null;
    return validateBuiltURL(ensureTrailingSlash(mirror.base) + info.original + (fragment ? "#" + fragment : ""));
  }
  if (mirror.style === "host") {
    if (typeof mirror.base !== "string" || !/^https:\/\//.test(mirror.base)) return null;
    const q = info.query ? "?" + info.query : "";
    // Preserve the original GitHub host (raw.githubusercontent.com, gist..., etc.)
    // instead of collapsing everything to github.com: a host-style proxy serves
    // that host's path only when it keeps the host in the URL it builds.
    return validateBuiltURL(ensureTrailingSlash(mirror.base) + (info.host || "github.com") + (info.pathname || "") + q + (fragment ? "#" + fragment : ""));
  }
  if (mirror.style === "template") {
    return renderTemplate(mirror.template, info);
  }
  return null;
}

// The monitor measures two buckets: raw files and release/archive downloads.
// A release or codeload URL consumes the archive bucket's verdict.
function kindBucket(kind) {
  if (!kind) return "";
  if (kind === "archive" || kind === "release" || kind === "codeload") return "archive";
  return kind;
}

function isUsableMirror(m, info) {
  if (!m || m.offlineSince) return false;
  const kind = info ? info.kind : "";
  const pageKind = kind === "web" || kind === "git" || kind === "gist";
  // Per-kind status from the monitor's raw vs release/archive split: a mirror
  // that serves archives but not raw must not be routed for raw (and vice
  // versa), even when its overall baseline is a partial "degraded".
  const bucket = info ? kindBucket(kind) : "";
  // Page/git/gist links are proxied by the same origin as archives. Use the
  // explicit per-kind verdict when the monitor has measured it; before that
  // (unverified) fall back to the archive bucket so the link still routes
  // through a mirror instead of bouncing to GitHub direct (which is often
  // slower/blocked for the users this station serves). A measured failed or
  // throttled verdict (e.g. a mirror that 404s repo pages) still excludes it.
  const checkBucket = pageKind
    ? (m.kindStatus && m.kindStatus[kind] ? kind : "archive")
    : bucket;
  if (checkBucket && m.kindStatus && Object.prototype.hasOwnProperty.call(m.kindStatus, checkBucket)) {
    const ks = m.kindStatus[checkBucket];
    if (ks && ks !== "ok" && ks !== "degraded" && ks !== "unknown" && ks !== "unprobed") return false;
  }
  return !m.status || m.status === "ok" || m.status === "degraded" || m.status === "unknown" || m.status === "unprobed";
}

/**
 * Decide where a request should go.
 *
 * Returns { target, mirror, mode, reason } where:
 *   target  absolute https URL (mirror or GitHub direct)
 *   mirror  mirror id, or "direct"
 *   mode    "auto" | "via" | "direct"
 *   reason  short machine-readable cause (useful for direct fallbacks)
 *
 * When a visitor region (华北/东北/... or "全国") is provided, auto picks the
 * usable mirror with the best score for THAT region (a visitor in 华东 is routed
 * by 华东 probes' latency), falling back to the national score when the region
 * is unknown or has no per-region data.
 */
export function resolveTarget(info, mirrors, viaRaw, region) {
  const list = Array.isArray(mirrors) ? mirrors : [];
  const via = typeof viaRaw === "string" ? viaRaw.trim() : "";
  const lowerVia = via.toLowerCase();

  const direct = function (reason) {
    return { target: info.full, mirror: "direct", mode: "direct", reason };
  };

  if (lowerVia === "direct") return direct("direct-requested");
  if (info.directOnly) return direct(info.directReason === "cdn" ? "direct-only" : "direct-only");

  if (lowerVia && lowerVia !== "auto") {
    const chosen = list.find(function (m) {
      return m && (String(m.id || "").toLowerCase() === lowerVia || String(m.host || "").toLowerCase() === lowerVia);
    });
    if (!chosen) return direct("via-unknown");
    const url = mirrorURL(chosen, info);
    if (!url) return direct("via-unsupported");
    return { target: url, mirror: chosen.id, mode: "via", reason: "explicit-via" };
  }

  // auto: best usable mirror for the visitor's region (or national fallback).
  const scoreOf = function (m) {
    if (region && m.regions && m.regions[region] && typeof m.regions[region].score === "number") return m.regions[region].score;
    return typeof m.score === "number" ? m.score : 0;
  };
  let best = null;
  for (const m of list) {
    if (!isUsableMirror(m, info)) continue;
    if (!best) { best = m; continue; }
    const a = scoreOf(m), b = scoreOf(best);
    if (a > b) best = m;
  }
  if (best) {
    const url = mirrorURL(best, info);
    if (url) return { target: url, mirror: best.id, mode: "auto", reason: "ranked-first" };
  }
  // Fallback: first usable mirror that yields a URL (covers URL-style errors).
  for (const m of list) {
    if (!isUsableMirror(m, info)) continue;
    const url = mirrorURL(m, info);
    if (url) return { target: url, mirror: m.id, mode: "auto", reason: "ranked-first" };
  }
  return direct("no-usable-mirror");
}

export function countUsableMirrors(mirrors) {
  return (Array.isArray(mirrors) ? mirrors : []).filter(isUsableMirror).length;
}
