# Ensure login shells (e.g. Codex built-in `/bin/bash -lc ...`) resolve the
# pre-installed Python virtualenv (/opt/venv), Codex helpers, and Node.js tools
# ahead of /usr/bin, which /etc/profile resets by default on Debian.
export VIRTUAL_ENV="/opt/venv"
export NODE_PATH="/opt/nodejs/lib/node_modules"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
export PUPPETEER_SKIP_DOWNLOAD="true"
export PUPPETEER_SKIP_CHROMIUM_DOWNLOAD="true"
export PUPPETEER_EXECUTABLE_PATH="/usr/bin/chromium"
export BROWSER_EXECUTABLE_PATH="/usr/bin/chromium"
export AGENT_BROWSER_EXECUTABLE_PATH="/usr/bin/chromium"
export PATH="/opt/venv/bin:/opt/codex/codex-path:/opt/codex/bin:/opt/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
