#!/bin/sh
# Worker entrypoint. Starts its own virtual X display (headed Chrome for the
# primary-domain browser automation needs one) then launches every background
# worker. We start Xvfb ourselves instead of using `xvfb-run` because xvfb-run
# misbehaves as container PID 1 (it never execs the wrapped command).
Xvfb :99 -screen 0 1280x1024x24 -nolisten tcp -ac >/dev/null 2>&1 &
export DISPLAY=:99
sleep 1

pids=""
node dist/workers/licenseSyncWorker.js &      pids="$pids $!"
node dist/workers/provisionWorker.js &        pids="$pids $!"
node dist/workers/notificationWorker.js &     pids="$pids $!"
node dist/workers/billingLifecycleWorker.js & pids="$pids $!"
node dist/workers/domainVerifyWorker.js &     pids="$pids $!"
node dist/workers/migrationWorker.js &         pids="$pids $!"

# Wait only on the workers (not Xvfb) so the container restarts if they die.
wait $pids
