# codex-sandbox

面向云端 Agent 运行时的开源单容器沙箱镜像（`linux/amd64`）：内置 **`codex-app-server 0.179.0`**、**有头 Chromium + 默认挂载的 Playwright Browser MCP**、**与 `aibrowser` 完全一致的 `:8080` VNC/noVNC 远程浏览器控制网关**、**Python / Node.js / CLI 工具链** 以及兼容 E2B / 腾讯云 AGS 的 **`envd`**。

设计目标：去掉 JupyterLab、code-server 等重型 IDE 组件；容器对外暴露 `codex-app-server`（`:7788` WebSocket）、受令牌鉴权保护的浏览器 VNC/CDP/状态控制面（`:8080`，可通过 `BROWSER_VNC_ENABLED=false` 关闭）和 `envd`（`:49983` 沙箱管理探针）。有头 Chromium 在容器内部运行于 `Xvnc (:99) + openbox`，同时供 Codex 内置 Browser MCP 自动化操作与远程 noVNC 人工接管共用同一个会话与持久化 Profile。

预构建镜像（按 Git tag 发布）：

- `ghcr.io/k8scat/codex-sandbox`

---

## 架构

```text
外部控制面 / Agent Host
 ├─ ws://:7788 (Bearer HS256 JWT) ──► codex-app-server 0.179.0 (uid 1000)
 │                                      ├─ 默认挂载 [mcp_servers.browser]
 │                                      │    └─► @playwright/mcp (127.0.0.1:8931/mcp)
 │                                      │          └─► Chromium CDP (127.0.0.1:9222)
 │                                      │                └─► Xvnc (:99) + openbox
 │                                      └─ commandExecution / fs/* / Plugins & Skills
 │                                           ├─ Python 3 + uv (/opt/venv) + 数据/文档库
 │                                           ├─ Node.js 22 LTS + playwright-core + agent-browser (--cdp 9222)
 │                                           └─ git / rg / fd / jq / ffmpeg / poppler / imagemagick / sqlite3
 ├─ http://:8080 (Bearer/Cookie/?token) ► nginx 浏览器控制网关（与 aibrowser 兼容）
 │                                           ├─ /vnc/ & /vnc/websockify ──► noVNC + websockify (:6080 -> Xvnc :5900)
 │                                           ├─ /json* & /devtools/*    ──► Chromium CDP (:9222)
 │                                           └─ /v1/{file,display,browser}/* ► browser-api (:18080)
 └─ http://:49983 (X-Access-Token) ──► envd v0.5.14 (/health · /init · /files)
```

所有工作进程由 `tini` + `supervisord` 守护，崩溃后自动拉起；Chromium 收到停止信号时通过本地 CDP 发送 `Browser.close`，确保 SQLite CookieStore 与会话状态完整刷盘到 `/workspace/.browser/profile`。

---

## 核心特性

- **Codex App-Server `0.179.0`**：官方静态 musl 包（构建期强制校验 SHA-256），包含 `codex-app-server`、`codex-exec-server`、`codex-code-mode-host` 与 `rg`。
- **有头浏览器 + 默认挂载 Browser MCP**：
  - 内部 `Xvnc :99` + `openbox` 驱动真实有界面 Chromium（关闭 `AutomationControlled` 特征，自动匹配当前 Chromium 版本桌面 User-Agent，支持企业策略 URL 黑白名单），兼顾反爬风控兼容性与零桌面暴露。
  - `@playwright/mcp` 以 Streamable HTTP（`http://127.0.0.1:8931/mcp`，`--shared-browser-context`）常驻运行，并在 `/etc/codex/config.toml` 中默认注册为 `[mcp_servers.browser]`。
  - Codex 配置层采用按表深度合并（`merge_toml_values`）：即使宿主在 `thread/start` 下发额外的 `mcp_servers`（如业务平台工具或第三方连接器），内置的 `browser` MCP 依然自动保留；同时容器内的 `agent-browser` CLI 也通过包装脚本默认连接同一个 `:9222` CDP 实例，共享登录态与标签页。
- **密钥隔离**：WebSocket 共享密钥（`CODEX_WS_SECRET` 或通过 `CODEX_WS_SECRET_ENV` 指定的环境变量）在容器入口写入 `0600` 权限文件后立即从环境中清除，`codex-app-server` 在 `env -i` 干净环境中运行，Agent 执行任意 Shell 命令均无法读取共享密钥。
- **开箱即用工具链**：
  - **Python 3 + `uv`**：预装 `numpy`、`pandas`、`openpyxl`、`xlsxwriter`、`xlrd`、`python-pptx`、`python-docx`、`pypdf`、`pdfplumber`、`pypdfium2`、`pillow`、`matplotlib`、`requests`、`httpx`、`beautifulsoup4`、`lxml`、`pyyaml`、`playwright`、`markitdown`。
  - **Node.js 22 LTS**：预装 `npm`、`npx`、`@playwright/mcp`、`playwright-core`、`agent-browser`。
  - **系统 CLI 与字体**：`git`、`ripgrep (rg)`、`fd`、`jq`、`ffmpeg`、`poppler-utils`（`pdftotext` / `pdftoppm`）、`imagemagick`、`sqlite3`、`xdotool`、`xclip`、`build-essential` 及 Noto CJK 中文字体 / Emoji 字体。
- **E2B / 腾讯云 AGS 原生兼容**：内置 `envd`（`:49983`），在普通 Docker/K8s 下自动附加 `-isnotfc` 运行，在 Firecracker / AGS 微虚机环境下按原生模式运行。

---

## 快速开始

### 1. 生产模式（HS256 JWT 鉴权，默认）

```bash
export CODEX_WS_SECRET=$(openssl rand -hex 32)

docker run -d --name codex-sandbox \
  --shm-size=1g \
  -p 127.0.0.1:7788:7788 \
  -p 127.0.0.1:49983:49983 \
  -e CODEX_WS_SECRET="$CODEX_WS_SECRET" \
  -v codex-sandbox-workspace:/workspace \
  ghcr.io/k8scat/codex-sandbox:latest
```

连接检查：

```bash
# app-server 就绪探针（HTTP 200）
curl -i http://127.0.0.1:7788/readyz

# envd 健康探针（HTTP 204）
curl -i http://127.0.0.1:49983/health
```

客户端升级 `ws://127.0.0.1:7788` 时携带使用 `CODEX_WS_SECRET` 签发的 HS256 JWT（`Authorization: Bearer <jwt>`，默认校验 `iss="codex-sandbox"`、`aud="codex-sandbox"`）。

### 2. 本机调试模式（免 WebSocket 鉴权）

```bash
docker run -d --name codex-sandbox-dev \
  --shm-size=1g \
  -p 127.0.0.1:7788:7788 \
  -e CODEX_AUTH_DISABLED=true \
  -e OPENAI_API_KEY="$OPENAI_API_KEY" \
  ghcr.io/k8scat/codex-sandbox:latest
```

> `CODEX_AUTH_DISABLED=true` 仅限本机回环端口调试使用，请勿暴露在公网或不可信网络中。

---

## 环境变量参考

### Codex App-Server 与鉴权

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEX_PORT` | `7788` | `codex-app-server` WebSocket 监听端口（兼容 `APP_SERVER_PORT`） |
| `CODEX_WS_SECRET` | 必填（除非关闭鉴权） | HS256 JWT 共享密钥，入口脚本写入 `0600` 文件后立即清除环境变量 |
| `CODEX_WS_SECRET_ENV` | 空 | 可选：指定承载共享密钥的自定义环境变量名（例如外部平台固定注入的密钥变量名），读取后同样自动清除该变量 |
| `CODEX_WS_ISSUER` | `codex-sandbox` | `--ws-issuer` 校验的 JWT `iss` 声明 |
| `CODEX_WS_AUDIENCE` | `codex-sandbox` | `--ws-audience` 校验的 JWT `aud` 声明 |
| `CODEX_AUTH_DISABLED` | `false` | 设为 `true` 时以 `--ws-auth unauthenticated` 启动（仅限本机调试） |
| `CODEX_LOG` | `warn` | 传给 `codex-app-server` 的 `RUST_LOG` 日志级别 |
| `CODEX_MODEL` | 空 | 可选：写入 `/etc/codex/config.toml` 的默认模型名 |
| `CODEX_MODEL_PROVIDER` | 空 | 可选：默认 `model_provider` ID（如同时设置 `CODEX_MODEL_PROVIDER_BASE_URL` 则自动生成对应 `[model_providers.<id>]` 段） |
| `CODEX_MODEL_PROVIDER_BASE_URL` | 空 | 可选：自定义 Responses API 网关地址（`wire_api = "responses"`） |
| `CODEX_MODEL_PROVIDER_ENV_KEY` | 空 | 可选：自定义 Provider 读取 API Key 的环境变量名 |

### 有头浏览器与 Browser MCP

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BROWSER_ENABLED` | `true` | 是否启动 `Xvnc`、`openbox` 与有头 Chromium |
| `BROWSER_VNC_ENABLED` | `true` | 是否启动 `:8080` 浏览器远程控制网关（`noVNC` + `websockify` + `CDP` + `browser-api`） |
| `BROWSER_GATEWAY_PORT` | `8080` | 浏览器远程控制网关监听端口 |
| `BROWSER_GATEWAY_TOKEN` | 默认复用 `CODEX_WS_SECRET` | `:8080` 网关访问令牌（兼容 `AIBROWSER_TOKEN`，渲染进 `0600 root:root` nginx 配置后立即从环境变量擦除） |
| `BROWSER_MAX_UPLOAD_SIZE` | `100m` | `:8080/v1/file/upload` 允许的最大上传大小 |
| `BROWSER_RECORD_MAX_DURATION` | `600` | `:8080/v1/display/record` 单次 X11 录屏最大秒数 |
| `BROWSER_MCP_ENABLED` | `true` | 是否启动 `@playwright/mcp` 并在 `/etc/codex/config.toml` 中默认挂载 `[mcp_servers.browser]` |
| `BROWSER_MCP_PORT` | `8931` | `@playwright/mcp` 本地监听端口（仅绑定 `127.0.0.1`） |
| `BROWSER_MCP_CAPS` | `vision,pdf` | 传给 `@playwright/mcp --caps` 的附加能力列表 |
| `BROWSER_MCP_TOOL_TIMEOUT_SEC` | `120` | Codex 调用 `browser` MCP 工具的超时时间（秒） |
| `BROWSER_CDP_PORT` | `9222` | Chromium 本地 CDP 端口（仅绑定 `127.0.0.1`） |
| `BROWSER_USER_DATA_DIR` | `/workspace/.browser/profile` | Chromium 持久化 Profile 目录 |
| `BROWSER_CACHE_DIR` | `/tmp/codex-sandbox/chromium-cache` | Chromium 临时磁盘缓存目录（与持久化 Profile 分离，避免网络挂载卷高频缓存放大） |
| `BROWSER_PERSIST_STATE_FILE` | `$(dirname $BROWSER_USER_DATA_DIR)/storage-state.json` | 浏览器 Cookies + `localStorage` 自动周期热备份与启动合并恢复镜像路径 |
| `BROWSER_STATE_SYNC_INTERVAL_SEC` | `5` | 浏览器登录态周期热备份秒数（`<=0` 关闭；防止微虚机无信号强杀/休眠回收丢失未刷盘 SQLite WAL 的会话） |
| `BROWSER_DOWNLOAD_DIR` | `/workspace/downloads` | 浏览器下载与 Browser MCP 默认输出目录 |
| `SCREEN_WIDTH` / `SCREEN_HEIGHT` | `1440` / `900` | 虚拟屏幕与最大化浏览器窗口尺寸 |
| `BROWSER_LANG` | `zh-CN` | 浏览器界面语言与 `Accept-Language` |
| `BROWSER_START_URL` | `about:blank` | Chromium 启动初始页面 |
| `BROWSER_USER_AGENT` | 自动匹配桌面 Chrome UA | 显式覆盖浏览器 User-Agent |
| `BROWSER_PROXY` | 空 | 传给 Chromium `--proxy-server` |
| `BROWSER_URL_ALLOWLIST` | 空 | 逗号分隔的 Chromium 企业策略允许访问 URL 模式（设置后其余 URL 自动拦截） |
| `BROWSER_URL_BLOCKLIST` | 空 | 逗号分隔的 Chromium 企业策略禁止访问 URL 模式 |
| `BROWSER_NO_SANDBOX` | `true` | 容器无 user namespace 时保持 `--no-sandbox` |
| `BROWSER_EXTRA_ARGS` | 空 | 追加给 Chromium 的额外命令行参数 |

### 沙箱环境与 `envd`

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ENVD_ENABLED` | `true` | 是否启动 `:49983` 上的 `envd` 守护进程 |
| `ENVD_PORT` | `49983` | `envd` 监听端口 |
| `ENVD_EXTRA_ARGS` | 空 | 追加给 `envd` 的参数（未显式处于 Firecracker 时默认自动加 `-isnotfc`） |
| `WORKSPACE_DIR` | `/workspace` | 默认工作空间目录（建议挂载持久化卷） |
| `SANDBOX_HOME_ALIASES` | 空 | 逗号分隔的额外主目录软链路径（例如 `/home/gem`），不存在时自动链接到 `/home/sandbox`，方便平滑替换旧沙箱镜像 |
| `TZ` | `Asia/Shanghai` | 容器时区 |

---

## 对接腾讯云 AGS / E2B 自定义沙箱

在腾讯云 AGS（Agent Sandbox）创建自定义镜像沙箱工具时：

1. **端口与探针**：`envd` 监听 `49983`（AGS 就绪探针自动使用），业务端口开放 `7788`（`GET /readyz` 返回 `200`，WebSocket 接收 `Bearer` JWT）。
2. **持久化挂载**：将成员持久化存储挂载到 `/workspace`，会话目录（如 `/workspace/sessions/<id>`）与浏览器登录态（`/workspace/.browser/profile`）均自动随卷持久化。
3. **无侵入替换已有宿主契约**：若上层控制面固定注入特定密钥变量名、特定 JWT `iss`/`aud` 或特定主目录路径，只需在沙箱模板环境变量中配置：
   ```text
   CODEX_WS_SECRET_ENV=<宿主注入的密钥变量名>
   CODEX_WS_ISSUER=<宿主签发的 iss>
   CODEX_WS_AUDIENCE=<宿主签发的 aud>
   SANDBOX_HOME_ALIASES=/home/gem
   ```

---

## 本地构建与测试

```bash
# 构建镜像（可通过 APT_MIRROR / PIP_INDEX_URL / NPM_REGISTRY 传入国内镜像源加速）
make build

# 运行端到端容器冒烟测试（鉴权、envd、工具链、Browser MCP、崩溃自愈、Profile 持久化）
make smoke
```

推送 `vX.Y.Z` Git tag 后，GitHub Actions（`.github/workflows/image.yml`）自动构建并推送 `ghcr.io/k8scat/codex-sandbox` 镜像。

## 许可证

[MIT](./LICENSE)
