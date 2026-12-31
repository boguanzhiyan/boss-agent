#!/usr/bin/env bash
# Run inside Docker or a local checkout. Apply the same reviewed patches once.
set -euo pipefail
patches="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$patches/../upstream/deepseek-harness"
for name in harness-seatbelt harness-dependencies; do
  patch="$patches/$name.patch"
  if git apply --reverse --check "$patch" 2>/dev/null; then
    continue
  fi
  git apply --check "$patch"
  git apply "$patch"
done
