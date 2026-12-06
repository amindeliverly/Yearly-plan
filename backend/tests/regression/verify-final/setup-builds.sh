#!/bin/zsh
# (Re)creates the two older builds the QA harness imports, as git archives of the ALMS repo
# (read-only git), with node_modules symlinked to "$ALMS_REPO/backend/node_modules":
#   fixers/handback/old-build  = d43b921  (QA_ONLY=rollback: the previous build's worker)
#   fixers/recycle/head-build  = 701e310  (pool_recycle under the build production ran then)
set -e
S="${0:A:h:h}"
# The old builds live outside the repo, so a deploy (rsync of the working tree) never ships them.
: "${ALMS_REGRESSION_BUILDS:=${TMPDIR:-/tmp}/alms-regression-builds}"
export ALMS_REGRESSION_BUILDS
: "${ALMS_REPO:?set ALMS_REPO to the ALMS repo (or a worktree of it)}"
for spec in "d43b921 fixers/handback/old-build" "701e310 fixers/recycle/head-build"; do
  set -- ${=spec}
  C="$1"; D="$ALMS_REGRESSION_BUILDS/$2"
  if [[ ! -f "$D/backend/src/modules/migrations/migration.service.ts" || "$(cat "$D/.commit" 2>/dev/null)" != "$C" ]]; then
    rm -rf "$D"; mkdir -p "$D"
    git -C "$ALMS_REPO" archive "$C" backend/src backend/package.json backend/tsconfig.json | tar -x -C "$D"
    echo "$C" > "$D/.commit"
  fi
  ln -sfn "$ALMS_REPO/backend/node_modules" "$D/backend/node_modules"
done
echo "builds ok: d43b921 -> $ALMS_REGRESSION_BUILDS/fixers/handback/old-build, 701e310 -> $ALMS_REGRESSION_BUILDS/fixers/recycle/head-build (node_modules -> $ALMS_REPO/backend/node_modules)"
