# MirrorGate

**跨平台 GitHub 镜像聚合与智能路由引擎** —— 把一堆时好时坏的 GitHub 加速镜像，变成一个会自测、会熔断、会切换的可靠下载通道。

MirrorGate 是一个 **零第三方依赖的 Go 模块**（`module mirrorgate`，Go 1.23+），同一套核心可同时用于：

> 仅 `ffi/mobile` 为了用 gomobile 生成移动端绑定而是一个独立的嵌套模块（依赖 `golang.org/x/mobile`，需要 Go 1.26+）；核心、网关、CLI、C ABI 与 service 层仍然只用标准库。构建移动端时由脚本自动处理，不影响根模块。

| 形态 | 入口 | 适用平台 |
| --- | --- | --- |
| 命令行工具 | `cmd/mirrorgate` | Windows / Linux / macOS |
| 可嵌入 Go 库 | `mirrorgate/core` | 任意 Go 程序 |
| 本地 HTTP 网关 | `mirrorgate/gateway` | 浏览器、git、curl、Python、包管理器等 |
| C ABI 动态库 | `ffi/c` → `mirrorgate.dll` / `libmirrorgate.so` / `libmirrorgate.dylib` | C/C++、C#、Rust、Python(ctypes) 等 |
| 移动端绑定 | `ffi/mobile` → gomobile AAR / XCFramework | Android、iOS |

核心能力：**按实测延迟/吞吐/可靠性评分选路**、**EWMA 健康度**、**三态熔断器（含 Retry-After）**、**自动/手动探测**、**失败切换与断点续传下载**、**SHA-256 校验**、**敏感请求隔离**、**镜像导入**、**健康状态持久化**。

---

## 仓库布局（主仓库与附属仓库）

MirrorGate 采用 **一个主仓库 + 若干附属仓库** 的分治结构，各仓库独立版本、独立部署、独立子域：

| 仓库 | 角色 | Cloudflare 资源 | 子域 |
| --- | --- | --- | --- |
| [`cyqmq/mirrorgate`](https://github.com/cyqmq/mirrorgate)（**主仓库**，本仓库） | 路由控制台（静态 `site/`）+ `go.<域名>` 短链 Worker + 数据生成器 `cmd/sitegen` | Worker `mirrorgate`（assets）、Worker `mirrorgate-go` | `mirror.<域名>`、`go.<域名>` |
| [`cyqmq/mirrorgate-monitor`](https://github.com/cyqmq/mirrorgate-monitor)（附属） | 监测站：Cron 探测 + D1 实时 + MySQL 归档 + Chart.js 仪表盘 | Worker `mirrorgate-monitor`、D1 `mirrorgate-monitor` | `ms.<域名>` |
| [`cyqmq/mirrorgate-router`](https://github.com/cyqmq/mirrorgate-router)（附属） | 自动路由模块：动态路由 Worker（读实时监测基线选镜像，`/r/...` 302 + `/api/route` JSON） | Worker `mirrorgate-router`、KV `RTR_CACHE` | `router.<域名>` |

**联动**：monitor 站按 5 分钟节奏用与站点一致的固定样本实测全部镜像，`/api/baseline` 输出**权威基线**；
`cmd/sitegen` 用 `-monitor-baseline site/data/baseline.monitor.json`（或 `-monitor-baseline-url https://ms.<域名>/api/baseline`）
把它作为每个镜像的最终 `baseline`（`source=monitor`），覆盖 Globalping/hiwiki/现场探测。Globalping 每小时刷新仍保留
各区域明细供 `go.` 路由，但 headline 基线始终由 monitor 站提供。

> **域名原则**：所有镜像相关子域（`mirror.`、`go.`、`ms.`、未来的 `router.`）挂在**同一个主域名**（如 `clc.ccwu.cc`），其余域名不挂镜像子域。

> 📘 **自托管**：各仓库自带的 `SELF-HOSTING.md` 覆盖从零部署（D1/MySQL/Workers/GitHub Actions/secrets/域名绑定）。

---

## 目录

- [快速开始](#快速开始)
- [仓库布局（主仓库与附属仓库）](#仓库布局主仓库与附属仓库)
- [工作方式](#工作方式)
- [本地 HTTP 网关](#本地-http-网关)
- [路由控制台（网站）](#路由控制台网站)
- [嵌入到你的程序](#嵌入到你的程序)
- [配置](#配置)
- [导入镜像](#导入镜像)
- [构建与测试](#构建与测试)
- [安全说明](#安全说明)
- [已知限制](#已知限制)
- [文档与许可](#文档与许可)

---

## 快速开始

### 1. 构建 CLI

需要 Go 1.23+。CLI 为纯 Go 静态单文件，交叉编译无需 cgo：

```powershell
# Windows PowerShell（本仓库开发环境中的 Go 位于 .toolchains\go\bin）
.\scripts\build-cli.ps1
# 产物: dist\windows-amd64\mirrorgate.exe、dist\linux-amd64\mirrorgate、dist\darwin-arm64\mirrorgate ...

# 或直接构建当前平台
go build -o dist\mirrorgate.exe .\cmd\mirrorgate
```

```bash
# Linux / macOS
./scripts/build-cli.ps1   # 若装有 pwsh；否则：
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o dist/mirrorgate ./cmd/mirrorgate
```

### 2. 探测镜像

```powershell
mirrorgate probe --mode speed        # 采样下载速度（默认 512 KiB，Range 请求）
mirrorgate probe --mode latency      # 小文件首字节延迟
mirrorgate probe --json              # 机器可读输出
```

`probe` 会更新每个镜像的健康状态。健康状态默认保存在用户缓存目录（Windows 为 `%LocalAppData%\mirrorgate\state.json`，Linux 为 `~/.cache/mirrorgate/state.json`，macOS 为 `~/Library/Caches/mirrorgate/state.json`），可用 `--state FILE` 指定或 `--no-state` 关闭。

镜像探测不是简单测“能不能连上”：默认探测 URL 会校验响应内容——延迟探测必须得到 `Hello World!`，速度探测必须得到 ZIP 魔数 `PK\x03\x04`。返回 HTML 着陆页、CDN 错误页或空响应的镜像会被判为失败。

### 3. 路由与解析

```powershell
mirrorgate route https://github.com/git/git/archive/refs/tags/v2.43.0.zip
mirrorgate resolve https://github.com/octocat/Hello-World/raw/master/README
```

`route` 输出完整决策树（选中镜像、原因、评分、全部候选及其可用性/熔断状态）；`resolve` 只输出最终 URL，适合脚本：

```powershell
$url = mirrorgate --no-state --strategy priority resolve https://github.com/o/r/releases/download/v1/app.zip
```

> 命令选项须写在位置参数之前，例如 `mirrorgate download -o app.zip <URL>`；全局选项（`--config`、`--state`、`--no-state`、`--strategy`、`--auto-probe`）写在子命令之前。

策略（`--strategy` 或 `RouteOptions.Strategy`）：

| 策略 | 说明 |
| --- | --- |
| `auto`（默认） | release / archive / codeload 用 `speed` 评分，其余用 `latency` 评分 |
| `latency` | 延迟为主（延迟 65%、速度 10%、可靠性 20%、优先级 5%） |
| `speed` | 吞吐为主（速度 60%、延迟 15%、可靠性 20%、优先级 5%） |
| `balanced` | 延迟 35%、速度 40%、可靠性 20%、优先级 5%；只测得延迟的镜像会自动按可用维度重新归一化 |
| `reliability` | 可靠性 65%；可靠性来自探测与真实请求结果的 EWMA |
| `priority` | 仅按静态 `priority` 排序，不探测 |
| `round_robin` | 在可用候选间轮转（计数器进程内持久） |
| `sticky` | 加权 Rendezvous 哈希，同一 URL（或 `--key`）固定落到同一镜像 |
| `direct_only` | 强制直连 GitHub（即使配置关闭了直连；用于排障/对照） |

### 4. 下载（失败切换 + 断点续传 + 校验）

```powershell
mirrorgate download -o git.zip --sha256 <hex> https://github.com/git/git/archive/refs/tags/v2.43.0.zip
```

下载流程：

1. 通过路由引擎得到按优先级排序的候选列表；
2. 依次尝试候选，镜像 5xx/连接失败/读中断时自动切换下一个；
3. 使用 `<目标文件>.part` 保存进度，重试与重启后通过 `Range: bytes=N-` 续传；服务器忽略 Range 时自动从头重写，不会产生损坏文件；
4. 401/404/410 视为权威错误立即终止（例如资源确实不存在）；
5. 429/503 会读取 `Retry-After` 并触发熔断；
6. 完成后校验可选 `--sha256`，原子重命名 `.part` 为最终文件，输出实际 SHA-256。

常用选项：`--no-resume`、`--max-candidates N`、`--header 'Name: Value'`（可重复）、`--strategy`、`--fresh`、`--quiet`、`--json`。带 `Authorization`/`Cookie` 的请求自动按敏感请求处理。

### 5. 查看状态

```powershell
mirrorgate status
mirrorgate mirrors list
```

`status` 显示每个镜像的启用状态、健康状态（`disabled` / `unknown` / `healthy` / `unhealthy` / `cooling_down`）、延迟、速度、可靠性、连续失败次数与熔断截止时间（`status --json` 输出完整 `Snapshot`）。

### 6. 启动本地网关

```powershell
mirrorgate serve --listen 127.0.0.1:8787
```

见[本地 HTTP 网关](#本地-http-网关)。

---

## 工作方式

### 评分模型

每个候选（镜像或直连）的分数：

```
score = weight × Σ(wᵢ × componentᵢ) / Σwᵢ
```

- `latency` 归一化 = `minLatency / latency`（最小延迟得 1 分）
- `speed` 归一化 = `speed / maxSpeed`（最大吞吐得 1 分）
- `reliability` = EWMA 成功率（0..1）
- `priority` = 候选内 min-max 归一化（全部相同时取 0.5）
- `weight` 为镜像权重（`priority`、`round_robin` 等确定性策略不使用评分）
- 镜像只有延迟数据（如仅支持 raw 的原生镜像）时，不把速度权重计入分母，避免被“没有测速”拖累
- 熔断中、被排除、不支持该 URL 类型、或配置不允许接收敏感请求的镜像标记为 `eligible:false` 并附原因

排序分桶：**已测且可用（按分数）→ 未探测（按静态优先级）→ 已测但失败（按可靠性/优先级兜底）**。所以即使所有镜像都探测失败，仍会返回一个“最后的尝试”，而不是直接无路可走；只有全部被排除/熔断/不支持时才会返回 `ErrNoRoute`。

### `auto` 自动探测

评分型策略在路由时会检查缓存：

- 未探测、探测数据超过 TTL（默认 600 秒）、或缺少当前模式所需指标的镜像会被自动探测；
- 熔断中的镜像不探测（冷却结束后再恢复）；
- 只探测“本次路由可能用到”的镜像；完全不支持探测 URL 的镜像（例如只配了 API 路由）直接跳过且不扣健康分；
- `direct`（GitHub 直连）也参与探测与评分，除非 `enableDirect=false`；
- 设置 `Probe.AutoProbe=false` 或使用确定性策略（`priority` / `round_robin` / `sticky` / `direct_only`）时不会自动探测；`--fresh` / `RouteOptions.Fresh` 可强制立即探测。

默认速度探测按 `Range: bytes=0-524287` 读取 512 KiB。部分镜像（如 gh-proxy 系列）会忽略 Range 直接返回完整文件或强制 gzip 压缩：引擎只读取所需字节、在发现 `Content-Encoding: gzip` 时透明解压后再校验内容并提前关闭连接；下载时如遇压缩响应则从头解码并禁用本次续传偏移。

### 健康度与熔断

- 每次探测、下载和网关转发的真实结果都会更新健康度（EWMA，默认 `α=0.4`）；
- 连续失败达到 `failureThreshold`（默认 2）次后熔断，冷却时间 `cooldownSeconds`（默认 60 秒），半开状态再次失败则翻倍，最高 `maxCooldownSeconds`（默认 900 秒）；
- 429/503 带 `Retry-After` 时立即熔断并在 `Retry-After` 后进入半开（不超过最大冷却时间）；
- 任意一次成功会清零连续失败并关闭熔断；
- 状态文件只保存健康/熔断数据，镜像定义不持久化（请写入配置文件）。

### URL 分类与改写

| 类型 `kind` | 示例 |
| --- | --- |
| `release` | `github.com/o/r/releases/download/v1/app.zip`、`releases/latest/download/app.zip` |
| `archive` | `github.com/o/r/archive/refs/tags/v1.tar.gz` |
| `raw` | `github.com/o/r/raw/main/README.md`、`raw.githubusercontent.com/o/r/main/README.md` |
| `git` | `github.com/o/r.git/info/refs?service=git-upload-pack`、`github.com/o/r.git/git-upload-pack` |
| `web` | `github.com/o/r`、`github.com/o/r/issues/1` |
| `gist` | `gist.github.com/user/id` |
| `codeload` | `codeload.github.com/o/r/zip/refs/heads/main` |
| `api` | `api.github.com/repos/o/r` |
| `other` | 其他 GitHub 子域；非 GitHub URL 直接透传 |

镜像通过模板描述如何改写 URL：

- 前缀式：`https://gh.example/{url}` → `https://gh.example/<原始完整 URL>`
- 占位符式：`https://raw.example/{owner}/{repo}/{ref}/{path}`（适用于原生 raw 镜像）
- 可用占位符：`{url}`、`{scheme}`、`{host}`、`{owner}`、`{repo}`、`{ref}`、`{path}`、`{tag}`、`{file}`、`{query}`；每个路由可限定 `kinds`。

---

## 本地 HTTP 网关

```powershell
mirrorgate serve --listen 127.0.0.1:8787
```

默认只监听回环地址。所有接口：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /healthz` | 健康检查 |
| `GET /api/status` | 完整快照（镜像、健康、探测配置） |
| `GET /api/mirrors` | 镜像状态列表 |
| `GET /api/route?url=...&strategy=...&fresh=...&sensitive=...&exclude=a,b&key=...` | 完整路由决策 |
| `GET /api/resolve?url=...&strategy=...` | 只返回选中 URL 及镜像信息 |
| `POST /api/probe`（JSON 请求体为 `ProbeOptions`，可为空） | 执行探测并返回报告 |
| `GET/HEAD/POST /gh/<github-host>/<path>` | 反向代理：通过最优镜像访问 GitHub |

代理示例：

```bash
# 下载（自动选择镜像，响应头 X-MirrorGate-Mirror 标明实际使用的镜像）
curl -L -o git.zip http://127.0.0.1:8787/gh/github.com/git/git/archive/refs/tags/v2.43.0.zip

# 指定策略
curl -H "X-MirrorGate-Strategy: speed" http://127.0.0.1:8787/gh/github.com/octocat/Hello-World/raw/master/README

# 查询会选哪个镜像（不发起下载）
curl "http://127.0.0.1:8787/api/resolve?url=https%3A%2F%2Fgithub.com%2Fgit%2Fgit%2Farchive%2Frefs%2Ftags%2Fv2.43.0.zip"
```

让 `git clone` 走网关（只改写 URL，不改写凭据）：

```bash
git config --global url."http://127.0.0.1:8787/gh/github.com/".insteadOf "https://github.com/"
# 取消: git config --global --unset url."http://127.0.0.1:8787/gh/github.com/".insteadOf
```

网关行为细节：

- 仅允许 `GET`、`HEAD`、`POST`；`POST` 请求体完整缓冲后重放（默认上限 64 MiB，`--max-body-mb` 可调），因此 git smart HTTP 的 `git-upload-pack` 可在镜像间失败切换；
- 仅允许 `/gh/<github-host>/...` 且 host 必须是 GitHub 域名（防止开放代理/SSRF）；拒绝 `.`/`..` 路径段；
- 浏览器跨源请求默认全部拒绝（检查 `Origin` 头；`--allow-origin https://your.app` 可放行）。curl、git、桌面/移动原生客户端不发送 `Origin`，不受影响；
- 成功响应流式转发（`Flush`），支持 `Range`/`206`、`ETag`、`304` 等逐跳之外的头部；剥离逐跳头部与 `X-MirrorGate-*`；
- 镜像返回非 2xx 时：可重试状态会更新健康/熔断并切换下一个候选，最后一个错误响应原样回传（最多 64 KiB 正文）；来自**直连**的 401/404/410 被视为权威结果立即回传，不再被镜像的 404 掩盖；
- 携带 `Authorization` 或 `Cookie` 的请求自动标记为敏感：只走直连或显式 `allowSensitive` 的镜像；
- `X-MirrorGate-Strategy` 请求头可按请求覆盖策略（不会转发给上游）。

---

## 路由控制台（网站）

MirrorGate 同时提供一个**公开路由控制台**（`site/`）与一个 **`go.<域名>` 短链 Worker**（`edge/`）。它的定位是**路由而非镜像站**：不缓存、不存储任何文件，只在你粘贴一个 GitHub 链接后，把“哪个镜像当前最快、哪个刚被熔断、哪个只支持 raw”等决策展示出来，并给你一条可直接使用的镜像地址、下载命令或短链。

> 📘 **自托管教程**：[`docs/self-hosting.md`](docs/self-hosting.md) 覆盖 **Cloudflare**（实测）与 **EdgeOne（腾讯云）** 两套部署方式，含静态站、`go.` 短链、自定义域名绑定、数据快照更新与验证清单。不想用命令行？看 **[`docs/self-hosting-quick.md`](docs/self-hosting-quick.md)**（控制台点选版）。

> 公开镜像清单随时可能失效或被限流。控制台展示的评分只是**参考**，不保证任何镜像长期可用；运行时请以实测与失败切换为准。**只应路由公开资源**——私有仓库、带 `Authorization`/`Cookie`/token 的链接一律不要走第三方镜像。

### 静态控制台（`mirror.<域名>` 或 `mg.<域名>`）

`site/` 是完全静态、零构建、可任意托管的单页控制台（无外部 CDN、无内联脚本，CSP 通过 `_headers` 与页面内 meta 双重声明）：

| 功能 | 说明 |
| --- | --- |
| 粘贴解析 | 识别 `github.com` / `raw.githubusercontent.com` / `gist` / `codeload` / `api` 等主机与 URL 类型（release / archive / raw / git / web / gist / codeload / api / other） |
| 候选排序 | 默认按站点基线评分排序；`release`/`archive`/`codeload` 用速度权重，其余用延迟权重。存在本机实测缓存时改用本机实测结果重排；本机结果长期缓存、不按时间过期，只有对应镜像的站点基线更新时才用新基线替换该镜像结果 |
| 推荐卡片 | 默认给出 **go. 自动路由链接**（`go.<域名>/owner/repo?via=auto`，每次访问重新解析到当前最佳镜像；浏览器走测速页、CLI 立即 302），可切回具体镜像 URL；另含 `curl`/`git clone` 命令与直连对照 |
| 候选列表 | 每个候选的实测延迟/吞吐/健康/来源/状态，以及“不可用/熔断/不支持”原因 |
| 一键测速 | 按钮常驻控制台顶部（无需先粘贴链接），仅在用户点击后触发（打开页面不自动探测）：用仓库 `samples/` 中的固定样本，由浏览器并发 4 对全部在线镜像逐个实测（每个最多采样 256 KiB 速度样本 + 1 次延迟请求，全部可用镜像合计最多约 10 MB），可显示进度/取消；状态行旁可「清除本机测速结果」回到站点基线展示；结果只存本机并长期缓存、不会按时间过期，对应镜像站点基线更新时仅替换该镜像结果；限流镜像冷却 10 分钟；浏览器 `navigator.connection` 报告 `saveData=true` 或 `effectiveType` 为 `2g`/`3g` 时默认跳过速度采样，测速面板会直接显示判定依据与 API 返回值，并可用「仍要采样速度」开关强制采样（目录速度列显示「仅延迟」，速度对照与综合评分回退站点基线速度并明确标注来源）。浏览器只能做不透明（no-cors）盲测的镜像只确认有网络响应，读不到 HTTP 状态与内容，健康列标为「盲测可达」而不计入「当前可用」。测速结果实时写入镜像目录；页面状态条会标明当前排序来自基线还是本机实测 |
| 镜像目录 | 展示全部镜像、基线时间戳与过期警告（>24h 黄色、>72h 红色）；可按镜像 / 健康 / 延迟 / 速度排序；已有本机实测的镜像直接用本机实测的延迟、速度、健康替换基线展示并标注「本机实测」，未测镜像显示站点基线；本机结果长期缓存，对应镜像基线更新时用新基线替换该镜像结果 |
| 测速并打开最快的 | 生成路由后的主按钮（原独立「智能路由」入口已合并到这里，不再重复出现）：先按固定样本实测全部可用镜像，再优先选择有本机速度实测的可用镜像（仅测得延迟的镜像不会被当成「最快」推走），测完直接跳转；跳转前 toast 标明速度来源（本机实测或站点基线参考），并提示打不开时返回本页换其它镜像或 GitHub 直连。顶部「一键测速」只负责更新镜像目录，不跳转 |

数据快照为 `site/data/mirrors.json`（含 `probeUrls`、`direct`、`sources` 归属）；`edge/src/mirrors.generated.js` 是同一次生成的、供 Worker 使用的紧凑排序副本。`probeUrls` 指向本仓库 `samples/probe-latency.txt` 与 `samples/probe-speed.bin`（与 `core/types.go` 的 `DefaultLatencyProbeURL` / `DefaultSpeedProbeURL` 一致）。快照与 Worker 副本都**不应手改**，由 [`cmd/sitegen`](cmd/sitegen/main.go) 生成：

```powershell
# 用已提交的 hiwiki 快照重新生成（离线、可复现、不探测）
go run ./cmd/sitegen -probe=false -no-lifecycle -hiwiki-file site/data/hiwiki-fallback.json

# 在维护者的真实网络上重新探测并生成基线（会发起真实请求，耗时较长）
go run ./cmd/sitegen -hiwiki-file site/data/hiwiki-fallback.json
```

> `sitegen` 默认叠加 `-monitor-baseline site/data/baseline.monitor.json`（map：`{镜像id: {source:"monitor", checkedAt, status, latencyMs, speedBps, reliability}}`），
> 由 `mirrorgate-monitor` 仓库的 `npm run baseline` 拉取 `/api/baseline` 写入；也可用 `-monitor-baseline-url https://ms.<域名>/api/baseline` 直连（解耦两仓库）。monitor 基线是**权威**基线，覆盖 Globalping/hiwiki/现场探测。

> 默认的 `sitegen` 会拉取 `https://git.hiwiki.org/data/mirror-speeds.json`（Brotli 压缩，Go 标准库无法直接解码），因此离线构建必须显式传 `-hiwiki-file site/data/hiwiki-fallback.json`；生命周期数据同理用 `-lifecycle-file`。hiwiki 仅作为**种子/来源**，不当作可信后端，页面与数据中会保留来源链接与署名。

### `go.<域名>` 短链 Worker（`edge/`）

`edge/` 是一个零依赖的 Cloudflare Worker，做**纯 302 重定向**，不代理任何响应体：

| 行为 | 说明 |
| --- | --- |
| `GET /owner/repo/...` | 解析为 `github.com/owner/repo/...`，302 到评分最高的可用镜像 |
| `GET /?url=<encoded>&via=...` | 供 `raw.githubusercontent.com` 等非 `github.com` 主机使用 |
| `GET /<host>/<path>` | 显式指定 GitHub 主机（如 `/raw.githubusercontent.com/o/r/main/x`） |
| `?via=<id|host|direct|auto>` | 强制指定镜像 / 直连 / 自动 |
| 安全 | 只接受 GitHub 白名单主机；拒绝凭据、非默认端口、非 http(s)、超长 URL；`Referrer-Policy: no-referrer`、CORS `*`；成功的 302 用 `Cache-Control: public, max-age=300` 让**浏览器**缓存 5 分钟（同一 `go.<域名>/<路径>?via=...` 的重复点击不再调用 Worker） |
| `/_health` | JSON：镜像数、可用数、数据版本 |
| `/robots.txt` | `Disallow: /` |
| `OPTIONS` / 其它方法 | 204 预检 / 405 |

部署：

```powershell
cd edge
npm test                       # Node 单测（纯逻辑，无需账号）
npx wrangler deploy            # 需要 Cloudflare 账号与 token
# 然后在 Workers -> mirrorgate-go -> Settings -> Domains & Routes 添加 go.<域名>
```

> Worker 免费额度按官方文档约为 10 万请求/天、10 ms CPU、50 个子请求/连接（**账户内所有 Worker 共享**）。本 Worker 只做字符串解析与 302：CPU 仅几微秒、0 个子请求、0 KV，额度瓶颈是**请求数**而非 CPU。因此成功的 302 用 `Cache-Control: public, max-age=300` 让**浏览器**缓存 5 分钟，同一 `go.<域名>/<路径>?via=...` 的重复点击不占用 Worker 调用。实测表明 Cloudflare **不会 CDN 缓存顶层 Worker 响应**（即使给 zone 配 Cache Everything 规则，该路由也始终无 `cf-cache-status`，而静态资源有 `HIT`），Cache API 也无济于事（命中前仍会调用 Worker）；所以 `go.<域名>` 每次重定向都会计一次 Worker 调用，但量级很小、且 10 万/天的预算对个人项目很宽裕。WASM 对节省额度无益（CPU 本就趋零、无法减少请求数），不必引入。**不要**把 Worker 当作大文件 CDN（Range/重定向/滥用风险）。

**按访客测速的 `go.` 短链（浏览器自动模式）**：当浏览器（带 `Mozilla/` UA）不带 `via` 访问 `go.<域名>/<路径>` 时，Worker 返回一个**内联测速页**（无外部资源、`CSP: connect-src https:`），页面对**该访客自己的浏览器**并发 4、每镜像最多 4.5 秒、最多 8 个候选做延迟探测，按实测最快者客户端 302 跳转，并把最佳线路写入 **localStorage（15 分钟 TTL，键按目标 URL）**——同链接的重复访问既不重新测速、也不重新调用 Worker（页面本身被浏览器缓存 5 分钟）。`curl`/`wget` 等非浏览器 UA、`?probe=0`、`HEAD` 以及带 `via` 的请求始终返回**纯 302**，命令行与自动化零影响。Worker 在生成页面时预先用 `mirrorURL()` 算好每个候选的完整 URL 并注入，页面无需复制解析逻辑，也不存任何 IP。候选数（1–8）与每镜像超时（1000–8000ms）可通过 `?probeN=`、`?probeTimeout=` 调节（越界自动截断）。控制台生成的短链上有一个**「探测页模式」开关**：开启后复制/生成的链接不带 `via` 而带 `via=auto&probeN=…&probeTimeout=…`，让接收者在自己的网络里选线；旁边的「候选/超时」下拉可调整这两个值。控制台推荐卡的主按钮是**「测速并打开最快的」**：解析输入后用仓库固定样本对全部可用镜像做本机实测（复用长期本机缓存、跳过限流冷却），按本机结果排序后直接跳到得分最高的镜像，无可达镜像时回退 GitHub 直连；「一键测速」则立即对全部可用镜像做同样的本机实测、更新镜像目录并重排页面，结果长期缓存不按时间过期，对应镜像站点基线更新时仅用新基线替换该镜像结果。

### 双宿主与域名

主面向中国大陆用户，推荐：

1. **Cloudflare Pages（主）**：项目根 `site/`，构建命令留空，输出目录 `site/`（或直接目录选择 `site`），自定义域名 `mirror.<域名>`；`_headers` 会在此生效（含 CSP）。
2. **GitHub Pages（备份/源）**：仓库 Settings → Pages → Source = GitHub Actions；CI 用 [`.github/workflows/site.yml`](.github/workflows/site.yml) 发布。项目路径为 `/mirrorgate/`（站点内全部使用相对路径，可在任意子路径工作）。
3. **Cloudflare Worker**：见上，绑定 `go.<域名>`。

> Cloudflare 自定义域名 + GitHub Pages 源站时务必使用 **SSL/TLS Full (strict)**，绝不要用 Flexible，否则浏览器会报证书/回环错误。GitHub Pages 证书签发期间可临时把 DNS 设为“仅 DNS”，签发后再切回“代理”。Cloudflare Pages 作为主站可避免此类双 TLS 问题。

配置 `site/site-config.js`：

```js
window.MIRRORGATE_CONFIG = {
  // 显式 go.<域名> 基址；留空则按当前主机自动推导：
  //   mirror.<域名> -> https://go.<域名>，go.<域名> -> 当前源
  goBase: "",
  // GitHub Pages 等无法推导时使用的兜底 go.<域名>
  goBaseFallback: "https://go.clc.ccwu.cc",
  repoUrl: "https://github.com/cyqmq/mirrorgate",
  hiwikiUrl: "https://git.hiwiki.org/zh-CN/mirrors",
};
```

`goBase` 为空时会按主机自动推导：在 `mirror.<域名>` 页面上生成的 `go.` 链接指向对应的 `go.<域名>`，GitHub Pages 等其它来源用 `goBaseFallback`；只有两者都为空时，`go.` 链接才退化为同站 `go.html?url=...&via=...` 的**纯前端预览跳转**（不做真实 302）。

> 实际部署（2026-12-24，已收敛到单一主域名 `clc.ccwu.cc`）：静态站上线于 GitHub Pages `https://cyqmq.github.io/mirrorgate/` 与 `mirror.clc.ccwu.cc`；`go.clc.ccwu.cc` 短链 Worker（`mirrorgate-go`）与监测站 `ms.clc.ccwu.cc`（`mirrorgate-monitor`）均通过 zone 级 Worker route 绑定。其余域名的镜像子域已删除（只保留 `clc.ccwu.cc`）。Cloudflare 账户级 `workers/domains` 接口对 API Token 返回 405，因此 Worker/静态站改用 **zone 级 `workers/routes` + 代理 DNS 记录**方式绑定；静态站 `_headers`（CSP 等）在 Cloudflare 上仍生效。更新静态站用 `wrangler deploy`，更新重定向 Worker 用 `cd edge && wrangler deploy`。

### 本地预览与测试

```powershell
# 从仓库根运行全部站点测试（解析/改写/排名/探测/数据一致性/Worker）
# 用 glob 形式以便 Node 22+ 与 Windows/Linux 行为一致
node --test "site/tests/*.test.cjs" "edge/test/*.test.mjs"

# 本地静态预览（任意静态服务器均可，例如）
npx serve site
```

---

## 嵌入到你的程序

### Go 库

```go
package main

import (
	"context"
	"fmt"
	"log"

	"mirrorgate/core"
)

func main() {
	eng, err := core.New(core.Config{
		StateFile: "state.json", // 留空则不持久化
	})
	if err != nil {
		log.Fatal(err)
	}
	defer eng.Close()

	ctx := context.Background()
	decision, err := eng.Route(ctx, "https://github.com/git/git/archive/refs/tags/v2.43.0.zip", core.RouteOptions{})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(decision.Selected.URL, "- via", decision.Selected.MirrorName)

	res, err := eng.Download(ctx, "https://github.com/octocat/Hello-World/raw/master/README", "README.md",
		core.DownloadOptions{Strategy: core.StrategyAuto}, func(p core.Progress) {
			fmt.Printf("\r%d / %d bytes via %s", p.Downloaded, p.Total, p.MirrorID)
		})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("\nsha256:", res.SHA256)
}
```

常用方法：`Probe(ctx, ProbeOptions)`、`Route(ctx, url, RouteOptions)`、`ResolvedURL(...)`、`Download(...)`、`ImportMirrors(spec, format)`、`Snapshot()`、`ReportSuccess(id)` / `ReportFailure(id, status, retryAfter, reason)`、`Close()`。`Engine` 可并发使用。

### C ABI（cgo 动态库）

```powershell
.\scripts\build-native.ps1
# 产物: dist\windows-amd64\mirrorgate.dll、mirrorgate.h、mirrorgate.exe
```

Linux/macOS 在对应平台执行 `scripts/build-native.ps1`（需 gcc/clang），得到 `libmirrorgate.so` / `libmirrorgate.dylib`。

所有函数均为 `cdecl`，除 `mg_version()`、`mg_free()` 外都返回堆分配的 JSON 信封，调用方必须用 `mg_free()` 释放：

```json
{"ok":true,"data": ...}
{"ok":false,"error":{"code":"invalid_argument","message":"..."}}
```

| 函数 | 说明 |
| --- | --- |
| `const char *mg_version(void)` | 版本字符串（静态，勿释放） |
| `void mg_free(char *s)` | 释放任意返回值 |
| `char *mg_open(const char *config_json)` | 从 JSON 配置创建会话，`data.handle` 为句柄；空/NULL 使用默认配置 |
| `char *mg_close(mg_handle h)` | 关闭会话、落盘状态、使句柄失效 |
| `char *mg_status(mg_handle h)` | 状态快照 |
| `char *mg_probe(mg_handle h, const char *options_json)` | 探测（`ProbeOptions`） |
| `char *mg_route(mg_handle h, const char *url, const char *options_json)` | 完整路由决策（`RouteOptions`） |
| `char *mg_resolve(mg_handle h, const char *url, const char *options_json)` | 返回选中 URL 字符串 |
| `char *mg_download(mg_handle h, const char *url, const char *dest, const char *options_json)` | 阻塞下载（`DownloadOptions`） |
| `char *mg_import_mirrors(mg_handle h, const char *spec, const char *format)` | 导入镜像（`auto`/`text`/`json`） |

错误码：`invalid_argument`、`invalid_handle`、`no_route`、`not_found`、`unauthorized`、`checksum_mismatch`、`canceled`、`timeout`、`closed`、`internal`、`panic`。

完整 C 示例见 [`examples/c/mirrorgate_demo.c`](examples/c/mirrorgate_demo.c)（已用 w64devkit gcc 链接本仓库构建的 DLL 实测通过）。C# P/Invoke 封装与可运行示例见 [`examples/csharp`](examples/csharp)（已用 .NET 8 实测通过，注意使用 `UnmanagedType.LPUTF8Str` 与 `CallingConvention.Cdecl`，并通过 `mg_free` 释放返回值）。

### Android / iOS（gomobile）

```bash
go install golang.org/x/mobile/cmd/gomobile@latest
go install golang.org/x/mobile/cmd/gobind@latest
# 需要 Android SDK + NDK（ANDROID_HOME / ANDROID_NDK_HOME）
scripts/build-mobile.sh            # -> dist/android/mirrorgate.aar + mirrorgate-sources.jar
scripts/build-mobile.sh --ios      # macOS 上额外生成 dist/ios/Mirrorgate.xcframework

# Windows:
.\scripts\build-mobile.ps1 -AndroidSdk 'C:\Android\sdk'
```

> gomobile 会把 Go 包名 `mirrorgate` 作为 Java 包的最后一段，因此脚本传 `-javapkg=com`，最终生成 `com.mirrorgate.Mirrorgate` 与 `com.mirrorgate.Session`。不要传 `-javapkg=com.mirrorgate`，那会得到 `com.mirrorgate.mirrorgate`。
>
> `ffi/mobile` 是独立 Go 模块（`ffi/mobile/go.mod`，内含 `replace mirrorgate => ../..`）。脚本会先切到该目录再执行 `gomobile bind ... -o <绝对路径>/mirrorgate.aar .`；手动构建时也请在 `ffi/mobile` 目录内执行，并把输出路径写到 `../../dist/android/`。首次绑定需要 Go 1.26+（`x/mobile` 的要求）。

本仓库已在 Windows 上用 NDK 27.2.12479018 + `-androidapi 24` 实际构建出 `dist/android/mirrorgate.aar`（约 13.4 MB，含 `arm64-v8a`、`armeabi-v7a`、`x86`、`x86_64` 四个 ABI，minSdk 24），并用 `javap` 核对了生成类的方法签名；未在真机/模拟器上运行业务流程。

生成的 Java API 位于 `com.mirrorgate` 包：

- `com.mirrorgate.Mirrorgate.version()`、`Mirrorgate.open(String configJson)` → `Session`
- `com.mirrorgate.Session`：`status()`、`probe(optionsJson)`、`route(url, optionsJson)`、`resolve(url, optionsJson)`、`download(url, dest, optionsJson)`、`importMirrors(spec, format)`、`close()`

所有参数/返回值都是 JSON 字符串，与 Go 结构体一一对应；失败时抛出包含 Go 错误信息的异常。Kotlin 示例（含协程与生命周期管理）见 [`examples/android/MirrorGateSample.kt`](examples/android/MirrorGateSample.kt)。注意：`Probe`/`Route`（可能触发自动探测）/`Download` 都会做网络 I/O，务必在后台线程调用。

### Python（经由本地网关）

[`examples/python/mirrorgate_gateway.py`](examples/python/mirrorgate_gateway.py) 仅用标准库，通过网关的 `/api/resolve` 与 `/gh/...` 完成解析与下载。任何能发 HTTP 请求的语言（Java、Node、Rust、PowerShell）都可以用同样方式接入网关。

---

## 配置

配置文件为 `core.Config` 的 JSON（未知字段会报错，避免拼写错误被静默忽略）。`mirrorgate --config config.json <命令>`：

```json
{
  "defaultStrategy": "auto",
  "enableDirect": true,
  "stateFile": "C:/Users/me/AppData/Local/mirrorgate/state.json",
  "allowInsecure": false,
  "insecureTLS": false,
  "httpProxy": "",
  "userAgent": "",
  "probe": {
    "mode": "latency",
    "latencyUrl": "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt",
    "speedUrl": "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-speed.bin",
    "bytes": 524288,
    "timeoutMs": 8000,
    "concurrency": 6,
    "samples": 1,
    "ttlSeconds": 600,
    "failureThreshold": 2,
    "cooldownSeconds": 60,
    "maxCooldownSeconds": 900,
    "ewma": 0.4,
    "autoProbe": true
  },
  "mirrors": [
    {
      "id": "my-mirror",
      "name": "My Mirror",
      "homepage": "https://mirror.example.com/",
      "priority": 50,
      "weight": 1.0,
      "allowSensitive": false,
      "disabled": false,
      "tags": ["prefix"],
      "routes": [
        {"kinds": ["release", "archive", "raw", "git", "web", "gist", "codeload"], "template": "https://mirror.example.com/{url}"}
      ]
    }
  ]
}
```

要点：

- 配置中的镜像与内置目录按 `id` 合并：同 ID **替换**内置项，新 ID 追加；`"disabled": true` 可禁用任意内置镜像；
- `enableDirect` 默认 `true`；`stateFile` 留空且未设置 `--state` 时不持久化；
- `probe.mode` 是 `reliability` 策略和 `--fresh` 未指定模式时的默认探测模式；
- 模板仅允许 `https://`（`allowInsecure: true` 才允许 `http://`，仅建议用于本地测试）；URL 中带用户名密码会被拒绝；
- `weight` 默认为 1.0，参与评分与 `sticky` 哈希权重；`priority` 越大越优先；
- 可探测的 URL 自定义时需自行保证内容稳定；内置校验规则只对默认探测 URL 生效。

---

## 导入镜像

```powershell
mirrorgate mirrors import --format auto mirrors.txt
mirrorgate mirrors import --format json --save my-config.json mirrors.json
```

- 文本格式（每行一个，`#`/`;` 开头为注释）：

  ```
  # 前缀镜像: id | https://host/{url}
  gh-proxy | https://gh-proxy.org/{url}
  # 指定 URL 类型: id | kinds | template
  raw-native | raw | https://raw.example/{owner}/{repo}/{ref}/{path}
  # 省略 id 时从域名推导；裸前缀会补全为 {url}
  https://ghfast.top/
  ```

- JSON 格式：直接使用内置目录同构的 `{"mirrors": [...]}` 或 `[...]` 数组；
- 返回 `added`、`skipped`（已存在，不覆盖）、`invalid`（含行号与原因）；
- `--save FILE` 会把**仅导入的自定义镜像**与现有配置合并写回（内置目录不会复制进配置）；省略 `--save` 时若指定了 `--config`，默认写回该配置文件；
- 已存在 ID 的镜像不会被导入覆盖，配置中同 ID 的 `mirrors` 条目优先。

详见 [`docs/mirrors.md`](docs/mirrors.md)。

---

## 构建与测试

```powershell
# 单元测试（全部离线，使用 httptest 模拟镜像：延迟/吞吐/HTML 错误页/429/断线/强制 gzip 等）
go test ./... -count=1
go vet ./...

# 原生库 + CLI（Windows，需要 gcc；本环境使用 w64devkit）
$env:Path = 'C:\Users\Administrator\.toolchains\w64devkit\w64devkit\bin;' + $env:Path
.\scripts\build-native.ps1

# C# 示例（需要 .NET 8 SDK）
cd examples\csharp; dotnet run -c Release

# 移动端 AAR
.\scripts\build-mobile.ps1 -AndroidSdk 'C:\Android\sdk'

# 站点测试（Node，无需账号；67 项：解析/改写/排名/探测/数据一致性/Worker）
node --test "site/tests/*.test.cjs" "edge/test/*.test.mjs"

# 校验生成的数据与已提交快照结构一致（CI 用 scripts/check-sitegen.mjs）
node scripts/check-sitegen.mjs --expected-mirrors site/data/mirrors.json --expected-worker edge/src/mirrors.generated.js --actual-mirrors <重新生成的 mirrors.json> --actual-worker <重新生成的 mirrors.generated.js>
```

**2026-12-23 实网验证摘要**（开发环境网络对部分域名解析受限，结果仅供参考）：`probe --mode speed --timeout 20000` 得到 3/8 可用，最佳 `gh-proxy.org`（约 334 KB/s），其次 `gh-proxy.com`（269 KB/s）与直连（255 KB/s）；`ghproxy.net` 读超时；`ghproxy.link`、`ghproxy.cfd` 返回 HTML 着陆页；`ghproxy.homeboyc.cn` 返回 403；`gh.ddlc.top` 返回 429；`ghfast.top`、`github.moeyy.xyz`、`raw.gitmirror.com`、`hub.gitmirror.com` 在本机 DNS 解析失败（其中 `github.moeyy.xyz` 通过公共 DNS 可解析，疑似本机网络限制）。据此内置目录 v2 将 7 个确认不可用/不稳定的条目改为默认禁用，保留定义以便通过配置重新启用；运行时会持续探测并自动规避失效镜像。实网跑通了：CLI `probe`/`route`/`download`/`serve`、网关代理与跨源拒绝、C（w64devkit gcc）与 C#（.NET 8）调用原生 DLL、Android AAR 构建。

---

## 安全说明

- **敏感请求隔离**：`RouteOptions.Sensitive`、下载请求中的 `Authorization`/`Cookie`、网关转发的凭据头都会使第三方镜像不可用（除非镜像显式 `allowSensitive: true`）；默认配置没有任何镜像允许接收凭据。直连始终可用（除非被显式排除/关闭）。
- **不重写未知目标**：`objects.githubusercontent.com` 等 CDN 地址、`api.github.com`（没有镜像路由时）以及一切非 GitHub URL 都直接透传，不经过第三方。
- **网关只监听回环地址**（`127.0.0.1:8787`），host 白名单固定为 GitHub 域名，拒绝跨源浏览器请求，限制方法与请求体大小。
- **URL 凭据拒绝**：`https://user:pass@github.com/...` 会在解析阶段被拒绝，避免日志/镜像泄露。
- **TLS**：默认校验证书；`insecureTLS` 仅供测试，请勿在生产使用。
- **不可信清单**：镜像定义决定请求发往何处。导入第三方清单前请人工检查模板域名；不要把网关暴露到公网。
- **状态文件**：只包含健康数据与本机状态，不包含凭据；按普通用户文件权限保存。
- **站点/短链**：`go.<域名>` Worker 只接受 GitHub 白名单主机、拒绝凭据与非常规端口、不做开放代理；控制台只应粘贴**公开** GitHub 链接，切勿把私有仓库或带 token 的链接交给第三方镜像。

## 已知限制

- 镜像可用性高度依赖网络环境与时效，内置目录无法保证长期有效；请以运行时探测结果为准并定期更新清单。
- 速度探测默认只采样 512 KiB，对高延迟链路或限速策略的代表性有限；可调大 `probe.bytes`（上限 32 MiB）。
- 原生/占位符镜像只支持其声明的 URL 类型与占位符；不支持 raw/api 的原生模板会在候选列表中以 `eligible:false` 及原因显示。
- `git clone` 经网关仅转发 HTTP 智能协议请求（GET/POST）；SSH 协议（`git@github.com:`）不在范围内。
- 移动端绑定没有进度回调与取消 API（gomobile 接口限制）；需要进度/取消时请使用 Go 核心、C ABI 或轮询网关状态。
- Android AAR 已在本环境构建并通过 `javap` 核对 API，但未在真机/模拟器上运行业务流程；iOS XCFramework 需要 macOS + Xcode 构建，当前 Windows 环境未生成。
- FFI 调用使用后台上下文，无法中途取消；`mg_download` 等会阻塞调用线程，请在后台线程调用；关闭会话后旧句柄立即失效。
- 直连 GitHub 在部分网络环境下非常慢甚至超时，`auto` 策略会在直连与镜像间按实测结果选择。
- Windows 上 cgo 动态库需要 gcc（MinGW-w64）；Linux/macOS 的 `.so`/`.dylib` 需在对应平台构建，本仓库未做交叉 cgo 构建。

---

## 文档与许可

- [`docs/architecture.md`](docs/architecture.md)：模块结构、数据流、评分/熔断/探测细节与设计权衡
- [`docs/integration.md`](docs/integration.md)：Go / C ABI / C# / Android / iOS / 网关集成指南与 API 速查
- [`docs/mirrors.md`](docs/mirrors.md)：镜像模板语法、URL 类型、导入格式与内置目录说明
- 示例：`examples/c`、`examples/csharp`、`examples/android`、`examples/python`
- 脚本：`scripts/build-cli.ps1`、`scripts/build-native.ps1`、`scripts/build-mobile.ps1`、`scripts/build-mobile.sh`

MIT License，见 [`LICENSE`](LICENSE)。
