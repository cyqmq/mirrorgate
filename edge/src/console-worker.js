/*
 * MirrorGate console Worker.
 *
 * Serves the static console (site/) via the ASSETS binding and exposes a small
 * /_region endpoint that reports the visitor's mainland-China region
 * (华北 / 东北 / 华东 / 华中 / 华南 / 西南 / 西北) derived from Cloudflare's
 * request.cf geo metadata, so the console can show the baseline measured by
 * Globalping probes in the visitor's own region instead of a national average.
 *
 * GET /_region -> { ok, ip, country, region, city, timezone, colo, asn, ... }
 * everything else -> env.ASSETS.fetch(request)
 */
import { regionForCf } from "./regions.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const endpoint = (url.pathname.replace(/\/+$/, "") || "/").toLowerCase();
    if (endpoint === "/_region") {
      const cf = request.cf || {};
      const body = {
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
        latitude: cf.latitude != null ? cf.latitude : null,
        longitude: cf.longitude != null ? cf.longitude : null,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }
    return env.ASSETS.fetch(request);
  },
};
