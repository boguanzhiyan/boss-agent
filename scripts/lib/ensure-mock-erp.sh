#!/usr/bin/env bash
# 共享 Mock ERP 复用/启动器：多个脚本（start-workflow-demo.sh、start-boss-agent.sh）共用同一
# 个 :8819 模拟企业 ERP。已在该端口监听则直接复用（不新开，避免重复实例冲突）；
# 未监听则在后台拉起，并在脚本退出时统一回收"本助手启动的那一个"。
#
# 用法（在调用方 source 后）：
#   source "$(dirname "${BASH_SOURCE[0]}")/lib/ensure-mock-erp.sh"
#   ensure_mock_erp            # 就绪后返回；ERP_PORT 可读
#
# 环境变量：
#   ERP_PORT            默认 8819
#   MOCK_ERP_NO_START   置非空则仅探测，缺失即退出（不自动拉起）
set -uo pipefail

# 助手自身路径（被 source 后定位仓库根与 pid 文件，不依赖调用方 cwd）。
_ERP_HELPER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$_ERP_HELPER_DIR/../.." && pwd)"
ERP_PORT="${ERP_PORT:-8819}"
ERP_PID_FILE="${ERP_PID_FILE:-/tmp/mock-erp-${ERP_PORT}.pid}"

# 仅看 HTTP 状态码：已监听返回 200，未监听（连接拒绝）返回非 200。
mock_erp_health() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${ERP_PORT}/__health" 2>/dev/null
}

ensure_mock_erp() {
  if [ "$(mock_erp_health)" = "200" ]; then
    echo "[erp] :${ERP_PORT} 已存在，直接复用"
    rm -f "${ERP_PID_FILE}"   # 复用他人实例，不可回收
    return 0
  fi
  if [ -n "${MOCK_ERP_NO_START:-}" ]; then
    echo "未找到 :${ERP_PORT} 的 Mock ERP，且 MOCK_ERP_NO_START 已置位，退出。" >&2
    exit 1
  fi
  echo "[erp] :${ERP_PORT} 未启动，拉起 Mock ERP（后台）…"
  # 直接在本 shell 后台启动（helper 被 source，命令运行于调用方 shell），
  # nohup 使其脱离 TTY，脚本退出后由 init 接管不被回收；$! 即 node 真实 pid。
  ( cd "$REPO_ROOT" && nohup node tools/mock-inventory-server/lib/server.js "${ERP_PORT}" >/dev/null 2>&1 ) &
  ERP_NEW_PID=$!
  echo "${ERP_NEW_PID}" > "${ERP_PID_FILE}"
  local waited=0
  until [ "$(mock_erp_health)" = "200" ]; do
    sleep 0.3
    waited=$((waited + 1))
    if [ "$waited" -gt 30 ]; then
      echo "Mock ERP :${ERP_PORT} 启动超时。" >&2
      exit 1
    fi
  done
  echo "[erp] :${ERP_PORT} 就绪"
}

# 仅当 pid 文件存在（即本助手启动的实例）时才回收。
stop_own_mock_erp() {
  [ -f "${ERP_PID_FILE}" ] || return 0
  local pid
  pid="$(cat "${ERP_PID_FILE}" 2>/dev/null || true)"
  [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
  rm -f "${ERP_PID_FILE}"
}
