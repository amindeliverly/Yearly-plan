# Regression suite (hand-over, cancel, recycle, records)

The checks that proved the client hand-over and cancel lifecycle (dba889a: 1,398 checks).
Everything runs locally against scratch Postgres databases and Redis db 9/12 with a fake
Google API and a fake browser login; nothing reaches the network.

    backend/tests/regression/verify-final/run-all.sh

- Runs backend tsc + build, frontend tsc + build (SKIP_FRONTEND=1 skips them), then the
  builder, QA, QA connlimit 5, QA rollback, records and review-recheck harnesses, and prints
  one verdict per step and `== OVERALL: ALL PASSED` / `FAILED`.
- Tests the repo it lives in; set ALMS_REPO to test another checkout or worktree.
- The rollback check runs the previous builds' real code (d43b921 and 701e310), unpacked
  with `git archive` into $ALMS_REGRESSION_BUILDS (default $TMPDIR/alms-regression-builds).
- The fake-key.json files are fake service-account keys.

The newer unit tests (DNS accounts, providers, New Order) are in backend/tests/{dns,orders,app}
and run with backend/tests/run-tests.sh.
