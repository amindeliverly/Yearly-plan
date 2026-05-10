# Admin & License Management System

Reseller management platform for ~1000 Google Workspace admin accounts. Provisions clients into the admin pool with most free licenses, deprovisions on cancellation by domain lookup, and supports transferring clients to their own admin with super-admin access.

See [PROJECT.md](PROJECT.md) for full architecture documentation.

---

## Quick Start (Local Development)

### Prerequisites
- Node.js 20+
- Docker (for Postgres + Redis)
- A Google Cloud Service Account with Domain-Wide Delegation granted in your admin workspaces
- Google OAuth2 client (for staff sign-in)

### 1. Boot the dependencies
```bash
docker compose up -d postgres redis
```

### 2. Configure backend
```bash
cd backend
cp .env.example .env       # fill in values
# Place your service account JSON at the path you set in
# GOOGLE_SERVICE_ACCOUNT_KEY_PATH (e.g. ../secrets/service-account.json)
npm install
npx prisma migrate dev --name init
psql "$DATABASE_URL" -f prisma/migrations/sql/audit_log_immutable.sql
npx prisma db seed
```

### 3. Run backend & workers
```bash
# Terminal 1 — API
npm run dev

# Terminal 2 — workers (license sync + provision + notifications)
npm run workers
```

### 4. Run frontend
```bash
cd frontend
npm install
npm run dev    # http://localhost:5173
```

---

## How It Works

The system is built around a single Google Cloud Service Account that has Domain-Wide Delegation granted in every one of the ~1000 admin workspaces. To act on behalf of a particular admin, the API client mints a JWT with `sub` set to that admin's `impersonation_email` — same key, different subject.

- `backend/src/lib/credentialVault.ts` — loads the one service account key from Vault or local file
- `backend/src/lib/googleApiClient.ts` — caches per-admin OAuth tokens (LRU, 200 entries, 55-min TTL)
- `backend/src/lib/rateLimiter.ts` — Redis token bucket per impersonation email (8 req/sec)
- `backend/src/modules/provisioning/provisioningEngine.ts` — smart admin selection + 3-step rollback
- `backend/src/modules/provisioning/deprovisioningEngine.ts` — domain lookup + 15-minute undo window
- `backend/src/modules/transfer/transfer.service.ts` — two-phase: build target → tear down source
- `backend/src/workers/licenseSyncWorker.ts` — every 30 minutes, sync 1000 admins (50 in parallel)
- `backend/src/workers/notificationWorker.ts` — daily renewal reminders + low-license alerts

All Google API operations are audit-logged to an append-only `audit_logs` table (DB triggers block UPDATE/DELETE).

---

## Operational Runbook

| Need | Command / Action |
|---|---|
| Onboard new admin pool | POST `/api/admins` (super_admin only) |
| Manually sync one admin's licenses | POST `/api/licenses/admin/:id/sync` |
| Trigger sweep of all admins | POST `/api/licenses/sync-all` |
| Provision client | POST `/api/provisioning/provision` |
| Cancel client by domain | POST `/api/provisioning/deprovision` |
| Undo a pending cancellation | POST `/api/provisioning/jobs/:jobId/cancel` |
| Transfer client to own admin | POST `/api/transfer` |
| Audit trail | GET `/api/audit?limit=200` |

---

## Production Deployment

```bash
docker compose up -d --build
# Then point your TLS-terminating Nginx at the `frontend` and `backend` services.
# Use the included `nginx.conf` at the repo root as the reverse proxy template.
```

Set production env vars:
- `NODE_ENV=production`
- `CREDENTIAL_SOURCE=vault` and Vault address/token
- A long random `JWT_SECRET`
- Real SMTP + Slack credentials
- `CORS_ORIGINS` set to your dashboard's public URL

---

## Tech Stack

- **Backend**: Node.js 20 · TypeScript · Express · Prisma · BullMQ
- **Database**: PostgreSQL 15 (with materialized view for license status)
- **Queue / Cache**: Redis 7
- **Frontend**: React 18 · TanStack Query · Tailwind CSS · Vite
- **Google APIs**: Directory v1 · Enterprise License Manager v1
- **Secrets**: HashiCorp Vault (production) / local JSON (dev)
- **Auth**: Google OAuth2 → JWT (8h)
