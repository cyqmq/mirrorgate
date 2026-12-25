"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const core = require(path.join(__dirname, "..", "assets", "core.js"));
const probeLib = require(path.join(__dirname, "..", "assets", "probe.js"));

const DATA = {
  probeUrls: {
    latency: "https://github.com/octocat/Hello-World/raw/master/README",
    speed: "https://github.com/git/git/archive/refs/tags/v2.43.0.zip",
  },
};

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

function withNow(now, fn) {
  const realNow = Date.now;
  Date.now = () => now;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

function streamResponse(chunks, status) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: status || 200 });
}

async function withFetch(mockFetch, fn) {
  const realFetch = globalThis.fetch;
  const realPerf = globalThis.performance;
  globalThis.fetch = mockFetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    globalThis.performance = realPerf;
  }
}

function abortableFailure() {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

test("cache: saveCache/loadCache round-trip and sanitize stored probes", () => {
  const still = withNow(1_700_000_000_000, () => {
    const storage = fakeStorage();
    assert.deepEqual(probeLib.loadCache(storage), {});
    assert.deepEqual(probeLib.loadCache(null), {});

    const probes = {
      ok1: {
        id: "ok1", name: "A".repeat(300), host: "a.example", at: 1_700_000_000_000 - 1000,
        baseKey: "b1-abc-123",
        reachable: 1, ok: true, latencyMs: 123.4, status: 206, throttled: false, canRead: true,
        canSpeed: true, speedBps: 500000.5, speedBytes: 262144, speedStatus: 206, speedError: "", error: "",
        mode: "cors", evil: "<script>", __proto__: { polluted: true },
      },
      badNum: {
        id: "badNum", at: 1_700_000_000_000 - 2000, latencyMs: -50, speedBps: "fast", status: NaN,
        reachable: true, ok: true, name: 42, host: "b.example",
      },
      noId: { at: 1_700_000_000_000 },
    };
    assert.equal(probeLib.saveCache(storage, probes), true);
    const raw = JSON.parse(storage.getItem(probeLib.STORAGE_KEY));
    assert.equal(raw.ok1.evil, undefined);
    assert.equal(raw.ok1.speedBytes, undefined);
    assert.equal(raw.ok1.baseKey, "b1-abc-123");
    assert.equal(raw.ok1.name.length, 200);
    assert.equal(raw.badNum.speedBps, 0);
    assert.equal(raw.badNum.latencyMs, 0);
    assert.equal(raw.badNum.status, 0);
    assert.equal(raw.badNum.name, "");
    assert.equal(raw.noId.id, "undefined");
    assert.equal(Object.prototype.hasOwnProperty.call(raw, "__proto__"), false);

    // noId was stored under key "noId" but carries id "undefined", so loadCache
    // rejects it as mismatched on the way back in.
    const loaded = probeLib.loadCache(storage);
    assert.deepEqual(Object.keys(loaded).sort(), ["badNum", "ok1"]);
    assert.equal(loaded.ok1.reachable, true);
    assert.equal(loaded.ok1.baseKey, "b1-abc-123");
    assert.equal(loaded.ok1.speedBps, 500000.5);
    assert.equal(loaded.ok1.latencyMs, 123.4);
    assert.equal(loaded.ok1.evil, undefined);
    assert.equal(loaded.badNum.reachable, true);
    assert.equal(loaded.badNum.ok, true);
    assert.equal(Object.prototype.polluted, undefined);
  });
  void still;
});

test("cache: loadCache keeps old entries indefinitely, drops future, mismatched and malformed entries", () => {
  const now = 1_700_000_000_000;
  withNow(now, () => {
    const storage = fakeStorage();
    const fresh = { id: "fresh", at: now - 60_000, ok: true, reachable: true };
    const old = { id: "old", at: now - 365 * 24 * 60 * 60 * 1000, ok: true, reachable: true };
    const future = { id: "future", at: now + 10 * 60_000, ok: true };
    const mismatch = { id: "other", at: now - 1000, ok: true };
    storage.setItem(probeLib.STORAGE_KEY, JSON.stringify({
      fresh, old, future, mismatch, notObject: "x", nul: null,
    }));
    const loaded = probeLib.loadCache(storage);
    assert.deepEqual(Object.keys(loaded).sort(), ["fresh", "old"]);
    assert.equal(loaded.fresh.ok, true);
    assert.equal(loaded.old.ok, true);

    storage.setItem(probeLib.STORAGE_KEY, "{not json");
    assert.deepEqual(probeLib.loadCache(storage), {});
    storage.setItem(probeLib.STORAGE_KEY, JSON.stringify([1, 2, 3]));
    assert.deepEqual(probeLib.loadCache(storage), {});
    storage.setItem(probeLib.STORAGE_KEY, "null");
    assert.deepEqual(probeLib.loadCache(storage), {});
  });
});

test("cache: saveCache keeps old entries indefinitely, caps at 80 and tolerates broken storage", () => {
  const now = 1_700_000_000_000;
  withNow(now, () => {
    const storage = fakeStorage();
    const probes = {
      old: { id: "old", at: now - 365 * 24 * 60 * 60 * 1000, ok: true },
    };
    for (let i = 0; i < 100; i++) {
      probes["m" + i] = { id: "m" + i, at: now - 1000, ok: true };
    }
    probes.notNum = { id: "notNum", at: String(now), ok: true };
    assert.equal(probeLib.saveCache(storage, probes), true);
    const saved = JSON.parse(storage.getItem(probeLib.STORAGE_KEY));
    const keys = Object.keys(saved);
    assert.equal(keys.length, 80);
    assert.equal(saved.old.ok, true);
    assert.equal(saved.notNum, undefined);
    assert.equal(keys[0], "old");
    assert.equal(probeLib.CACHE_MAX_ENTRIES, 80);

    assert.equal(probeLib.saveCache(null, probes), false);
    const throwing = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("quota"); } };
    assert.equal(probeLib.saveCache(throwing, probes), false);
    assert.deepEqual(probeLib.loadCache(throwing), {});
  });
});

test("baselineKey: stable across key order, changes when baseline probes update", () => {
  const base = {
    source: "globalping", checkedAt: "2026-12-24T06:20:55.386Z", status: "ok",
    latencyMs: 426, speedBps: 3657000, reliability: 1,
    regions: { 华北: { latencyMs: 307.5, speedOk: true }, 华东: { latencyMs: 458, speedOk: true } },
  };
  const reordered = {
    regions: { 华东: { speedOk: true, latencyMs: 458 }, 华北: { speedOk: true, latencyMs: 307.5 } },
    reliability: 1, speedBps: 3657000, latencyMs: 426, status: "ok",
    checkedAt: "2026-12-24T06:20:55.386Z", source: "globalping",
  };
  const key = probeLib.baselineKey(base);
  assert.equal(key, probeLib.baselineKey(reordered));
  assert.notEqual(key, probeLib.baselineKey({ ...base, checkedAt: "2026-12-25T06:20:55.386Z" }));
  assert.notEqual(key, probeLib.baselineKey({ ...base, latencyMs: 427 }));
  assert.notEqual(key, probeLib.baselineKey({ ...base, regions: { 华北: { latencyMs: 300, speedOk: true } } }));
  assert.equal(typeof probeLib.baselineKey(null), "string");
  assert.equal(probeLib.baselineKey(undefined), probeLib.baselineKey(null));
});

test("reconcileProbes: unchanged baselines keep local results; only updated mirrors are replaced", () => {
  const oldBase = {
    source: "globalping", checkedAt: "2026-12-24T00:00:00Z", status: "ok",
    latencyMs: 100, speedBps: 1000, reliability: 1,
  };
  const newBase = { ...oldBase, checkedAt: "2026-12-25T00:00:00Z", latencyMs: 200 };
  const oldKey = probeLib.baselineKey(oldBase);
  const probes = {
    a: { id: "a", baseKey: oldKey, at: 123, ok: true },
    b: { id: "b", baseKey: oldKey, at: 123, ok: true },
    legacy: { id: "legacy", at: 123, ok: true },
    gone: { id: "gone", baseKey: oldKey, at: 123, ok: true },
    bad: { id: "other", baseKey: oldKey, at: 123, ok: true },
  };
  const mirrors = [
    { id: "a", baseline: newBase },
    { id: "b", baseline: oldBase },
    { id: "legacy", baseline: oldBase },
  ];
  const rec = probeLib.reconcileProbes(probes, mirrors);
  assert.deepEqual(Object.keys(rec.probes), ["b"]);
  assert.equal(rec.probes.b, probes.b);
  assert.deepEqual(rec.replaced.sort(), ["a", "legacy"]);
  assert.deepEqual(rec.removed.sort(), ["gone"]);

  const untouched = probeLib.reconcileProbes({ b: probes.b }, mirrors);
  assert.deepEqual(Object.keys(untouched.probes), ["b"]);
  assert.deepEqual(untouched.replaced, []);
  assert.deepEqual(untouched.removed, []);

  const noBaselineMirrors = [{ id: "x" }];
  const noBaseKey = probeLib.baselineKey(null);
  const none = probeLib.reconcileProbes({ x: { id: "x", baseKey: noBaseKey, at: 1 } }, noBaselineMirrors);
  assert.deepEqual(Object.keys(none.probes), ["x"]);
});

test("probeOne: CORS latency + 256 KiB range speed sample on the happy path", async () => {
  const calls = [];
  const mirror = { id: "m1", host: "m1.example", style: "url", base: "https://m1.example/", kinds: ["release", "archive", "raw", "web"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    if (init.mode === "cors" && !init.headers) {
      return new Response(null, { status: 206 });
    }
    if (init.headers && init.headers.Range) {
      return streamResponse([new Uint8Array(64 * 1024), new Uint8Array(64 * 1024), new Uint8Array(64 * 1024), new Uint8Array(64 * 1024), new Uint8Array(64 * 1024)], 206);
    }
    throw new Error("unexpected fetch " + url + " " + JSON.stringify(init));
  }, async () => {
    const ctl = new AbortController();
    return probeLib.probeOne(mirror, DATA, core, { signal: ctl.signal });
  });

  assert.equal(calls.length, 2, "latency + speed only");
  const lat = calls[0];
  assert.equal(lat.init.mode, "cors");
  assert.equal(lat.init.cache, "no-store");
  assert.equal(lat.init.credentials, "omit");
  assert.equal(lat.init.redirect, "follow");
  assert.equal(lat.init.referrerPolicy, "no-referrer");
  assert.equal(lat.init.headers, undefined);
  assert.ok(lat.init.signal instanceof AbortSignal);
  assert.ok(lat.url.startsWith("https://m1.example/https://github.com/octocat/Hello-World/raw/master/README"));
  assert.match(lat.url, /[?&]mgcb=\d+-\d+$/);

  const speed = calls[1];
  assert.equal(speed.init.mode, "cors");
  assert.deepEqual(speed.init.headers, { Range: "bytes=0-262143" });
  assert.ok(speed.url.startsWith("https://m1.example/https://github.com/git/git/archive/refs/tags/v2.43.0.zip"));
  assert.match(speed.url, /[?&]mgcb=\d+-\d+$/);
  assert.notEqual(lat.url, speed.url);

  assert.equal(result.id, "m1");
  assert.equal(result.reachable, true);
  assert.equal(result.ok, true);
  assert.equal(result.throttled, false);
  assert.equal(result.canRead, true);
  assert.equal(result.canSpeed, true);
  assert.ok(result.latencyMs >= 0);
  assert.ok(result.status === 206 || result.status === 200);
  assert.equal(result.mode, "cors");
  assert.ok(result.speedBps > 0);
  assert.equal(result.speedStatus, 206);
  assert.equal(result.error, "");
});

test("probeOne: a CORS failure falls back to an opaque no-cors latency probe", async () => {
  const calls = [];
  const mirror = { id: "m2", host: "m2.example", style: "url", base: "https://m2.example/", kinds: ["raw", "archive"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    if (init.mode === "cors") throw new TypeError("CORS blocked");
    return {};
  }, async () => probeLib.probeOne(mirror, DATA, core, {}));

  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.mode, "cors");
  assert.equal(calls[1].init.mode, "no-cors");
  assert.equal(result.reachable, true);
  assert.equal(result.ok, true);
  assert.equal(result.throttled, false);
  assert.equal(result.canRead, false);
  assert.equal(result.canSpeed, false);
  assert.equal(result.mode, "no-cors");
  assert.equal(result.status, 0);
  assert.ok(result.latencyMs >= 0);
  assert.ok(result.speedError.includes("浏览器"));
  assert.ok(result.speedError.includes("盲测"));
  assert.ok(result.speedError.includes("同源"));
});

test("probeOne: server-side precheck status is authoritative when CORS is blocked (1027 -> throttled, not blind)", async () => {
  const calls = [];
  const mirror = { id: "mS1", host: "s1.example", style: "url", base: "https://s1.example", kinds: ["raw"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    if (init.mode === "cors") throw new TypeError("CORS blocked");
    return {}; // opaque no-cors: host answered, but status unreadable
  }, async () => probeLib.probeOne(mirror, DATA, core, {
    serverStatus: { status: 403, ok: false, ms: 42 }, // Cloudflare 1027 block page
  }));

  assert.equal(calls.length, 2, "cors + opaque no-cors latency only");
  assert.equal(calls[0].init.mode, "cors");
  assert.equal(calls[1].init.mode, "no-cors");
  assert.equal(result.reachable, true);
  assert.equal(result.ok, false);
  assert.equal(result.throttled, true);
  assert.equal(result.status, 403);
  assert.equal(result.canRead, true, "server status is a verified read, not the blind guess");
  assert.equal(result.canSpeed, false);
  assert.equal(result.mode, "server");
  assert.equal(result.speedBps, 0);
  assert.match(result.error, /403/);
});

test("probeOne: server precheck flags a 200 block page (ss.ok=false) as not-ok, not a blind pass", async () => {
  const calls = [];
  const mirror = { id: "mS3", host: "s3.example", style: "url", base: "https://s3.example", kinds: ["raw"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    if (init.mode === "cors") throw new TypeError("CORS blocked");
    return {};
  }, async () => probeLib.probeOne(mirror, DATA, core, {
    serverStatus: { status: 200, ok: false, ms: 55, error: "blocked" }, // 伪 200 Cloudflare block page
  }));

  assert.equal(result.reachable, true);
  assert.equal(result.ok, false, "a 200 that the server sniffed as a block page must not be ok");
  assert.equal(result.throttled, false);
  assert.equal(result.status, 200);
  assert.equal(result.canRead, true, "server status is a verified read");
  assert.equal(result.mode, "server");
  assert.match(result.error, /服务端判定该镜像不可用/);
});

test("probeOne: server-verified reachable mirror skips the doomed CORS speed probe", async () => {
  const calls = [];
  const mirror = { id: "mS2", host: "s2.example", style: "url", base: "https://s2.example", kinds: ["raw"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    if (init.mode === "cors") throw new TypeError("CORS blocked");
    return {};
  }, async () => probeLib.probeOne(mirror, DATA, core, {
    serverStatus: { status: 200, ok: true, ms: 80 },
  }));

  assert.equal(calls.length, 2, "no doomed CORS speed request");
  assert.equal(result.reachable, true);
  assert.equal(result.ok, true);
  assert.equal(result.throttled, false);
  assert.equal(result.status, 200);
  assert.equal(result.canRead, true);
  assert.equal(result.canSpeed, false);
  assert.equal(result.mode, "server");
  assert.match(result.speedError, /服务端/);
});

test("probeOne: 429 on latency is throttled, keeps latency, and never speed-probes", async () => {
  const calls = [];
  const mirror = { id: "m3", host: "m3.example", style: "url", base: "https://m3.example", kinds: ["raw"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    return new Response("slow down", { status: 429 });
  }, async () => probeLib.probeOne(mirror, DATA, core, {}));

  assert.equal(calls.length, 1);
  assert.equal(result.reachable, true);
  assert.equal(result.ok, false);
  assert.equal(result.throttled, true);
  assert.equal(result.status, 429);
  assert.equal(result.canSpeed, false);
  assert.equal(result.speedBps, 0);
  assert.ok(result.latencyMs >= 0);
  assert.match(result.error, /429/);
});

test("probeOne: 403 on latency is throttled and 500 is a plain failure", async () => {
  const mirror = { id: "m4", host: "m4.example", style: "url", base: "https://m4.example", kinds: ["raw"] };
  const forbidden = await withFetch(async () => new Response("no", { status: 403 }), async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(forbidden.throttled, true);
  assert.equal(forbidden.ok, false);
  assert.match(forbidden.error, /403/);

  const failed = await withFetch(async () => new Response("boom", { status: 500 }), async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(failed.reachable, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.throttled, false);
  assert.equal(failed.status, 500);
  assert.match(failed.error, /500/);
});

test("probeOne: throttling or failure during the speed probe is reported", async () => {
  const mirror = { id: "m5", host: "m5.example", style: "url", base: "https://m5.example", kinds: ["raw", "archive"] };
  const throttled = await withFetch(async (url, init) => {
    if (init.headers && init.headers.Range) return new Response("nope", { status: 429 });
    return new Response(null, { status: 200 });
  }, async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(throttled.reachable, true);
  assert.equal(throttled.canSpeed, false);
  assert.equal(throttled.throttled, true);
  assert.equal(throttled.ok, false);
  assert.equal(throttled.speedStatus, 429);
  assert.match(throttled.error, /429/);
  assert.match(throttled.speedError, /429/);

  const network = await withFetch(async (url, init) => {
    if (init.headers && init.headers.Range) throw new TypeError("Failed to fetch");
    return new Response(null, { status: 200 });
  }, async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(network.ok, true);
  assert.equal(network.canSpeed, false);
  assert.equal(network.throttled, false);
  assert.ok(network.speedError.length > 0);
});

test("probeOne: tiny speed bodies are rejected as unmeasurable", async () => {
  const mirror = { id: "m6", host: "m6.example", style: "url", base: "https://m6.example", kinds: ["raw", "archive"] };
  const result = await withFetch(async (url, init) => {
    if (init.headers && init.headers.Range) return streamResponse([new Uint8Array(512)], 200);
    return new Response(null, { status: 200 });
  }, async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(result.ok, true);
  assert.equal(result.canSpeed, false);
  assert.equal(result.speedBps, 0);
  assert.match(result.speedError, /过少/);
});

test("probeOne: allowSpeed=false skips the speed request entirely", async () => {
  const calls = [];
  const mirror = { id: "m7", host: "m7.example", style: "url", base: "https://m7.example", kinds: ["raw", "archive"] };
  const result = await withFetch(async (url, init) => {
    calls.push(url);
    return new Response(null, { status: 200 });
  }, async () => probeLib.probeOne(mirror, DATA, core, { allowSpeed: false }));
  assert.equal(calls.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.canSpeed, false);
  assert.match(result.speedError, /跳过/);

  const custom = await withFetch(async () => new Response(null, { status: 200 }),
    async () => probeLib.probeOne(mirror, DATA, core, {
      allowSpeed: false,
      skipSpeedReason: "浏览器省流模式已开启（saveData=true），跳过速度采样",
    }));
  assert.equal(custom.canSpeed, false);
  assert.match(custom.speedError, /saveData=true/);
  assert.match(custom.speedError, /跳过速度采样/);
});

test("probeOne: mirrors that only support archives probe headers via the archive URL", async () => {
  const calls = [];
  const mirror = { id: "m8", host: "m8.example", style: "url", base: "https://m8.example/", kinds: ["archive"] };
  const result = await withFetch(async (url, init) => {
    calls.push({ url, init });
    if (init.headers && init.headers.Range) return streamResponse([new Uint8Array(4096)], 206);
    return new Response(null, { status: 206 });
  }, async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.startsWith("https://m8.example/https://github.com/git/git/archive/refs/tags/v2.43.0.zip"));
  assert.ok(calls[1].url.startsWith("https://m8.example/https://github.com/git/git/archive/refs/tags/v2.43.0.zip"));
  assert.equal(calls[0].init.headers, undefined);
  assert.ok(calls[1].init.headers.Range);
  assert.equal(result.ok, true);
  assert.equal(result.canSpeed, true);
  assert.ok(result.speedBps > 0);
});

test("probeOne: a mirror that cannot serve any probe URL makes no request", async () => {
  const mirror = { id: "m9", host: "rawonly.example", style: "template", template: "https://rawonly.example/{owner}/{repo}/{ref}/{path}", kinds: ["raw"] };
  const data = { probeUrls: { latency: "https://github.com/o/r", speed: "https://github.com/o/r/archive/refs/tags/v1.zip" } };
  let calls = 0;
  const result = await withFetch(async () => { calls += 1; return new Response(null, { status: 200 }); }, async () => probeLib.probeOne(mirror, data, core, {}));
  // web latency URL has no {ref}, so it is unsupported; archive URL is unsupported too.
  assert.equal(calls, 0);
  assert.equal(result.reachable, false);
  assert.equal(result.ok, false);
  assert.match(result.error, /不支持/);

  const empty = await withFetch(async () => { calls += 1; return new Response(null, { status: 200 }); }, async () => probeLib.probeOne(mirror, {}, core, {}));
  assert.equal(calls, 0);
  assert.equal(empty.ok, false);
});

test("probeOne: network failure on both modes reports an unreachable mirror", async () => {
  const mirror = { id: "m10", host: "m10.example", style: "url", base: "https://m10.example", kinds: ["raw"] };
  const result = await withFetch(async () => { throw new TypeError("Failed to fetch"); }, async () => probeLib.probeOne(mirror, DATA, core, {}));
  assert.equal(result.reachable, false);
  assert.equal(result.ok, false);
  assert.equal(result.latencyMs, 0);
  assert.ok(result.error.length > 0);
});

test("probeOne: an aborted external signal rejects with AbortError", async () => {
  const mirror = { id: "m11", host: "m11.example", style: "url", base: "https://m11.example", kinds: ["raw", "archive"] };
  const ctl = new AbortController();
  ctl.abort();
  let calls = 0;
  await withFetch(async (url, init) => {
    calls += 1;
    if (init.signal && init.signal.aborted) throw abortableFailure();
    return new Response(null, { status: 200 });
  }, async () => {
    await assert.rejects(
      () => probeLib.probeOne(mirror, DATA, core, { signal: ctl.signal }),
      (err) => err && err.name === "AbortError"
    );
  });
  assert.equal(calls, 1, "the already-aborted signal should short-circuit the request");
});

test("failureResult returns a complete, JSON-cacheable failure record", () => {
  const r = probeLib.failureResult({ id: "m12", host: "m12.example" }, "boom", 1_700_000_000_000);
  assert.equal(r.id, "m12");
  assert.equal(r.name, "m12.example");
  assert.equal(r.host, "m12.example");
  assert.equal(r.at, 1_700_000_000_000);
  assert.equal(r.ok, false);
  assert.equal(r.reachable, false);
  assert.equal(r.throttled, false);
  assert.equal(r.canSpeed, false);
  assert.equal(r.speedBps, 0);
  assert.equal(r.error, "boom");
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
  assert.equal(probeLib.SPEED_MAX_BYTES, 256 * 1024);
});
