# NetFetch

轻量级浏览器 Git 仓库下载工具，并保留 Docker 镜像下载模块。用户不需要安装浏览器扩展，也不需要运行本地服务，即可下载包含完整历史的 `.bundle` 文件或 Docker 镜像 TAR。

Cloudflare Worker 只代理 Git Smart HTTP 协议并流式透传 Pack，不解析、不缓存、不持久化：

```text
浏览器
  ├── GET info/refs ─────────────────────── Cloudflare Worker ── GitHub
  ├── POST git-upload-pack ──────────────── Cloudflare Worker ── GitHub
  └── 流式写入 OPFS + Pack SHA-1 校验 ───── 浏览器原生下载 .bundle
```

Worker 只允许已登录用户访问固定 GitHub 仓库的 `info/refs` 与 `git-upload-pack`，不存在任意 URL 代理接口。

## 功能

### Git 完整仓库

- 支持 `https://github.com/owner/repo.git`。
- 默认使用 Git Smart HTTP，仅需 2 个 Git 协议请求：`info/refs` 与 `git-upload-pack`。
- 分支留空时通过远程 `HEAD` 自动识别默认分支；填写时只请求该分支。
- 自动包含全部 Tag，不请求其他分支；全部 Tag 可能引入其他分支上的历史对象。
- 浏览器流式解析 side-band，直接写入 OPFS，并增量校验 Pack Header、版本、对象数量与 Pack Trailer SHA-1。
- 默认直接生成标准 Git Bundle v2：Bundle Header + 原始 Pack，不执行 `indexPack()`、逐对象 SHA-1、checkout 或 ZIP 压缩。
- 下载后可直接执行 `git clone repo.bundle` 或 `git clone -b 分支 repo.bundle`。
- 页面提供通用 Python 脚本 `netfetch-clone-bundle.py`，离线执行 `git clone` 与 `git fsck --full`。
- Smart HTTP 遇到 403/429 等错误时，自动回退到 GitHub REST + Raw 兼容重建，并下载包含 `.git` 的 ZIP。
- REST 回退路径使用共享 isomorphic-git cache，避免重复加载和校验 Pack。

### Docker 镜像

- 支持公开 Docker Hub、GHCR、Quay、GCR、registry.k8s.io，可通过环境变量扩展 Registry 白名单。
- 后端解析 Token、Manifest、配置与 Layer 的临时 CDN 地址。
- Layer 请求使用 `redirect: manual`，后端绝不读取或转发 Layer 正文。
- 解析完成后，一次点击由浏览器把计划 JSON、`assemble-docker.py` 和全部 Layer 直接下载到 `Downloads`；多文件下载提示需要允许。
- `assemble-docker.py` 完全不联网，自动扫描 `Downloads` 并按 SHA-256 匹配 Layer，不依赖浏览器最终保存的文件名。
- 脚本流式校验 Layer、解压 gzip Layer、生成 `docker load` 兼容 TAR，并把计划与 Layer 整理到 `Downloads\netfetch-docker-<taskId>`。
- 支持多架构索引选择：`linux/amd64`、`linux/arm64`、`linux/arm/v7`、`linux/386`。

## 已验证结果

验证环境：真实 Chromium 普通网页，日期 2026-12-23。

### Git

| 场景 | 结果 |
| --- | --- |
| `githubtraining/hellogitworld`，原始 Smart HTTP Pack 直接生成 Bundle | 2 次协议请求；1 分支 + 2 Tag；`git bundle verify`、`git clone --branch master`、`git fsck --full` 全部通过 |
| `isomorphic-git/isomorphic-git`，原始 Smart HTTP Pack 直接生成 Bundle | 2 次协议请求；24.3 MB Pack、534 个 Tag；`git bundle verify`、`git clone --branch main`、`git fsck --full` 全部通过 |
| `octocat/Hello-World`，无 SWH，REST + Raw 重建 | 14 次 GitHub API、5 次后端元数据、10.9 秒；3 分支 / 5 commits；ZIP 解压后 `git status` 干净，`git fsck --full` 退出 0 |
| `octocat/Hello-World`，SWH 归档修复 | 28.7 MB SWH 归档由浏览器读取，跳过 4,681 个 PR 项；仅补 5 个对象；9 次 GitHub API、2 次后端元数据；最终 ZIP 3,995 字节，`git fsck --full` 退出 0 |
| `githubtraining/hellogitworld`，SWH + codeload | 55 commits、10 分支、2 Tag；12/12 refs 与 GitHub 一致；`git fsck --full` 退出 0 |
| codeload ZIP 本地导入 | 在浏览器中流式解包、计算 Git Blob SHA，并写入 OPFS 对象库 |

### Docker

| 场景 | 结果 |
| --- | --- |
| `hello-world:latest` / `linux/amd64` | Layer 2,415 字节由浏览器原生下载；后端约 18 KB 元数据；本地生成 18.5 KB TAR；`docker load` 成功并运行 |
| `alpine:3.20` / `linux/arm64` | Layer 3.90 MB 由浏览器原生下载；生成 9.12 MB TAR；`docker load` 成功，镜像检查为 `arm64 / linux` |
| `pytorch/pytorch:latest` / `linux/amd64` | 后端仅解析出 5 个临时 URL，总压缩层 3.41 GB；未读取或转发 Layer 正文 |
| 离线整理脚本模拟 Downloads | 将 Layer 改成无扩展名的随机文件名后仍可按 SHA-256 找到；生成有效 Docker TAR，并移动到统一结果目录 |

MVP 说明：项目已实现并验证 OPFS / Web Worker 流式管线。另一次 1.19 GB `huggingface/transformers-pytorch-cpu:latest` 浏览器测试完成了计划解析并下载了前两层，但在 878 MB Layer 上被 Chrome 下载安全确认暂停；没有绕过浏览器安全提示，因此未把完整 GB 组装列为通过项。

### 本地还原命令

Git Bundle：

```powershell
python netfetch-clone-bundle.py .\repo-main.bundle
python netfetch-clone-bundle.py .\repo-main.bundle .\repo main
```

Docker 镜像：

```powershell
cd $HOME\Downloads
python assemble-docker.py
docker load -i .\netfetch-docker-<taskId>\<image>.tar
```

`assemble-docker.py` 只读取本地文件，不包含网络请求。它会自动选择 `Downloads` 中最新的 `netfetch-docker-*.json`，也支持用 `--plan`、`--downloads-dir` 和 `--keep-downloads` 手动控制。

## 本地运行

```bash
npm ci
npm test
npm run build
npm run gateway
```

打开 `http://localhost:47821`。设置 `APP_LOGIN_PASSWORD` 后会先显示登录页，受保护的 Git / Docker 元数据接口使用 HttpOnly、SameSite=Strict 签名会话 Cookie。

开发环境如果后端需要经过本机代理：

```powershell
$env:HTTPS_PROXY="http://127.0.0.1:10808"
$env:HTTP_PROXY="http://127.0.0.1:10808"
$env:NODE_USE_ENV_PROXY="1"
npm run gateway
```

静态前端也可以独立部署；在页面顶部填写可访问的 HTTPS 后端地址。

## Cloudflare Workers

推荐使用 Workers + Static Assets 部署。网页静态资源、Worker API、Durable Object 会话状态和 HTTPS 都在同一个 Worker 中，不需要大陆服务器、代理或 ICP 备案。

首次部署前创建两个 Worker Secret（不要把密码写进 `wrangler.toml`）：

```powershell
npx wrangler login
npx wrangler secret put APP_LOGIN_PASSWORD
npx wrangler secret put SESSION_SECRET
```

`SESSION_SECRET` 使用至少 32 字节的随机字符串。然后构建并部署：

```powershell
npm run worker:deploy
```

部署结果默认位于 `https://netfetch.<你的子域>.workers.dev`。如果该域名在中国大陆访问不稳定，可以在 Cloudflare 账号中为 Worker 绑定托管在同一账号下的自定义子域名。

Worker 配置位于 `wrangler.toml`，代码位于 `worker/`：

- `/api/*` 交给 Worker；静态页面由免费的 Static Assets 直接提供。
- `AuthState` Durable Object 保存签名会话和登录失败计数，退出登录后旧 Cookie 立即失效。
- 密码、会话签名、Git/Docker 请求与响应限制沿用 Node 网关规则。
- Smart HTTP 模式只允许已登录用户访问固定 GitHub 仓库的 `info/refs` 与 `git-upload-pack`，Pack 以只读流式方式透传，不落盘、不缓存、不提供任意 URL 代理。
- REST 备用路径与 Docker 模式仍不转发 Git Pack、SWH 归档或 Docker Layer。
- Workers 免费计划包含每天 100,000 次 Worker 调用、每次 10 ms CPU 和 128 MB 内存；静态资源请求免费且不限量。

本地模拟 Workers 运行时：

```powershell
npx wrangler dev --var APP_LOGIN_PASSWORD:你的密码 --var SESSION_SECRET:至少32字节随机值 --var COOKIE_SECURE:0
```

## Docker Compose

```bash
docker compose up --build -d
```

先在当前目录创建 `.env`（不要提交到版本库）：

```dotenv
APP_LOGIN_PASSWORD=请替换为强密码
SESSION_SECRET=请替换为至少32字节的随机字符串
COOKIE_SECURE=0
```

然后运行：

```bash
docker compose up --build -d
```

打开 `http://localhost:47821`。

`docker compose config` 已通过。验证环境中的 `docker compose build` 在拉取基础镜像 `node:24-alpine` 时遇到 Docker Desktop 到 `auth.docker.io` 的网络超时（IPv6 连接失败），属于本机 Docker 网络问题；同一环境的 `docker load` 与镜像运行验收已通过。

正式部署建议在前面配置 HTTPS 反向代理。File System Access API、OPFS、Web Worker 和较新的压缩流 API 需要安全上下文；`http://localhost` 可直接用于本地测试。

## 后端配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址，Docker 中为 `0.0.0.0` |
| `PORT` | `47821` | 服务端口 |
| `ALLOWED_ORIGINS` | `*` | 跨域部署时限制允许的前端 Origin |
| `ALLOWED_REGISTRY_HOSTS` | 五个公开 Registry | Docker Registry 白名单 |
| `ALLOWED_AUTH_HOSTS` | `auth.docker.io` | 独立认证服务白名单；Registry 自身域名自动允许 |
| `API_REQUESTS_PER_MINUTE` | `60` | 每 IP 每分钟 API 请求上限 |
| `MAX_METADATA_BYTES_PER_HOUR` | `20971520` | 每 IP 每小时累计元数据响应上限 |
| `MAX_METADATA_RESPONSE_BYTES` | `4194304` | 单次元数据响应大小上限 |
| `MAX_CONFIG_BYTES` | `2097152` | Docker 镜像配置上限 |
| `MAX_RESOLVE_TOTAL_BYTES` | `8388608` | 单次 Docker 解析累计元数据上限 |
| `APP_LOGIN_PASSWORD` | 未设置 | 登录密码；设置后 Git / Docker API 和前端入口均要求登录 |
| `SESSION_SECRET` | 每次启动随机 | 会话 Cookie HMAC 密钥；部署时必须设置固定随机值 |
| `SESSION_TTL_SECONDS` | `43200` | 登录会话有效秒数 |
| `COOKIE_SECURE` | `0` | 使用 HTTPS 时设为 `1`；纯 HTTP 部署保持 `0` |
| `TRUST_PROXY` | `0` | 位于可信反向代理后时设为 `1`，按 `X-Forwarded-For` 限流 |
| `LOGIN_MAX_ATTEMPTS` | `10` | 每个 IP 在 15 分钟内的登录尝试上限 |

后端会对目标与重定向执行 HTTPS、凭据、私网地址和 DNS 解析检查。

## 测试

```bash
npm test
npm run build
```

自动化覆盖 URL/镜像解析、TAR 头、后端健康检查、旧通用代理移除、参数校验及 Registry 白名单。

## 当前限制

- GitHub MVP 仅承诺公开仓库；私有仓库尚未解决原始 commit 时区与 `.json` 元数据的稳定获取。
- SWH 归档可能损坏、落后或尚未生成；增量修复需要 GitHub API 配额。可填写 GitHub Token 提高配额，Token 只保存在页面内存并直接发往 GitHub。
- codeload ZIP 和 SWH 归档需要用户通过浏览器下载，再在文件选择框中授权页面读取。
- GitHub LFS 大文件内容、submodule 工作树不在仓库 ZIP 内；保留对应 Git 指针与元数据。
- OPFS 适配器暂不支持 checkout 符号链接；镜像 Registry 不返回独立 CDN 重定向时不会回退到后端转发。
- Docker zstd Layer 暂不支持，仅支持 gzip 与未压缩 Layer。
- 极大仓库仍受 GitHub API 50/60 或 Token 配额、浏览器 OPFS 配额和内存/磁盘限制影响。
