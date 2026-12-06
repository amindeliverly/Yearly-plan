#!/bin/zsh
# Re-check of the reviewer's probes against the fixed code (copy; scratch DB alms_scratch_review2, Redis db 12).
set -e
T="${0:A:h}"
# the repo this suite lives in (backend/tests/regression/<harness>), unless ALMS_REPO says otherwise
: "${ALMS_REPO:=${T:h:h:h:h}}"
export ALMS_REPO
B="$ALMS_REPO/backend"
cat "$T/base.mts" "$T/sections.mts" > "$T/review.mts"
export DATABASE_URL="postgresql://$(whoami)@localhost:5432/alms_scratch_review2"
psql postgres -qc "DROP DATABASE IF EXISTS alms_scratch_review2" -c "CREATE DATABASE alms_scratch_review2" 2>/dev/null
cd "$B"
npx prisma migrate deploy >/dev/null 2>&1
psql "$DATABASE_URL" -q -f prisma/sql/audit_log_immutable.sql 2>/dev/null
psql "$DATABASE_URL" -q -f prisma/sql/order_user_email_partial_unique.sql 2>/dev/null
redis-cli -n 12 flushdb >/dev/null
set +e
REDIS_URL="redis://localhost:6379/12" CREDENTIAL_SOURCE=file GOOGLE_SERVICE_ACCOUNT_KEY_PATH="$T/fake-key.json" POOL_LOCK_WAIT_MS=2000 \
  LICENSE_SYNC_CRON="0 3 1 1 *" NODE_ENV=test LOG_LEVEL=fatal JWT_SECRET=test-secret-test-secret-test-secret-32 \
  npx tsx "$T/review.mts" > "$T/out.txt" 2>&1
RC=$?
echo "exit $RC"
psql postgres -qc "DROP DATABASE IF EXISTS alms_scratch_review2" 2>/dev/null
redis-cli -n 12 flushdb >/dev/null
exit $RC
