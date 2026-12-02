#!/usr/bin/env bash
# One-command deploy to the VPS (dashboard.testdeliverly.xyz; the old
# dashboard.annualreachoutly.com hostname is still routed by the tunnel).
#
#   ./deploy.sh
#
# Syncs the working tree to the VPS, applies any new DB migrations, and
# rebuilds/restarts the Docker stack. Your local .env and the VPS-only
# production .env / tunnel creds are preserved (excluded from the sync).
#
# The app keeps running on the VPS regardless of your Mac — this script is
# only needed when you want to push code changes live.

set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VPS="alms-vps"          # defined in ~/.ssh/config -> root@77.37.45.250
REMOTE="/srv/alms"

echo "==> 1/4  Syncing code to the VPS…"
rsync -az --delete \
  --exclude='.git/' --exclude='node_modules/' --exclude='dist/' \
  --exclude='backend/.env' --exclude='cloudflared/' --exclude='.claude/' \
  --exclude='*.log' --exclude='.DS_Store' \
  "$ROOT/" "$VPS:$REMOTE/"

echo "==> 2/4  Applying DB migrations (idempotent)…"
# --build so the migrate image always includes newly-added migration files.
ssh "$VPS" "cd $REMOTE && docker compose -f docker-compose.yml -f docker-compose.vps.yml run --rm --build migrate"

echo "==> 3/4  Rebuilding & restarting services…"
ssh "$VPS" "cd $REMOTE && docker compose -f docker-compose.yml -f docker-compose.vps.yml up -d --build backend worker frontend cloudflared"

echo "==> 4/4  Health check…"
sleep 3
DASHBOARD_URL="${DASHBOARD_URL:-https://dashboard.testdeliverly.xyz}"
code=$(curl -s -o /dev/null -w '%{http_code}' "$DASHBOARD_URL/" || echo 000)
echo "    $DASHBOARD_URL/ -> $code"
echo "Done. (Tip: 'git push origin main' to keep GitHub in sync.)"
