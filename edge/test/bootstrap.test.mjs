import test from "node:test";
import assert from "node:assert/strict";

import { parseResourceId, patchMonitorToml, patchRouterToml } from "../../scripts/bootstrap-cloud.mjs";
import { buildDeployPlan } from "../../scripts/deploy-all.mjs";

test("parseResourceId: extracts D1 database_id and KV namespace ids", () => {
  const d1 = '🌀 Creating database "mirrorgate-monitor"\n\ndatabase_id = "873a4b5c-2cd4-4d8f-8423-5f0d2fb91bb5"\n';
  assert.equal(parseResourceId(d1, "d1"), "873a4b5c-2cd4-4d8f-8423-5f0d2fb91bb5");
  const kv = '🌀 Creating namespace with title "CATALOG"\n[[kv_namespaces]]\nbinding = "CATALOG"\nid = "f979937618294b19a324eac76af01eda"\n';
  assert.equal(parseResourceId(kv, "kv"), "f979937618294b19a324eac76af01eda");
  const jsonish = '{"id":"abcdef0123456789"}';
  assert.equal(parseResourceId(jsonish, "kv"), "abcdef0123456789");
  assert.equal(parseResourceId("no ids here", "kv"), "");
});

test("patchMonitorToml: replaces D1 + CATALOG KV ids, appends KV block when missing", () => {
  const tpl = 'name = "mirrorgate-monitor"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "mirrorgate-monitor"\ndatabase_id = "old-id"\n';
  const withKv = patchMonitorToml(tpl, { databaseId: "new-d1-id", catalogKvId: "new-kv-id" });
  assert.match(withKv, /database_id = "new-d1-id"/);
  assert.match(withKv, /binding = "CATALOG"\s*\nid = "new-kv-id"/);

  const again = patchMonitorToml(withKv, { catalogKvId: "rotated-kv-id" });
  assert.match(again, /binding = "CATALOG"\s*\nid = "rotated-kv-id"/);
  assert.equal((again.match(/binding = "CATALOG"/g) || []).length, 1, "must not duplicate the KV binding");
});

test("patchRouterToml: replaces RTR_CACHE id and appends when missing", () => {
  const tpl = 'name = "mirrorgate-router"\n[[kv_namespaces]]\nbinding = "RTR_CACHE"\nid = "old"\n';
  const out = patchRouterToml(tpl, { kvId: "new-router-kv" });
  assert.match(out, /binding = "RTR_CACHE"\s*\nid = "new-router-kv"/);
  const bare = patchRouterToml('name = "mirrorgate-router"\n', { kvId: "fresh-id" });
  assert.match(bare, /\[\[kv_namespaces\]\]\s*\nbinding = "RTR_CACHE"\s*\nid = "fresh-id"/);
});

test("buildDeployPlan: --bootstrap prepends the bootstrap step before deploy units", () => {
  const plan = buildDeployPlan({ root: "C:/repos", env: { CLOUDFLARE_API_TOKEN: "t" }, bootstrap: true, envFile: "C:/repos/selfhost.env" });
  assert.equal(plan[0].name, "bootstrap");
  assert.ok(String(plan[0].args[0]).replace(/\\/g, "/").endsWith("scripts/bootstrap-cloud.mjs"));
  assert.ok(plan[0].args.includes("--root"));
  assert.ok(plan[0].args.includes("--env-file"));
  assert.deepEqual(plan.slice(1).map((s) => s.name), ["monitor", "router", "console", "go"]);
});
