import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { parseEnvFile, buildDeployPlan, runDeployPlan } from "../../scripts/deploy-all.mjs";

test("parseEnvFile: comments, quotes, blank lines and '=' in values", () => {
  const env = parseEnvFile([
    "# comment",
    "CLOUDFLARE_API_TOKEN=abc=def",
    'EXPORT_TOKEN="s3cr#t"',
    "CATALOG_KEY_ID=mg-catalog",
    "",
    "BROKEN_LINE",
  ].join("\n"));
  assert.equal(env.CLOUDFLARE_API_TOKEN, "abc=def");
  assert.equal(env.EXPORT_TOKEN, "s3cr#t");
  assert.equal(env.CATALOG_KEY_ID, "mg-catalog");
  assert.equal(env.BROKEN_LINE, undefined);
});

test("buildDeployPlan: four units in dependency order (monitor, router, console, go)", () => {
  const plan = buildDeployPlan({ root: "C:/repos", env: { CLOUDFLARE_API_TOKEN: "t" } });
  assert.deepEqual(plan.map((s) => s.name), ["monitor", "router", "console", "go"]);
  assert.equal(plan[0].cwd, path.join("C:/repos", "monitor-station"));
  assert.deepEqual(plan[0].args, ["wrangler", "deploy"]);
  assert.equal(plan[1].cwd, path.join("C:/repos", "mirrorgate-router"));
  assert.equal(plan[2].cwd, path.join("C:/repos", "mirrorgate"));
  assert.equal(plan[3].cwd, path.join("C:/repos", "mirrorgate", "edge"));
  assert.deepEqual(plan[3].args, ["wrangler", "deploy", "-c", "wrangler.toml"]);
  assert.equal(plan[0].env.CLOUDFLARE_API_TOKEN, "t");
});

test("buildDeployPlan: --only filter, EXPORT_TOKEN secret, --sign and --sitegen steps", () => {
  const plan = buildDeployPlan({
    root: "C:/repos",
    env: { CLOUDFLARE_API_TOKEN: "t", EXPORT_TOKEN: "secret-value" },
    only: ["monitor", "go"],
  });
  assert.deepEqual(plan.map((s) => s.name), ["monitor-secret", "monitor", "go"]);
  assert.equal(plan[0].input, "secret-value");
  assert.deepEqual(plan[0].args, ["wrangler", "secret", "put", "EXPORT_TOKEN"]);

  const signed = buildDeployPlan({ root: "C:/repos", env: {}, signCatalog: true, sitegen: true, only: ["console"] });
  assert.deepEqual(signed.map((s) => s.name), ["sign-catalog", "sitegen", "console"]);
});

test("runDeployPlan: runs steps in order and stops on the first failure", () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    return { status: args.includes("router") || (opts.cwd || "").endsWith("mirrorgate-router") ? 1 : 0 };
  };
  const plan = buildDeployPlan({ root: "C:/repos", env: {} });
  const res = runDeployPlan(plan, { spawnSync: fakeSpawn });
  assert.equal(res.ok, false);
  assert.deepEqual(res.results.map((r) => r.name), ["monitor", "router"]);
  assert.equal(calls.length, 2, "must not run console/go after a failure");
});
