#!/usr/bin/env node
/*
 * Build a self-contained self-host archive (dist/selfhost/mirrorgate-selfhost.zip).
 *
 * Copies the deployable parts of the sibling repos into one staging directory:
 *   mirrorgate/            (console + edge Worker + scripts + setup scripts)
 *   monitor-station/       (monitor Worker)
 *   mirrorgate-router/     (router Worker)
 * then zips it. A self-hoster unzips it, fills selfhost.env, and double-clicks
 * setup.bat (Windows) / setup.command (macOS/Linux) — no GitHub access needed.
 *
 * Usage: node scripts/package-selfhost.mjs [--root <parent-of-repos>] [--out <zip>]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

const SKIP_DIRS = new Set(["node_modules", ".git", ".wrangler", "dist", ".github", "test", "tests", "php"]);
const SKIP_FILES = new Set([".dev.vars", ".env", "selfhost.env", ".catalog-private.jwk", "package-lock.json"]);

/** Filter used when copying files into the self-host staging directory. */
export function selfhostInclude(relPath) {
  const parts = String(relPath).replace(/\\/g, "/").split("/");
  if (parts.some((p) => SKIP_DIRS.has(p))) return false;
  const base = parts[parts.length - 1];
  if (SKIP_FILES.has(base)) return false;
  if (base.endsWith(".test.mjs") || base.endsWith(".test.cjs")) return false;
  return true;
}

export function buildSelfhostStage(root, stageRoot) {
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(stageRoot, { recursive: true });
  for (const name of ["mirrorgate", "monitor-station", "mirrorgate-router"]) {
    const src = path.join(root, name);
    if (!fs.existsSync(src)) throw new Error("missing repo: " + src);
    fs.cpSync(src, path.join(stageRoot, name), { recursive: true, filter: (p) => selfhostInclude(path.relative(src, p)) });
  }
  fs.writeFileSync(
    path.join(stageRoot, "README.txt"),
    [
      "MirrorGate self-host bundle",
      "",
      "1. Edit mirrorgate/selfhost.env (copy selfhost.env.example) and set CLOUDFLARE_API_TOKEN.",
      "2. Windows: double-click mirrorgate/setup.bat",
      "   macOS/Linux: sh mirrorgate/setup.command",
      "3. The script creates D1 + KV namespaces, patches the wrangler configs, and deploys all four Workers.",
      "4. Bind custom domains (mirror./go./ms./router.<your-domain>) in the Cloudflare dashboard.",
      "",
    ].join("\n"),
    "utf8",
  );
  return stageRoot;
}

function makeZip(stageDir, zipPath) {
  fs.rmSync(zipPath, { force: true });
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", "Compress-Archive -Path '" + stageDir + "\\*' -DestinationPath '" + zipPath + "' -Force"], { stdio: "inherit" });
    return r.status === 0;
  }
  const r = spawnSync("zip", ["-rq", zipPath, "."], { cwd: stageDir, stdio: "inherit" });
  return r.status === 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf("--root");
  const root = path.resolve(i >= 0 && argv[i + 1] ? argv[i + 1] : path.resolve(repo, ".."));
  const j = argv.indexOf("--out");
  const out = path.resolve(j >= 0 && argv[j + 1] ? argv[j + 1] : path.join(root, "dist", "selfhost", "mirrorgate-selfhost.zip"));
  const stageRoot = path.join(path.dirname(out), "mirrorgate-selfhost");
  buildSelfhostStage(root, stageRoot);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (!makeZip(stageRoot, out)) {
    console.error("zip failed; staged directory is at", stageRoot);
    process.exit(1);
  }
  console.log("self-host bundle ->", out);
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((e) => {
    console.error(e && e.stack ? e.stack : e);
    process.exit(1);
  });
}
