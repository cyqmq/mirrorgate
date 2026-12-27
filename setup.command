#!/bin/sh
# MirrorGate self-host one-click: bootstrap D1/KV ids, then deploy all units.
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "Node.js 20+ is required: https://nodejs.org/"; exit 1; }
if [ ! -f selfhost.env ] && [ -f selfhost.env.example ]; then cp selfhost.env.example selfhost.env; fi
echo "============================================================"
echo " MirrorGate self-host: bootstrap Cloudflare resources + deploy"
echo " Fill CLOUDFLARE_API_TOKEN in selfhost.env first (or export it)."
echo "============================================================"
node scripts/deploy-all.mjs --bootstrap
