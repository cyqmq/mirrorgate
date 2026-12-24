# 镜像定义与目录

## 1. 镜像模型

```json
{
  "id": "gh-proxy-org",
  "name": "gh-proxy.org",
  "homepage": "https://gh-proxy.org/",
  "priority": 100,
  "weight": 1.0,
  "allowSensitive": false,
  "disabled": false,
  "tags": ["prefix", "verified-2026-12"],
  "routes": [
    {"kinds": ["release", "archive", "raw", "git", "web", "gist", "codeload"], "template": "https://gh-proxy.org/{url}"}
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 必填，小写字母/数字/`.`/`_`/`-`，以字母数字开头，1–64 字符（`direct` 为保留 ID） |
| `name` | 显示名；缺省用 `id` |
| `homepage` | 可选，主页地址（仅展示） |
| `priority` | 静态优先级，越大越优先；直连为 `-10`；缺省 0 |
| `weight` | 参与评分与 sticky 哈希权重，缺省 1.0（归一化时校验范围 0.05–20） |
| `allowSensitive` | 是否允许接收带凭据的请求；默认 `false`，**不建议随意开启** |
| `disabled` | 禁用该条目（不参与探测/路由） |
| `tags` | 标签，仅用于展示与检索 |
| `routes` | 必填，至少一条。`kinds` 为空表示通用前缀镜像可处理除 `api`/`other` 外的全部 GitHub URL 类型；`template` 见下节 |

配置中的 `mirrors` 与内置目录按 `id` 合并：同 ID 整体替换，新 ID 追加。因此想改某个内置镜像的优先级/启用状态，只需写一个同 ID 的条目（可只写要保留的字段之外的内容——但同 ID 替换是**整体替换**，需写全路由）。

## 2. 路由模板

### 2.1 前缀式模板

```json
{"kinds": ["release", "archive", "raw", "git", "web", "gist", "codeload"], "template": "https://gh-proxy.org/{url}"}
```

`{url}` 替换为归一化后的原始完整 URL（包含查询串与片段）。例：

- 输入 `https://github.com/o/r/releases/download/v1.0/a%20b.zip?download=1`
- 目标 `https://gh-proxy.org/https://github.com/o/r/releases/download/v1.0/a%20b.zip?download=1`

注意：前缀镜像会把目标 URL 直接拼在路径后，因此镜像站点必须支持这种“URL 作为路径”的形式。

### 2.2 占位符式模板

适用于原生镜像（镜像站自己实现 GitHub 资源映射，而非通用代理）：

```json
{"kinds": ["raw"], "template": "https://raw.gitmirror.com/{owner}/{repo}/{ref}/{path}"}
```

可用占位符：

| 占位符 | 含义 | 来源示例 |
| --- | --- | --- |
| `{url}` | 完整归一化 URL（含查询与片段） | 任意 |
| `{scheme}` | 原 URL 协议（`https`） | 任意 |
| `{host}` | 归一化后的 GitHub 域名（如 `github.com`、`raw.githubusercontent.com`） | 任意 |
| `{owner}` | 仓库所有者 / gist 用户 | `github.com/{owner}/{repo}` |
| `{repo}` | 仓库名（去掉 `.git` 后缀） | 同上 |
| `{ref}` | raw 分支/标签/commit | `/raw/{ref}/…`、`raw.githubusercontent.com/{owner}/{repo}/{ref}/…` |
| `{path}` | raw 文件路径（保留百分号转义） | `/raw/{ref}/{path}` |
| `{tag}` | release 标签（`latest` 视为 `latest`） | `/releases/download/{tag}/{file}` |
| `{file}` | release 资源路径（可含子路径，保留转义） | 同上 |
| `{query}` | 原始查询串（不含 `?`） | 任意 |

约束：

- 模板必须为 `https://`（`allowInsecure` 时允许 `http://`），不得包含用户名密码；
- 模板必须含至少一个占位符；
- 若所选 `kind` 缺少模板需要的字段，该镜像对该 URL 不合格，原因形如 `template requires {ref} which is unavailable for kind "web"`；
- 未知占位符、未闭合花括号会在配置校验阶段报错；
- 值为空字符串时替换为空，非空值按 URL 路径段安全语义渲染（`{path}`/`{file}` 保留原有 `%xx` 转义与 `/`；`{query}` 等直接拼接）；
- 同一镜像可配置多条 `routes`，按顺序匹配第一条 `kinds` 命中的路由。

### 2.3 各 kind 可用于模板的字段

| kind | owner/repo | ref/path | tag/file | 备注 |
| --- | --- | --- | --- | --- |
| `release` | ✓ | — | ✓ | `/releases/download/…`、`/releases/latest/download/…` |
| `archive` | ✓ | — | — | `/archive/…`、`/zipball/…`、`/tarball/…`；`{path}` 为完整后缀（如 `refs/tags/v1.tar.gz`），通常用 `{url}` 模板 |
| `raw` | ✓ | ✓ | — | `github.com/o/r/raw/ref/path`、`/blob/…?raw=1`、`raw.githubusercontent.com/o/r/ref/path` |
| `git` | ✓ | — | — | `o/r.git`（任意子路径）或 `o/r/{info,git-upload-pack,git-receive-pack,…}` |
| `web` | ✓ | — | — | `github.com/o/r`、`github.com/o/r/issues/1` 等 |
| `gist` | ✓（owner=用户，repo=gist id） | — | — | `gist.github.com/user/id`、`gist.github.com/id` |
| `codeload` | ✓ | — | — | `codeload.github.com/o/r/zip/refs/heads/main` |
| `api` | — | — | — | 内置通用路由均不含 `api`，默认直连 |
| `other` | — | — | — | GitHub 其他子域；`objects.githubusercontent.com` 等固定直连 |

`{url}`/`{host}`/`{scheme}`/`{query}` 对所有 kind 可用（`query` 为不含 `?` 的原始查询串）。

### 2.4 探测与路由类型的关系

- 延迟探测目标（默认 `https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt`，仓库内固定样本）是 `raw` kind；
- 速度探测目标（默认 `https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-speed.bin`，512 KiB 固定样本）同样是 `raw` kind；
- 速度探测时若镜像不能处理 `raw` 则回退到延迟探测，只写入延迟指标；
- 两者都无法处理的镜像探测结果标记 `skipped`，不更新健康度；
- 由于探测 URL 是固定 GitHub 资源，前缀式镜像一般天然支持两者。控制台「一键测速」复用同一组 `probeUrls`，不再对粘贴链接的路径做测速；本机结果长期缓存并展示在镜像目录中，只有对应镜像的站点基线更新时才用新基线替换该镜像结果。

## 3. 导入格式

### 3.1 文本格式

每行一个条目，空行与 `#`/`;` 开头行忽略。字段以 `|` 分隔：

```
[template]                         # 裸模板/前缀，ID 从域名推导
[id] | template                    # 前缀式（第二段以 http:// 或 https:// 开头）
[kinds] | template                 # 无 ID，限定类型，如 raw | https://raw.example/{owner}/{repo}/{ref}/{path}
[id] | kinds | template            # 完整形式
```

示例：

```
# 通用前缀镜像
gh-proxy | https://gh-proxy.org/{url}
https://ghfast.top/                     # 裸前缀自动补全为 https://ghfast.top/{url}，ID=ghfast.top
# 仅 raw 的原生镜像
raw-native | raw | https://raw.example/{owner}/{repo}/{ref}/{path}
# 仅 release + archive
rel | release,archive | https://rel.example/{url}
```

规则：

- 模板不含 `{` 时视为裸前缀，自动补 `/` 并追加 `{url}`；
- 未提供 `id` 时从模板域名推导（小写、非法字符替换为 `-`），不能推导则报无效；
- `id` 不能是保留的 `direct`（自动改为 `m-direct`）；
- `kinds` 用逗号分隔，必须属于 `release,archive,raw,git,web,gist,codeload,api,other`；
- 文本格式不能设置优先级/权重/敏感权限，需要这些字段时请用 JSON 格式或写配置。

### 3.2 JSON 格式

与内置目录同构，支持 `{"mirrors":[...]}` 或直接数组。每个元素遵循 `Mirror` 结构。

### 3.3 导入行为

- 已存在 ID（内置或此前导入）→ 记录到 `skipped`，不覆盖；配置中的 `mirrors` 覆盖始终优先；
- 校验失败的条目进入 `invalid`，包含行号/索引、截断后的原文与原因；
- 单次导入受注册表上限（200 个镜像）约束；
- CLI `mirrors import --save FILE` 仅把**导入的条目**规范化后合并进配置文件的 `mirrors` 数组（同 ID 替换、新 ID 追加），不会把内置目录整体复制进去；默认写回全局 `--config` 指定的文件。

## 4. 内置目录（v2，2026-12-23）

内置目录位于 `core/catalog/mirrors.json`，通过 `go:embed` 编译进二进制/库。当前 14 个条目：

| ID | 主页 | 状态 | 说明 |
| --- | --- | --- | --- |
| `gh-proxy-org` | gh-proxy.org | 启用，优先级 100 | 2026-12-23 实测延迟与速度探测通过，当次最佳 |
| `gh-proxy` | gh-proxy.com | 启用，优先级 95 | 实测通过；对文本资源强制 gzip，已由探测/下载透明解码 |
| `ghproxy-net` | ghproxy.net | 启用，优先级 80 | 常见镜像；开发环境读超时，保留待测 |
| `ghfast` | ghfast.top | 启用，优先级 70 | 常见镜像；开发环境 DNS 解析失败，保留待测 |
| `moeyy` | github.moeyy.xyz | 启用，优先级 60 | 公共 DNS 可解析，开发环境本地 DNS 失败，保留待测 |
| `raw-gitmirror` | raw.gitmirror.com | 启用，优先级 50 | 原生 raw 模板（仅 `raw`）；开发环境 DNS 失败 |
| `hub-gitmirror` | hub.gitmirror.com | 启用，优先级 45 | 前缀镜像；开发环境 DNS 失败 |
| `ghproxy-vip` | ghproxy.vip | **禁用** | 探测超时 |
| `ghproxy-homeboyc` | ghproxy.homeboyc.cn | **禁用** | HTTP 403 |
| `ghproxy-cc` | ghproxy.cc | **禁用** | DNS 解析失败 |
| `ghproxy-link` | ghproxy.link | **禁用** | 返回 HTML 着陆页 |
| `ddlc` | gh.ddlc.top | **禁用** | HTTP 429 限流 |
| `llkk` | gh.llkk.cc | **禁用** | 探测超时 |
| `ghproxy-cfd` | ghproxy.cfd | **禁用** | 返回 HTML 着陆页 |

说明：

- 该表只代表 2026-12-23 在开发环境网络下的观测；镜像站点随时可能恢复或失效。禁用条目仍保留在目录中，可通过配置覆盖启用：

  ```json
  {"mirrors":[{"id":"ghfast","name":"ghfast.top","priority":70,
              "routes":[{"kinds":["release","archive","raw","git","web","gist","codeload"],"template":"https://ghfast.top/{url}"}]}]}
  ```

- 即使条目处于启用状态，未通过运行时探测的镜像也不会被评分策略优先选择；熔断器会避免反复请求已知失效的镜像。
- 修改 `mirrors.json` 后需要重新编译二进制/动态库才能更新内置目录（`CatalogInfo()` 返回目录版本与日期）。也可以不重编，直接用 `--config` / `mirrors import --save` 管理自定义镜像。

## 5. 自建镜像与调优建议

- **自建代理**（如 nginx/Cloudflare Worker 反代 GitHub）时，请确保支持 `Range` 请求与 `Accept-Encoding: identity`，不要改写/压缩 ZIP/二进制响应，并保留 `Content-Range`/`ETag`；这样速度探测、下载续传与断点重试都能正常工作。
- 自建镜像若仅供内部使用，可设置 `allowSensitive: true` 并配置 `weight` 提升优先级；公网镜像请保持 `false`。
- 使用 `priority` 策略可以完全按人工顺序选路（不探测）；`sticky` 可让同一仓库/文件固定使用同一镜像，提升缓存命中并降低抖动。
- 探测 URL 建议使用不可变资源。若修改 `probe.latencyUrl` / `probe.speedUrl`，默认的内容校验不再生效，只保留非空/非 HTML 通用校验，请自行确保探测地址稳定。
- 关注 `status` 的 `lastError` 与 `circuitOpenUntil`；报告中的 `skipped`（无路由）与 `fallback`（速度回退）可帮助发现路由类型配置不完整的镜像。
