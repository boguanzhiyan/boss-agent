#!/usr/bin/env bash
# development 一键启动 capability-api（前置：先启动 mock 库存服务器 8787）。
#   终端 A: node tools/mock-inventory-server/lib/server.js 8787
#   终端 B: bash scripts/start-capability-api.sh
#
# 阶段六管理面（/api/admin/*）：默认关闭。需要时显式开启（仅 development 生效；
# production/skeleton 下该变量被忽略并打 securityLog，管理路由恒 404）：
#   BOSS_AGENT_ADMIN_API=on bash scripts/start-capability-api.sh
# 七个端点各自要求对应 admin:* 权限的 JWT；dev-token 端点签发的票据会被剥离
# 管理权限（T3 收口），管理面测试票据由 tools/authn-sign-token 直接签发。
set -euo pipefail
cd "$(dirname "$0")/.."

export BOSS_AGENT_OPERATION_MODE="${BOSS_AGENT_OPERATION_MODE:-development}"
export BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS="${BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS:-true}"
export BOSS_AGENT_AUDIT_DB_PATH="${BOSS_AGENT_AUDIT_DB_PATH:-$PWD/profiles/supply/storages/capability-api-dev.db}"
# 管理面开关：不显式 export 缺省值——"未设即关闭"是安全缺省，脚本不得默默打开
export BOSS_AGENT_ADMIN_API="${BOSS_AGENT_ADMIN_API:-}"

node apps/capability-api/lib/index.js
