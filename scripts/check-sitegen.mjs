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

const expected = load(arg("--expected-mirrors"));
const actual = load(arg("--actual-mirrors"));
const [expectedWorker, actualWorker] = await Promise.all([
  loadWorker(arg("--expected-worker")),
  loadWorker(arg("--actual-worker")),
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
const expIds = new Set(expMap.keys());
const actWorkerIds = new Set(actualWorker.MIRRORS.map((m) => m.id));
eq("worker mirror count", actualWorker.MIRRORS.length, expectedWorker.MIRRORS.length);
for (const id of expIds) {
  eq("worker has " + id, actWorkerIds.has(id), true);
}
eq("worker mirrorCount field", actualWorker.MIRROR_DATA.mirrorCount, actualWorker.MIRRORS.length);
eq("worker generatedAt is UTC", /Z$/.test(actualWorker.GENERATED_AT), true);

if (problems.length) {
  console.error("check-sitegen: " + problems.length + " mismatch(es):");
  for (const p of problems.slice(0, 30)) console.error("  - " + p);
  process.exit(1);
}
console.log(
  "check-sitegen: OK (" + expected.mirrors.length + " mirrors, " +
  actualWorker.MIRRORS.length + " worker mirrors, catalog v" + expected.catalogVersion + ")"
);
