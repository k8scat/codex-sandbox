// codex-sandbox 端到端冒烟测试：
// 覆盖 envd 探针、app-server /readyz、HS256 JWT WebSocket 鉴权、密钥环境隔离、
// 主目录别名软链、Python/Node/CLI 工具链、默认挂载的 Playwright Browser MCP（真实浏览 + Cookie 写入 + agent-browser 共享会话）
// 以及容器优雅重建后的文件与浏览器 Profile 持久化。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import WebSocket from "ws";

const wsUrl = process.env.CODEX_URL || "ws://127.0.0.1:7788";
const httpUrl = process.env.CODEX_HTTP_URL || "http://127.0.0.1:7788";
const browserGatewayUrl = process.env.BROWSER_GATEWAY_URL || "http://127.0.0.1:8080";
const browserWsUrl = process.env.BROWSER_WS_URL || "ws://127.0.0.1:8080";
const envdUrl = process.env.ENVD_URL || "http://127.0.0.1:49983";
const secret = process.env.CODEX_WS_SECRET;
const issuer = process.env.CODEX_WS_ISSUER || "codex-sandbox";
const audience = process.env.CODEX_WS_AUDIENCE || "codex-sandbox";
const expectPersisted = process.env.EXPECT_PERSISTED === "1";

assert.ok(secret, "需要提供 CODEX_WS_SECRET");

function signJwt(signingSecret, claimsOverride = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: issuer,
    aud: audience,
    sub: "smoke-tester",
    iat: now,
    nbf: now - 30,
    exp: now + 300,
    ...claimsOverride,
  };
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const unsigned = `${b64(header)}.${b64(payload)}`;
  const sig = crypto.createHmac("sha256", signingSecret).update(unsigned).digest("base64url");
  return `${unsigned}.${sig}`;
}

function connectRpc(bearerToken) {
  return new Promise((resolve, reject) => {
    const headers = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};
    const ws = new WebSocket(wsUrl, { headers });
    const pending = new Map();
    let nextId = 1;
    let opened = false;

    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("WebSocket 连接超时"));
    }, 10000);

    ws.on("open", () => {
      opened = true;
      clearTimeout(timer);
      resolve({
        ws,
        call(method, params, timeoutMs = 45000) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`RPC ${method} 超时 (${timeoutMs}ms)`));
            }, timeoutMs);
            pending.set(id, { res, rej, t });
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
          });
        },
        notify(method, params) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
        },
        close() {
          for (const [, entry] of pending) {
            clearTimeout(entry.t);
            entry.rej(new Error("连接已关闭"));
          }
          pending.clear();
          ws.close();
        },
      });
    });

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.t);
        if (msg.error) {
          entry.rej(new Error(`RPC error (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.res(msg.result);
        }
      }
    });

    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`HTTP ${res.statusCode}`));
    });

    ws.on("error", (err) => {
      clearTimeout(timer);
      if (!opened) reject(err);
    });
  });
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(["PASS", name]);
  } catch (err) {
    results.push(["FAIL", name, err?.message || String(err)]);
  }
}

await check("envd :49983/health 返回 204", async () => {
  const res = await fetch(`${envdUrl}/health`);
  assert.equal(res.status, 204);
});

await check("codex-app-server :7788/readyz 返回 200", async () => {
  const res = await fetch(`${httpUrl}/readyz`);
  assert.equal(res.status, 200);
});

await check("8080 浏览器 VNC 控制网关（兼容 aibrowser）：鉴权拦截、noVNC 静态页、websockify RFB 握手、CDP 与 /v1/browser/state", async () => {
  const hRes = await fetch(`${browserGatewayUrl}/healthz`);
  assert.equal(hRes.status, 200);

  const unauthVnc = await fetch(`${browserGatewayUrl}/vnc/vnc.html`);
  assert.equal(unauthVnc.status, 401);
  const unauthCdp = await fetch(`${browserGatewayUrl}/json/version`);
  assert.equal(unauthCdp.status, 401);

  const authHeaders = { Authorization: `Bearer ${secret}` };
  const vncRes = await fetch(`${browserGatewayUrl}/vnc/vnc.html`, { headers: authHeaders });
  assert.equal(vncRes.status, 200);
  assert.match(await vncRes.text(), /noVNC/i);

  const cdpRes = await fetch(`${browserGatewayUrl}/json/version`, { headers: authHeaders });
  assert.equal(cdpRes.status, 200);
  const cdpJson = await cdpRes.json();
  assert.match(cdpJson.webSocketDebuggerUrl || "", /\/devtools\/browser\//);

  const stateRes = await fetch(`${browserGatewayUrl}/v1/browser/state`, { headers: authHeaders });
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  assert.equal(stateJson.success, true);

  // 验证 websockify (/vnc/websockify) 真实返回 TigerVNC / Xvnc 的 RFB 003.008 协议头
  const rfbBanner = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${browserWsUrl}/vnc/websockify`, { headers: authHeaders });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("websockify RFB 握手超时"));
    }, 8000);
    ws.on("message", (data) => {
      clearTimeout(timer);
      const text = Buffer.from(data).toString("ascii");
      ws.close();
      resolve(text);
    });
    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`HTTP ${res.statusCode}`));
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.match(rfbBanner, /^RFB 003\./, `unexpected RFB banner: ${rfbBanner}`);
});

await check("无 JWT 或错误签名连接 WebSocket 被拒绝", async () => {
  await assert.rejects(() => connectRpc(null), /HTTP 401|HTTP 403/);
  await assert.rejects(() => connectRpc(signJwt("wrong-secret-value-0000000000000000")), /HTTP 401|HTTP 403/);
  await assert.rejects(() => connectRpc(signJwt(secret, { aud: "wrong-aud" })), /HTTP 401|HTTP 403/);
});

let client;
await check("有效 HS256 JWT 握手 initialize 返回 Codex 0.179.0 且主目录为 /home/sandbox/.codex", async () => {
  client = await connectRpc(signJwt(secret));
  const init = await client.call("initialize", {
    clientInfo: { name: "codex-sandbox-smoke", title: "Smoke Test", version: "0.1.0" },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  client.notify("initialized", {});
  assert.match(init.userAgent || "", /0\.179\.0/, `unexpected userAgent: ${JSON.stringify(init)}`);
  assert.equal(init.codexHome, "/home/sandbox/.codex");
  assert.equal(init.platformOs, "linux");
});

if (client) {
  try {
    if (!expectPersisted) {
      await check("command/exec 运行用户为 uid 1000、密钥未泄露、/home/gem 软链与工具链齐全", async () => {
        const script = [
          "set -euo pipefail",
          'test "$(id -u)" = "1000"',
          'test "$(id -un)" = "sandbox"',
          'test -L /home/gem && test "$(readlink -f /home/gem)" = "/home/sandbox"',
          'test -z "${CODEX_WS_SECRET:-}"',
          'test -z "${CUSTOM_HOST_WS_SECRET:-}"',
          'test ! -r /tmp/codex-sandbox/nginx/nginx.conf',
          "python3 -c 'import numpy, pandas, openpyxl, xlsxwriter, xlrd, pptx, docx, pypdf, pdfplumber, pypdfium2, PIL, matplotlib, requests, httpx, bs4, lxml, yaml, playwright, markitdown; print(\"PY_OK\")'",
          "uv --version >/dev/null",
          "node -e 'require(\"playwright-core\"); console.log(\"NODE_OK\")'",
          "rg --version >/dev/null",
          "fd --version >/dev/null",
          "jq --version >/dev/null",
          "git --version >/dev/null",
          "ffmpeg -version >/dev/null",
          "pdftotext -v >/dev/null 2>&1",
          "sqlite3 --version >/dev/null",
          "curl -fsS http://127.0.0.1:9222/json/version >/dev/null",
        ].join(" && ");

        const out = await client.call("command/exec", {
          command: ["bash", "-c", script],
          cwd: "/workspace",
          timeoutMs: 30000,
          sandboxPolicy: { type: "dangerFullAccess" },
        });
        assert.equal(out.exitCode, 0, `stderr=${out.stderr} stdout=${out.stdout}`);
        assert.match(out.stdout, /PY_OK/);
        assert.match(out.stdout, /NODE_OK/);

        // 回归验证：Codex Agent 内置 shell 工具默认以登录态 `/bin/bash -lc` 执行命令，
        // Debian /etc/profile 会重置 PATH；必须确保 login shell 与 /bin/sh 下 python3/pip 仍指向 /opt/venv 并可直接导入预装库。
        const loginShellCheck = [
          "set -euo pipefail",
          'test "$(command -v python3)" = "/opt/venv/bin/python3"',
          'test "$(command -v pip)" = "/opt/venv/bin/pip"',
          "python3 -c 'import sys, numpy, pandas, openpyxl, xlsxwriter, xlrd, pptx, docx, pypdf, pdfplumber, pypdfium2, PIL, matplotlib, requests, httpx, bs4, lxml, yaml, playwright, markitdown; assert sys.prefix == \"/opt/venv\", sys.prefix; print(\"LOGIN_PY_OK\")'",
          "/bin/sh -c 'python3 -c \"import sys, pandas, openpyxl; assert sys.prefix == \\\"/opt/venv\\\"; print(\\\"SH_PY_OK\\\")\"'",
        ].join(" && ");
        const loginOut = await client.call("command/exec", {
          command: ["/bin/bash", "-lc", loginShellCheck],
          cwd: "/workspace",
          timeoutMs: 30000,
          sandboxPolicy: { type: "dangerFullAccess" },
        });
        assert.equal(loginOut.exitCode, 0, `login shell stderr=${loginOut.stderr} stdout=${loginOut.stdout}`);
        assert.match(loginOut.stdout, /LOGIN_PY_OK/);
        assert.match(loginOut.stdout, /SH_PY_OK/);
      });

      await check("fs/writeFile 与 fs/readFile 读写 /workspace 与 /home/gem 路径正常", async () => {
        const payload = Buffer.from("codex-sandbox-persist-ok\n", "utf-8").toString("base64");
        await client.call("fs/createDirectory", { path: "/workspace/sessions/smoke", recursive: true });
        await client.call("fs/writeFile", { path: "/workspace/sessions/smoke/marker.txt", dataBase64: payload });
        const readBack = await client.call("fs/readFile", { path: "/workspace/sessions/smoke/marker.txt" });
        assert.equal(Buffer.from(readBack.dataBase64, "base64").toString("utf-8"), "codex-sandbox-persist-ok\n");

        // 通过 /home/gem 软链写入，验证对硬编码 /home/gem 宿主的零侵入兼容
        await client.call("fs/createDirectory", { path: "/home/gem/.host-test", recursive: true });
        await client.call("fs/writeFile", { path: "/home/gem/.host-test/token", dataBase64: payload });
        const aliasRead = await client.call("fs/readFile", { path: "/home/sandbox/.host-test/token" });
        assert.equal(aliasRead.dataBase64, payload);
      });

      await check("默认挂载 [mcp_servers.browser]：即使 thread/start 传入额外 mcp_servers 仍保留，且可驱动有头浏览器与持久化 Cookie", async () => {
        // 在容器内临时起一个本地 HTTP 测试服务（127.0.0.1:18999），供有头 Chromium 真实访问并落盘 Cookie
        const pyServer = [
          "import http.server, socketserver",
          "class H(http.server.BaseHTTPRequestHandler):",
          "    def do_GET(self):",
          "        self.send_response(200)",
          '        self.send_header("Content-Type", "text/html; charset=utf-8")',
          '        self.send_header("Set-Cookie", "codex_persist=alive; Max-Age=86400; Path=/")',
          "        self.end_headers()",
          '        self.wfile.write(b"<!doctype html><title>CodexSandboxBrowserOK</title><button>ActionBtn</button>")',
          "    def log_message(self, *a):",
          "        pass",
          "socketserver.TCPServer.allow_reuse_address = True",
          's = socketserver.TCPServer(("127.0.0.1", 18999), H)',
          "s.serve_forever()",
          "",
        ].join("\n");
        await client.call("fs/writeFile", {
          path: "/tmp/smoke-http.py",
          dataBase64: Buffer.from(pyServer, "utf-8").toString("base64"),
        });

        const httpProc = client
          .call(
            "command/exec",
            {
              processId: "smoke-http",
              streamStdoutStderr: true,
              command: ["python3", "/tmp/smoke-http.py"],
              cwd: "/workspace",
              disableTimeout: true,
              sandboxPolicy: { type: "dangerFullAccess" },
            },
            60000,
          )
          .catch(() => null);

        try {
          const waitHttp = await client.call("command/exec", {
            command: [
              "bash",
              "-c",
              "for _ in $(seq 1 50); do curl -fsS http://127.0.0.1:18999 >/dev/null 2>&1 && exit 0; sleep 0.1; done; exit 1",
            ],
            cwd: "/workspace",
            timeoutMs: 15000,
            sandboxPolicy: { type: "dangerFullAccess" },
          });
          assert.equal(waitHttp.exitCode, 0, "等待本地测试 HTTP 服务就绪超时");

          // 启动 thread，同时模拟上层宿主传入额外的 mcp_servers（验证深度合并不会冲掉默认 browser MCP）
          const started = await client.call("thread/start", {
            model: "gpt-4.1-mini",
            cwd: "/workspace/sessions/smoke",
            approvalPolicy: "never",
            sandbox: "danger-full-access",
            config: {
              mcp_servers: {
                dummy_extra: {
                  url: "http://127.0.0.1:18999/unused-mcp",
                },
              },
            },
          });
          const threadId = started.thread?.id;
          assert.ok(threadId, `missing thread.id: ${JSON.stringify(started)}`);

          // 查询该 thread 的 MCP 状态，确认 browser MCP 已连接且工具列表就绪
          let browserMcp;
          for (let i = 0; i < 20; i++) {
            const list = await client.call("mcpServerStatus/list", { threadId });
            browserMcp = (list.data || []).find((s) => s.name === "browser");
            if (browserMcp && browserMcp.tools && Object.keys(browserMcp.tools).length > 0) break;
            await new Promise((r) => setTimeout(r, 500));
          }
          assert.ok(browserMcp, "未发现默认挂载的 browser MCP server");
          assert.equal(browserMcp.toolsError, null, `browser MCP toolsError: ${browserMcp.toolsError}`);
          const toolNames = Object.keys(browserMcp.tools || {});
          assert.ok(toolNames.includes("browser_navigate"), `缺少 browser_navigate: ${toolNames.join(",")}`);
          assert.ok(toolNames.includes("browser_snapshot"), `缺少 browser_snapshot: ${toolNames.join(",")}`);

          // 通过 Codex app-server 的 mcpServer/tool/call 真实调用 browser_navigate 打开测试页面
          const navRes = await client.call("mcpServer/tool/call", {
            threadId,
            server: "browser",
            tool: "browser_navigate",
            arguments: { url: "http://127.0.0.1:18999/" },
          });
          assert.notEqual(navRes.isError, true, `browser_navigate 失败: ${JSON.stringify(navRes)}`);
          const navText = JSON.stringify(navRes.content || []);
          assert.match(navText, /CodexSandboxBrowserOK/, `页面快照未包含标题: ${navText}`);

          // 验证 navigator.webdriver 为 false（反自动化特征生效）、写入 localStorage 并等待持久化守护刷盘，以及 agent-browser CLI 共享同一浏览器会话
          const evalRes = await client.call("mcpServer/tool/call", {
            threadId,
            server: "browser",
            tool: "browser_evaluate",
            arguments: {
              function:
                "() => { localStorage.setItem('codex_ls_token', 'ls_persisted_ok'); return { webdriver: navigator.webdriver, cookie: document.cookie, ls: localStorage.getItem('codex_ls_token') }; }",
            },
          });
          assert.notEqual(evalRes.isError, true, `browser_evaluate 失败: ${JSON.stringify(evalRes)}`);
          const evalText = JSON.stringify(evalRes.content || []);
          assert.match(evalText, /codex_persist=alive/, `未读取到 Cookie: ${evalText}`);
          assert.match(evalText, /ls_persisted_ok/, `未写入 localStorage: ${evalText}`);
          assert.doesNotMatch(evalText, /"webdriver":\s*true/, `navigator.webdriver 不应为 true: ${evalText}`);

          // 等待后台 PersistentStateSyncManager 周期热备份落盘到 /workspace/.browser/storage-state.json
          const waitSync = await client.call("command/exec", {
            command: [
              "bash",
              "-c",
              "for _ in $(seq 1 50); do grep -q 'ls_persisted_ok' /workspace/.browser/storage-state.json 2>/dev/null && grep -q 'codex_persist' /workspace/.browser/storage-state.json 2>/dev/null && exit 0; sleep 0.2; done; exit 1",
            ],
            cwd: "/workspace",
            timeoutMs: 15000,
            sandboxPolicy: { type: "dangerFullAccess" },
          });
          assert.equal(waitSync.exitCode, 0, "等待持久化 storage-state.json 热备份刷盘超时");

          const cliCheck = await client.call("command/exec", {
            command: ["agent-browser", "cookies", "get"],
            cwd: "/workspace",
            timeoutMs: 15000,
            sandboxPolicy: { type: "dangerFullAccess" },
          });
          assert.equal(cliCheck.exitCode, 0, `agent-browser 失败: ${cliCheck.stderr} ${cliCheck.stdout}`);
          assert.match(cliCheck.stdout, /codex_persist/, `agent-browser 未共享同一浏览器 Cookie: ${cliCheck.stdout}`);
        } finally {
          await client.call("command/exec/terminate", { processId: "smoke-http" }).catch(() => null);
          await httpProc;
        }
      });
    } else {
      await check("容器无信号强杀重建后 /workspace 文件、Chromium Profile Cookie、localStorage 与 Browser MCP 均完整恢复", async () => {
        const readBack = await client.call("fs/readFile", { path: "/workspace/sessions/smoke/marker.txt" });
        assert.equal(Buffer.from(readBack.dataBase64, "base64").toString("utf-8"), "codex-sandbox-persist-ok\n");

        // 等待启动回补完成并校验 /v1/browser/state 中的 Cookie 与 localStorage
        let restoredState = null;
        for (let i = 0; i < 25; i++) {
          const stateRes = await fetch(`${browserGatewayUrl}/v1/browser/state`, {
            headers: { Authorization: `Bearer ${secret}` },
          });
          assert.equal(stateRes.status, 200);
          const body = await stateRes.json();
          const st = body.data || {};
          const hasCookie = (st.cookies || []).some((c) => c.name === "codex_persist" && c.value === "alive");
          const originEntry = (st.origins || []).find((o) => o.origin === "http://127.0.0.1:18999");
          const hasLs =
            originEntry &&
            (originEntry.localStorage || []).some((kv) => kv.name === "codex_ls_token" && kv.value === "ls_persisted_ok");
          if (hasCookie && hasLs) {
            restoredState = st;
            break;
          }
          await new Promise((r) => setTimeout(r, 300));
        }
        assert.ok(restoredState, "无信号强杀重建后未恢复完整的 Cookie 与 localStorage");

        const cookieCheck = await client.call("command/exec", {
          command: [
            "node",
            "-e",
            'const { chromium } = require("playwright-core");' +
              '(async () => {' +
              '  const b = await chromium.connectOverCDP("http://127.0.0.1:9222");' +
              '  const cookies = await b.contexts()[0].cookies();' +
              '  console.log(JSON.stringify(cookies));' +
              '  await b.close();' +
              '})();',
          ],
          cwd: "/workspace",
          timeoutMs: 15000,
          sandboxPolicy: { type: "dangerFullAccess" },
        });
        assert.equal(cookieCheck.exitCode, 0, `读取持久化 Cookie 失败: ${cookieCheck.stderr}`);
        const cookies = JSON.parse(cookieCheck.stdout.trim());
        assert.ok(
          cookies.some((c) => c.name === "codex_persist" && c.value === "alive"),
          `重启后未找到持久化 Cookie codex_persist=alive: ${cookieCheck.stdout}`,
        );

        const cdpUrlCheck = await client.call("command/exec", {
          command: ["bash", "-c", "agent-browser get url >/dev/null && agent-browser get cdp-url"],
          cwd: "/workspace",
          timeoutMs: 15000,
          sandboxPolicy: { type: "dangerFullAccess" },
        });
        assert.equal(cdpUrlCheck.exitCode, 0, `agent-browser get cdp-url 失败: ${cdpUrlCheck.stderr}`);
        assert.match(cdpUrlCheck.stdout, /127\.0\.0\.1:9222/, `agent-browser 未绑定 9222: ${cdpUrlCheck.stdout}`);

        const started = await client.call("thread/start", {
          model: "gpt-4.1-mini",
          cwd: "/workspace/sessions/smoke",
          approvalPolicy: "never",
          sandbox: "danger-full-access",
        });
        const list = await client.call("mcpServerStatus/list", { threadId: started.thread.id });
        const browserMcp = (list.data || []).find((s) => s.name === "browser");
        assert.ok(browserMcp && Object.keys(browserMcp.tools || {}).includes("browser_navigate"));
      });
    }
  } finally {
    client.close();
  }
}

for (const r of results) console.log(r.join("  "));
process.exit(results.some((r) => r[0] === "FAIL") ? 1 : 0);
