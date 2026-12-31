#!/usr/bin/env bash
# Run after the two workspaces have been prepared and built.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
for patch in harness-seatbelt harness-dependencies; do
  git -C upstream/deepseek-harness apply --reverse --check "$PWD/docker/$patch.patch"
done
pnpm check:openapi
pnpm check:boundaries
docker compose config --quiet
docker compose -f docker-compose.app.yml config --quiet
pnpm audit
pnpm --dir upstream/deepseek-harness audit
pnpm --dir upstream/deepseek-harness exec vitest run scripts/primary-runtime/prepare.spec.ts
pnpm test:databases
