#!/usr/bin/env bash
# Source archives have no Git index, even if imported into a fresh repository.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
dir=upstream/deepseek-harness
commit=46a7f68b0922371ce7144b668b90e377d8e799f4
if [ ! -f "$dir/package.json" ]; then
  if [ -e .git ] && git ls-files --stage -- "$dir" | grep -q '^160000 '; then
    git submodule update --init --depth 1 -- "$dir"
  else
    git clone --depth 1 --branch dsh-v0.1.7-rc.1 https://github.com/deepseek-ai/deepseek-harness.git "$dir"
  fi
fi
if [ ! -e "$dir/.git" ] || [ "$(git -C "$dir" rev-parse HEAD)" != "$commit" ]; then
  echo "请先备份本地修改并核对 $dir，预期提交为 $commit。" >&2
  exit 1
fi
# Some shallow submodule checkouts fetch the commit without its tag.
if ! git -C "$dir" show-ref --verify --quiet refs/tags/dsh-v0.1.7-rc.1; then
  git -C "$dir" fetch --depth 1 origin tag dsh-v0.1.7-rc.1
fi
test "$(git -C "$dir" rev-parse 'refs/tags/dsh-v0.1.7-rc.1^{commit}')" = "$commit"
bash docker/prepare-harness.sh
