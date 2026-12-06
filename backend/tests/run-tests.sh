#!/bin/zsh
# Runs every backend/tests/**/*.test.ts on a fresh scratch database.
# Usage: [TEST_DB=name TEST_REDIS_DB=n] tests/run-tests.sh [pattern]   (pattern filters test file paths)
set -u
cd "$(dirname "$0")/.."
source tests/env.sh
psql postgres -qc "DROP DATABASE IF EXISTS $TEST_DB" -c "CREATE DATABASE $TEST_DB" >/dev/null || exit 2
npx prisma migrate deploy >/dev/null 2>&1 || { echo "migrate failed"; exit 2; }
redis-cli -n "${TEST_REDIS_DB:-11}" flushdb >/dev/null
fail=0
for f in $(find tests -name "*.test.ts" | sort); do
  if [[ -n "${1:-}" && "$f" != *"$1"* ]]; then continue; fi
  echo "### $f"
  out=$(npx tsx "$f" 2>&1); rc=$?
  echo "$out" | grep -E "^(FAIL|ALL PASSED|[0-9]+ FAILED)|Error" | head -40
  verdict=$(echo "$out" | grep -E "^(ALL PASSED|[0-9]+ FAILED)" | tail -1)
  if [[ $rc != 0 || -z "$verdict" || "$verdict" == *FAILED* ]]; then fail=1; echo "   -> FAILED (exit $rc)"; fi
done
psql postgres -qc "DROP DATABASE IF EXISTS $TEST_DB" >/dev/null
if (( fail )); then echo "== OVERALL: FAILED"; exit 1; fi
echo "== OVERALL: ALL PASSED"
