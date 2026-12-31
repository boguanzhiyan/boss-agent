#!/usr/bin/env bash
# 经 Boss Agent 自有 Profile 启动 DeepSeek Harness（阶段一形态，ADR-0001）。
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/env-bridge.sh"
#
# 形态由 Profile 自身决定，不是 dsh 子命令：
#   - boss-agent               headless（一次性任务，需传任务参数）
#   - boss-agent-supply-web    浏览器 UI + 持久会话（自带 dsh-web-app bundle）
#
# 选择器：
#   BOSS_AGENT_PROFILE          默认 boss-agent；web 用 boss-agent-supply-web
#   DSH_HOME_OVERRIDE   默认 profiles/development；boss-agent-supply-web 须指向 profiles/supply
#   DSH_SOURCE          Harness 源码位置，默认 upstream/deepseek-harness
# 其余参数原样透传给被启动的 Profile app（web 传 --no-open --port 3080；headless 传任务字符串）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DSH_SOURCE="${DSH_SOURCE:-$BASE_DIR/upstream/deepseek-harness}"
DSH_HOME_OVERRIDE="${DSH_HOME_OVERRIDE:-$BASE_DIR/profiles/development}"
# 允许相对路径（相对仓库根），下游 dsh 需绝对路径定位 profile 目录。
case "$DSH_HOME_OVERRIDE" in
  /*) export DSH_HOME="$DSH_HOME_OVERRIDE" ;;
  *)  export DSH_HOME="$BASE_DIR/$DSH_HOME_OVERRIDE" ;;
esac
BOSS_AGENT_PROFILE="${BOSS_AGENT_PROFILE:-boss-agent}"
# dsh 运行时 cwd 是源码目录，审计库路径必须显式给绝对路径，不能依赖 cwd。
export BOSS_AGENT_DB_PATH="${BOSS_AGENT_DB_PATH:-$DSH_HOME/storages/boss-agent.db}"

# Only link the user's existing Harness credentials when explicitly requested.
if [ "${BOSS_AGENT_LINK_DSH_CREDENTIALS:-0}" = 1 ] && [ ! -e "$DSH_HOME/.credentials.yaml" ] \
  && [ ! -L "$DSH_HOME/.credentials.yaml" ] && [ -f "$HOME/.dsh/.credentials.yaml" ]; then
  ln -s "$HOME/.dsh/.credentials.yaml" "$DSH_HOME/.credentials.yaml"
fi

if [ ! -f "$DSH_SOURCE/package.json" ]; then
  echo "未找到 Harness 源码：$DSH_SOURCE" >&2
  echo "请先 git submodule update --init，或设置 DSH_SOURCE 指向源码仓库。" >&2
  exit 1
fi

# Boss Agent 插件经 lib/ 加载（cordis.patch.yml 引用 ../lib/index.js），须先构建。
if [ ! -d "$BASE_DIR/plugins/boss-agent-context-plugin/lib" ]; then
  echo "未找到 Boss Agent 插件构建产物（plugins/*/lib）。请先 pnpm install && pnpm run build。" >&2
  exit 1
fi

# boss-agent-supply-web 的供应链工具连接器固定指向 :8819（见 profiles/supply 的 patch），
# 若未启动则拉起共享 Mock ERP（与 start-workflow-demo.sh 复用/互不冲突）。
if [ "$BOSS_AGENT_PROFILE" = "boss-agent-supply-web" ]; then
  # shellcheck source=lib/ensure-mock-erp.sh
  source "$BASE_DIR/scripts/lib/ensure-mock-erp.sh"
  ensure_mock_erp
fi

cd "$DSH_SOURCE"
exec pnpm dsh --profile "$BOSS_AGENT_PROFILE" "$@"
