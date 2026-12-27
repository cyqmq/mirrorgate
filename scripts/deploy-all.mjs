#!/usr/bin/env node
/*
 * One-click self-host deploy for MirrorGate.
 *
 * The four deployable Workers live in sibling repositories:
 *   monitor-station      -> mirrorgate-monitor  (D1 + cron + assets)
 *   mirrorgate-router    -> mirrorgate-router   (KV RTR_CACHE)
 *   mirrorgate           -> mirrorgate          (console assets)
 *   mirrorgate/edge      -> mirrorgate-go       (redirect Worker)
 *
 * This script reads ONE env file (default: selfhost.env next to the repos),
 * validates secrets, and deploys the units in dependency order. It never
 * commits secrets; copy selfhost.env.example to selfhost.env (gitignored).
 *
 * Usage:
 *   node scripts/deploy-all.mjs
 *   node scripts/deploy-all.mjs --root C:\src --env-file .\selfhost.env
 *   node scripts/deploy-all.mjs --only monitor,router
 *   node scripts/deploy-all.mjs --dry-run
 *   node scripts/deploy-all.mjs --sign --sitegen
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function argOf(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const UNITS = [
  { name: "monitor", sub: "monitor-station", args: ["wrangler", "deploy"] },
  { name: "router", sub: "mirrorgate-router", args: ["wrangler", "deploy"] },
  { name: "console", sub: "mirrorgate", args: ["wrangler", "deploy"] },
  { name: "go", sub: path.join("mirrorgate", "edge"), args: ["wrangler", "deploy", "-c", "wrangler.toml"] },
];

/**
 * Build the ordered deploy plan. Pure (no filesystem/process access) so tests
 * can assert on it. `root` is the directory that contains the four repos.
 */
export function buildDeployPlan(opts = {}) {
  const root = opts.root || path.resolve(repo, "..");
  const env = opts.env || {};
  const only = opts.only && opts.only.length ? new Set(opts.only) : null;
  const steps = [];

  if (opts.bootstrap) {
    const args = [path.join("scripts", "bootstrap-cloud.mjs"), "--root", root];
    if (opts.envFile) args.push("--env-file", opts.envFile);
    steps.push({
      name: "bootstrap",
      cwd: path.join(root, "mirrorgate"),
      cmd: process.execPath || "node",
      args,
      env: { CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN || "" },
    });
  }
  if (opts.signCatalog) {
    steps.push({
      name: "sign-catalog",
      cwd: path.join(root, "mirrorgate"),
      cmd: process.execPath || "node",
      args: [path.join("scripts", "sign-catalog.mjs")],
      env: { CATALOG_PRIVATE_KEY: env.CATALOG_PRIVATE_KEY || "", CATALOG_KEY_ID: env.CATALOG_KEY_ID || "mg-catalog" },
    });
  }
  if (opts.sitegen) {
    steps.push({
      name: "sitegen",
      cwd: path.join(root, "mirrorgate-go"),
      cmd: "go",
      args: ["run", "./cmd/sitegen"],
      env: {},
    });
  }

  for (const unit of UNITS) {
    if (only && !only.has(unit.name)) continue;
    const cwd = path.join(root, unit.sub);
    // Push the monitor export secret before deploying the monitor Worker.
    if (unit.name === "monitor" && env.EXPORT_TOKEN) {
      steps.push({
        name: "monitor-secret",
        cwd: cwd,
        cmd: "npx",
        args: ["wrangler", "secret", "put", "EXPORT_TOKEN"],
        env: {},
        input: env.EXPORT_TOKEN,
      });
    }
    steps.push({
      name: unit.name,
      cwd: cwd,
      cmd: "npx",
      args: unit.args,
      env: {
        CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN || "",
        CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID || "",
      },
    });
  }
  return steps;
}

/** Run a plan sequentially. Returns { ok, results } and stops on first failure. */
export function runDeployPlan(plan, opts = {}) {
  const spawn = opts.spawnSync || spawnSync;
  const results = [];
  for (const step of plan) {
    const res = spawn(step.cmd, step.args, {
      cwd: step.cwd,
      env: { ...process.env, ...step.env },
      input: step.input,
      stdio: step.input != null ? ["pipe", "inherit", "inherit"] : "inherit",
      shell: process.platform === "win32",
    });
    const ok = res && res.status === 0;
    results.push({ name: step.name, ok, status: res ? res.status : -1 });
    if (!ok) return { ok: false, results };
  }
  return { ok: true, results };
}

async function main() {
  const argv = process.argv.slice(2);
  const root = path.resolve(argOf(argv, "--root", path.resolve(repo, "..")));
  const envFile = argOf(argv, "--env-file", path.join(root, "selfhost.env"));
  const onlyRaw = argOf(argv, "--only", "");
  const only = onlyRaw ? onlyRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const dryRun = argv.includes("--dry-run");
  const bootstrap = argv.includes("--bootstrap");
  const signCatalog = argv.includes("--sign");
  const sitegen = argv.includes("--sitegen");

  let env = {};
  if (fs.existsSync(envFile)) {
    env = { ...parseEnvFile(fs.readFileSync(envFile, "utf8")), ...process.env };
  } else {
    env = { ...process.env };
  }

  if (!dryRun && !env.CLOUDFLARE_API_TOKEN) {
    console.error("CLOUDFLARE_API_TOKEN is required. Copy selfhost.env.example to selfhost.env and fill it in.");
    process.exit(2);
  }

  const plan = buildDeployPlan({ root, env, only, signCatalog, sitegen, bootstrap, envFile });
  if (dryRun) {
    for (const s of plan) {
      console.log("[dry-run] " + s.name + ": (" + s.cwd + ") " + s.cmd + " " + s.args.join(" "));
    }
    return;
  }
  for (const step of plan) {
    if (!fs.existsSync(step.cwd)) {
      console.error("missing repo directory for " + step.name + ": " + step.cwd);
      process.exit(2);
    }
  }
  const result = runDeployPlan(plan);
  for (const r of result.results) {
    console.log((r.ok ? "OK   " : "FAIL ") + r.name + " (exit " + r.status + ")");
  }
  if (!result.ok) process.exit(1);
  console.log("deploy-all: all units deployed.");
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  });
}
