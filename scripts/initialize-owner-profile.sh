#!/usr/bin/env bash
# The profile patch is also the live settings document. Never replace it on restart.
set -euo pipefail
umask 077
base="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source_profile="$base/profiles/owner-web/profiles/web"
profile="${1:?missing harness home}/profiles/web"
mkdir -p "$profile"
cp "$source_profile/package.json" "$profile/package.json"
cp "$source_profile/cordis.yml" "$profile/cordis.yml"
patch="$profile/cordis.patch.yml"
if [[ ! -e "$patch" ]]; then
  tmp="$(mktemp "$profile/.patch.XXXXXXXX")"
  trap 'rm -f "$tmp"' EXIT
  sed "s#\.\./\.\./\.\./\.\./plugins/boss-agent-web-ui/lib/index.js#$base/plugins/boss-agent-web-ui/lib/index.js#" \
    "$source_profile/cordis.patch.yml" >"$tmp"
  mv -n "$tmp" "$patch"
fi
