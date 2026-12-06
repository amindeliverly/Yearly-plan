#!/bin/zsh
# Re-runs every check: backend tsc+build, frontend tsc+build (skip with SKIP_FRONTEND=1), then the
# builder, QA, QA-connlimit5, QA-rollback (this build's hand-back tasks run by the previous
# build's real worker, d43b921, and the rollback runbook's SQL), records and review-recheck
# harnesses. Sequential: they share Redis db 9. Outputs land in verify-final/*.txt (git-ignored).
# Only one run-all.sh may run at a time.
# Each step prints its exit code and its output's "ALL PASSED / N FAILED" line; the run ends
# with one overall verdict and exits 1 when any step failed (or a harness printed no verdict).
S="${0:A:h:h}"
# The ALMS checkout to test: the repo this suite lives in, unless ALMS_REPO names another tree.
: "${ALMS_REPO:=${S:h:h:h}}"
export ALMS_REPO
R="$ALMS_REPO"
echo "== ALMS_REPO=$R ($(git -C "$R" rev-parse --short HEAD 2>/dev/null)$(git -C "$R" status --porcelain 2>/dev/null | grep -q . && echo ', with uncommitted changes'))"
# the previous builds the rollback and recycle checks run (git archives of d43b921 and 701e310)
"$S/verify-final/setup-builds.sh" || { echo "== could not set up the previous builds"; exit 1; }
L="$S/verify-final"
typeset -a RESULTS
FAILED=0

# step <name> <exit code> [<output file with a verdict line>]
step() {
  local name="$1" rc="$2" out="$3" verdict=""
  if [[ -n "$out" ]]; then
    [[ -f "$out" ]] && verdict=$(grep -E '^(ALL PASSED|[0-9]+ FAILED)' "$out" | tail -1)
    [[ -z "$verdict" ]] && verdict="no verdict line (the harness stopped early)"
  fi
  local line="$name: exit $rc${verdict:+, $verdict}"
  if [[ "$rc" != 0 || "$verdict" == *FAILED* || "$verdict" == no\ verdict* ]]; then
    FAILED=1
    RESULTS+=("FAIL  $line")
  else
    RESULTS+=("ok    $line")
  fi
  echo "   exit $rc${verdict:+ | $verdict}"
}

echo "== backend tsc"; (cd "$R/backend" && npx tsc --noEmit -p . > "$L/backend-tsc.txt" 2>&1); step "backend tsc" $?
echo "== backend build"; (cd "$R/backend" && npm run build > "$L/backend-build.txt" 2>&1); step "backend build" $?
if [[ -z "$SKIP_FRONTEND" ]]; then
  echo "== frontend tsc"; (cd "$R/frontend" && npx tsc --noEmit -p . > "$L/frontend-tsc.txt" 2>&1); step "frontend tsc" $?
  echo "== frontend build"; (cd "$R/frontend" && npx vite build --outDir "$L/frontend-dist" --emptyOutDir > "$L/frontend-build.txt" 2>&1); step "frontend build" $?
fi
echo "== builder harness"; "$S/handover-test/reset-and-run.sh"; rc=$?; cp "$S/handover-test/out.txt" "$L/builder-out.txt"; step "builder harness" $rc "$L/builder-out.txt"
echo "== qa harness"; "$S/handover-test/qa-reset-and-run.sh"; rc=$?; cp "$S/handover-test/qa-out.txt" "$L/qa-out.txt"; step "qa harness" $rc "$L/qa-out.txt"
echo "== qa connlimit 5"; QA_ONLY=connlimit DB_CONNECTION_LIMIT=5 QA_OUT=qa-out-connlimit5.txt "$S/handover-test/qa-reset-and-run.sh"; rc=$?; cp "$S/handover-test/qa-out-connlimit5.txt" "$L/qa-connlimit5.txt"; step "qa connlimit 5" $rc "$L/qa-connlimit5.txt"
echo "== qa rollback (previous build's real worker)"; QA_ONLY=rollback QA_OUT=qa-out-rollback.txt "$S/handover-test/qa-reset-and-run.sh"; rc=$?; cp "$S/handover-test/qa-out-rollback.txt" "$L/qa-rollback.txt"; step "qa rollback" $rc "$L/qa-rollback.txt"
echo "== records harness"; "$S/records-test/reset-and-run.sh"; rc=$?; cp "$S/records-test/out.txt" "$L/records-out.txt"; step "records harness" $rc "$L/records-out.txt"
echo "== review recheck"; "$S/review-recheck/run.sh"; rc=$?; cp "$S/review-recheck/out.txt" "$L/recheck-out.txt"; step "review recheck" $rc "$L/recheck-out.txt"
psql postgres -qc "DROP DATABASE IF EXISTS alms_scratch_handover" -c "DROP DATABASE IF EXISTS alms_scratch_handover_qa" -c "DROP DATABASE IF EXISTS alms_scratch_records" 2>/dev/null
redis-cli -n 9 flushdb >/dev/null
echo "== summary"
for r in "${RESULTS[@]}"; do echo "$r"; done
if (( FAILED )); then
  echo "== OVERALL: FAILED"
  exit 1
fi
echo "== OVERALL: ALL PASSED"
exit 0
