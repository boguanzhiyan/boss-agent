#!/usr/bin/env bash
# 只读取应用配置。已导出的变量优先，.env 中的命令和变量引用按原文处理。
set -u
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -f "$ROOT_DIR/.env" ]; then
  while IFS= read -r -d '' entry; do
    export "$entry"
  done < <(node -e '
    const { parseEnv } = require("node:util")
    const { readFileSync } = require("node:fs")
    for (const [name, value] of Object.entries(parseEnv(readFileSync(process.argv[1], "utf8")))) {
      if (/^(BOSS_AGENT_|DEEPSEEK_|DSH_)[A-Za-z0-9_]+$/.test(name) && !Object.hasOwn(process.env, name)) {
        process.stdout.write(name + "=" + value + "\0")
      }
    }
  ' "$ROOT_DIR/.env")
  unset entry
fi
export BOSS_AGENT_OWNER_ANSWER_REVIEW_KEY="${BOSS_AGENT_OWNER_ANSWER_REVIEW_KEY:-${DEEPSEEK_API_KEY:-}}"
export BOSS_AGENT_EMBEDDING_BASE_URL="${BOSS_AGENT_EMBEDDING_BASE_URL:-${DEEPSEEK_BASE_URL:-https://api.deepseek.com}}"
