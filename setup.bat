@echo off
rem MirrorGate self-host one-click: bootstrap D1/KV ids, then deploy all units.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 20+ is required: https://nodejs.org/ & pause & exit /b 1)
if not exist selfhost.env if exist selfhost.env.example copy selfhost.env.example selfhost.env >nul
echo ============================================================
echo  MirrorGate self-host: bootstrap Cloudflare resources + deploy
echo  Fill CLOUDFLARE_API_TOKEN in selfhost.env first (or export it).
echo ============================================================
node scripts\deploy-all.mjs --bootstrap
echo.
pause
