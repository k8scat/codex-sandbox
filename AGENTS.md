# AGENTS.md

## 项目

codex-sandbox：面向云端 Agent 运行时的开源单容器沙箱镜像（`linux/amd64`）。

- 内置 `codex-app-server 0.179.0`（WebSocket `:7788`）对外提供 Agent 服务，支持 `signed-bearer-token`（HS256 JWT）鉴权。
- 内置有界面 Chromium（内部 `Xvnc :99` + `openbox` + `:9222` CDP，无外部 VNC/桌面暴露）与 `@playwright/mcp`（`127.0.0.1:8931/mcp`），默认在 `/etc/codex/config.toml` 中挂载为 `[mcp_servers.browser]`。
- 内置 Python 3 + `uv` 常用文档/数据科学库、Node.js 22 LTS + `agent-browser` CLI、常用 CLI 工具链以及兼容 E2B / 腾讯云 AGS 的 `envd`（`:49983`）。

## 目录

- `Dockerfile`：多阶段构建运行时镜像（`envd` + `codex-app-server 0.179.0` + `debian:trixie-slim` 工具链与有头 Chromium）。
- `rootfs/`：原样拷进镜像根目录。`etc/codex/` 放系统层默认配置模板，`etc/codex-sandbox/` 放 `supervisord` 配置，`usr/local/bin/` 放入口脚本、进程启动器、`agent-browser` 包装器与健康检查。
- `test/smoke.mjs`：端到端容器冒烟测试（WebSocket JSON-RPC、JWT 鉴权、`envd`、工具链、默认挂载的 Browser MCP、进程自愈与持久化），由 `make smoke` 驱动。

## 约定

- 本仓库为完全通用的开源项目，严禁写入任何外部私有业务名称、私有域名或专有业务逻辑；外部平台接入差异一律通过通用环境变量（如 `CODEX_WS_SECRET_ENV`、`CODEX_WS_ISSUER`、`CODEX_WS_AUDIENCE`、`SANDBOX_HOME_ALIASES`）配置。
- Agent、浏览器与 Browser MCP 进程默认以非 root 用户（`uid=1000`）运行；共享密钥在入口脚本中落入 `0600` 文件并从环境变量移除，禁止暴露给 Agent Shell 子进程。
- 构建与发布流水线（`Dockerfile` / GitHub Actions）不自动捆绑回归测试套件；改动后在构建外单独运行 `make smoke` 验证。
- 文档、注释、提交说明用中文。
