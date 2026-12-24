# 自托管：MirrorGate 路由控制台（主仓库）

本仓库是 MirrorGate 的部署面主仓库：静态路由控制台（`site/`）+ `go.<domain>` 重定向 Worker（`edge/`）+ 数据管线。
**Go 引擎（含 sitegen）在 [`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go)**——本仓库不含 Go 代码，
sitegen 在引擎仓库运行并写回本仓库。

## 组件

| 组件 | 配置 | 部署 |
|---|---|---|
| 控制台（Worker + 静态 assets） | `wrangler.jsonc`（`name=mirrorgate`，assets=`site/`，main=`edge/src/console-worker.js`） | `npx wrangler deploy` + 自定义域名；或 GitHub Pages |
| 重定向 Worker | `edge/wrangler.toml`（`name=mirrorgate-go`） | `cd edge && npx wrangler deploy` + 自定义域名 `go.<domain>` |
| 数据生成 | 引擎仓库的 `cmd/sitegen` | 在 `mirrorgate-go` 仓库 `go run ./cmd/sitegen ...`（见下） |

## 部署

### 1. 控制台
```bash
npx wrangler deploy            # Worker mirrorgate（assets = site/）
# 控制台自定义域名：Workers -> mirrorgate -> Settings -> Domains & Routes -> Add
# 建议挂主域名子域：mirror.<主域名>
```

### 2. 重定向 Worker
```bash
cd edge
npx wrangler deploy            # Worker mirrorgate-go
# 加自定义域名 go.<主域名>；HOME_URL 指向控制台地址
```

### 3. 数据生成（sitegen，在引擎仓库执行）
```bash
# 把 cyqmq/mirrorgate-go 与本仓库放在同级目录（../mirrorgate），然后在 mirrorgate-go 内：
# 确定性离线重建（快照 + monitor 基线）
go run ./cmd/sitegen \
  -probe=false \
  -no-lifecycle \
  -hiwiki-file ../mirrorgate/site/data/hiwiki-fallback.json \
  -monitor-baseline ../mirrorgate/site/data/baseline.monitor.json \
  -out ../mirrorgate/site/data/mirrors.json \
  -worker-out ../mirrorgate/edge/src/mirrors.generated.js
# 产出 ../mirrorgate/site/data/mirrors.json + ../mirrorgate/edge/src/mirrors.generated.js，
# 在本仓库提交后重新部署。
```

## 监测站基线（联动 mirrorgate-monitor）

控制台/边缘 Worker 的每个镜像 `baseline` 来自监测站（`source=monitor`），覆盖 Globalping/hiwiki/现场探测。两种接法：

- **本地文件**：monitor 仓库 `npm run baseline` 生成 `site/data/baseline.monitor.json`。
- **直连 URL（推荐，解耦两仓库）**：`sitegen -monitor-baseline-url https://ms.<主域名>/api/baseline`。

> 默认 `-monitor-baseline site/data/baseline.monitor.json`；`-probe=true`（默认）会现场探测再被 monitor 基线覆盖，日常可 `-probe=false` 只依赖 monitor 基线。

## CI

`.github/workflows/site.yml`：
- `test`：检出**引擎仓库**（同级 `../mirrorgate-go`）→ `go vet ./cmd/sitegen` + 在引擎仓库以同 flags 重建、比对提交产物（`scripts/check-sitegen.mjs`）+ 站点/边缘测试（`node --test`）。
- `pages`：GitHub Pages 部署（`site/`）。
- 刷新数据：在引擎仓库跑 sitegen（见上）并在本仓库提交，CI 校验一致性。

## 域名原则

所有镜像相关子域（`mirror.`、`go.`、`ms.`、`router.`）挂**同一个主域名**；其他域名不挂镜像子域。

## 前置

- **Node ≥ 22**（测试 / check-sitegen / globalping 刷新）
- **Go 1.23+**（仅引擎仓库需要；sitegen 与 `go vet` 在 `mirrorgate-go` 执行）
- Cloudflare 账号级 API Token（`Workers Scripts:Edit`）+ `CLOUDFLARE_ACCOUNT_ID`
- monitor 基线：`site/data/baseline.monitor.json`（或 `-monitor-baseline-url`）

> 引擎 CLI / Go 库 / 网关 / C ABI / 移动绑定 / 配置 / 导入镜像的部署与使用见
> [`cyqmq/mirrorgate-go`](https://github.com/cyqmq/mirrorgate-go) 的 `README.md` 与 `docs/`。
