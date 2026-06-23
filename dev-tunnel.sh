#!/usr/bin/env bash
# Start the full local dev stack and expose it at https://dashboard.annualreachoutly.com
# via the Cloudflare tunnel "alms-dashboard". Re-run anytime (e.g. after a reboot).
#
#   ./dev-tunnel.sh          # start everything
#   ./dev-tunnel.sh stop     # stop everything
#
# Requires: local Postgres (5432) + Redis (6379) running (brew services),
# cloudflared logged into the annualreachoutly.com Cloudflare account.

set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TUNNEL_HOST="dashboard.annualreachoutly.com"
CF_CONFIG="$HOME/.cloudflared/alms-dashboard.yml"
LOGS="/tmp/alms-dev"; mkdir -p "$LOGS"

stop() {
  echo "Stopping backend/frontend/tunnel..."
  lsof -ti:3000,5173 2>/dev/null | xargs kill 2>/dev/null || true
  pkill -f "cloudflared tunnel .*alms-dashboard" 2>/dev/null || true
  echo "Stopped."
}

if [[ "${1:-}" == "stop" ]]; then stop; exit 0; fi

stop; sleep 1

echo "Starting backend (API :3000)..."
( cd "$ROOT/backend" && nohup npm run dev > "$LOGS/backend.log" 2>&1 & )

echo "Starting frontend (Vite :5173, HMR over wss for the tunnel)..."
( cd "$ROOT/frontend" && TUNNEL_HOST="$TUNNEL_HOST" nohup npm run dev > "$LOGS/frontend.log" 2>&1 & )

echo "Starting Cloudflare tunnel -> $TUNNEL_HOST ..."
nohup cloudflared tunnel --config "$CF_CONFIG" run alms-dashboard > "$LOGS/tunnel.log" 2>&1 &

echo "Waiting for the stack to come up..."
for i in $(seq 1 30); do
  b=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:3000/healthz 2>/dev/null || echo 000)
  f=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:5173/ 2>/dev/null || echo 000)
  if [[ "$b" == "200" && ( "$f" == "200" || "$f" == "304" ) ]]; then break; fi
  sleep 1
done

echo
echo "Local:   backend=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/healthz)  frontend=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5173/)"
echo "Public:  https://$TUNNEL_HOST  ->  $(curl -s -o /dev/null -w '%{http_code}' https://$TUNNEL_HOST/ 2>/dev/null || echo 'pending (give the tunnel a few seconds)')"
echo "Logs:    $LOGS/{backend,frontend,tunnel}.log"
echo "Done. Open https://$TUNNEL_HOST"
