# MirrorGate 自托管 · 快速上手（控制台点选版）

> 给不想用命令行的朋友：全程在 **Cloudflare / EdgeOne 控制台**点选即可。需要更细的 CLI 步骤见 [`self-hosting.md`](self-hosting.md)。

## 0. 准备

你只需要两样东西：

1. **静态站**：仓库里的 `site/` 整个文件夹（就是控制台，含数据快照）。
2. **`go.` 短链边缘函数**：一个打包后的**单文件 JS**。先构建（需 Node；或让有 CLI 的朋友跑一次）：

```bash
npm i -D esbuild
npx esbuild edge/src/worker.js --bundle --format=esm --outfile=go-worker.js
```

- 没有 Node？Cloudflare 控制台创建 Worker 后直接**粘贴 `edge/src/worker.js` 的源码**，并把它用到的 `routing.js`、`mirrors.generated.js` 一起放进 Worker（或在控制台里手动合并成单文件）。也可以直接把三个文件内容合并成一个大文件再粘贴。
- `go-worker.js` 里已经内嵌了全部 39 个镜像的排序，无需其它配置。

## 1. Cloudflare（控制台点选）

### 1.1 静态控制台 `mirror.<域名>`

1. 打开 Cloudflare Dashboard → **Workers & Pages** → **Create**。
2. 选 **上传静态资产（Upload assets）** → 选择本仓库的 `site/` 文件夹 → **Deploy**。
3. 项目页 → **Settings → Domains** → **Add** → 输入 `mirror.<你的域名>`，按提示把 DNS 指向 Cloudflare（或让 Cloudflare 自动创建）。

### 1.2 `go.<域名>` 短链

1. **Workers & Pages** → **Create** → **Create Worker** → 起名（如 `mirrorgate-go`）→ **Deploy**。
2. 编辑代码：把 `go-worker.js` 的内容整体粘贴进去 → **Save & Deploy**。
3. **Settings → Variables** → 添加环境变量 `HOME_URL = https://github.com/cyqmq/mirrorgate`（可选，裸根 `/` 的跳转目标）。
4. **Settings → Domains & Routes** → **Add** → 输入 `go.<你的域名>` 并绑定该 Worker；把 `go.<域名>` 的 DNS 设为**已代理（橙色云）**。

### 1.3 验证

```bash
curl https://go.<域名>/owner/repo/releases/download/v1/app.zip   # 应返回 302 和镜像 Location
curl https://go.<域名>/_health                                    # 应返回 200 JSON
curl https://mirror.<域名>/                                       # 应返回 200 控制台页面
```

### 1.4 更新

- 控制台代码变了：重新上传 `site/`（1.1）。
- 短链代码/数据变了：重新粘贴 `go-worker.js` 并部署（1.2）。
- 数据快照刷新：见 `self-hosting.md` §6（`go run ./cmd/sitegen` 重新生成两个文件，再走上面的更新步骤）。

## 2. EdgeOne（腾讯云）

1. **静态控制台**：EdgeOne **Makers / Pages** → 上传 `site/` → 绑定 `mirror.<域名>`。
2. **`go.` 短链**：**边缘函数（Edge Functions）** → 粘贴 `edge/edgeone-entry.js` 的打包产物（`npx esbuild edge/src/worker.js --bundle --format=esm --outfile=edgeone-bundle.js`，再在入口包一层 `addEventListener("fetch", …)`，见 `edge/edgeone-entry.js` 与 `self-hosting.md` §5.3）→ 配置 `HOME_URL` → 绑定 `go.<域名>`。

> EdgeOne 的边缘函数入口是 `addEventListener("fetch", e => e.respondWith(...))`，与 Cloudflare 的 `export default { fetch }` 不同，所以需要上面那层适配。具体以 EdgeOne 控制台为准（该路径已按官方文档整理、尚未实测）。

## 3. 常见坑

- **`go.` 点了没反应 / 502**：确认 `go.<域名>` 的 DNS 是**代理（橙色云）**，且路由/自定义域已绑定到 Worker。
- **访问 `go.<域名>` 返回 Cloudflare 默认页**：路由没绑对，或域名没代理。
- **`go-worker.js` 粘贴后报语法错**：确认打包产物完整（`esbuild --bundle` 输出单文件），或改粘贴手动合并的三个源文件。
- **控制台打不开数据**：确认 `site/data/mirrors.json` 已随 `site/` 一起上传。
