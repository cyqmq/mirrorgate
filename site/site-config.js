/*
 * Runtime configuration for the static MirrorGate console.
 * This file is public: never put tokens, account IDs or private keys here.
 */
window.MIRRORGATE_CONFIG = {
  // Public base URL of the Cloudflare Worker redirector, e.g. "https://go.example.com".
  // Leave empty to auto-derive it from the page host:
  //   mirror.<domain>  -> https://go.<domain>
  //   go.<domain>      -> the current origin
  // GitHub Pages / other hosts use goBaseFallback (or the static go.html preview).
  goBase: "",
  // Canonical go.<domain> used when the page host cannot be derived (GitHub Pages).
  goBaseFallback: "https://go.clc.ccwu.cc",
  // Monitor station base (probe-report upload + user-stats). Empty derives from
  // the page host: mirror.<domain> -> https://ms.<domain>. Used only for the
  // anonymous crowd-sourced probe upload; never blocks or alters the UI.
  msBase: "",
  msBaseFallback: "https://ms.clc.ccwu.cc",
  repoUrl: "https://github.com/cyqmq/mirrorgate",
  hiwikiUrl: "https://git.hiwiki.org/zh-CN/mirrors",
};
