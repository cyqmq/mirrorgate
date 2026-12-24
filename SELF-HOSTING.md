# 自托管：MirrorGate 路由控制台（主仓库）

mirrorgate 是三个独立仓库的主仓库：静态路由控制台 + `go.<domain>` 重定向 Worker + sitegen。
本文档说明自托管与部署。

## 组件

| 组件 | 配置 | 部署 |
|---|---|---|
| 控制台（Worker + 静态 assets） | `wrangler.jsonc`（`name=mirrorgate`，assets=`site/`，main=`edge/src/console-worker.js`） | `npx wrangler deploy` + 自定义域名；或 GitHub Pages |
| 重定向 Worker | `edge/wrangler.toml`（`name=mirrorgate-go`） | `cd edge && npx wrangler deploy` + 自定义域名 `go.<domain>` |
| 数据生成 | `cmd/sitegen` | `go run ./cmd/sitegen ...` |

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

### 3. 数据生成（sitegen）
```bash
# 确定性离线重建（快照 + monitor 基线）
go run ./cmd/sitegen \
  -probe=false \
  -no-lifecycle \
  -hiwiki-file site/data/hiwiki-fallback.json \
  -monitor-baseline site/data/baseline.monitor.json
# 产出 site/data/mirrors.json + edge/src/mirrors.generated.js，提交后重新部署。
```

## 监测站基线（联动 mirrorgate-monitor）

控制台/边缘 Worker 的每个镜像 `baseline` 来自监测站（`source=monitor`），
覆盖 Globalping/hiwiki/现场探测。两种接法：

- **本地文件**：monitor 仓库 `npm run baseline` 生成 `site/data/baseline.monitor.json`。
- **直连 URL（推荐，解耦两仓库）**：`sitegen -monitor-baseline-url https://ms.<主域名>/api/baseline`。

> 默认 `-monitor-baseline site/data/baseline.monitor.json`；`-probe=true`（默认）会现场探测
> 再被 monitor 基线覆盖，日常可 `-probe=false` 只依赖 monitor 基线。

## CI

`.github/workflows/site.yml`：
- `test`：`go vet ./cmd/sitegen` + 可复现性检查（sitegen 以同 flags 重建，字节比对提交产物）+ 站点/边缘测试。
- `pages`：GitHub Pages 部署（`site/`）。
- 刷新数据：跑 sitegen（见上）并提交，CI 校验一致性。

## 域名原则

所有镜像相关子域（`mirror.`、`go.`、`ms.`、未来的 `router.`）挂**同一个主域名**；
其他域名不挂镜像子域。

## 前置

- Go（sitegen，`go.mod` 指定 1.23）+ Node ≥ 20（测试/check-sitegen）
- Cloudflare 账号级 API Token（`Workers Scripts:Edit`）+ `CLOUDFLARE_ACCOUNT_ID`
- monitor 基线：`site/data/baseline.monitor.json`（或 `-monitor-baseline-url`）
