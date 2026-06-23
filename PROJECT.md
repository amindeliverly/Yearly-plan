# Google Workspace Admin & License Management System
### Complete Project Documentation

---

## এই System কী?

এটি একটি **Reseller Management Platform** যেখানে আমরা ~1000টি Google Workspace Admin Account পরিচালনা করি। প্রতিটি Admin Account-এ ~20টি License থাকে যা আমরা yearly subscription-এ কিনি। Client রা আমাদের কাছ থেকে Google Workspace নেয়, আমরা তাদের এই Admin Pool থেকে User তৈরি করে দিই।

---

## System Architecture

```
┌─────────────────────────────────────────────────────────┐
│                   Staff Dashboard                        │
│            (Browser - React Frontend)                    │
└────────────────────────┬────────────────────────────────┘
                         │ HTTPS
┌────────────────────────▼────────────────────────────────┐
│                    API Server                            │
│           (Node.js + TypeScript + Express)               │
│                                                          │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌───────────┐  │
│  │  Admin   │ │ License  │ │  Client  │ │Provision  │  │
│  │ Registry │ │ Tracker  │ │  Mgmt    │ │ Engine    │  │
│  └──────────┘ └──────────┘ └──────────┘ └───────────┘  │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌───────────┐  │
│  │ Transfer │ │  Sub.    │ │  Audit   │ │  Notify   │  │
│  │ Module   │ │ Tracker  │ │  Logger  │ │  Service  │  │
│  └──────────┘ └──────────┘ └──────────┘ └───────────┘  │
└────────┬─────────────────────────┬───────────────────────┘
         │                         │
┌────────▼────────┐    ┌───────────▼──────────────────────┐
│   PostgreSQL    │    │        BullMQ Workers             │
│   Database      │    │   (Background Job Queue)          │
└────────┬────────┘    └───────────┬──────────────────────┘
         │                         │
         │             ┌───────────▼──────────────────────┐
         │             │       Redis Cache                 │
         │             │  (Job Queue + Token Cache)        │
         │             └───────────┬──────────────────────┘
         │                         │
         │             ┌───────────▼──────────────────────┐
         │             │     Credential Vault              │
         │             │  (HashiCorp Vault / AWS Secrets)  │
         │             │    মাত্র ১টি Service Account Key  │
         │             └───────────┬──────────────────────┘
         │                         │
         │             ┌───────────▼──────────────────────┐
         └─────────────►     Google Admin SDK              │
                       │  Directory API + License API      │
                       │   (1000 Separate Admin Accounts)  │
                       └──────────────────────────────────┘
```

---

## Project Folder Structure

```
admin-license-system/
│
├── backend/                          # Node.js API Server
│   ├── prisma/
│   │   └── schema.prisma             # সমস্ত Database Table Definition
│   │
│   ├── src/
│   │   ├── index.ts                  # Server Entry Point
│   │   ├── app.ts                    # Express App Setup
│   │   │
│   │   ├── lib/                      # Core Utilities
│   │   │   ├── credentialVault.ts    # Vault থেকে Service Account Key আনা
│   │   │   ├── googleApiClient.ts    # Google API Client Pool (LRU Cache)
│   │   │   ├── rateLimiter.ts        # Google API Rate Limiter
│   │   │   ├── database.ts           # Prisma DB Connection
│   │   │   └── redis.ts              # Redis Connection
│   │   │
│   │   ├── modules/
│   │   │   ├── auth/                 # Staff Login (Google OAuth2 + JWT)
│   │   │   │   ├── auth.controller.ts
│   │   │   │   ├── auth.service.ts
│   │   │   │   └── auth.middleware.ts
│   │   │   │
│   │   │   ├── admins/               # Admin Account Registry
│   │   │   │   ├── admin.controller.ts
│   │   │   │   ├── admin.service.ts
│   │   │   │   └── admin.routes.ts
│   │   │   │
│   │   │   ├── licenses/             # License Tracking
│   │   │   │   ├── license.controller.ts
│   │   │   │   ├── license.service.ts
│   │   │   │   └── license.routes.ts
│   │   │   │
│   │   │   ├── clients/              # Client Management
│   │   │   │   ├── client.controller.ts
│   │   │   │   ├── client.service.ts
│   │   │   │   └── client.routes.ts
│   │   │   │
│   │   │   ├── provisioning/         # Provision / Deprovision
│   │   │   │   ├── provisioning.controller.ts
│   │   │   │   ├── provisioningEngine.ts   # Smart Admin Selection
│   │   │   │   ├── deprovisioningEngine.ts
│   │   │   │   └── provisioning.routes.ts
│   │   │   │
│   │   │   ├── transfer/             # Admin Transfer Module
│   │   │   │   ├── transfer.controller.ts
│   │   │   │   ├── transfer.service.ts
│   │   │   │   └── transfer.routes.ts
│   │   │   │
│   │   │   ├── subscriptions/        # Subscription Tracking
│   │   │   │   ├── subscription.controller.ts
│   │   │   │   ├── subscription.service.ts
│   │   │   │   └── subscription.routes.ts
│   │   │   │
│   │   │   ├── notifications/        # Alert & Reminder System
│   │   │   │   ├── notification.service.ts
│   │   │   │   └── notification.routes.ts
│   │   │   │
│   │   │   └── audit/                # Audit Log
│   │   │       ├── audit.service.ts
│   │   │       └── audit.routes.ts
│   │   │
│   │   └── workers/                  # Background Job Workers
│   │       ├── licenseSyncWorker.ts  # প্রতি 30 মিনিটে License Sync
│   │       ├── provisionWorker.ts    # User Create/Delete Jobs
│   │       └── notificationWorker.ts # Email/Slack পাঠানো
│   │
│   ├── .env                          # Environment Variables
│   ├── package.json
│   └── tsconfig.json
│
├── frontend/                         # React Dashboard
│   ├── src/
│   │   ├── pages/
│   │   │   ├── LicenseInventory.tsx  # সব Admin-এর License দেখা
│   │   │   ├── ClientList.tsx        # Client List
│   │   │   ├── NewClient.tsx         # নতুন Client যোগ করা
│   │   │   ├── CancelClient.tsx      # Cancellation Form
│   │   │   ├── TransferClient.tsx    # Admin Transfer
│   │   │   ├── JobQueue.tsx          # Job Queue Monitor
│   │   │   ├── AuditLog.tsx          # Activity Feed
│   │   │   └── Renewals.tsx          # Renewal Calendar
│   │   │
│   │   ├── components/               # Reusable UI Components
│   │   ├── hooks/                    # Custom React Hooks
│   │   └── api/                      # API Call Functions
│   │
│   ├── package.json
│   └── vite.config.ts
│
├── docker-compose.yml                # Local Development Setup
├── nginx.conf                        # Production Reverse Proxy
└── PROJECT.md                        # এই ফাইলটি
```

---

## Database Tables (সম্পূর্ণ বিবরণ)

### 1. `admin_accounts` — Admin Account Registry
1000টি Google Workspace Admin Account-এর তথ্য সংরক্ষণ করে।

| Column | Type | কী কাজ করে |
|---|---|---|
| `id` | UUID | Primary Key |
| `display_name` | Text | Internal নাম যেমন "Admin-Pool-042" |
| `primary_email` | Text | Admin-এর Google email |
| `customer_id` | Text | Google-এর Customer ID (Google sync থেকে আসে) |
| `domain` | Text | Admin-এর primary domain (`primary_email` থেকে derive হয়) |
| `impersonation_email` | Text | API call-এ `sub` হিসেবে ব্যবহার হয় (admin-এর super admin email) |
| `project_name` | Text | কোন project-এ এই admin ব্যবহার হচ্ছে |
| `project_sheet` | Text | ওই project-এর sheet-এর URL |
| `password` | Text | Admin account-এর password (শুধু admin/super_admin reveal করতে পারে) |
| `provider` | Text | কার কাছ থেকে এই admin কেনা হয়েছে |
| `admin_created_at` | DateTime | Admin কবে তৈরি/কেনা হয়েছে (CSV থেকে দেওয়া) |
| `status` | Enum | active / suspended / decommissioned |
| `total_licenses` | Int | মোট License সংখ্যা (সাধারণত 20) |
| `license_synced_at` | DateTime | শেষবার License count sync হয়েছিল কখন |
| `sku_id` / `product_id` | Text | Workspace SKU (খালি থাকলে env default ব্যবহার হয়) |

---

### 2. `license_snapshots` — License Count History
প্রতি 30 মিনিটে প্রতিটি Admin-এর License count snapshot নেওয়া হয়।

| Column | Type | কী কাজ করে |
|---|---|---|
| `admin_account_id` | UUID | কোন Admin-এর snapshot |
| `snapshot_time` | DateTime | কখন নেওয়া হয়েছে |
| `total_licenses` | Int | মোট License |
| `used_licenses` | Int | ব্যবহৃত License |
| `free_licenses` | Int | খালি License (total - used) |
| `source` | Enum | api_sync / manual_override |

**`current_license_status` Materialized View:** প্রতিটি Admin-এর সর্বশেষ snapshot দেখায় — Dashboard-এ real-time license count দেখার জন্য ব্যবহার হয়।

---

### 3. `clients` — Client Registry
সব Client-এর তথ্য। প্রতিটি Client একটি Admin-এর সাথে যুক্ত।

| Column | Type | কী কাজ করে |
|---|---|---|
| `id` | UUID | Primary Key |
| `full_name` | Text | Client-এর নাম |
| `email` | Text | Client-এর email |
| `company_name` | Text | Company নাম |
| `phone` | Text | ফোন নম্বর |
| `assigned_admin_id` | UUID | কোন Admin-এ এই Client আছে (FK) |
| `google_user_id` | Text | Google Directory-তে User ID |
| `primary_domain` | Text | Client-এর domain |
| `status` | Enum | active / suspended / cancelled / transferred |
| `provisioned_at` | DateTime | কখন তৈরি হয়েছে |
| `cancelled_at` | DateTime | কখন cancel হয়েছে |

---

### 4. `client_domains` — Domain Mapping
কোন domain কোন Admin-এ আছে এটি track করে। Cancellation-এ এই table-ই ব্যবহার হয়।

| Column | Type | কী কাজ করে |
|---|---|---|
| `client_id` | UUID | কোন Client-এর domain |
| `admin_account_id` | UUID | কোন Admin-এ এই domain আছে |
| `domain` | Text | Domain name (e.g. "clientbusiness.com") |
| `is_primary` | Bool | Primary domain কিনা |
| `google_domain_id` | Text | Google-এর Domain Resource ID |
| `removed_at` | DateTime | NULL মানে এখনও active |

---

### 5. `subscriptions` — Subscription Tracker
Admin Account-এর এবং Client-এর subscription renewal track করে।

| Column | Type | কী কাজ করে |
|---|---|---|
| `entity_type` | Enum | admin_account অথবা client |
| `entity_id` | UUID | যেই Admin বা Client-এর subscription |
| `subscription_type` | Text | Google Workspace Plan নাম |
| `start_date` | Date | শুরুর তারিখ |
| `end_date` | Date | শেষের তারিখ |
| `renewal_date` | Date | Renewal-এর তারিখ |
| `cost_per_seat` | Decimal | প্রতি seat-এর দাম |
| `status` | Enum | active / expired / cancelled / pending_renewal |
| `auto_renew` | Bool | Auto renew চালু কিনা |

---

### 6. `provisioning_jobs` — Job Tracker
প্রতিটি Provision/Deprovision/Transfer operation একটি Job হিসেবে track হয়।

| Column | Type | কী কাজ করে |
|---|---|---|
| `job_type` | Enum | provision / deprovision / transfer / license_sync |
| `status` | Enum | pending / running / completed / failed / rolled_back |
| `client_id` | UUID | কোন Client-এর জন্য |
| `source_admin_id` | UUID | কোন Admin থেকে |
| `target_admin_id` | UUID | কোন Admin-এ |
| `initiated_by` | UUID | কোন Staff করেছে |
| `payload` | JSON | Input parameter |
| `result` | JSON | API response বা error details |
| `retry_count` | Int | কতবার retry হয়েছে |

---

### 7. `audit_logs` — Immutable Activity Log
সিস্টেমের প্রতিটি action এখানে লেখা হয়। **Delete বা Update করা যাবে না।**

| Column | Type | কী কাজ করে |
|---|---|---|
| `event_type` | Text | যেমন "client.provisioned", "license.synced" |
| `actor_type` | Enum | staff / system / api |
| `actor_email` | Text | কে করেছে |
| `target_label` | Text | কার উপর করা হয়েছে (domain বা client নাম) |
| `admin_account_id` | UUID | কোন Google Admin ব্যবহার হয়েছে |
| `ip_address` | Text | কোন IP থেকে |
| `payload` | JSON | সম্পূর্ণ before/after state |
| `severity` | Enum | info / warning / error / critical |

---

### 8. `staff_users` — Staff Login
Dashboard-এ login করার জন্য Staff user table।

| Role | কী করতে পারে |
|---|---|
| `super_admin` | সবকিছু |
| `admin` | Provision, Deprovision, Transfer |
| `support` | Client দেখা, Cancel করা |
| `read_only` | শুধু দেখা |

---

## Google API Integration — বিস্তারিত

### Service Account এবং Domain-Wide Delegation কীভাবে কাজ করে

**একটিই Service Account, 1000টি Admin।**

```
আমাদের Central GCP Project
        │
        └── একটি মাত্র Service Account (১টি Private Key)
                    │
        ┌───────────┼──────────────────────┐
        ▼           ▼                      ▼
  Admin #1-এ    Admin #2-এ   ...    Admin #1000-এ
  DWD Grant     DWD Grant           DWD Grant
  (একবার       (একবার               (একবার
   করলেই হয়)   করলেই হয়)            করলেই হয়)
```

**কীভাবে DWD কাজ করে:**
প্রতিটি Admin-এর Google Workspace Console-এ একবার এই Service Account-এর `client_id` যোগ করতে হবে। তারপর API call করার সময় JWT-তে `sub` field-এ সেই Admin-এর email দিলেই সেই Admin-এর হয়ে কাজ হবে।

```
JWT Payload:
{
  "iss": "our-service@gcp-project.iam.gserviceaccount.com",
  "sub": "admin@pool-042.com",    ← শুধু এটা বদলালেই ভিন্ন Admin
  "scope": "admin.directory.user ...",
  "aud": "https://oauth2.googleapis.com/token"
}
```

**Vault-এ মাত্র একটি Secret:**
```
secret/google-workspace/service-account-key  ← সব Admin-এর জন্য একই key
```

### Credential Vault Adapter কীভাবে কাজ করে

```
API Call আসলো: "Admin-042-এর হয়ে User তৈরি করো"
        │
        ▼
Token Cache চেক করো (admin email দিয়ে key করা)
        │
   ┌────┴─────┐
   │ Cache-এ  │
   │ Valid    │
   │ Token?   │
   └────┬─────┘
        │ NO                    YES
        ▼                        ▼
Vault থেকে Service         Cached Token দিয়ে
Account Key আনো            সরাসরি API Call
(সবার জন্য একই key)
        │
        ▼
JWT তৈরি করো
  sub = "admin@pool-042.com"   ← এই Admin-এর email
        │
        ▼
Google Token Endpoint থেকে
Access Token নাও
        │
        ▼
Token Cache-এ রাখো
(key: admin email, TTL: 55 min)
        │
        ▼
Google API Call করো
```

### প্রতিটি Admin-এ যে Scopes দেওয়া থাকবে

| Scope | কাজ |
|---|---|
| `admin.directory.user` | User তৈরি এবং delete |
| `admin.directory.domain` | Domain যোগ এবং সরানো |
| `admin.directory.customer` | Customer তথ্য |
| `apps.licensing` | License assign এবং revoke |
| `siteverification` | Domain verification |

---

## Core Workflows — ধাপে ধাপে

### Workflow 1: নতুন Client Provision করা

```
Step 1: Staff নতুন order form পূরণ করে
        → Client name, email, domain, plan select করে

Step 2: System Validate করে
        → এই domain কি already আছে? → থাকলে error
        → এই email কি already আছে? → থাকলে error

Step 3: Smart Admin Selection
        → current_license_status view query করে
        → সবচেয়ে বেশি free license আছে এমন Admin খোঁজে
        → যদি কোনো Admin-এ free license না থাকে
           → Super Admin-কে alert পাঠায়, order reject করে

Step 4: Job তৈরি হয়
        → provisioning_jobs table-এ entry হয় (status: pending)
        → BullMQ queue-এ পাঠানো হয়

Step 5: Background Worker execute করে
        a. Vault থেকে Service Account Key নেয় (সবার জন্য একই)
           → sub = selected Admin-এর impersonation_email
        b. Google Directory API: User তৈরি করে
              POST /admin/directory/v1/users
              { primaryEmail, name, tempPassword, changePasswordAtNextLogin: true }
        c. Enterprise License API: License assign করে
              POST /apps/licensing/v1/product/{sku}/user
        d. Directory API: Domain যোগ করে
              POST /admin/directory/v1/customer/{id}/domains

Step 6: সফল হলে
        → clients table-এ entry হয়
        → client_domains table-এ entry হয়
        → subscriptions table-এ entry হয়
        → license_snapshots update হয় (free count কমে)
        → Job status: completed

Step 7: কোনো step fail হলে
        → Completed steps reverse order-এ rollback হয়
        → Job status: failed
        → Staff-কে alert পাঠানো হয়

Step 8: Audit log লেখা হয়
        → "client.provisioned" event with actor, domain, admin_account_id
```

---

### Workflow 2: Client Cancel করা (Deprovisioning)

```
Step 1: Staff cancellation form-এ domain লেখে
        → e.g. "clientbusiness.com"

Step 2: Domain Lookup
        → client_domains WHERE domain = "clientbusiness.com" AND removed_at IS NULL
        → পাওয়া গেলে: client নাম, assigned admin, google_domain_id
        → না পাওয়া গেলে: "Domain not found" error

Step 3: Confirmation Screen দেখানো হয়
        → Client name, email, domain, provisioned date দেখায়
        → Staff অবশ্যই confirm করতে হবে

Step 4: 15 মিনিটের Undo Window
        → Client status: cancelled (soft cancel)
        → 15 মিনিটের মধ্যে undo করা যাবে
        → তারপর job execute হবে

Step 5: Background Worker execute করে
        a. Service Account Key নিয়ে, sub = এই Admin-এর impersonation_email
           → Enterprise License API: License revoke করে
        b. Directory API: User delete করে
              DELETE /admin/directory/v1/users/{userKey}
        c. Directory API: Domain remove করে
              DELETE /admin/directory/v1/customer/{id}/domains/{domain}

Step 6: সফল হলে
        → client_domains.removed_at = NOW()
        → clients.cancelled_at = NOW(), status = 'cancelled'
        → subscriptions.status = 'cancelled'
        → license count বাড়ে (free license ফেরত আসে)
        → Job status: completed

Step 7: Fail হলে
        → Staff-কে manual cleanup-এর জন্য alert
        → Job-এ error details সংরক্ষিত থাকে

Step 8: Audit log
        → "client.deprovisioned" event
```

---

### Workflow 3: Client-কে নিজস্ব Admin দেওয়া (Transfer)

```
দুটি Phase-এ কাজ হয়:

PHASE 1 — নতুন Admin-এ সব তৈরি করো (পুরানো Admin-এ এখনো আছে)
        a. Target Admin-এ User তৈরি করো (same email/domain)
        b. Client-এর domain target Admin-এ যোগ করো
        c. Client-এর User-কে Super Admin করো
              PATCH /admin/directory/v1/users/{userKey} → { makeAdmin: true }
        d. Verify করো client login করতে পারছে কিনা

PHASE 2 — পুরানো Admin থেকে সব সরাও (Phase 1 সফল হলে তবেই)
        e. Source Admin থেকে Domain remove করো
        f. Source Admin থেকে User delete করো
        g. Source Admin-এর license free হয়

Update হয়:
        → clients.assigned_admin_id = target admin
        → client_domains.admin_account_id = target admin
        → clients.status = 'transferred'

Audit log:
        → "client.transferred" with source + target admin IDs

** Phase 1 সফল হয়ে Phase 2 fail হলে কী হবে? **
        → provisioning_jobs-এর payload-এ partial completion state থাকে
        → System detect করে client দুটি admin-এ আছে
        → Staff-কে alert করে manual resolution-এর জন্য
```

---

### Workflow 4: License Sync (প্রতি 30 মিনিটে)

```
Scheduler trigger করে (BullMQ Cron)
        │
        ▼
1000টি Active Admin-এর ID queue-এ পাঠানো হয়
        │
        ▼
50টি Worker simultaneously কাজ করে (concurrency: 50)
        │
প্রতিটি Worker:
        a. Vault থেকে Service Account Key আনে
           → sub = এই Admin-এর impersonation_email
        b. Enterprise License API: সব assigned users list করে
        c. Count করে কতটি license use হচ্ছে
        d. license_snapshots table-এ নতুন row insert করে
        e. Check করে: free_licenses <= threshold?
           → YES → notification queue-এ পাঠায়
        │
        ▼
সব 1000 admin sync শেষে:
        → current_license_status materialized view refresh হয়
        → Dashboard update হয়

মোট সময়: ~40 সেকেন্ড (1000 admin ÷ 50 concurrent × ~2 sec each)
```

---

### Workflow 5: Renewal Reminder (প্রতিদিন সকাল 8টায়)

```
Daily scheduler চলে
        │
Client Subscriptions:
        → SELECT * FROM subscriptions
          WHERE renewal_date BETWEEN NOW() AND NOW() + 30 days
          AND status = 'active' AND entity_type = 'client'
        → Duplicate check (notification_log দেখে)
        → Email/Slack: "Client X এর subscription [তারিখ]-এ renew হবে"

Admin Account Subscriptions (Higher Priority):
        → 60 দিন আগে alert
        → 30 দিন আগে alert
        → 7 দিন আগে alert
        → কারণ: একটি Admin expire হলে ~20 Client affected হবে
```

---

## Dashboard — কোন Page কী দেখায়

### License Inventory Page
- সব 1000 Admin-এর table
- প্রতিটির জন্য: মোট seats, ব্যবহৃত, **খালি**, শেষ sync সময়
- Color coding:
  - 🔴 **Red**: 0-2 free license (critical)
  - 🟡 **Amber**: 3-5 free license (low)
  - 🟢 **Green**: 6+ free license (healthy)
- Manual sync button (যেকোনো সময় sync করা যাবে)

### Client List Page
- Searchable, paginated client table
- প্রতিটির: নাম, domain, assigned admin, status, renewal date
- Quick action: View Details | Cancel | Transfer

### New Client Page
- Order form: client info + domain + plan
- System automatically দেখায় কোন Admin-এ যাবে (most free licenses)
- Submit করলে provisioning job শুরু হয়

### Cancel Client Page
- Domain input field
- Domain enter করলে client details আসে
- Confirm button → 15 মিনিটের undo window → তারপর delete

### Job Queue Page
- Pending / Running / Failed jobs real-time দেখা
- Failed job-এর error details expand করে দেখা যায়
- Retry button for failed jobs

### Activity Feed Page
- শেষ 50টি audit log event
- কে করেছে, কী করেছে, কার উপর, কখন

### Renewal Calendar Page
- আগামী 90 দিনের client ও admin subscription renewal timeline
- Color: client renewal vs admin account renewal

---

## Environment Variables (.env)

```
# Database
DATABASE_URL=postgresql://user:pass@localhost:5432/admin_license_db

# Redis
REDIS_URL=redis://localhost:6379

# Google Service Account (মাত্র একটি — সব Admin-এর জন্য)
# Option 1: Vault
VAULT_ADDR=https://vault.yourdomain.com
VAULT_TOKEN=your-vault-token
VAULT_SECRET_PATH=secret/google-workspace/service-account-key
# Option 2: Local JSON file (development-এ)
GOOGLE_SERVICE_ACCOUNT_KEY_PATH=/secrets/service-account.json

# Google OAuth2 (Staff Login-এর জন্য)
GOOGLE_CLIENT_ID=your-google-client-id
GOOGLE_CLIENT_SECRET=your-google-client-secret
GOOGLE_REDIRECT_URI=https://yourdomain.com/auth/callback

# JWT
JWT_SECRET=your-long-random-secret
JWT_EXPIRES_IN=8h

# Notifications
SMTP_HOST=smtp.gmail.com
SMTP_USER=noreply@yourdomain.com
SMTP_PASS=your-app-password
SLACK_WEBHOOK_URL=https://hooks.slack.com/...

# App
PORT=3000
NODE_ENV=production
FRONTEND_URL=https://dashboard.yourdomain.com
```

---

## Setup Guide (Local Development)

### Prerequisites
- Node.js 20+
- PostgreSQL 15+
- Redis 7+
- Docker (optional but recommended)

### Step 1: Docker দিয়ে Database ও Redis চালু করা
```bash
docker-compose up -d postgres redis
```

### Step 2: Backend Setup
```bash
cd backend
npm install
cp .env.example .env        # .env ফাইলে values দাও
npx prisma migrate dev       # Database tables তৈরি হবে
npx prisma db seed           # Initial data (optional)
npm run dev                  # Server চালু (port 3000)
```

### Step 3: Frontend Setup
```bash
cd frontend
npm install
npm run dev                  # Dashboard চালু (port 5173)
```

### Step 4: Worker চালু করা
```bash
cd backend
npm run worker:license-sync  # License sync worker
npm run worker:provision     # Provision/Deprovision worker
npm run worker:notification  # Notification worker
```

---

## Production Deployment

```
Internet
    │
    ▼
Nginx (TLS Termination + Rate Limiting)
    │
    ├──► Frontend (React Build — Static Files)
    │
    └──► API Server (Node.js — 2-4 instances)
             │
             ├──► PostgreSQL (Primary + Read Replica)
             ├──► Redis (Cache + Job Queue)
             ├──► BullMQ Workers (2-4 processes)
             └──► HashiCorp Vault (Credential Storage)
```

---

## Security Checklist

- [ ] একটিমাত্র Service Account Key — Vault-এ সংরক্ষিত, database বা .env-এ নয়
- [ ] প্রতিটি Admin Workspace-এ DWD grant করা আছে (একবারই করতে হয়)
- [ ] সব API endpoint-এ JWT authentication mandatory
- [ ] Destructive operations (cancel, delete, transfer)-এ staff confirmation required
- [ ] Cancellation-এ 15 মিনিটের undo window আছে
- [ ] Audit log append-only (database trigger দিয়ে delete prevent করা)
- [ ] Database application user-এর DROP permission নেই
- [ ] HTTPS mandatory in production
- [ ] Staff IP allowlisting (optional কিন্তু recommended)
- [ ] Google service account scopes minimum necessary
- [ ] Vault access লগ করা হচ্ছে

---

## Recommended Build Order

### Phase 1 — Foundation (Week 1-2)
- [ ] Database schema + Prisma migrations
- [ ] Credential Vault Adapter
- [ ] Google API Client Pool (LRU cache + rate limiter)
- [ ] Staff authentication (Google OAuth2 + JWT + RBAC)

### Phase 2 — Core Operations (Week 3-4)
- [ ] Admin Registry CRUD (1000 admin নিবন্ধন)
- [ ] License Sync Worker (BullMQ + Enterprise License API)
- [ ] License Inventory Dashboard

### Phase 3 — Client Management (Week 5-6)
- [ ] Client Registry CRUD
- [ ] Provisioning Engine (smart selection + user creation)
- [ ] Deprovisioning Engine (domain lookup + deletion)
- [ ] Client List + Provisioning Queue Dashboard

### Phase 4 — Advanced Features (Week 7-8)
- [ ] Admin Transfer Module (two-phase + super admin grant)
- [ ] Subscription Tracker + Renewal Reminder scheduler
- [ ] Notification Service (email + Slack)
- [ ] Audit Log Dashboard

### Phase 5 — Polish (Week 9-10)
- [ ] Dashboard analytics (license utilization trends)
- [ ] Bulk import tool (existing clients/admins onboarding)
- [ ] Load testing
- [ ] Production deployment

---

## Key Technical Decisions

| সিদ্ধান্ত | কারণ |
|---|---|
| একটি Service Account, 1000 Admin | DWD-এর `sub` claim বদলালেই ভিন্ন Admin-এ কাজ হয়; key manage করা অনেক সহজ |
| Service Account Key Vault-এ | .env বা DB-তে রাখলে breach risk; Vault-এ সবচেয়ে secure |
| Async job queue (BullMQ) | Google API call synchronous করা যাবে না; retry দরকার |
| Two-phase transfer | Phase 1 success + Phase 2 fail হলে data loss না হয় |
| Materialized view for license status | 1000 admin-এর latest snapshot real-time query করা slow হবে |
| 15-minute undo window | Accidental cancellation থেকে রক্ষা |
| Append-only audit log | Compliance + forensics-এর জন্য tamper-proof log |
| Per-admin rate limiter | Google-এর 10 req/sec limit respect করতে |

---

*Last updated: May 2026*
