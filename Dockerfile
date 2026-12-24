# check=skip=SecretsUsedInArgOrEnv
# codex-sandbox：单容器 Codex app-server (0.179.0) + 有头 Chromium + noVNC/VNC 远程控制网关 (与 aibrowser 一致) + 默认挂载 Playwright Browser MCP + 工具链 + envd。
# 对外暴露 7788 (codex-app-server WebSocket)、8080 (noVNC / websockify / CDP / 浏览器控制面 nginx 鉴权网关) 与 49983 (envd)；
# 9222 (Chromium CDP)、8931 (Playwright MCP)、18080 (browser-api)、6080 (websockify)、5900 (Xvnc) 仅监听容器内 127.0.0.1。

ARG BASE_DEBIAN_IMAGE=debian:trixie-slim
ARG ENVD_IMAGE=ccr.ccs.tencentyun.com/ags-image/envd:v0.5.14@sha256:339efc1a2186ae32b9cbe388c0069c33f9c844361d7dcbc830f4e9863d6e8e51

FROM ${ENVD_IMAGE} AS envd

FROM ${BASE_DEBIAN_IMAGE} AS downloader
ARG DEBIAN_FRONTEND=noninteractive
ARG APT_MIRROR=
RUN set -eux; \
    if [ -n "${APT_MIRROR}" ]; then \
      boot_mirror="$(printf '%s' "${APT_MIRROR}" | sed 's#^https://#http://#')"; \
      sed -i "s#http://deb.debian.org#${boot_mirror}#g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    rm -rf /var/lib/apt/lists/*

ARG CODEX_VERSION=0.179.0
ARG CODEX_PACKAGE_URL=https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/codex-app-server-package-x86_64-unknown-linux-musl.tar.gz
ARG CODEX_PACKAGE_SHA256=eb6161821238c5ca8f70887c413956303a52f711fb2fb2751b4d6af684a25c88
RUN set -eux; \
    curl -fsSL --retry 3 -o /tmp/codex.tar.gz "${CODEX_PACKAGE_URL}"; \
    echo "${CODEX_PACKAGE_SHA256}  /tmp/codex.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/codex; \
    tar -xzf /tmp/codex.tar.gz -C /opt/codex; \
    rm -f /tmp/codex.tar.gz; \
    test -x /opt/codex/bin/codex-app-server; \
    grep -q "\"version\": \"${CODEX_VERSION}\"" /opt/codex/codex-package.json

ARG NODE_VERSION=22.24.0
ARG NODE_URL=https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz
ARG NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
RUN set -eux; \
    curl -fsSL --retry 3 -o /tmp/node.tar.xz "${NODE_URL}"; \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/nodejs; \
    tar -xJf /tmp/node.tar.xz -C /opt/nodejs --strip-components=1; \
    rm -f /tmp/node.tar.xz; \
    /opt/nodejs/bin/node --version

ARG UV_VERSION=0.14.0
ARG UV_URL=https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-musl.tar.gz
ARG UV_SHA256=faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08
RUN set -eux; \
    curl -fsSL --retry 3 -o /tmp/uv.tar.gz "${UV_URL}"; \
    echo "${UV_SHA256}  /tmp/uv.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/uv; \
    tar -xzf /tmp/uv.tar.gz -C /opt/uv --strip-components=1; \
    rm -f /tmp/uv.tar.gz; \
    /opt/uv/uv --version

FROM ${BASE_DEBIAN_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive
ARG APT_MIRROR=
ARG PIP_INDEX_URL=
ARG NPM_REGISTRY=
ARG CODEX_VERSION=0.179.0
ARG PLAYWRIGHT_MCP_VERSION=0.0.88
ARG PLAYWRIGHT_CORE_VERSION=1.66.1
ARG AGENT_BROWSER_VERSION=0.45.1

RUN set -eux; \
    if [ -n "${APT_MIRROR}" ]; then \
      boot_mirror="$(printf '%s' "${APT_MIRROR}" | sed 's#^https://#http://#')"; \
      sed -i "s#http://deb.debian.org#${boot_mirror}#g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl wget tini tzdata locales util-linux \
      procps psmisc coreutils findutils grep sed gawk \
      git jq ripgrep fd-find tree less file \
      unzip zip tar gzip xz-utils bzip2 rsync openssh-client \
      iproute2 iputils-ping netcat-openbsd lsof sqlite3 \
      build-essential pkg-config \
      python3 python3-venv python3-pip python3-dev \
      chromium ffmpeg imagemagick poppler-utils \
      tigervnc-standalone-server openbox xdotool xclip x11-utils \
      novnc python3-websockify nginx \
      supervisor \
      fontconfig fonts-noto-cjk fonts-noto-color-emoji fonts-liberation fonts-dejavu-core; \
    if [ -n "${APT_MIRROR}" ]; then \
      sed -i "s#${boot_mirror}#${APT_MIRROR}#g" /etc/apt/sources.list.d/debian.sources; \
    fi; \
    rm -rf /var/lib/apt/lists/*; \
    sed -i 's/^# *\(en_US.UTF-8 UTF-8\)/\1/' /etc/locale.gen; \
    sed -i 's/^# *\(zh_CN.UTF-8 UTF-8\)/\1/' /etc/locale.gen; \
    locale-gen; \
    fc-cache -f; \
    if [ -x /usr/bin/fdfind ] && [ ! -e /usr/local/bin/fd ]; then \
      ln -s /usr/bin/fdfind /usr/local/bin/fd; \
    fi; \
    ln -sf /usr/bin/chromium /usr/local/bin/browser; \
    groupadd -g 1000 sandbox; \
    useradd -m -u 1000 -g 1000 -s /bin/bash sandbox; \
    mkdir -p /workspace /etc/codex /etc/chromium/policies/managed /tmp/.X11-unix; \
    chmod 1777 /tmp/.X11-unix; \
    rm -f /etc/nginx/sites-enabled/default; \
    chown -R sandbox:sandbox /workspace /home/sandbox /etc/chromium/policies/managed

COPY --from=envd --chmod=0755 /usr/bin/envd /usr/bin/envd
COPY --from=downloader /opt/codex /opt/codex
COPY --from=downloader /opt/nodejs /opt/nodejs
COPY --from=downloader --chmod=0755 /opt/uv/uv /usr/local/bin/uv
COPY --from=downloader --chmod=0755 /opt/uv/uvx /usr/local/bin/uvx

ENV PATH="/opt/venv/bin:/opt/codex/codex-path:/opt/codex/bin:/opt/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    VIRTUAL_ENV="/opt/venv" \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1" \
    PUPPETEER_SKIP_DOWNLOAD="true" \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD="true" \
    PUPPETEER_EXECUTABLE_PATH="/usr/bin/chromium" \
    BROWSER_EXECUTABLE_PATH="/usr/bin/chromium" \
    AGENT_BROWSER_EXECUTABLE_PATH="/usr/bin/chromium"

# 安装 Node 全局工具：@playwright/mcp、playwright-core、agent-browser（包装为默认连本地 CDP）
RUN set -eux; \
    for bin in /opt/nodejs/bin/*; do \
      name="$(basename "${bin}")"; \
      if [ ! -e "/usr/local/bin/${name}" ]; then \
        ln -s "${bin}" "/usr/local/bin/${name}"; \
      fi; \
    done; \
    npm_args=""; \
    if [ -n "${NPM_REGISTRY}" ]; then \
      npm_args="--registry=${NPM_REGISTRY}"; \
    fi; \
    npm install -g ${npm_args} \
      "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
      "playwright-core@${PLAYWRIGHT_CORE_VERSION}" \
      "agent-browser@${AGENT_BROWSER_VERSION}"; \
    mv /opt/nodejs/bin/agent-browser /opt/nodejs/bin/agent-browser-real; \
    rm -f /usr/local/bin/agent-browser; \
    ln -sf /opt/nodejs/bin/playwright-mcp /usr/local/bin/playwright-mcp; \
    ln -sf /opt/nodejs/bin/agent-browser-real /usr/local/bin/agent-browser-real; \
    npm cache clean --force

# 安装 Python 虚拟环境与常用数据科学/文档处理/浏览器自动化库
RUN set -eux; \
    uv venv --python /usr/bin/python3 --seed /opt/venv; \
    uv_args=""; \
    if [ -n "${PIP_INDEX_URL}" ]; then \
      uv_args="--index-url ${PIP_INDEX_URL}"; \
    fi; \
    uv pip install --no-cache --python /opt/venv/bin/python ${uv_args} \
      numpy \
      pandas \
      openpyxl \
      xlsxwriter \
      xlrd \
      python-pptx \
      python-docx \
      pypdf \
      pdfplumber \
      pypdfium2 \
      pillow \
      matplotlib \
      requests \
      httpx \
      beautifulsoup4 \
      lxml \
      pyyaml \
      playwright \
      markitdown; \
    chown -R sandbox:sandbox /opt/venv; \
    chmod -R a+rX /opt/venv; \
    for bin in /opt/venv/bin/python /opt/venv/bin/python3 /opt/venv/bin/pip /opt/venv/bin/pip3 /opt/venv/bin/playwright /opt/venv/bin/markitdown; do \
      if [ -x "${bin}" ]; then \
        ln -sf "${bin}" "/usr/local/bin/$(basename "${bin}")"; \
      fi; \
    done

COPY rootfs/ /
RUN chmod 0755 /usr/local/bin/codex-sandbox-* /usr/local/bin/agent-browser \
    && chmod 0644 /etc/profile.d/codex-sandbox-path.sh

ENV DISPLAY=:99 \
    TZ=Asia/Shanghai \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    NODE_PATH=/opt/nodejs/lib/node_modules \
    WORKSPACE_DIR=/workspace \
    CODEX_PORT=7788 \
    CODEX_WS_ISSUER=codex-sandbox \
    CODEX_WS_AUDIENCE=codex-sandbox \
    CODEX_AUTH_DISABLED=false \
    CODEX_LOG=warn \
    ENVD_ENABLED=true \
    ENVD_PORT=49983 \
    BROWSER_ENABLED=true \
    BROWSER_VNC_ENABLED=true \
    BROWSER_GATEWAY_PORT=8080 \
    BROWSER_VNC_WS_PORT=6080 \
    BROWSER_API_PORT=18080 \
    BROWSER_MAX_UPLOAD_SIZE=100m \
    BROWSER_RECORD_MAX_DURATION=600 \
    BROWSER_MCP_ENABLED=true \
    BROWSER_MCP_PORT=8931 \
    BROWSER_MCP_CAPS=vision,pdf \
    BROWSER_MCP_TOOL_TIMEOUT_SEC=120 \
    BROWSER_CDP_PORT=9222 \
    AGENT_BROWSER_CDP=9222 \
    BROWSER_USER_DATA_DIR=/workspace/.browser/profile \
    BROWSER_DOWNLOAD_DIR=/workspace/downloads \
    SCREEN_WIDTH=1440 \
    SCREEN_HEIGHT=900 \
    BROWSER_LANG=zh-CN \
    BROWSER_NO_SANDBOX=true \
    BROWSER_START_URL=about:blank

LABEL org.opencontainers.image.source="https://github.com/k8scat/codex-sandbox" \
      org.opencontainers.image.description="Open-source Codex app-server sandbox runtime with headful Chromium, default Playwright Browser MCP, Python/Node toolchains, and envd" \
      org.opencontainers.image.licenses="MIT" \
      io.github.k8scat.codex-version="${CODEX_VERSION}"

WORKDIR /workspace
VOLUME ["/workspace"]
EXPOSE 7788 8080 49983
HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=3 CMD ["/usr/local/bin/codex-sandbox-healthcheck"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/codex-sandbox-entrypoint"]
