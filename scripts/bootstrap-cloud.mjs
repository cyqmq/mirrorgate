#!/usr/bin/env node
/*
 * One-time cloud resource bootstrap for self-hosting MirrorGate.
 *
 * Creates the D1 database + KV namespaces the Workers need and patches the
 * wrangler configs with the returned IDs, so a self-hoster never has to copy
 * IDs by hand:
 *   monitor-station/wrangler.toml  <- D1 database_id + CATALOG KV id
 *   mirrorgate-router/wrangler.toml <- RTR_CACHE KV id
 *
 * Existing resources can be supplied instead of created:
 *   --d1-id <id> --catalog-kv-id <id> --router-kv-id <id>
 * or env D1_ID / CATALOG_KV_ID / ROUTER_KV_ID.
 *
 * Usage:
 *   node scripts/bootstrap-cloud.mjs                 # create + patch
 *   node scripts/bootstrap-cloud.mjs --dry-run
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnvFile } from "./deploy-all.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

function argOf(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

/** Extract a resource id from wrangler CLI output (D1 or KV). */
export function parseResourceId(output, kind = "kv") {
  const text = String(output || "");
  if (kind === "d1") {
    const m = /database_id\s*[=:]\s*"([0-9a-fA-F-]{8,})"/.exec(text);
    if (m) return m[1];
  }
  const m = /"?\bid"?\s*[=:]\s*"([0-9a-fA-F-]{8,})"/.exec(text);
  return m ? m[1] : "";
}

/** Patch the monitor-station wrangler.toml D1 + CATALOG KV ids. */
export function patchMonitorToml(text, opts = {}) {
  let out = String(text);
  if (opts.databaseId) {
    out = out.replace(/(database_id\s*=\s*)"[^"]*"/, '$1"' + opts.databaseId + '"');
  }
  if (opts.catalogKvId) {
    const re = /(binding\s*=\s*"CATALOG"\s*\r?\n\s*id\s*=\s*)"[^"]*"/;
    if (re.test(out)) {
      out = out.replace(re, '$1"' + opts.catalogKvId + '"');
    } else {
      out = out.replace(/\s*$/, "") + '\n\n[[kv_namespaces]]\nbinding = "CATALOG"\nid = "' + opts.catalogKvId + '"\n';
    }
  }
  return out;
}

/** Patch the mirrorgate-router wrangler.toml RTR_CACHE KV id. */
export function patchRouterToml(text, opts = {}) {
  let out = String(text);
  if (opts.kvId) {
    const re = /(binding\s*=\s*"RTR_CACHE"\s*\r?\n\s*id\s*=\s*)"[^"]*"/;
    if (re.test(out)) {
      out = out.replace(re, '$1"' + opts.kvId + '"');
    } else {
      out = out.replace(/\s*$/, "") + '\n\n[[kv_namespaces]]\nbinding = "RTR_CACHE"\nid = "' + opts.kvId + '"\n';
    }
  }
  return out;
}

function runWrangler(args, cwd) {
  const res = spawnSync("npx", ["wrangler", ...args], {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
    env: process.env,
  });
  return { ok: res && res.status === 0, output: String((res && (res.stdout || "") + (res.stderr || "")) || "") };
}

async function main() {
  const argv = process.argv.slice(2);
  const root = path.resolve(argOf(argv, "--root", path.resolve(repo, "..")));
  const envFile = argOf(argv, "--env-file", path.join(root, "selfhost.env"));
  const dryRun = argv.includes("--dry-run");
  let env = { ...process.env };
  if (fs.existsSync(envFile)) env = { ...parseEnvFile(fs.readFileSync(envFile, "utf8")), ...env };

  const monitorToml = path.join(root, "monitor-station", "wrangler.toml");
  const routerToml = path.join(root, "mirrorgate-router", "wrangler.toml");
  for (const p of [monitorToml, routerToml]) {
    if (!fs.existsSync(p)) {
      console.error("missing config: " + p + " (are the four repos in sibling directories?)");
      process.exit(2);
    }
  }

  let d1Id = argOf(argv, "--d1-id", env.D1_ID || "");
  let catalogKvId = argOf(argv, "--catalog-kv-id", env.CATALOG_KV_ID || "");
  let routerKvId = argOf(argv, "--router-kv-id", env.ROUTER_KV_ID || "");

  if (dryRun) {
    console.log("[dry-run] ensure D1 mirrorgate-monitor -> database_id in " + monitorToml);
    console.log("[dry-run] ensure KV CATALOG -> binding in " + monitorToml);
    console.log("[dry-run] ensure KV RTR_CACHE -> binding in " + routerToml);
    return;
  }
  if (!env.CLOUDFLARE_API_TOKEN) {
    console.error("CLOUDFLARE_API_TOKEN is required (set it in selfhost.env or the environment).");
    process.exit(2);
  }

  if (!d1Id) {
    console.log("creating D1 database mirrorgate-monitor ...");
    const r = runWrangler(["d1", "create", "mirrorgate-monitor"], path.join(root, "monitor-station"));
    d1Id = parseResourceId(r.output, "d1");
    if (!d1Id) {
      console.error("could not create/parse D1 database. Add --d1-id <id> or create it manually:\n" + r.output.slice(-800));
      process.exit(1);
    }
    console.log("  D1 id:", d1Id);
  }
  if (!catalogKvId) {
    console.log("creating KV namespace CATALOG ...");
    const r = runWrangler(["kv", "namespace", "create", "CATALOG"], path.join(root, "monitor-station"));
    catalogKvId = parseResourceId(r.output, "kv");
    if (!catalogKvId) {
      console.error("could not create/parse KV CATALOG. Add --catalog-kv-id <id>.\n" + r.output.slice(-800));
      process.exit(1);
    }
    console.log("  CATALOG KV id:", catalogKvId);
  }
  if (!routerKvId) {
    console.log("creating KV namespace RTR_CACHE ...");
    const r = runWrangler(["kv", "namespace", "create", "RTR_CACHE"], path.join(root, "mirrorgate-router"));
    routerKvId = parseResourceId(r.output, "kv");
    if (!routerKvId) {
      console.error("could not create/parse KV RTR_CACHE. Add --router-kv-id <id>.\n" + r.output.slice(-800));
      process.exit(1);
    }
    console.log("  RTR_CACHE KV id:", routerKvId);
  }

  fs.writeFileSync(monitorToml, patchMonitorToml(fs.readFileSync(monitorToml, "utf8"), { databaseId: d1Id, catalogKvId }), "utf8");
  fs.writeFileSync(routerToml, patchRouterToml(fs.readFileSync(routerToml, "utf8"), { kvId: routerKvId }), "utf8");
  console.log("patched wrangler configs:");
  console.log(" ", monitorToml);
  console.log(" ", routerToml);
  console.log("bootstrap done. Next: node scripts/deploy-all.mjs");
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  });
}
