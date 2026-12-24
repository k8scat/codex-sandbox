IMAGE ?= codex-sandbox:dev
NAME ?= codex-sandbox-smoke
CODEX_PORT ?= 27788
BROWSER_PORT ?= 28080
ENVD_PORT ?= 29983
BASE_DEBIAN_IMAGE ?= debian:trixie-slim
APT_MIRROR ?=
PIP_INDEX_URL ?=
NPM_REGISTRY ?=

.PHONY: build smoke clean

build:
	DOCKER_BUILDKIT=1 docker build --platform linux/amd64 \
	  --build-arg BASE_DEBIAN_IMAGE="$(BASE_DEBIAN_IMAGE)" \
	  --build-arg APT_MIRROR="$(APT_MIRROR)" \
	  --build-arg PIP_INDEX_URL="$(PIP_INDEX_URL)" \
	  --build-arg NPM_REGISTRY="$(NPM_REGISTRY)" \
	  -t $(IMAGE) .

# 构建 → 无密钥拒绝启动校验 → 首次启动端到端验证 → Chromium 崩溃自愈验证 → 容器优雅重建验证 Profile 与工作区持久化 → 清理
smoke: build
	@set -e; \
	secret=$$(openssl rand -hex 32); \
	cleanup() { \
	  docker rm -f $(NAME) >/dev/null 2>&1 || true; \
	  docker volume rm $(NAME)-workspace >/dev/null 2>&1 || true; \
	}; \
	trap cleanup EXIT; cleanup; \
	start() { \
	  docker run -d --platform linux/amd64 --name $(NAME) \
	    -p 127.0.0.1:$(CODEX_PORT):7788 \
	    -p 127.0.0.1:$(BROWSER_PORT):8080 \
	    -p 127.0.0.1:$(ENVD_PORT):49983 \
	    --shm-size=1g \
	    -e CODEX_WS_SECRET_ENV=CUSTOM_HOST_WS_SECRET \
	    -e CUSTOM_HOST_WS_SECRET="$$secret" \
	    -e SANDBOX_HOME_ALIASES=/home/gem \
	    -e BROWSER_STATE_SYNC_INTERVAL_SEC=1 \
	    -v $(NAME)-workspace:/workspace \
	    $(IMAGE) >/dev/null; \
	  for i in $$(seq 1 90); do \
	    status=$$(docker inspect -f '{{.State.Health.Status}}' $(NAME) 2>/dev/null || echo starting); \
	    if [ "$$status" = "healthy" ]; then return 0; fi; \
	    if [ "$$status" = "unhealthy" ]; then docker logs $(NAME); return 1; fi; \
	    sleep 1; \
	  done; \
	  docker logs $(NAME); return 1; \
	}; \
	run_smoke() { \
	  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then \
	    (cd test && npm ci --no-audit --no-fund >/dev/null); \
	    CODEX_URL="ws://127.0.0.1:$(CODEX_PORT)" \
	    CODEX_HTTP_URL="http://127.0.0.1:$(CODEX_PORT)" \
	    BROWSER_GATEWAY_URL="http://127.0.0.1:$(BROWSER_PORT)" \
	    BROWSER_WS_URL="ws://127.0.0.1:$(BROWSER_PORT)" \
	    ENVD_URL="http://127.0.0.1:$(ENVD_PORT)" \
	    CODEX_WS_SECRET="$$secret" \
	    EXPECT_PERSISTED="$$1" \
	    node test/smoke.mjs; \
	  else \
	    docker run --rm --platform linux/amd64 --network host \
	      --entrypoint /bin/bash \
	      -v "$$(pwd)/test:/smoke-test" \
	      -w /smoke-test \
	      -e NPM_CONFIG_REGISTRY="$(NPM_REGISTRY)" \
	      -e CODEX_URL="ws://127.0.0.1:$(CODEX_PORT)" \
	      -e CODEX_HTTP_URL="http://127.0.0.1:$(CODEX_PORT)" \
	      -e BROWSER_GATEWAY_URL="http://127.0.0.1:$(BROWSER_PORT)" \
	      -e BROWSER_WS_URL="ws://127.0.0.1:$(BROWSER_PORT)" \
	      -e ENVD_URL="http://127.0.0.1:$(ENVD_PORT)" \
	      -e CODEX_WS_SECRET="$$secret" \
	      -e EXPECT_PERSISTED="$$1" \
	      $(IMAGE) -c 'npm ci --no-audit --no-fund >/dev/null && node smoke.mjs'; \
	  fi; \
	}; \
	echo "== 无密钥应拒绝无鉴权启动"; \
	if docker run --rm --platform linux/amd64 $(IMAGE) >/dev/null 2>&1; then \
	  echo "FAIL: 未提供密钥也允许启动了"; exit 1; \
	fi; \
	echo "PASS  无密钥拒绝启动"; \
	echo "== 第一次启动"; \
	start; \
	echo "== Chromium 崩溃自愈校验"; \
	docker exec $(NAME) pkill -KILL -f '^/usr/bin/chromium' || true; \
	recovered=0; \
	for i in $$(seq 1 30); do \
	  if docker exec $(NAME) curl -fsS -o /dev/null http://127.0.0.1:9222/json/version 2>/dev/null; then \
	    recovered=1; break; \
	  fi; \
	  sleep 1; \
	done; \
	if [ "$$recovered" -ne 1 ]; then echo "FAIL: Chromium 崩溃后未自愈"; docker logs $(NAME); exit 1; fi; \
	echo "PASS  Chromium 崩溃后自动拉起"; \
	echo "== 执行端到端校验（含自愈后的 Browser MCP 浏览、Cookie 与 localStorage 写入）"; \
	run_smoke 0; \
	echo "== 强制杀死容器 (docker rm -f，模拟微虚机/实例无信号强杀销毁) 后重建，验证 /workspace、Cookie 与 localStorage 完整持久化"; \
	docker rm -f $(NAME) >/dev/null; start; \
	run_smoke 1

clean:
	-docker rm -f $(NAME)
	-docker volume rm $(NAME)-workspace
