#!/usr/bin/env bash
# Run the connector tests against new, private fixtures on ephemeral loopback ports.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
random_test_value() { node -e 'process.stdout.write(require("node:crypto").randomBytes(16).toString("hex"))'; }
project="boss-tests-$(random_test_value)"
BOSS_AGENT_W3_MYSQL_PASSWORD=$(random_test_value)
BOSS_AGENT_TEST_PG_PASSWORD=$(random_test_value)
export BOSS_AGENT_W3_MYSQL_PASSWORD BOSS_AGENT_TEST_PG_PASSWORD
fixtures() { docker compose --env-file /dev/null -p "$project" -f docker/compose.test.yml "$@"; }
report=$(mktemp)
trap 'rm -f "$report"; fixtures down' EXIT
run_checked_suite() {
  pnpm exec vitest run --reporter=default --reporter=json --outputFile.json="$report" "$@"
  node --input-type=module - "$report" <<'JS'
import { readFileSync } from 'node:fs'
const { numTotalTests, numPassedTests } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
if (!numTotalTests || numPassedTests !== numTotalTests) {
  throw Error(`需要所有测试通过，实际通过 ${numPassedTests}/${numTotalTests}，请检查跳过的用例。`)
}
JS
}
# Measure the latency contract without competing builds, other tests or fixtures.
if (( $# == 0 )); then
  search=tests/knowledge/knowledge-perf.test.ts
  audit=tests/audit/perf.test.ts
  run_checked_suite "$search" "$audit" --maxWorkers=1
  set -- --exclude "$search" --exclude "$audit"
fi
fixtures up -d --wait --wait-timeout 150
fixtures exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -u root -e "CREATE DATABASE retail; CREATE TABLE retail.products (id INT PRIMARY KEY)"'
BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY=$(fixtures exec -T mysql cat /var/lib/mysql/public_key.pem)
export BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY
mysql_address=$(fixtures port mysql 3306)
pg_address=$(fixtures port postgres 5432)
[[ "$mysql_address" =~ ^127\.0\.0\.1:[1-9][0-9]*$ && "$pg_address" =~ ^127\.0\.0\.1:[1-9][0-9]*$ ]]
export BOSS_AGENT_TEST_MYSQL=1 BOSS_AGENT_TEST_POSTGRES=1
export BOSS_AGENT_TEST_MYSQL_PORT="${mysql_address##*:}" BOSS_AGENT_TEST_PG_PORT="${pg_address##*:}"
export BOSS_AGENT_W3_MYSQL_PORT="$BOSS_AGENT_TEST_MYSQL_PORT"
run_checked_suite "$@"
