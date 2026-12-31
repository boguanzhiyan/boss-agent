#!/usr/bin/env bash
# Docker entrypoint: boot Harness as the runtime, then expose the original
# Boss Agent owner web UI. No .env or DEEPSEEK_API_KEY is needed to start;
# model credentials are configured later in Settings -> Models.
set -euo pipefail
umask 077

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${BOSS_AGENT_DOCKER_RUNTIME_DIR:-/app/.runtime}"
HARNESS_HOME="$RUNTIME_DIR/harness-home"
DATA_DIR="$RUNTIME_DIR/data"
HARNESS_PORT="${BOSS_AGENT_DOCKER_HARNESS_PORT:-3080}"
OWNER_PORT="${BOSS_AGENT_OWNER_PORT:-8080}"
OWNER_HOST="${BOSS_AGENT_OWNER_HOST:-127.0.0.1}"
BIND_HOST="${BOSS_AGENT_DOCKER_BIND_HOST:-127.0.0.1}"
# 发布侧端口（容器 eth0）：与真实 loopback 端口错开，避免 0.0.0.0 通配绑定与
# 127.0.0.1 具体绑定同端口冲突（EADDRINUSE）。compose 把宿主机 Web 端口映射到这里。
OWNER_PUBLISH_PORT="${BOSS_AGENT_DOCKER_OWNER_PUBLISH_PORT:-18080}"
TENANT_ID="${BOSS_AGENT_OWNER_BOOTSTRAP_TENANT:-tenant-local}"
USER_ID="${BOSS_AGENT_OWNER_BOOTSTRAP_USER:-owner}"

mkdir -p "$DATA_DIR" "$RUNTIME_DIR/sqlite"
bash "$BASE_DIR/scripts/initialize-owner-profile.sh" "$HARNESS_HOME"

export BOSS_AGENT_OWNER_HOST="$BIND_HOST"
export BOSS_AGENT_OWNER_PORT="$OWNER_PORT"
export BOSS_AGENT_OPERATION_MODE=development
export BOSS_AGENT_OWNER_BOOTSTRAP_TENANT="$TENANT_ID"
export BOSS_AGENT_OWNER_BOOTSTRAP_USER="$USER_ID"
export BOSS_AGENT_OWNER_SQLITE_ROOTS="[\"$RUNTIME_DIR/sqlite\"]"
export BOSS_AGENT_OWNER_BUSINESS_DB="$DATA_DIR/owner.db"
export BOSS_AGENT_OWNER_DATA_CREDENTIAL_DB="$DATA_DIR/data-credentials.db"
export BOSS_AGENT_OWNER_HARNESS_CREDENTIAL_DB="$DATA_DIR/harness-credentials.db"
export BOSS_AGENT_OWNER_KMS_MODULE="$BASE_DIR/tools/owner-development-kms/lib/index.js"
export BOSS_AGENT_OWNER_DEVELOPMENT_KEY_PATH="$DATA_DIR/development-kms.json"
export BOSS_AGENT_OWNER_RUNTIME_FILE="$DATA_DIR/runtime.json"
export BOSS_AGENT_OWNER_HARNESS_HOME="$HARNESS_HOME"
export BOSS_AGENT_OWNER_TOOL_BRIDGE_URL="http://$OWNER_HOST:$OWNER_PORT"
export BOSS_AGENT_CAPABILITY_API_HOST="${BOSS_AGENT_CAPABILITY_API_HOST:-127.0.0.1}"
export BOSS_AGENT_CAPABILITY_API_PORT="${BOSS_AGENT_CAPABILITY_API_PORT:-8788}"
export BOSS_AGENT_WORKBENCH_JWT_ISSUER="${BOSS_AGENT_KNOWLEDGE_BRIDGE_ISSUER:-boss-agent-workbench}"
export BOSS_AGENT_WORKBENCH_JWT_AUDIENCE="${BOSS_AGENT_KNOWLEDGE_BRIDGE_AUDIENCE:-boss-agent-capability-api}"
export BOSS_AGENT_KNOWLEDGE_BRIDGE_ISSUER="${BOSS_AGENT_KNOWLEDGE_BRIDGE_ISSUER:-boss-agent-workbench}"
export BOSS_AGENT_KNOWLEDGE_BRIDGE_AUDIENCE="${BOSS_AGENT_KNOWLEDGE_BRIDGE_AUDIENCE:-boss-agent-capability-api}"
export BOSS_AGENT_KNOWLEDGE_BRIDGE_KID="${BOSS_AGENT_KNOWLEDGE_BRIDGE_KID:-k1}"
# Persist independent secrets across restarts. Never write supplied overrides.
runtime_secret() {
  local file="$DATA_DIR/$1"
  if [ ! -s "$file" ]; then
    node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))' >"$file"
  fi
  chmod 600 "$file"
  cat "$file"
}
BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET="${BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET:-$(runtime_secret knowledge-bridge-secret)}"
BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN="${BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN:-$(runtime_secret tool-bridge-token)}"
export BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET BOSS_AGENT_OWNER_TOOL_BRIDGE_TOKEN
export BOSS_AGENT_WORKBENCH_JWT_SECRET="$BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET"

export DSH_HOME="$HARNESS_HOME"
export DSH_AGENTS_HOME="$HARNESS_HOME/.agents"
export DSH_TELEMETRY_DISABLED=1
export NODE_NO_WARNINGS=1
cd "$BASE_DIR/upstream/deepseek-harness"

cleanup() {
  trap - EXIT INT TERM
  if [ -n "${FORWARD_PID:-}" ] && kill -0 "$FORWARD_PID" 2>/dev/null; then
    kill -TERM "$FORWARD_PID" 2>/dev/null || true
    wait "$FORWARD_PID" 2>/dev/null || true
  fi
  if [ -n "${HARNESS_PID:-}" ] && kill -0 "$HARNESS_PID" 2>/dev/null; then
    kill -TERM "$HARNESS_PID" 2>/dev/null || true
    wait "$HARNESS_PID" 2>/dev/null || true
  fi
  if [ -n "${OWNER_PID:-}" ] && kill -0 "$OWNER_PID" 2>/dev/null; then
    kill -TERM "$OWNER_PID" 2>/dev/null || true
    wait "$OWNER_PID" 2>/dev/null || true
  fi
  if [ -n "${CAPABILITY_PID:-}" ] && kill -0 "$CAPABILITY_PID" 2>/dev/null; then
    kill -TERM "$CAPABILITY_PID" 2>/dev/null || true
    wait "$CAPABILITY_PID" 2>/dev/null || true
  fi
  :
}
trap cleanup EXIT
trap 'exit 0' INT TERM

# 容器无 TTY：初始密码由 owner-main 直接写入 0600 文件，不再依赖 stderr 重定向。
if [ ! -f "$DATA_DIR/owner.db" ]; then
  BOSS_AGENT_OWNER_BOOTSTRAP_PASSWORD_FILE="$DATA_DIR/initial-password.txt" \
    node "$BASE_DIR/apps/capability-api/lib/owner-main.js" --initialize-owner
fi
chmod 600 "$DATA_DIR/initial-password.txt" 2>/dev/null || true
# Use the local bootstrap file only to select the welcome message.
if [ "$TENANT_ID" = tenant-local ] && [ "$USER_ID" = owner ]; then
  export BOSS_AGENT_OWNER_LOCAL_SETUP_FILE="$DATA_DIR/initial-password.txt"
fi

# 端口发布边界：真实服务只绑定 loopback，转发器在独立发布端口上承担容器 eth0
# 的入站连接并转回 loopback，Compose 仅向宿主机回环地址发布。容器网络中的其他进程仍可能访问转发器。
node "$BASE_DIR/scripts/docker-loopback-forward.mjs" \
  "$OWNER_PUBLISH_PORT:$OWNER_PORT" \
  >"$DATA_DIR/port-forward.log" 2>&1 &
FORWARD_PID=$!

# 企业知识数据面：同源网关转发到该 loopback 进程；审计库必须与 Owner 业务库同一文件。
export BOSS_AGENT_AUDIT_DB_PATH="$DATA_DIR/owner.db"
export BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true
node "$BASE_DIR/apps/capability-api/lib/index.js" >"$DATA_DIR/capability-api.log" 2>&1 &
CAPABILITY_PID=$!

: >"$DATA_DIR/harness.log"
node "$BASE_DIR/upstream/deepseek-harness/apps/cli/lib/bin.js" web \
  --no-open --port "$HARNESS_PORT" --host "$BIND_HOST" \
  --trusted-host "localhost:$HARNESS_PORT" "$OWNER_HOST:$HARNESS_PORT" \
  >>"$DATA_DIR/harness.log" 2>&1 &
HARNESS_PID=$!

for _ in $(seq 1 360); do
  if launch_url="$(node -e '
    const fs = require("node:fs")
    const text = fs.readFileSync(process.argv[1], "utf8")
    const match = /dsh web: (http:\/\/[^\s(]+)/u.exec(text)
    if (match) process.stdout.write(match[1])
  ' "$DATA_DIR/harness.log")" && [ -n "$launch_url" ]; then
    break
  fi
  if ! kill -0 "$HARNESS_PID" 2>/dev/null; then
    echo "请在容器内检查 $DATA_DIR/harness.log，勿公开含登录令牌的日志。" >&2
    exit 1
  fi
  sleep 0.5
done
if [ -z "${launch_url:-}" ]; then
  echo "harness launch URL timeout" >&2
  echo "请在容器内检查 $DATA_DIR/harness.log，勿公开含登录令牌的日志。" >&2
  exit 1
fi
BOSS_AGENT_OWNER_BOOTSTRAP_LAUNCH_URL="$launch_url" \
  node "$BASE_DIR/apps/capability-api/lib/owner-main.js" --bootstrap-runtime

cd "$BASE_DIR"
node "$BASE_DIR/apps/capability-api/lib/owner-main.js" &
OWNER_PID=$!

while kill -0 "$OWNER_PID" 2>/dev/null && kill -0 "$HARNESS_PID" 2>/dev/null \
  && kill -0 "$CAPABILITY_PID" 2>/dev/null && kill -0 "$FORWARD_PID" 2>/dev/null; do
  sleep 1
done
if ! kill -0 "$OWNER_PID" 2>/dev/null; then
  wait "$OWNER_PID" || true
  exit 1
fi
if ! kill -0 "$CAPABILITY_PID" 2>/dev/null; then
  wait "$CAPABILITY_PID" || true
  exit 1
fi
if ! kill -0 "$FORWARD_PID" 2>/dev/null; then
  wait "$FORWARD_PID" || true
  exit 1
fi
wait "$HARNESS_PID" || true
