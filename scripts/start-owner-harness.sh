#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DSH_SOURCE="${DSH_SOURCE:-$BASE_DIR/upstream/deepseek-harness}"
DSH_HOME_OVERRIDE="${DSH_HOME_OVERRIDE:-$BASE_DIR/profiles/owner-web}"
case "$DSH_HOME_OVERRIDE" in
  /*) export DSH_HOME="$DSH_HOME_OVERRIDE" ;;
  *) export DSH_HOME="$BASE_DIR/$DSH_HOME_OVERRIDE" ;;
esac
cd "$DSH_SOURCE"
exec pnpm dsh web --no-open "$@"
