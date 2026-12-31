#!/usr/bin/env bash
# Boss Agent 依赖边界门禁。
# 规则：
#  1. packages/、domains/、tools/ 下的 Boss Agent 包零 @deepseek-ai/* 依赖（只有 plugins/ 可依赖 Harness）。
#  2. connectors/domain/工具服务器零 @boss-agent/audit、@boss-agent/workflow 直接依赖（审计经 Tool 链自动落库）。
#  3. 凭证环境变量只允许在 plugins/*/src 装配层出现（packages/domains/tools 不直接读 BOSS_AGENT_CONNECTOR_*）。
set -uo pipefail
BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$BASE_DIR"

violations=0

check() {
  local label="$1"; shift
  local matches
  matches="$("$@" 2>/dev/null || true)"
  if [ -n "$matches" ]; then
    echo "违规（$label）："
    echo "$matches"
    violations=$((violations + 1))
  fi
}

echo "== 1. 非插件层禁止 @deepseek-ai/* =="
for area in packages domains tools apps; do
  check "$area 依赖 Harness" grep -rnE "from ['\"]@deepseek-ai/" --include='*.ts' "$area"
done

echo "== 2. 连接器/领域/mock 禁止直接依赖审计与任务服务 =="
check "domains 依赖 boss-agent-audit/workflow" grep -rnE "from ['\"]@boss-agent/(audit|workflow)" --include='*.ts' domains
check "connector-http 依赖 boss-agent-audit/workflow" grep -rnE "from ['\"]@boss-agent/(audit|workflow)" --include='*.ts' packages/boss-agent-connector-http
check "mock 服务器依赖 boss-agent-audit/workflow" grep -rnE "from ['\"]@boss-agent/(audit|workflow)" --include='*.ts' tools

echo "== 3. 凭证环境变量仅装配层可读 =="
for area in packages domains tools; do
  check "$area 直接读凭证环境变量" grep -rnE "BOSS_AGENT_CONNECTOR_[A-Z_]*API_KEY" --include='*.ts' "$area"
done

if [ "$violations" -gt 0 ]; then
  echo "依赖门禁失败：$violations 类违规" >&2
  exit 1
fi
echo "依赖门禁通过：分层依赖方向、审计隔离、凭证读取位置均合规"
