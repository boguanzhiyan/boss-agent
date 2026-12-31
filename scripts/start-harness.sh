#!/usr/bin/env bash
# 启动 DeepSeek Harness Web 服务（Agent Runtime 宿主）
# 源码引用：upstream/deepseek-harness（当前固定 0.1.7-rc.1）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# 注意：DSH_HOME 是 Harness 官方保留变量（运行时主目录），源码位置覆盖用 DSH_SOURCE。
DSH_SOURCE="${DSH_SOURCE:-$BASE_DIR/upstream/deepseek-harness}"
PORT="${PORT:-3080}"

if [ ! -f "$DSH_SOURCE/package.json" ]; then
  echo "未找到 Harness 源码：$DSH_SOURCE" >&2
  echo "请先 git submodule update --init，或设置 DSH_SOURCE 指向源码仓库。" >&2
  exit 1
fi

cd "$DSH_SOURCE"
exec pnpm dsh web --no-open --port "$PORT" "$@"
