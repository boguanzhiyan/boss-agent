#!/usr/bin/env bash
# Run from any directory. Never source .env as shell code.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
if ! docker compose version >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo '请先启动 Docker Desktop 或 Docker Engine，并安装 Docker Compose v2。' >&2
  exit 1
fi
if [ -e .git ] && command -v git >/dev/null && [ ! -f upstream/deepseek-harness/package.json ] \
  && git ls-files --stage -- upstream/deepseek-harness | grep -q '^160000 '; then
  git submodule update --init --depth 1 upstream/deepseek-harness
fi
if ! docker compose up --build -d --wait --wait-timeout 300; then
  docker compose ps -a >&2
  echo '部署未完成。请检查构建输出和 docker compose logs --tail=80 app。' >&2
  exit 1
fi
address="$(docker compose port app 18080)"
printf '\nBoss Agent 已就绪  http://%s/login\n首次使用请按登录页提示在本机获取初始密码，登录后设置新密码。\n' "$address"
