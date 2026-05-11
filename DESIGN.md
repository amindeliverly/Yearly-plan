# DESIGN.md — Admin & License Management System

> Generation guidance for Stitch / design AI: produce a **modern, light, professional SaaS dashboard**.
> **No dark mode.** Light theme only. Generous whitespace. Subtle shadows. Soft rounded corners.

---

## 1. Product Overview

**Product:** Admin & License Management System
**Audience:** Internal staff at a Google Workspace reseller managing ~1000 admin pool accounts.
**Voice:** Operational, calm, data-dense but uncluttered. Think Stripe / Linear / Plain — not Material Design.
**Information density:** Medium-high. Tables are first-class citizens. Avoid oversized hero sections.

---

## 2. Design System

### 2.1 Color tokens (light theme)

```
brand.primary       #4F46E5   indigo-600    — buttons, links, focus rings
brand.primary-hover #4338CA   indigo-700
brand.accent        #06B6D4   cyan-500      — informational highlights

bg.app              #F8FAFC   slate-50      — page background
bg.surface          #FFFFFF                 — cards, modals
bg.muted            #F1F5F9   slate-100     — table-header rows, hover states
border              #E2E8F0   slate-200     — card borders, dividers

text.primary        #0F172A   slate-900     — body copy
text.secondary      #475569   slate-600     — captions, labels
text.muted          #94A3B8   slate-400     — placeholders, "—" dashes

success             #10B981   emerald-500
success-bg          #ECFDF5   emerald-50
warning             #F59E0B   amber-500
warning-bg          #FFFBEB   amber-50
danger              #EF4444   red-500
danger-bg           #FEF2F2   red-50
info                #3B82F6   blue-500
info-bg             #EFF6FF   blue-50
```

Status palette for badges/pills:

| State | Background | Text |
|---|---|---|
| active / verified | `#ECFDF5` | `#047857` |
| pending / provisioning | `#EFF6FF` | `#1D4ED8` |
| pending_dns / warning | `#FFFBEB` | `#B45309` |
| cancelled / inactive | `#F1F5F9` | `#475569` |
| failed / critical | `#FEF2F2` | `#B91C1C` |
| info / neutral | `#F1F5F9` | `#334155` |

### 2.2 Typography

- **Family:** `Inter` (or system equivalent). Numerals tabular for tables.
- **Mono:** `JetBrains Mono` or `ui-monospace` for emails, IDs, tokens.

| Token | Size | Weight | Line height | Use |
|---|---|---|---|---|
| display | 28px | 600 | 36px | page H1 |
| h2 | 20px | 600 | 28px | card title |
| h3 | 16px | 600 | 24px | section heading |
| body | 14px | 400 | 20px | paragraphs, table cells |
| label | 12px | 500 | 16px | form labels, table headers (uppercase, letter-spacing 0.04em) |
| caption | 11px | 400 | 16px | timestamps, hints |
| mono | 13px | 400 | 20px | code, email, token |

### 2.3 Spacing & layout

- Base grid: **4px**. Common values: 4 / 8 / 12 / 16 / 24 / 32 / 48.
- Page max width: `1280px` content area inside main column.
- Sidebar: fixed **240px** width.
- Card padding: `24px`.
- Form field vertical gap: `16px`.

### 2.4 Shape

- Border radius: `8px` (cards, inputs, buttons) / `6px` (badges) / `12px` (modals).
- Border width: `1px`.
- Shadow: subtle `0 1px 2px rgba(15,23,42,0.04), 0 1px 3px rgba(15,23,42,0.06)` on cards.
- No glassmorphism, no neon, no gradients on surfaces.

### 2.5 Motion

- Hover/focus transitions: `150ms ease-out`.
- Modal enter: `200ms ease-out` (slide-up 8px + fade).
- No flashy animation on data tables.

---

## 3. Component Library

### Buttons
- **Primary**: indigo bg, white text, 8px radius, `10px 16px` padding.
- **Secondary**: white bg, slate-200 border, slate-900 text.
- **Danger**: red-500 bg, white text.
- **Ghost / link**: indigo-600 text, no bg.
- Icon-only buttons are 32×32 with 6px radius.

### Inputs
- White bg, `1px` slate-200 border, `8px` radius, `10px 12px` padding.
- Focus: ring `2px` indigo-100 + border indigo-500.
- Label sits above input with `6px` gap. Helper text below in `text.secondary`.

### Cards
- White surface, 1px slate-200 border, 8px radius, 24px padding, subtle shadow.
- Card header: title (h2) + optional action button on the right.

### Tables
- Sticky header with `bg.muted` background, label-style column headers.
- Row hover: `bg.muted`. Row divider: 1px slate-100.
- Cell padding: `12px 16px`.
- Empty state: centered icon + heading + body + primary CTA.

### Badges / Pills
- 6px radius, 4×8 padding, 12px font.
- See status palette above.

### Modal
- Backdrop: slate-900 with 50% alpha.
- Surface: 12px radius, 24px padding, max-width 480px.
- Destructive modals show a **type-to-confirm** input.

### Sidebar nav
- Light surface (`#FFFFFF`) with right divider.
- Brand wordmark + tagline at top.
- Nav items: 14px label, 8px radius, `8px 12px` padding. Active state: indigo-50 bg, indigo-700 text, 2px indigo-600 left border.
- User block pinned to bottom: avatar (initials), email, role pill, sign-out link.

### Stat tile
- Used in dashboards. Uppercase 11px label, 28px value, optional trend chip.

---

## 4. Application Shell (every authenticated page)

```
┌────────────────────────────────────────────────────────────────┐
│  Sidebar (240px)                │  Main content                │
│                                  │                               │
│  [Admin & License]               │  [page header: H1 + actions]  │
│  Workspace Manager (subtitle)    │                               │
│                                  │  [page body — cards/tables]   │
│  ── nav items ──                 │                               │
│                                  │                               │
│  License Inventory               │                               │
│  Admin Pools                     │                               │
│  Orders                          │                               │
│  + New Order                     │                               │
│  Clients                         │                               │
│  Domain Health                   │                               │
│  Domain Search                   │                               │
│  Cancel by Domain                │                               │
│  Transfer                        │                               │
│  Job Queue                       │                               │
│  Activity                        │                               │
│  Renewals                        │                               │
│  Staff                           │                               │
│  Permissions                     │                               │
│                                  │                               │
│  ── footer ──                    │                               │
│  user@email                      │                               │
│  super_admin · Sign out          │                               │
└────────────────────────────────────────────────────────────────┘
```

- **Some nav items are role-gated.** Items not available to the current role are hidden.
- Top header bar inside the main column shows the page H1 on the left and primary action button(s) on the right.

---

## 5. Pages

### 5.1 `/login` — Sign In

- Single centered card on `bg.app`, max-width 420px.
- Stitch wordmark, h2 "Admin & License Manager", small descriptor.
- Primary CTA: **"Sign in with Google"** with Google G logo.
- No password fields, no sign-up — OAuth-only.
- Footer microcopy: "Authorized staff only. Contact your administrator if you need access."

### 5.2 `/` — License Inventory (dashboard home)

**Purpose:** At-a-glance health of all admin pools and license utilization.

**Layout:**
1. **Header**: H1 "License Inventory". Right side: "Sync All Now" button (admin+).
2. **Stat row** (7 tiles in a 7-col grid, wrap on small):
   - Active Admins
   - Total Capacity
   - In Use
   - Free Licenses (emerald accent)
   - Critical (≤2 free, red)
   - Low (3–5 free, amber)
   - Healthy (≥6 free, emerald)
3. **Table card**:
   - Filter row: search input (flex-1), sort dropdown (Lowest free first / Highest first / Name A→Z).
   - Columns: Name (linkable), Domain (mono), Total, Used, Free (color-coded pill), Last Sync (caption), Status, Sync button.
   - Free-license badge: red ≤2, amber ≤5, emerald ≥6.

### 5.3 `/admin-pools` — Admin Pools list

- Header H1 + two right-aligned actions (super_admin only): "⬆ Bulk Import (CSV)" (secondary) and "+ Add Admin Pool" (primary).
- Filters: search + status dropdown.
- Table columns: Name (link), Domain, Impersonation email, Total / Used / Free, Status badge, Last Sync, Actions cluster (Sync · Edit · Suspend/Activate · Decommission · Delete) — gated by role.

### 5.4 `/admin-pools/new` — Add Admin Pool

- Single-column form card (max 720px).
- Section 1: **Super-admin email** field with a **"Verify DWD"** secondary button to the right.
  - On success: emerald confirmation banner with Customer ID + auto-filled domain.
  - On failure: red banner with hint.
- Section 2 (auto-populated after verify): Display name, Primary email, Domain.
- Section 3: Total seats purchased (helper "Used count will be auto-detected"), Customer ID, **Workspace SKU** dropdown (Business Starter / Standard / Plus / Enterprise / G Suite legacy / system default).
- Section 4: Notes textarea.
- Footer: Cancel / Create Admin Pool buttons.

### 5.5 `/admin-pools/bulk-import` — Bulk import

- Two cards stacked.
- **Card 1 — Format**: explains required columns. Has a "⬇ Download example template" button.
- **Card 2 — Upload**:
   - File picker + paste textarea (mono font).
   - Two checkboxes: "Verify DWD before saving each" / "Auto-sync license count after creation".
   - "Import" button.
- After import: **Results card** with 4 stat tiles (Total / Created / Skipped / Failed) and a scrollable table of row-by-row results with status badge + message.

### 5.6 `/admin-pools/:id` — Admin Pool Detail (history)

- Page header: H1 = display name, subtitle = domain + primary email + SKU.
- Right actions: **Sync now**, **Edit**.
- **Stat grid (8 tiles)**: Active Domains, Active Users, Cancelled Domains, Cancelled Users, Total Licenses, Used Right Now, Free, Unique Clients.
- **Tabbed card**:
   - Tab strip: Active / Cancelled / All counts + on the right two toggle pills "Domains view" / "Users view".
   - Domains view table: Domain · Client · Order · Users · Status · Verify status · Added · Removed · Duration.
   - Users view table: Email · Name · Domain · Client · Order · Status · Provisioned · Deleted · Duration.

### 5.7 `/admin-pools/:id/edit` — Edit pool

- Same shell as Create, but Domain and Primary email are read-only (caption "cannot be changed").
- Status dropdown editable.
- Total licenses, Customer ID, SKU, Notes editable.

### 5.8 `/orders` — Orders

- Header H1 + "+ New Order" primary button (support+).
- **3 filter cards on top** (3-col grid, clickable as filter):
   - All orders
   - Pending (amber accent)
   - Provisioning (blue accent)
- Filter row: search + status dropdown.
- Table columns: Order # (mono link, e.g. `ORD-2026-0001`), Client (link), Domains (comma list, "+N" overflow), Seats, Plan, Status badge, Created, Renewal.

### 5.9 `/orders/new` — New Order (multi-step on single page)

**Three numbered sections in vertical stack:**

1. **Client** — toggle "New Client" / "Existing Client". New client shows full name / email / company / phone in a 2-col grid. Existing shows search + dropdown.
2. **Plan & Billing** — Plan, Billing cycle dropdown, Cost / seat, Currency, **Number of domains**, **Accounts per domain**, Notes. A subtle blue summary banner shows `N domains × M users = X seats — USD $Y / period`.
3. **Domains, Admin Pools & Users** — tab strip with two modes:
   - **Template mode (default)**: password-mode radio group (Auto-generate temp / Set common permanent), per-domain card with "Detect existing" button + admin pool dropdown + template user list (auto-sized from Step 2).
   - **CSV mode**: format explainer card with "⬇ Download example CSV", file upload + paste textarea, parsed preview table.

Footer: Cancel / "Create order (N users)" primary button.

### 5.10 `/orders/:id` — Order Detail

- Header: H1 = order number (mono), right-side status badge.
- **Order info card**: 2-col definition list (Client, Plan, Total seats, Billing, Cost/seat, Created, Start, Renewal). Footer-right actions: "Retry failed users" (when partially_active), "Cancel Order" (danger, requires type-to-confirm).
- **DNS verification records card** (yellow surface) — visible only when any domain still pending verification:
   - Title + "⎘ Copy all" + "⬇ Download CSV" buttons.
   - Table: Domain · Host · Type · Value (mono selectable text).
- **Domains & Users section**: For each domain, one card showing:
   - Header line: domain (mono) + Status badge + Verify badge + admin pool name + user count + "Cancel domain" link (admin+).
   - If pending DNS: amber sub-card with TXT record + "Verify Now" / "Regenerate token" / "Copy token" buttons.
   - Users table: Email · Name · Status · Provisioned · Temp Password (selectable mono) · Error · per-row Cancel link (support+).

### 5.11 `/clients` — Clients

- Header + "+ New Order / Client" button (support+).
- Filters: search + status dropdown (active / pending_cancel / cancelled / transferred / suspended).
- Table: Client (name link + caption company), Email, Domain, Admin Pool (caption), Status, Provisioned.

### 5.12 `/clients/:id` — Client Detail

- Header: name + (admin+) "Delete client" danger button on right.
- **Client Info card**: 2-col definitions (Email, Company, Phone, Status).
- **Orders card**: Header "Orders (N)" + "+ New order" link (support+). Table: Order # · Plan · Domains · Seats · Status · Created · Renewal.

### 5.13 `/domain-health` — Domain Health

- Header H1 + subtitle "All admin pool primary domains & client order domains in one place — with live DNS checks." + "Check DNS (N)" primary button.
- **Filters card** (6-input grid, 2-col on small): Search · Type · Client · Admin pool · Order · DNS Health · Order status.
- **Domains table** with all domains, columns: Domain (mono) · Type badge (admin/client) · Owner · Order # + status caption · Admin Pool · Status · TXT verify ✓/✗ · MX → Google ✓/✗ · SPF ✓/✗.

### 5.14 `/domain-search` — Multi-domain search

- Title + description.
- **Input card**: large mono textarea (paste many domains, one per line/comma/space).
- **Search button** + **stat row (Total / Found / Not Found)** appears after search.
- **Results**: per-domain card. If found, expanding table inside with Order # · Client · Admin Pool · Seats · Order Status · DNS Verify · Users.

### 5.15 `/cancel` — Cancel by Domain (legacy single-user flow)

- Compact form card. One field "Client domain" + "Look up" secondary button.
- On lookup: red-tinted card with Client info + Confirm Cancel button.
- After scheduling: amber "Cancellation Scheduled" card with countdown timestamp + "Undo Cancellation" button.

### 5.16 `/transfer` — Transfer client to own admin

- Card form: client search + dropdown, target admin dropdown, amber explainer banner ("Two-phase: target user + super admin first, then source teardown"), Initiate Transfer button.

### 5.17 `/jobs` — Job Queue

- Header.
- Table auto-refreshes every 5s. Columns: Type · Client/Target · Status (badge) · Created · Completed · Error.

### 5.18 `/jobs/:id` — Job detail

- Header H1 with type + status badge.
- Card with Created / Completed / Scheduled metadata.
- If error: red banner.
- Payload JSON shown in mono pre.
- Result JSON shown in mono pre (if present).

### 5.19 `/audit` — Activity Feed

- Header.
- Auto-refresh table (10s). Columns: Time (caption) · Event (mono) · Actor · Target · Severity badge.

### 5.20 `/renewals` — Renewals calendar

- Title + subtitle "(90 days)".
- Vertical stack of cards, one per date. Each card: date header + days-from-now caption + list rows (plan name, entity caption, type badge).

### 5.21 `/staff` — Staff Management

- Header + (super_admin only) "+ Add Staff" button.
- Search card.
- Table: Email (+ "you" caption for self) · Name · Role badge · Active badge · Last Login · Created · (super_admin) Edit / Deactivate actions.
- **Inline edit row** when editing: role dropdown + active checkbox + Save/Cancel links.
- **Add Staff modal**: email + full name + role dropdown with explainer text for each role.

### 5.22 `/permissions` — Permission Matrix

- Header + subtitle.
- **Roles at a glance card**: 4 lines, each = role pill + plain-English description.
- **Per-category cards** (View / Orders / Clients / Licenses / Admin Pools / Subscriptions / Notifications / Staff). Each is a table: Action · 4 columns one per role (✓ in emerald or em-dash in muted).

---

## 6. Empty, Loading & Error States

- **Empty table**: centered icon (outline style, 40px) + heading + secondary line + (when applicable) primary CTA. Example: "No clients yet — orders create clients automatically. Create one to get started."
- **Loading**: subtle skeleton rows (no spinners except for inline mutation buttons that say "…ing").
- **Inline error banner**: red-50 surface, red-700 text, 6px radius, 12px padding. Sits above the form/table.
- **Page-level not-found / no-access**: centered card with friendly headline and link back to dashboard.

---

## 7. Iconography

- Use **Lucide / Heroicons outline** style, 16–20px in tables/buttons, 24px on stat tiles.
- Status dots use color tokens (no emoji).
- The only emoji allowed in UI: in the example CSV download labels (`⬇`) and copy buttons (`⎘`).

---

## 8. Accessibility

- Body contrast min 4.5:1. Caption text ≥ slate-500 on white.
- Focus rings always visible on keyboard nav (2px indigo-200 ring).
- Tables have semantic `<th>` headers.
- Status badges include text — never color-only.

---

## 9. Out of scope (don't generate)

- Marketing landing pages
- Public sign-up flow
- Dark mode toggle
- Mobile-first re-layouts beyond a sane responsive shrink (sidebar collapses to icons under 1024px)
- Charts/graphs beyond simple stat tiles (no D3, no chart libraries)

---

## 10. Page inventory (quick reference)

| Path | Page | Min role |
|---|---|---|
| `/login` | Sign In | public |
| `/` | License Inventory | read_only |
| `/admin-pools` | Admin Pools | read_only |
| `/admin-pools/new` | Add Admin Pool | super_admin |
| `/admin-pools/bulk-import` | Bulk Import | super_admin |
| `/admin-pools/:id` | Admin Pool Detail | read_only |
| `/admin-pools/:id/edit` | Edit Pool | admin |
| `/orders` | Orders | read_only |
| `/orders/new` | New Order | support |
| `/orders/:id` | Order Detail | read_only |
| `/clients` | Clients | read_only |
| `/clients/:id` | Client Detail | read_only |
| `/domain-health` | Domain Health | read_only |
| `/domain-search` | Domain Search | read_only |
| `/cancel` | Cancel by Domain | support |
| `/transfer` | Transfer | admin |
| `/jobs` | Job Queue | read_only |
| `/jobs/:id` | Job Detail | read_only |
| `/audit` | Activity | support |
| `/renewals` | Renewals | read_only |
| `/staff` | Staff Mgmt | read_only (write: super_admin) |
| `/permissions` | Permission Matrix | read_only |
