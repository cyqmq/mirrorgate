# MirrorGate 自托管教程

本文档说明如何**自己部署** MirrorGate 的两个组件，并绑定你自己的域名。

- **静态路由台（控制台）**：`site/` 目录。解析 GitHub 链接、展示候选排名、支持按访客实测排序、生成 `go.` 短链。
- **`go.<域名>` 短链（边缘函数）**：`edge/` 目录。纯 HTTP 302，或对浏览器返回内联测速页（按访客实测选线）。

> 部署方式有两种主流选择：**Cloudflare**（本文档已实测，含 `mirror.` 静态站与 `go.` Worker）与 **EdgeOne（腾讯云）**（基于其公开文档整理，未实测，细节以 EdgeOne 控制台为准）。

---

## 1. 架构与数据流

```
                        ┌─────────────────────────────┐
 用户浏览器 ──HTTP────▶ │ mirror.<域名>  静态控制台      │  （site/，Cloudflare Worker 静态资源 / EdgeOne Pages）
                        │ 解析链接 + 展示候选 + 一键测速 │
                        └──────────────┬──────────────┘
                                       │ 复制/生成的短链
                                       ▼
                        ┌─────────────────────────────┐
 用户/命令行 ──HTTP────▶ │ go.<域名>     短链边缘函数     │  （edge/，Cloudflare Worker / EdgeOne 边缘函数）
                        │ 302 到最佳镜像；浏览器→测速页  │
                        └──────────────┬──────────────┘
                                       │ 302
                                       ▼
                                   最佳镜像站
```

两个组件共用**同一份数据快照**：

- `site/data/mirrors.json` —— 控制台读取（浏览器 fetch）。
- `edge/src/mirrors.generated.js` —— 边缘函数内嵌（构建时由 `cmd/sitegen` 生成）。

快照由 `go run ./cmd/sitegen` 生成，见[第 6 节](#6-数据快照更新)。

---

## 2. 前置条件

- 一个域名（本文示例用 `<domain>`，可替换为你的域名；IDN 用 punycode，如 `神了.cn` → `xn--ykq675h.cn`）。
- 能访问镜像站网络的一台机器（用于重新生成快照，可选）。
- 目标平台账号：
  - **Cloudflare**：API Token（`Workers Scripts: Edit` + `Cloudflare Pages: Edit` + zone 的 `DNS Edit`/`Worker Routes Edit`）；`wrangler`（`npm i -g wrangler`）。
  - **EdgeOne**：腾讯云账号，开通 EdgeOne；`edgeone` CLI 或直接在控制台操作。

---

## 3. 配置控制台

`site/site-config.js`：

```js
window.MIRRORGATE_CONFIG = {
  // 显式 go.<域名> 基址；留空则按当前主机自动推导：
  //   mirror.<domain> -> https://go.<domain>，go.<domain> -> 当前源
  goBase: "",
  // GitHub Pages 等无法推导时使用的兜底 go.<domain>
  goBaseFallback: "https://go.clc.ccwu.cc",
  repoUrl: "https://github.com/cyqmq/mirrorgate",
  hiwikiUrl: "https://git.hiwiki.org/zh-CN/mirrors",
};
```

- `goBase` 留空时，控制台在 `mirror.<域名>` 页面上自动生成对应的 `go.<域名>` 链接；GitHub Pages 等其它来源用 `goBaseFallback`。
- 只有两者都为空时，`go.` 链接才退化为同站 `go.html?url=…&via=…` 的纯前端预览跳转。

---

## 4. 方式一：Cloudflare（实测可用）

### 4.1 部署静态控制台

Cloudflare 新模型下，静态站由**静态资源 Worker** 提供（传统 Pages 项目在 `wrangler pages deploy` 下会报"项目不存在"，故用根 `wrangler.jsonc` + `wrangler deploy`）。

仓库根已有 `wrangler.jsonc`：

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "mirrorgate",
  "compatibility_date": "2026-12-17",
  "observability": { "enabled": true },
  "assets": { "directory": "site" }
}
```

```powershell
# 从仓库根目录
$env:CLOUDFLARE_API_TOKEN = "<你的 token>"
$env:CLOUDFLARE_ACCOUNT_ID = "<你的账户 id>"
$env:WRANGLER_HIDE_BANNER = "true"
wrangler deploy
# 输出：https://mirrorgate.<account-id>.workers.dev
```

### 4.2 部署 go 短链 Worker

```powershell
# 注意：必须用 --config 指向 edge/wrangler.toml，否则根 wrangler.jsonc 会遮蔽它
wrangler deploy --config edge/wrangler.toml
# 输出：https://mirrorgate-go.<account-id>.workers.dev
```

`edge/wrangler.toml` 中 `[vars] HOME_URL` 是裸根（`/`）无 `?url=` 时的跳转目标（默认项目主页）。

### 4.3 绑定自定义域名（推荐：zone 级 Worker route + 代理 DNS）

> 实测：Cloudflare **账户级** `POST /accounts/{acct}/workers/domains`（自定义域名 API）对 API Token 返回 `405`；改用 **zone 级** `workers/routes` + 代理 DNS 记录即可。

对每个 zone（域名）执行：

1. 添加 Worker route（`go.<域名>/*` → `mirrorgate-go`，`mirror.<域名>/*` → `mirrorgate`）：

```powershell
$tok = "<你的 token>"
$body = '{"pattern":"go.<domain>/*","script":"mirrorgate-go"}'
# zone id 在 Cloudflare 控制台域名概览可查
curl.exe -X POST "https://api.cloudflare.com/client/v4/zones/<zone-id>/workers/routes" `
  -H "Authorization: Bearer $tok" -H "Content-Type: application/json" --data-binary "$body"
```

2. 添加代理 DNS A 记录（`192.0.2.1` 占位即可，请求会被 route 拦截）：

```powershell
$body = '{"type":"A","name":"go.<domain>","content":"192.0.2.1","ttl":1,"proxied":true}'
curl.exe -X POST "https://api.cloudflare.com/client/v4/zones/<zone-id>/dns_records" `
  -H "Authorization: Bearer $tok" -H "Content-Type: application/json" --data-binary "$body"
# mirror.<domain> 同理
```

3. 验证：

```powershell
curl.exe "https://go.<domain>/owner/repo/releases/download/v1/app.zip"   # 期望 302
curl.exe "https://go.<domain>/_health"                                    # 期望 200 JSON
curl.exe "https://mirror.<domain>/"                                       # 期望 200 HTML
```

### 4.4 GitHub Pages 备选（静态站）

`.github/workflows/site.yml` 已配置：推送 `main` 自动跑测试 + 部署到 `https://<user>.github.io/mirrorgate/`。此来源的 `goBase` 走 `goBaseFallback`。

---

## 5. 方式二：EdgeOne（腾讯云，基于公开文档整理）

> 未实测：以下步骤依据 EdgeOne 官方文档（Edge Functions、Makers/Pages、`edgeone.json`）整理，具体以 EdgeOne 控制台为准。若边缘函数入口签名与 Cloudflare 不同，需做一次入口适配（见 5.3）。

EdgeOne 提供两套可组合能力：

- **静态资源**：EdgeOne **Makers / Pages** 上传 `site/`，作为静态站点。
- **边缘函数（Edge Functions）**：用 JavaScript 在边缘节点跑逻辑，支持 `new Response`、`fetch`、Cache API，与 Worker 核心兼容。

### 5.1 部署静态控制台到 EdgeOne Makers / Pages

- 方式 A（Makers 直传）：把 `site/` 内容作为静态站点上传（`edgeone.json` 里配置静态资源目录），绑定 `mirror.<域名>`。
- 方式 B（EdgeOne Pages）：在 EdgeOne Pages 创建项目，构建产物指向 `site/`。

### 5.2 部署 go 短链边缘函数

EdgeOne 边缘函数入口是 **service worker 格式**：

```js
addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event.request, {}));
});
```

需要把 `edge/src/worker.js`、`routing.js`、`mirrors.generated.js` 作为边缘函数代码（Makers 的 `edge-functions/` 目录），并加一个入口适配器（5.3）。`HOME_URL` 通过边缘函数**环境变量**配置（`edgeone.json` 或控制台），如 `https://github.com/cyqmq/mirrorgate`。

### 5.3 入口适配器（EdgeOne 需要）

`edge/` 的 `worker.js` 是 ESM Worker 格式（`export default { async fetch(request, env) {} }`）。EdgeOne 边缘函数用 `addEventListener("fetch", …)`，且可能不支持 ESM `export default`。若需适配，新建入口（或用构建工具合并）：

```js
// edgeone-entry.js —— EdgeOne 边缘函数入口
import { handleRequest } from "./worker.js";
addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event.request, {}));
});
```

仓库已提供现成适配器：**`edge/edgeone-entry.js`**（从 `./src/worker.js` 导入 `handleRequest`）。

> 若 EdgeOne 运行时不支持 `import`，可先用 esbuild 把 `worker.js` 打包成单文件再作为边缘函数上传（`npx esbuild edge/src/worker.js --bundle --format=esm`），再包一层 `addEventListener("fetch", …)`。

### 5.4 绑定自定义域名

在 EdgeOne 控制台为 `go.<域名>` 配置边缘函数触发规则，为 `mirror.<域名>` 配置静态站点；域名 DNS 接入 EdgeOne（或 CNAME 到 EdgeOne 加速域名）。

### 5.5 兼容性说明

Worker 核心只用到了 `Request`/`Response`/`URL`/`URLSearchParams`/`fetch`/`headers`，这些 EdgeOne 边缘函数均支持；`worker.js` 未使用 `caches`/`KV`/`D1`，因此无需额外绑定。浏览器侧的内联测速页与平台无关，EdgeOne 上同样可用。

---

## 6. 数据快照更新

镜像可用性/速度变化很快，`go.` 自动模式与 `auto` 排序用的是构建时快照；控制台的**一键测速**（仅点击触发、使用仓库 `samples/` 固定样本、默认全量；本机结果长期缓存在当前浏览器、不按时间过期，对应镜像站点基线更新时仅替换该镜像结果，并会直接替换镜像目录中的基线展示）与 go 短链的**探测页**按访问者实测，是"按人"的权威来源。快照本身按需刷新：

```powershell
# 在能访问镜像站网络的机器上（需 Go 1.23+）
$env:PATH = "C:\Users\Administrator\.toolchains\go\bin;" + $env:PATH
go run ./cmd/sitegen -hiwiki-file site/data/hiwiki-fallback.json
```

- 生成 `site/data/mirrors.json` 与 `edge/src/mirrors.generated.js`。
- `-no-lifecycle` 跳过 hiwiki 生命周期网络抓取；配合 `-probe=false` 与本地 `-hiwiki-file` 可在离线/CI 下**字节稳定**复现（`generatedAt` 取自输入快照，不再依赖墙钟）。
- 提交后：GitHub Pages 自动重建；Cloudflare 静态站与 go Worker 需分别重新部署（4.1/4.2）。

一致性校验（CI 也会跑；需带 4 个参数，缺参会打印用法）：

```powershell
node scripts/check-sitegen.mjs --expected-mirrors site/data/mirrors.json --expected-worker edge/src/mirrors.generated.js --actual-mirrors <临时/mirrors.json> --actual-worker <临时/mirrors.generated.js>
node --test "site/tests/*.test.cjs" "edge/test/*.test.mjs"
```

---

## 7. 验证清单

| 检查 | 期望 |
| --- | --- |
| `curl https://go.<domain>/o/r/releases/download/v1/app.zip` | `302`，`Location` 为镜像 URL |
| `curl https://go.<domain>/_health` | `200`，JSON 含 `mirrors`/`usable`/`generatedAt` |
| `curl -A "Mozilla/5.0" https://go.<domain>/o/r`（浏览器 UA） | `200` HTML，内含 `var DATA=` |
| `curl https://go.<domain>/o/r?probe=0` | `302`（强制纯 302） |
| `curl https://go.<domain>/?url=<非 GitHub>` | `400`（拒绝开放重定向） |
| `curl https://mirror.<domain>/` | `200` HTML，标题含 MirrorGate |
| `curl https://mirror.<domain>/assets/app.js` | `200`，`CF-Cache-Status: HIT`（CDN 已缓存） |
| `/_health`、`robots.txt`、OPTIONS | 与上面行为一致 |

---

## 8. 常见问题

- **`workers.dev` 连不上（curl 返回 `HTTP=000`）**：部分网络无法直连 `*.workers.dev`，属预期；绑定自定义域名（4.3）后正常。
- **`POST /accounts/…/workers/domains` 返回 405**：账户级自定义域名 API 不接受 API Token，改用 zone 级 `workers/routes`（4.3）。
- **`wrangler pages deploy` 报"项目不存在"**：Cloudflare 新模型把静态站部署为静态资源 Worker，改用根 `wrangler.jsonc` + `wrangler deploy`（4.1）。
- **从 `edge/` 跑 `wrangler deploy` 部署成了静态站**：根 `wrangler.jsonc` 遮蔽了 `edge/wrangler.toml`，改用 `wrangler deploy --config edge/wrangler.toml`（4.2）。
- **`github-pages` 环境分支策略删不掉（403）**：需要仓库 Admin 权限；在 Settings → Environments → github-pages → Deployment branches 里手动删除，或用有 Admin 的 token 调 API。
- **EdgeOne 边缘函数入口不兼容**：见 5.3，用 `addEventListener("fetch", …)` 适配器或 esbuild 打包。
