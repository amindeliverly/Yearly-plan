#!/bin/zsh
# QA run (independent of the builder's run.mts): recreate the QA scratch DB, flush
# redis db 9, run qa-run.mts. Local only; every non-localhost request is blocked inside.
set -e
T="${0:A:h}"
# the repo this suite lives in (backend/tests/regression/<harness>), unless ALMS_REPO says otherwise
: "${ALMS_REPO:=${T:h:h:h:h}}"
export ALMS_REPO
B="$ALMS_REPO/backend"
export DATABASE_URL="postgresql://$(whoami)@localhost:5432/alms_scratch_handover_qa"
psql postgres -qc "DROP DATABASE IF EXISTS alms_scratch_handover_qa" -c "CREATE DATABASE alms_scratch_handover_qa" 2>/dev/null
cd "$B"
npx prisma migrate deploy >/dev/null 2>&1
psql "$DATABASE_URL" -q -f prisma/sql/audit_log_immutable.sql 2>/dev/null
psql "$DATABASE_URL" -q -f prisma/sql/order_user_email_partial_unique.sql 2>/dev/null
redis-cli -n 9 flushdb >/dev/null
set +e
REDIS_URL="redis://localhost:6379/9" CREDENTIAL_SOURCE=file GOOGLE_SERVICE_ACCOUNT_KEY_PATH="$T/fake-key.json" \
  LICENSE_SYNC_CRON="0 3 1 1 *" NODE_ENV=test LOG_LEVEL=${LOG_LEVEL:-fatal} JWT_SECRET=test-secret-test-secret-test-secret-32 \
  npx tsx "$T/qa-run.mts" > "$T/${QA_OUT:-qa-out.txt}" 2>&1
RC=$?
echo "exit $RC"
exit $RC
