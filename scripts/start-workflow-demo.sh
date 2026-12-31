#!/usr/bin/env bash
# 阶段 H4/H5-2 一键本地演示启动（三进程）：
#   1) 独立模拟企业 ERP（mock-inventory-server，真实 HTTP）
#   2) capability-api（正式 API + 调试路由 + 工作台 /workbench）
#   3) workflow-worker（单实例自动推进）
#
# 用法：bash scripts/start-workflow-demo.sh
# 演示主路径 A（H4 采购订单处理）：
#   浏览器打开 http://127.0.0.1:8820/workbench
#     → 签发开发令牌（预填 stock:read + HB 工厂范围；审批演示另签
#       带 workflow:approve 的令牌，或用 wf-agent-acceptance 同款演示账号）
#     → 创建 purchase-request，参数：
#       {"plant":"HB03","materialCode":"M-3003","requestedQty":50,
#        "unitPriceEstimate":12.5,"reason":"产线停产风险，申请补库 50 件"}
#     → 启动；Worker 自动执行：查库存（可用量 0）→ 生成采购订单草案
#       （流程内 JSON，零 ERP 写外呼）→ 停在人工审批门（waiting）
#     → 在"人工审批"分区批准（理由必填）→ Worker 自动恢复至 succeeded，
#       "步骤/审计时间线/对账"分区可查看全过程
# 演示主路径 B（H5-2 到货跟踪与跟催）：
#     → 创建 delivery-tracking，参数：
#       {"plant":"HB03","materialCode":"M-3003","reason":"产线等料，跟踪 M-3003 在途到货"}
#     → 启动；Worker 自动执行：查库存（可用量 0）+ 查未结采购单 → 按状态分诊
#       生成跟催清单（流程内 JSON，零 ERP 写、零外部通知）→ 停在人工确认门
#     → 在"人工审批"分区确认（理由必填）→ Worker 自动恢复至 succeeded，
#       结论 chase-list-confirmed；实际跟催动作由人执行
# 其他可演示流程：stock-query {"plant":"HB01","materialCode":"M-1001"}、
#   order-approval {"orderNo":"PO-2026-1007"}（小额自动通过）。
# 边界：development + BOSS_AGENT_DEBUG_WORKFLOWS=on；非生产部署；Ctrl-C 停全部进程。
# 写边界：全部流程只读 ERP + 流程内计算；真实采购单写入未启用（保持关闭）。
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib/ensure-mock-erp.sh
source "scripts/lib/ensure-mock-erp.sh"

ERP_PORT="${ERP_PORT:-8819}"
API_PORT="${API_PORT:-8820}"
DB_DIR="${DB_DIR:-$(mktemp -d)}"
DB_PATH="${DB_DIR}/workflow-demo.db"
mkdir -p "${DB_DIR}"
ERP_PID=""
API_PID=""
WORKER_PID=""
cleanup() {
  echo
  echo "[demo] 停止全部进程…"
  [ -n "${WORKER_PID:-}" ] && kill "${WORKER_PID}" 2>/dev/null || true
  [ -n "${API_PID:-}" ] && kill "${API_PID}" 2>/dev/null || true
  stop_own_mock_erp
}
trap cleanup EXIT INT TERM

echo "[demo] 共享数据库：${DB_PATH}"
echo "[demo] 1/3 启动/复用模拟 ERP（:${ERP_PORT}）"
ensure_mock_erp
ERP_PID="$(cat "${ERP_PID_FILE:-/tmp/mock-erp-${ERP_PORT}.pid}" 2>/dev/null || true)"

echo "[demo] 2/3 启动 capability-api（:${API_PORT}，工作台 /workbench）"
BOSS_AGENT_OPERATION_MODE=development \
BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true \
BOSS_AGENT_DEBUG_WORKFLOWS=on \
BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL="http://127.0.0.1:${ERP_PORT}" \
BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY=dev-mock-key \
BOSS_AGENT_AUDIT_DB_PATH="${DB_PATH}" \
BOSS_AGENT_CAPABILITY_API_PORT="${API_PORT}" \
  node apps/capability-api/lib/index.js &
API_PID=$!
sleep 1.2

echo "[demo] 3/3 启动 workflow-worker（自动推进，500ms 轮询）"
BOSS_AGENT_OPERATION_MODE=development \
BOSS_AGENT_CONNECTOR_ALLOW_DEV_CREDENTIALS=true \
BOSS_AGENT_DEBUG_WORKFLOWS=on \
BOSS_AGENT_CONNECTOR_INVENTORY_BASE_URL="http://127.0.0.1:${ERP_PORT}" \
BOSS_AGENT_CONNECTOR_INVENTORY_API_KEY=dev-mock-key \
BOSS_AGENT_AUDIT_DB_PATH="${DB_PATH}" \
BOSS_AGENT_WORKER_INTERVAL_MS=500 \
  node apps/capability-api/lib/worker.js &
WORKER_PID=$!

echo
echo "============================================================"
echo " 工作台：     http://127.0.0.1:${API_PORT}/workbench"
echo " 健康检查：   curl http://127.0.0.1:${API_PORT}/__health"
echo " ERP 探活：   curl http://127.0.0.1:${ERP_PORT}/__health"
echo " H4 采购申请：{\"plant\":\"HB03\",\"materialCode\":\"M-3003\",\"requestedQty\":50,\"unitPriceEstimate\":12.5,\"reason\":\"产线停产风险，申请补库 50 件\"}"
echo " H5 到货跟踪：{\"plant\":\"HB03\",\"materialCode\":\"M-3003\",\"reason\":\"产线等料，跟踪 M-3003 在途到货\"}"
echo " 库存查询：   {\"plant\":\"HB01\",\"materialCode\":\"M-1001\"}"
echo " 订单审批：   {\"orderNo\":\"PO-2026-1002\"}"
echo "============================================================"
echo "[demo] 运行中，Ctrl-C 退出。"
wait
