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

import { MIRRORS, MIRROR_DATA } from "./mirrors.generated.js";
import { parseGoRequest, resolveTarget, countUsableMirrors, DIRECT_URL } from "./routing.js";

const DEFAULT_HOME_URL = "https://github.com/cyqmq/mirrorgate";
const ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
const EXPOSE_HEADERS = "X-MirrorGate-Mirror, X-MirrorGate-Mode, X-MirrorGate-Kind, X-MirrorGate-Reason";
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
    if (u.protocol === "https:" || u.protocol === "http:") return u.href;
  } catch (e) { /* fall through to the default */ }
  return DEFAULT_HOME_URL;
}

function isHttpsTarget(value) {
  if (typeof value !== "string" || !value || /[\r\n]/.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !!u.host;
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

  if (pathname === "/robots.txt") {
    return textResponse(200, ROBOTS_TXT, "text/plain; charset=utf-8", { "Cache-Control": "public, max-age=3600" }, head);
  }

  if (pathname === "/_health") {
    return jsonResponse(200, {
      ok: true,
      service: "mirrorgate-go",
      mirrors: MIRRORS.length,
      usable: countUsableMirrors(MIRRORS),
      generatedAt: MIRROR_DATA.generatedAt,
      catalogVersion: MIRROR_DATA.catalogVersion,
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

  const decision = resolveTarget(parsed.info, MIRRORS, parsed.via);
  return redirectResponse(parsed.info, decision, head);
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env || {});
  },
};

export { MIRRORS, MIRROR_DATA, DIRECT_URL };
