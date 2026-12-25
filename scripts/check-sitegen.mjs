#!/usr/bin/env node
/*
 * Compare a freshly generated (probe-free) site data snapshot with the
 * committed one. The baseline metrics differ because they come from the
 * maintainer's own probing, so this only checks the *structure* of the
 * catalog merge: mirror ids, hosts, styles, bases, templates, kinds and
 * priorities, plus the probe URLs, direct entry and source attribution.
 *
 * Usage:
 *   node scripts/check-sitegen.mjs \
 *     --expected-mirrors site/data/mirrors.json \
 *     --expected-worker edge/src/mirrors.generated.js \
 *     --actual-mirrors /tmp/mirrors.json \
 *     --actual-worker /tmp/mirrors.generated.js
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function mirrorKey(m) {
  return JSON.stringify({
    id: m.id, host: m.host, style: m.style, base: m.base || "", template: m.template || "",
    kinds: [...(m.kinds || [])].sort(), priority: m.priority,
    sources: [...(m.sources || [])].sort(), homepage: m.homepage || "",
    offlineSince: m.offlineSince || null,
  });
}

function load(pathname) {
  const resolved = path.resolve(pathname);
  return JSON.parse(fs.readFileSync(resolved, "utf8"));
}

function loadWorker(pathname) {
  // The worker module is an ES module; import it by file URL.
  return import(pathToFileURL(path.resolve(pathname)).href);
}

const expectedArg = arg("--expected-mirrors");
const actualArg = arg("--actual-mirrors");
const expectedWorkerArg = arg("--expected-worker");
const actualWorkerArg = arg("--actual-worker");
if (!expectedArg || !actualArg || !expectedWorkerArg || !actualWorkerArg) {
  console.error(
    "usage: node scripts/check-sitegen.mjs --expected-mirrors M.json --expected-worker W.js --actual-mirrors A.json --actual-worker WA.js"
  );
  process.exit(2);
}

const expected = load(expectedArg);
const actual = load(actualArg);
const [expectedWorker, actualWorker] = await Promise.all([
  loadWorker(expectedWorkerArg),
  loadWorker(actualWorkerArg),
]);

const problems = [];
function eq(label, a, b) {
  if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(label);
}

eq("schema", actual.schema, expected.schema);
eq("catalogVersion", actual.catalogVersion, expected.catalogVersion);
eq("probeUrls", actual.probeUrls, expected.probeUrls);
eq("direct.id", actual.direct && actual.direct.id, expected.direct && expected.direct.id);
eq("sources", actual.sources, expected.sources);

const expMap = new Map(expected.mirrors.map((m) => [m.id, mirrorKey(m)]));
const actMap = new Map(actual.mirrors.map((m) => [m.id, mirrorKey(m)]));
eq("mirror count", actual.mirrors.length, expected.mirrors.length);
for (const [id, key] of expMap) {
  eq("mirror " + id, actMap.get(id), key);
}
for (const id of actMap.keys()) {
  if (!expMap.has(id)) problems.push("unexpected mirror " + id);
}

// The Worker copy must embed exactly the same online mirrors.
const actWorkerIds = new Set(actualWorker.MIRRORS.map((m) => m.id));
const expWorkerIds = new Set(expectedWorker.MIRRORS.map((m) => m.id));
eq("worker mirror count", actualWorker.MIRRORS.length, expectedWorker.MIRRORS.length);
for (const id of expWorkerIds) {
  eq("worker has " + id, actWorkerIds.has(id), true);
}
for (const id of actWorkerIds) {
  if (!expWorkerIds.has(id)) problems.push("unexpected worker mirror " + id);
}
// The Worker routes per kind (raw vs release/archive) and per region, so the
// embedded mirror must carry kindStatus + regions["全国"].score even when a
// sitegen regeneration uses monitor-only baselines (values legitimately differ
// from the Globalping-overlaid committed copy, but the shape must survive).
for (const m of actualWorker.MIRRORS) {
  if (!m.kindStatus || typeof m.kindStatus !== "object") {
    problems.push("worker " + m.id + " is missing kindStatus");
  }
  const nat = m.regions && m.regions["全国"];
  if (!nat || typeof nat.score !== "number") {
    problems.push("worker " + m.id + " is missing regions[\"全国\"].score");
  }
  if (typeof m.score !== "number") {
    problems.push("worker " + m.id + " is missing numeric score");
  }
}
eq("worker mirrorCount field", actualWorker.MIRROR_DATA.mirrorCount, actualWorker.MIRRORS.length);
eq("worker generatedAt is UTC", /Z$/.test(actualWorker.GENERATED_AT), true);

// The Worker copy must be ranked usable-first, then by score descending, then
// priority descending, then id ascending. Validate the ordering property so a
// regression in rankMirrorsForWorker (same id set, wrong order) is caught here
// and not only by the site data test.
const workerUsable = (m) => ["ok", "degraded", "unknown", "", "unprobed"].includes(m.status || "");
{
  const ms = actualWorker.MIRRORS;
  let seenNonUsable = false;
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i];
    if (!workerUsable(m)) seenNonUsable = true;
    if (seenNonUsable && workerUsable(m)) {
      problems.push("worker order: usable mirror " + m.id + " appears after a non-usable mirror");
      break;
    }
  }
  for (let i = 1; i < ms.length; i++) {
    const a = ms[i - 1], b = ms[i];
    if (workerUsable(a) === workerUsable(b) && typeof a.score === "number" && typeof b.score === "number") {
      if (b.score > a.score) {
        problems.push("worker order: score increases at " + b.id + " (" + b.score + " > " + a.score + ")");
        break;
      }
    }
  }
}

if (problems.length) {
  console.error("check-sitegen: " + problems.length + " mismatch(es):");
  for (const p of problems.slice(0, 30)) console.error("  - " + p);
  process.exit(1);
}
console.log(
  "check-sitegen: OK (" + expected.mirrors.length + " mirrors, " +
  actualWorker.MIRRORS.length + " worker mirrors, catalog v" + expected.catalogVersion + ")"
);
