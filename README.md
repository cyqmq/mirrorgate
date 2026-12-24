# MirrorGate 路由控制台（主仓库）

**本仓库是 MirrorGate 的部署面主仓库**：路由控制台（静态 `site/`）+ `go.<域名>` 短链 Worker（`edge/`）+ 数据管线。
MirrorGate 的 **Go 引擎**（`module mirrorgate`：`core/`、`cmd/mirrorgate`、`cmd/sitegen`、`gateway/`、`service/`、`ffi/`）
已拆到独立附属仓库 **[`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go)**，本仓库不再包含 Go 代码。

> 想用 CLI / Go 库 / 本地网关 / C ABI / 移动绑定 / 配置 / 导入镜像 / 引擎评分与熔断细节？去 **引擎仓库**
> [`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go) 的 `README.md`（本仓库只保留路由控制台与 `go.` 短链）。

## 仓库布局（引擎 / 控制台 / 监测站 / 自动路由）

MirrorGate 采用「**引擎 + 三个部署仓库**」分治，各仓库独立版本、独立部署、独立子域：

| 仓库 | 角色 | Cloudflare 资源 | 子域 |
| --- | --- | --- | --- |
| [`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go)（引擎） | Go 引擎：`core/`（路由/评分/探测）+ CLI + `cmd/sitegen` + 网关 + C ABI + 移动绑定 + 权威 `core.js` | —（库/CLI，无子域） |
| **本仓库** `cyqmq/mirrorgate`（**主**，控制台） | 路由控制台（静态 `site/`）+ `go.<域名>` 短链 Worker（`edge/`）+ 数据管线 | Worker `mirrorgate`（assets）、Worker `mirrorgate-go` | `mirror.<域名>`、`go.<域名>` |
| [`cyqmq/mirrorgate-monitor`](https://github.com/cyqmq/mirrorgate-monitor)（监测站） | Cron 探测 + D1 实时 + MySQL 归档 + Chart.js 仪表盘 | Worker `mirrorgate-monitor`、D1 `mirrorgate-monitor` | `ms.<域名>` |
| [`cyqmq/mirrorgate-router`](https://github.com/cyqmq/mirrorgate-router)（自动路由） | 动态路由 Worker（读实时监测基线选镜像，`/r/...` 302 + `/api/route` JSON） | Worker `mirrorgate-router`、KV `RTR_CACHE` | `router.<域名>` |

**联动**：monitor 站按 5 分钟节奏用与站点一致的固定样本实测全部镜像，`/api/baseline` 输出**权威基线**；
引擎仓库的 `cmd/sitegen` 用 `-monitor-baseline site/data/baseline.monitor.json`（或 `-monitor-baseline-url https://ms.<域名>/api/baseline`）
把它作为每个镜像的最终 `baseline`（`source=monitor`），覆盖 Globalping/hiwiki/现场探测。Globalping 每小时刷新仍保留
各区域明细供 `go.` 路由，但 headline 基线始终由 monitor 站提供。

> **域名原则**：所有镜像相关子域（`mirror.`、`go.`、`ms.`、`router.`）挂在**同一个主域名**（如 `clc.ccwu.cc`），其余域名不挂镜像子域。

> 📘 **自托管**：本仓库 [`SELF-HOSTING.md`](SELF-HOSTING.md)（控制台 + `go.` Worker）与 [`docs/self-hosting.md`](docs/self-hosting.md)
> 覆盖从零部署；监测站与自动路由各自的 `SELF-HOSTING.md` 见对应仓库。

---

## 目录

- [路由控制台（网站）](#路由控制台网站)
- [go. 短链 Worker](#go-短链-worker)
- [数据管线（sitegen / monitor 基线 / Globalping）](#数据管线)
- [本地预览与测试](#本地预览与测试)
- [部署](#部署)
- [文档](#文档)

---

## 路由控制台（网站）

公开路由控制台（`site/`）定位是**路由而非镜像站**：不缓存、不存储任何文件，只在你粘贴一个 GitHub 链接后，
把“哪个镜像当前最快、哪个刚被熔断、哪个只支持 raw”等决策展示出来，并给你一条可直接使用的镜像地址、下载命令或短链。

> 📘 **自托管教程**：[`docs/self-hosting.md`](docs/self-hosting.md)（Cloudflare 实测 + EdgeOne 腾讯云）与
> [`docs/self-hosting-quick.md`](docs/self-hosting-quick.md)（控制台点选版）。

> 公开镜像清单随时可能失效或被限流。控制台展示的评分只是**参考**，不保证任何镜像长期可用；运行时请以实测与失败切换为准。
> **只应路由公开资源**——私有仓库、带 `Authorization`/`Cookie`/token 的链接一律不要走第三方镜像。

### 静态控制台（`mirror.<域名>`）

`site/` 是完全静态、零构建、可任意托管的单页控制台（无外部 CDN、无内联脚本，CSP 通过 `_headers` 与页面内 meta 双重声明）：

| 功能 | 说明 |
| --- | --- |
| 粘贴解析 | 识别 `github.com` / `raw.githubusercontent.com` / `gist` / `codeload` / `api` 等主机与 URL 类型（release / archive / raw / git / web / gist / codeload / api / other） |
| 候选排序 | 默认按站点基线评分排序；`release`/`archive`/`codeload` 用速度权重，其余用延迟权重。存在本机实测缓存时改用本机实测结果重排 |
| 推荐卡片 | 默认给出 **go. 自动路由链接**（`go.<域名>/owner/repo?via=auto`），可切回具体镜像 URL；另含 `curl`/`git clone` 命令与直连对照 |
| 候选列表 | 每个候选的实测延迟/吞吐/健康/来源/状态，以及“不可用/熔断/不支持”原因 |
| 一键测速 | 按钮常驻控制台顶部（仅点击后触发，不自动探测）：用仓库 `samples/` 的固定样本由浏览器并发实测全部在线镜像，可显示进度/取消；结果只存本机并长期缓存，对应镜像站点基线更新时仅替换该镜像结果 |
| 镜像目录 | 展示全部镜像、基线时间戳与过期警告（>24h 黄、>72h 红）；可按镜像 / 健康 / 延迟 / 速度排序 |
| 测速并打开最快的 | 先按固定样本实测全部可用镜像，再优先选择有本机速度实测的可用镜像，测完直接跳转 |

数据快照为 `site/data/mirrors.json`（含 `probeUrls`、`direct`、`sources` 归属）；`edge/src/mirrors.generated.js` 是同一次生成的、供 Worker 使用的紧凑排序副本。`probeUrls` 指向本仓库 `samples/probe-latency.txt` 与 `samples/probe-speed.bin`（与引擎仓库 `core/types.go` 的 `DefaultLatencyProbeURL` / `DefaultSpeedProbeURL` 一致）。快照与 Worker 副本都**不应手改**，由引擎仓库的 [`cmd/sitegen`](https://github.com/cyqmq/mirrorgate-go/blob/main/cmd/sitegen/main.go) 生成（见[数据管线](#数据管线)）。

### go. 短链 Worker（`edge/`）

`edge/` 是一个零依赖的 Cloudflare Worker，做**纯 302 重定向**，不代理任何响应体：

| 行为 | 说明 |
| --- | --- |
| `GET /owner/repo/...` | 解析为 `github.com/owner/repo/...`，302 到评分最高的可用镜像 |
| `GET /?url=<encoded>&via=...` | 供 `raw.githubusercontent.com` 等非 `github.com` 主机使用 |
| `GET /<host>/<path>` | 显式指定 GitHub 主机（如 `/raw.githubusercontent.com/o/r/main/x`） |
| `?via=<id|host|direct|auto>` | 强制指定镜像 / 直连 / 自动 |
| 安全 | 只接受 GitHub 白名单主机；拒绝凭据、非默认端口、非 http(s)、超长 URL；`Referrer-Policy: no-referrer`、CORS `*`；成功的 302 用 `Cache-Control: public, max-age=300` |
| `/_health` | JSON：镜像数、可用数、数据版本 |
| `/robots.txt` | `Disallow: /` |
| `OPTIONS` / 其它方法 | 204 预检 / 405 |

> 按访客测速的 `go.` 短链（浏览器自动模式）：不带 `via` 且带浏览器 UA 时返回内联测速页，页面对该访客的浏览器做延迟探测后客户端 302；`curl`/`wget` 等非浏览器 UA、`?probe=0`、`HEAD` 与带 `via` 的请求始终返回**纯 302**。

### 双宿主与域名

主面向中国大陆用户，推荐：

1. **Cloudflare Pages（主）**：项目根 `site/`，构建命令留空，输出目录 `site/`，自定义域名 `mirror.<域名>`；`_headers`（CSP）在此生效。
2. **GitHub Pages（备份/源）**：仓库 Settings → Pages → Source = GitHub Actions；CI 用 [`.github/workflows/site.yml`](.github/workflows/site.yml) 发布，路径 `/mirrorgate/`。
3. **Cloudflare Worker**：见 `go.` 短链 Worker，绑定 `go.<域名>`。

> Cloudflare 自定义域名 + GitHub Pages 源站时务必 **SSL/TLS Full (strict)**，绝不要 Flexible。Cloudflare Pages 作为主站可避免双 TLS 问题。

配置 `site/site-config.js`：`goBase`（留空按主机自动推导）、`goBaseFallback`（默认 `https://go.clc.ccwu.cc`）、`repoUrl`、`hiwikiUrl`。

> 实际部署（2026-12，已收敛到单一主域名 `clc.ccwu.cc`）：静态站上线于 GitHub Pages `https://cyqmq.github.io/mirrorgate/` 与 `mirror.clc.ccwu.cc`；`go.clc.ccwu.cc` 短链 Worker（`mirrorgate-go`）、监测站 `ms.clc.ccwu.cc`、自动路由 `router.clc.ccwu.cc` 均通过 zone 级 Worker route 绑定。其余域名的镜像子域已删除。Cloudflare 账户级 `workers/domains` 接口对 API Token 返回 405，因此改用 **zone 级 `workers/routes` + 代理 DNS 记录**；更新静态站用 `wrangler deploy`，更新重定向 Worker 用 `cd edge && wrangler deploy`。

---

## 数据管线

`site/data/mirrors.json`（控制台快照）与 `edge/src/mirrors.generated.js`（Worker 副本）由**引擎仓库**的 `cmd/sitegen` 生成。本仓库提供输入数据，sitegen 在引擎仓库运行并写回本仓库：

```powershell
# 在引擎仓库（cyqmq/mirrorgate-go）执行，本仓库作为同级目录 ../mirrorgate：
# 用已提交的 hiwiki 快照重新生成（离线、可复现、不探测）
go run ./cmd/sitegen -probe=false -no-lifecycle `
  -hiwiki-file ../mirrorgate/site/data/hiwiki-fallback.json `
  -monitor-baseline ../mirrorgate/site/data/baseline.monitor.json `
  -out ../mirrorgate/site/data/mirrors.json `
  -worker-out ../mirrorgate/edge/src/mirrors.generated.js

# 在维护者的真实网络上重新探测并生成基线（会发起真实请求，耗时较长）
go run ./cmd/sitegen -hiwiki-file ../mirrorgate/site/data/hiwiki-fallback.json `
  -monitor-baseline ../mirrorgate/site/data/baseline.monitor.json `
  -out ../mirrorgate/site/data/mirrors.json `
  -worker-out ../mirrorgate/edge/src/mirrors.generated.js
```

- `-monitor-baseline` 默认 `site/data/baseline.monitor.json`（map：`{镜像id: {source:"monitor", checkedAt, status, latencyMs, speedBps, reliability}}`），由 `mirrorgate-monitor` 仓库的 `npm run baseline` 拉取 `/api/baseline` 写入；也可用 `-monitor-baseline-url https://ms.<域名>/api/baseline` 直连（解耦两仓库）。monitor 基线是**权威**基线，覆盖 Globalping/hiwiki/现场探测。
- 默认 sitegen 会拉取 `https://git.hiwiki.org/data/mirror-speeds.json`（Brotli，Go 标准库无法直接解码），离线构建必须传 `-hiwiki-file`；hiwiki 仅作**种子/来源**，不当作可信后端。
- Globalping 每小时刷新（`.github/workflows/globalping.yml`，纯 Node）重写基线后由 `scripts/apply-monitor-baseline.mjs` 叠加 `source=monitor`（保留 `regions`/`globalping` 明细），提交数据快照并（可选）重部署。
- 可复现性检查：`.github/workflows/site.yml` 在引擎仓库跑 sitegen（`-probe=false -no-lifecycle`，读本仓库的 `hiwiki-fallback.json` + `baseline.monitor.json`），再用 `scripts/check-sitegen.mjs` 比对**结构**（忽略基线），保证提交的快照与站点可复现。

> 探测样本 `samples/probe-{latency,speed}.*` **留在本仓库**：引擎 `types.go` 的 `Default*ProbeURL` 指向
> `raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/...`，路径拆分后不变，已部署的探测基线不受影响。

---

## 本地预览与测试

```powershell
# 全部站点测试（解析/改写/排名/探测/数据一致性/Worker；Node ≥22）
node --test "site/tests/*.test.cjs" "edge/test/*.test.mjs"

# 本地静态预览
npx serve site

# 引擎单测（在 cyqmq/mirrorgate-go 仓库）
# go test ./... && go vet ./...
```

---

## 部署

- **GitHub Pages**：`.github/workflows/site.yml`（可复现性检查 + `node --test` + 发布 Pages）。
- **静态控制台 Worker（`mirror.clc.ccwu.cc`）**：`wrangler deploy`（assets = `site/`，含 `site/data/mirrors.json` + `site/data/baseline.monitor.json`）。
- **`go.` 短链 Worker（`go.clc.ccwu.cc`）**：`cd edge && wrangler deploy`。
- 部署后清 `clc.ccwu.cc` zone 缓存（如需），验证 `mirror`/`go`/`ms`/`router` 健康。

> 各仓库自带的 `SELF-HOSTING.md` 覆盖从零部署（D1/MySQL/Workers/GitHub Actions secrets/域名绑定）；引擎仓库的 `README.md` 覆盖 Go 引擎本身。

---

## 文档

- [`docs/self-hosting.md`](docs/self-hosting.md)：Cloudflare / EdgeOne 自托管（静态站、`go.` 短链、域名绑定、数据快照更新）
- [`docs/self-hosting-quick.md`](docs/self-hosting-quick.md)：控制台点选版自托管
- [`docs/mirrors.md`](docs/mirrors.md)：镜像模板语法、URL 类型、导入格式与内置目录说明
- 引擎文档（架构 / 集成 / 构建）见 [`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go) 的 `docs/`

MIT License，见 [`LICENSE`](LICENSE)。
