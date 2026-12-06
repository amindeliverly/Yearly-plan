// Scratch-DB test of the "records follow Google" backend track:
//   adopt (paid imports), Save live data (import / update / busy / nothing / no_access),
//   getAdminUsage's google object, the import-after-add queue and audit worker, and the
//   HTTP routes. Google is replaced by an in-memory fake; every non-localhost request is
//   blocked. Run from backend/ with DATABASE_URL = alms_scratch_records and REDIS_URL db 9.
import { createRequire, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { AddressInfo } from "node:net";

if (!process.env.ALMS_REPO) throw new Error("refusing to run: set ALMS_REPO to the ALMS repo (or a worktree of it)");
const BACKEND = `${process.env.ALMS_REPO}/backend`;
const SRC = `${BACKEND}/src`;
const HERE = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));

// ── 0. safety: scratch database, redis db 9, fake credentials ─────────────────
const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgresql:\/\/[^@]+@localhost:5432\/alms_scratch_records$/.test(dbUrl)) {
  throw new Error(`refusing to run: DATABASE_URL is not the local scratch DB (${dbUrl})`);
}
if (process.env.REDIS_URL !== "redis://localhost:6379/9") throw new Error("refusing to run: REDIS_URL must be db 9");
if (process.env.CREDENTIAL_SOURCE !== "file" || process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH !== `${HERE}/fake-key.json`) {
  throw new Error("refusing to run: credentials must be the fake key file");
}

// Block every outbound HTTP(S) request that is not to this machine.
const isLocal = (h?: string | null) => {
  const host = (h ?? "localhost").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "";
};
for (const [mod, name] of [[http, "http"], [https, "https"]] as const) {
  for (const fn of ["request", "get"] as const) {
    const orig = (mod as any)[fn];
    (mod as any)[fn] = function (...args: any[]) {
      const a = args[0];
      const host = typeof a === "string" ? new URL(a).hostname : a instanceof URL ? a.hostname : a?.hostname ?? a?.host;
      if (!isLocal(host)) throw new Error(`NETWORK BLOCKED: ${name}.${fn} to ${host}`);
      return orig.apply(this, args);
    };
  }
}
syncBuiltinESMExports();
const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (!isLocal(u.hostname)) throw new Error(`NETWORK BLOCKED: fetch to ${u.hostname}`);
  return origFetch(input, init);
}) as typeof fetch;

// ── fake Google (same module instances the backend uses) ─────────────────────
const req = createRequire(`${BACKEND}/package.json`);
const { google } = req("googleapis");
const { JWT } = req("google-auth-library");
JWT.prototype.authorize = async function () {
  this.credentials = { access_token: "fake", expiry_date: Date.now() + 3600_000 };
  return this.credentials;
};
interface FakeUser { email: string; id: string; name?: string | null; admin?: boolean; suspended?: boolean }
interface FakeWs { users: FakeUser[]; domains: Array<{ domainName: string; isPrimary?: boolean; verified?: boolean }>; error?: string }
const workspaces = new Map<string, FakeWs>();
const googleCalls: string[] = [];
/** Section 11b: slow users.list down, and let domains.get answer (detect-domain). */
let fakeListDelayMs = 0;
let domainsGetEnabled = false;
/** Section 11d: let customers.get answer (Verify DWD). */
let customersGetEnabled = false;
const DWD_ERROR =
  "unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.";
google.admin = (opts: any) => {
  const subject = String(opts?.auth?.subject ?? "");
  const ws = (what: string) => {
    googleCalls.push(`${what} ${subject}`);
    const w = workspaces.get(subject);
    if (!w) throw new Error("invalid_grant: Invalid email or User ID");
    if (w.error) throw new Error(w.error);
    return w;
  };
  const refuse = async () => {
    throw new Error("TEST: Google writes are not allowed");
  };
  return {
    users: {
      list: async () => {
        if (fakeListDelayMs) await new Promise((r) => setTimeout(r, fakeListDelayMs));
        const w = ws("users.list");
        return {
          data: {
            users: w.users.map((u) => ({
              primaryEmail: u.email,
              id: u.id,
              name: u.name === null ? {} : { fullName: u.name ?? `${u.email.split("@")[0]} Person` },
              isAdmin: !!u.admin,
              isDelegatedAdmin: false,
              suspended: !!u.suspended,
              orgUnitPath: "/",
              creationTime: "2025-03-01T10:00:00.000Z",
              lastLoginTime: "1970-01-01T00:00:00.000Z",
            })),
          },
        };
      },
      get: refuse,
      insert: refuse,
      delete: refuse,
      makeAdmin: refuse,
    },
    domains: {
      list: async () => ({ data: { domains: ws("domains.list").domains } }),
      get: async (p: any) => {
        if (!domainsGetEnabled) return refuse();
        const d = ws("domains.get").domains.find((x) => x.domainName === p?.domainName);
        if (!d) throw Object.assign(new Error("Domain not found."), { code: 404 });
        return { data: { domainName: d.domainName, verified: d.verified !== false } };
      },
      insert: refuse,
      delete: refuse,
    },
    customers: {
      get: async () => {
        if (!customersGetEnabled) return refuse();
        const w = ws("customers.get");
        return { data: { id: "C0verify", customerDomain: w.domains.find((d) => d.isPrimary)?.domainName ?? null } };
      },
    },
  };
};
google.licensing = () => ({ licenseAssignments: { insert: async () => { throw new Error("TEST: no writes"); }, delete: async () => { throw new Error("TEST: no writes"); } } });

// ── backend modules ───────────────────────────────────────────────────────────
const { prisma } = await import(`${SRC}/lib/database.ts`);
const { saveLiveToRecords } = await import(`${SRC}/modules/poolAudit/reconcile.service.ts`);
const { adoptPools } = await import(`${SRC}/modules/poolAudit/adopt.service.ts`);
const { auditPool, enqueuePoolAudits, enqueueAuditAndImport } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
const { getAdmin, getAdminUsage, listAdmins, listWorkspaceUsers } = await import(`${SRC}/modules/admins/admin.service.ts`);
const { syncAdminLicense } = await import(`${SRC}/modules/licenses/license.service.ts`);
const { getBillingDashboardCounts } = await import(`${SRC}/modules/billing/billing-lifecycle.service.ts`);
const { listPendingBillsController } = await import(`${SRC}/modules/billing/billing.controller.ts`);
const { getClientSummary } = await import(`${SRC}/modules/clients/client.service.ts`);
const { createAdminController, bulkImportController } = await import(`${SRC}/modules/admins/admin.controller.ts`);
const { poolAuditQueue, licenseSyncQueue, notificationQueue } = await import(`${SRC}/lib/queues.ts`);
const { redis } = await import(`${SRC}/lib/redis.ts`);

// ── helpers ───────────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) passes++;
  else failures++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  -> " + JSON.stringify(extra)}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const section = (s: string) => console.log(`\n=== ${s}`);
const sorted = (a: string[]) => [...a].sort();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function mkPool(name: string, domain: string, extra: Record<string, unknown> = {}) {
  return prisma.adminAccount.create({
    data: {
      displayName: name,
      primaryEmail: `admin@${domain}`,
      domain,
      impersonationEmail: `admin@${domain}`,
      totalLicenses: 5,
      ...extra,
    },
  });
}
interface GUser { email: string; gid: string; name?: string | null; admin?: boolean; op?: boolean; suspended?: boolean }
/** What a successful audit stores (used where Google must not be read: refresh false). */
async function setStoredAudit(poolId: string, users: GUser[], domains?: Array<{ domain: string; isPrimary: boolean; verified: boolean }>) {
  await sleep(5);
  const at = new Date();
  await prisma.poolWorkspaceUser.deleteMany({ where: { adminAccountId: poolId } });
  await prisma.poolWorkspaceUser.createMany({
    data: users.map((u) => ({
      adminAccountId: poolId,
      email: u.email,
      fullName: u.name === undefined ? `${u.email.split("@")[0]} Person` : u.name,
      googleUserId: u.gid,
      isAdmin: !!u.admin || !!u.op,
      isOperator: !!u.op,
      suspended: !!u.suspended,
      auditedAt: at,
      googleCreatedAt: new Date("2025-01-01T00:00:00Z"),
    })),
  });
  await prisma.adminAccount.update({
    where: { id: poolId },
    data: {
      accessStatus: "ok",
      accessCheckedAt: at,
      accessError: null,
      workspaceUserCount: users.filter((u) => !u.op).length,
      workspaceAdminCount: users.filter((u) => !u.op && u.admin).length,
      ...(domains ? { workspaceDomains: domains } : {}),
    },
  });
  await sleep(5);
}
/** Order/domain/user rows plus audit entries and pool events: what a dry run must leave alone. */
async function fingerprint() {
  const [orders, ods, ous, clients, events, audits] = await Promise.all([
    prisma.order.findMany({ orderBy: { id: "asc" } }),
    prisma.orderDomain.findMany({ orderBy: { id: "asc" } }),
    prisma.orderUser.findMany({ orderBy: { id: "asc" } }),
    prisma.client.findMany({ orderBy: { id: "asc" } }),
    prisma.adminPoolEvent.count(),
    prisma.auditLog.count(),
  ]);
  return JSON.stringify({ orders, ods, ous, clients, events, audits });
}
const noTrailingPeriod = (m: string) => m.length > 0 && !m.endsWith(".");
const actor = { actorId: "00000000-0000-0000-0000-000000000001", actorEmail: "tester@local", ip: "10.9.8.7" };
const live = (id: string, dryRun: boolean) => saveLiveToRecords(id, { dryRun, refresh: false, actor });
let orderSeq = 0;
async function mkOrder(clientId: string, extra: Record<string, unknown> = {}) {
  const d = new Date("2026-01-01T00:00:00Z");
  orderSeq += 1;
  return prisma.order.create({
    data: {
      orderNumber: `ORD-TEST-${String(orderSeq).padStart(4, "0")}`,
      clientId,
      subscriptionType: "Google Workspace",
      totalSeats: 1,
      startDate: d,
      endDate: d,
      renewalDate: d,
      status: "active",
      ...extra,
    },
  });
}
function fakeRes() {
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: any) {
      out.body = body;
      return res;
    },
  };
  return { res, out };
}
const fakeReq = (extra: Record<string, unknown> = {}) =>
  ({ user: { sub: actor.actorId, email: actor.actorEmail, role: "super_admin" }, ip: actor.ip, params: {}, query: {}, body: {}, ...extra }) as any;

// ═════════════════════════════════════════════════════════════════════════════
section("1. adopt: imported orders are paid and never show in Pending bills");
const control = await prisma.client.create({ data: { fullName: "Control Client", email: "control@client.test" } });
const unpaid = await mkOrder(control.id, { paymentMethod: "manual", manuallyPaid: false });
const P1 = await mkPool("Adam Wilson", "adamwilson.test", { projectName: "Proj AW", totalLicenses: 3 });
await setStoredAudit(
  P1.id,
  [
    { email: "admin@adamwilson.test", gid: "aw-0", op: true },
    { email: "adam@adamwilson.test", gid: "aw-1", admin: true, name: "Adam Wilson" },
    { email: "eve@adamwilson.test", gid: "aw-2", name: "Eve Stone" },
    { email: "carl@adamwilson.test", gid: "aw-3", name: "Carl Jung" },
  ],
  [{ domain: "adamwilson.test", isPrimary: true, verified: true }],
);
let fp = await fingerprint();
const adoptDry = await adoptPools({ adminIds: [P1.id], dryRun: true });
check("adopt dry run plans 1 client, 1 order, 3 users", adoptDry.clients === 1 && adoptDry.orders === 1 && adoptDry.users === 3, adoptDry);
check("adopt dry run writes nothing", fp === (await fingerprint()));
const adopted = await adoptPools({ adminIds: [P1.id], dryRun: false, actor });
check("adopt apply created 1 client and 1 order", adopted.clients === 1 && adopted.orders === 1 && adopted.users === 3, adopted);
const O1 = await prisma.order.findFirstOrThrow({ where: { domains: { some: { adminAccountId: P1.id } } }, include: { client: true } });
check("imported order: manuallyPaid", O1.manuallyPaid === true, O1.manuallyPaid);
check("imported order: manuallyPaidAt set", O1.manuallyPaidAt instanceof Date, O1.manuallyPaidAt);
check("imported order: manual payment with billing note", O1.paymentMethod === "manual" && /outside the system/.test(O1.manualBillingInfo ?? "") && /outside the system/.test(O1.notes ?? ""), O1);
check("imported order: active, 3 seats, imported type", O1.status === "active" && O1.totalSeats === 3 && O1.subscriptionType === "Google Workspace (imported)", O1);
check("imported client = first super-admin", O1.client.email === "adam@adamwilson.test" && O1.client.fullName === "Proj AW", O1.client);
const { res: pbRes, out: pbOut } = fakeRes();
await listPendingBillsController(fakeReq(), pbRes);
const pbIds = (pbOut.body?.items ?? []).map((o: any) => o.id);
check("Pending bills lists the unpaid control order", pbIds.includes(unpaid.id), pbIds);
check("Pending bills does not list the imported order", !pbIds.includes(O1.id), pbIds);
const counts = await getBillingDashboardCounts();
check("billing dashboard counts 1 pending bill (control only)", counts.pendingBills === 1, counts);
const sum = await getClientSummary(O1.clientId);
check("client summary: no pending payment for the imported client", sum.alerts.pendingPayment === 0, sum.alerts);
const awUsers = await prisma.orderUser.findMany({ where: { adminAccountId: P1.id }, orderBy: { email: "asc" } });
check("imported users active with Google ids, operator not recorded", same(awUsers.map((u: any) => `${u.email}:${u.status}:${u.googleUserId}`), ["adam@adamwilson.test:active:aw-1", "carl@adamwilson.test:active:aw-3", "eve@adamwilson.test:active:aw-2"]), awUsers.map((u: any) => u.email));
check("first super-admin flagged isWorkspaceAdmin", awUsers.find((u: any) => u.email === "adam@adamwilson.test")?.isWorkspaceAdmin === true);

// ═════════════════════════════════════════════════════════════════════════════
section("2. Save live, import mode: a pool with users and no records");
const P2 = await mkPool("Bob Pool", "bob.test");
await setStoredAudit(
  P2.id,
  [
    { email: "admin@bob.test", gid: "b-0", op: true },
    { email: "bob@bob.test", gid: "b-1", admin: true, name: "Bob Marley" },
    { email: "b2@bob.test", gid: "b-2", name: null },
    { email: "x@bob-two.test", gid: "b-3", name: "Xavier Two" },
  ],
  [
    { domain: "bob.test", isPrimary: true, verified: true },
    { domain: "bob-two.test", isPrimary: false, verified: true },
  ],
);
fp = await fingerprint();
let r = await live(P2.id, true);
console.log("    dry:", r.message);
check("import dry run: mode import", r.mode === "import" && r.dryRun === true, r);
check("import dry run: 3 users on 2 domains", r.added.length === 3 && same(sorted(r.newDomains), ["bob-two.test", "bob.test"]), r);
check("import dry run: adopt plan attached", r.adopt?.orders === 1 && r.adopt?.dryRun === true, r.adopt);
check("import dry run: message has no trailing period", noTrailingPeriod(r.message), r.message);
check("import dry run: arrays present", Array.isArray(r.renamed) && Array.isArray(r.removed) && Array.isArray(r.seatChanges) && Array.isArray(r.skipped), r);
check("import dry run writes nothing", fp === (await fingerprint()));
r = await live(P2.id, false);
console.log("    apply:", r.message);
check("import apply: mode import, not a dry run", r.mode === "import" && r.dryRun === false, r);
const p2Users = await prisma.orderUser.findMany({ where: { adminAccountId: P2.id, status: "active" }, include: { orderDomain: true } });
check("import apply: the report is what was recorded (users)", same(sorted(p2Users.map((u: any) => u.email)), sorted(r.added.map((a) => a.email))), { db: p2Users.map((u: any) => u.email), report: r.added });
check("import apply: the report is what was recorded (domains)", same(sorted([...new Set(p2Users.map((u: any) => u.orderDomain.domain))] as string[]), sorted(r.newDomains)), r.newDomains);
const O2 = await prisma.order.findFirstOrThrow({ where: { domains: { some: { adminAccountId: P2.id } } } });
check("import apply: order paid", O2.manuallyPaid === true && O2.totalSeats === 3, O2);
check("import apply: user without a Google name gets the prefix", p2Users.find((u: any) => u.email === "b2@bob.test")?.fullName === "b2", p2Users.map((u: any) => u.fullName));
check("import apply: client_adopted pool event", (await prisma.adminPoolEvent.count({ where: { adminAccountId: P2.id, eventType: "client_adopted" } })) === 1);
const importAudit = await prisma.auditLog.findFirst({ where: { eventType: "admin_pools.clients_adopted", adminAccountId: P2.id } });
check("import apply: audit entry by staff with ip and pool", importAudit?.actorType === "staff" && importAudit?.actorEmail === actor.actorEmail && importAudit?.ipAddress === actor.ip, importAudit);
await setStoredAudit(P2.id, [
  { email: "admin@bob.test", gid: "b-0", op: true },
  { email: "bob@bob.test", gid: "b-1", admin: true, name: "Bob Marley" },
  { email: "b2@bob.test", gid: "b-2", name: null },
  { email: "x@bob-two.test", gid: "b-3", name: "Xavier Two" },
]);
r = await live(P2.id, true);
check("after import, Save live finds nothing to change", r.mode === "nothing" && r.message === "Our records already match Google", r);

// ═════════════════════════════════════════════════════════════════════════════
section("3. Save live, update mode on the adopted pool (add, new domain, rename, remove, failed untouched)");
const awDomain = await prisma.orderDomain.findFirstOrThrow({ where: { adminAccountId: P1.id, domain: "adamwilson.test" } });
const ghost = await prisma.orderUser.create({
  data: {
    orderId: O1.id,
    orderDomainId: awDomain.id,
    adminAccountId: P1.id,
    emailPrefix: "ghost",
    email: "ghost@adamwilson.test",
    fullName: "Ghost User",
    status: "failed",
    errorMessage: "license assign failed",
  },
});
await setStoredAudit(P1.id, [
  { email: "admin@adamwilson.test", gid: "aw-0", op: true },
  { email: "adam@adamwilson.test", gid: "aw-1", admin: true, name: "Adam Wilson" },
  { email: "eve.stone@adamwilson.test", gid: "aw-2", name: "Eve Stone-Lee" }, // renamed (email + name)
  // carl removed
  { email: "dan@adamwilson.test", gid: "aw-4", name: "Dan Brown" }, // new
  { email: "sue@adamwilson.test", gid: "aw-5", name: "Sue Storm", suspended: true }, // new, suspended
  { email: "fay@aw-new.test", gid: "aw-6", name: "Fay Wray" }, // new, on a new domain
  { email: "ghost@adamwilson.test", gid: "aw-7", name: "Ghost User" }, // a failed order user here
]);
fp = await fingerprint();
const dry = await live(P1.id, true);
console.log("    dry:", dry.message, JSON.stringify({ seat: dry.seatChanges, skipped: dry.skipped }));
check("update dry run: mode update", dry.mode === "update" && dry.dryRun === true, dry);
check("update dry run: adds dan, sue, fay", same(sorted(dry.added.map((a) => a.email)), ["dan@adamwilson.test", "fay@aw-new.test", "sue@adamwilson.test"]), dry.added);
check("update dry run: added rows carry their domain", dry.added.find((a) => a.email === "fay@aw-new.test")?.domain === "aw-new.test", dry.added);
check("update dry run: renames eve", same(dry.renamed, [{ from: "eve@adamwilson.test", to: "eve.stone@adamwilson.test", fullName: "Eve Stone-Lee" }]), dry.renamed);
check("update dry run: removes carl", same(dry.removed, [{ email: "carl@adamwilson.test" }]), dry.removed);
check("update dry run: new domain aw-new.test", same(dry.newDomains, ["aw-new.test"]), dry.newDomains);
check("update dry run: the failed user's Google account is skipped", dry.skipped.length === 1 && dry.skipped[0]?.email === "ghost@adamwilson.test" && /failed order user/.test(dry.skipped[0]?.reason ?? ""), dry.skipped);
check("update dry run: order seats 3 -> 5", same(dry.seatChanges, [{ orderNumber: O1.orderNumber, from: 3, to: 5 }]), dry.seatChanges);
check("update dry run: message has no trailing period", noTrailingPeriod(dry.message), dry.message);
check("update dry run writes nothing", fp === (await fingerprint()));
const applied = await live(P1.id, false);
console.log("    apply:", applied.message);
const strip = (x: any) => ({ ...x, dryRun: undefined, message: undefined });
check("update apply: same changes as the dry run", same(strip(applied), strip(dry)), { dry: strip(dry), applied: strip(applied) });
check("update apply: mode update, not a dry run", applied.mode === "update" && applied.dryRun === false, applied);
const p1Rows = await prisma.orderUser.findMany({ where: { adminAccountId: P1.id }, include: { orderDomain: true } });
const row = (e: string) => p1Rows.find((u: any) => u.email === e);
check("apply: dan added active on adamwilson.test with Google id", row("dan@adamwilson.test")?.status === "active" && row("dan@adamwilson.test")?.orderDomain.domain === "adamwilson.test" && row("dan@adamwilson.test")?.googleUserId === "aw-4", row("dan@adamwilson.test"));
check("apply: sue added with a suspended note", row("sue@adamwilson.test")?.status === "active" && /Suspended/.test(row("sue@adamwilson.test")?.errorMessage ?? ""), row("sue@adamwilson.test"));
check("apply: fay added on a new active aw-new.test order domain of the same order", row("fay@aw-new.test")?.orderDomain.domain === "aw-new.test" && row("fay@aw-new.test")?.orderDomain.status === "active" && row("fay@aw-new.test")?.orderId === O1.id && row("fay@aw-new.test")?.orderDomain.adminAccountId === P1.id, row("fay@aw-new.test"));
const eveRow = p1Rows.find((u: any) => u.googleUserId === "aw-2");
check("apply: eve renamed in place (same record)", eveRow?.email === "eve.stone@adamwilson.test" && eveRow?.emailPrefix === "eve.stone" && eveRow?.fullName === "Eve Stone-Lee" && eveRow?.givenName === "Eve" && eveRow?.familyName === "Stone-Lee" && eveRow?.status === "active", eveRow);
check("apply: carl marked deleted with a note", row("carl@adamwilson.test")?.status === "deleted" && row("carl@adamwilson.test")?.deletedAt instanceof Date && /Save live data/.test(row("carl@adamwilson.test")?.errorMessage ?? ""), row("carl@adamwilson.test"));
const ghostAfter = await prisma.orderUser.findUniqueOrThrow({ where: { id: ghost.id } });
check("apply: failed user untouched", ghostAfter.status === "failed" && ghostAfter.email === ghost.email && ghostAfter.updatedAt.getTime() === ghost.updatedAt.getTime(), ghostAfter);
const o1After = await prisma.order.findUniqueOrThrow({ where: { id: O1.id } });
const p1Domains = await prisma.orderDomain.findMany({ where: { adminAccountId: P1.id }, orderBy: { domain: "asc" } });
check("apply: order total 5", o1After.totalSeats === 5, o1After.totalSeats);
check("apply: domain seats adamwilson.test 4, aw-new.test 1", same(p1Domains.map((d: any) => `${d.domain}:${d.seatsRequested}`), ["adamwilson.test:4", "aw-new.test:1"]), p1Domains.map((d: any) => `${d.domain}:${d.seatsRequested}`));
check("apply: records_synced pool event", (await prisma.adminPoolEvent.count({ where: { adminAccountId: P1.id, eventType: "records_synced" } })) === 1);
const saveAudits = await prisma.auditLog.findMany({ where: { eventType: "admin_pool.live_data_saved", targetId: P1.id } });
check("apply: exactly one audit entry with actor and ip", saveAudits.length === 1 && saveAudits[0]?.actorEmail === actor.actorEmail && saveAudits[0]?.ipAddress === actor.ip && saveAudits[0]?.adminAccountId === P1.id, saveAudits);
check("apply: the order is still paid", o1After.manuallyPaid === true);
// The same Google state read again: nothing left to do.
await setStoredAudit(P1.id, [
  { email: "admin@adamwilson.test", gid: "aw-0", op: true },
  { email: "adam@adamwilson.test", gid: "aw-1", admin: true, name: "Adam Wilson" },
  { email: "eve.stone@adamwilson.test", gid: "aw-2", name: "Eve Stone-Lee" },
  { email: "dan@adamwilson.test", gid: "aw-4", name: "Dan Brown" },
  { email: "sue@adamwilson.test", gid: "aw-5", name: "Sue Storm", suspended: true },
  { email: "fay@aw-new.test", gid: "aw-6", name: "Fay Wray" },
  { email: "ghost@adamwilson.test", gid: "aw-7", name: "Ghost User" },
]);
r = await live(P1.id, true);
console.log("    again:", r.message);
check("again: mode nothing (records match), the failed user still reported", r.mode === "nothing" && /^Our records already match Google/.test(r.message) && r.skipped.length === 1 && r.seatChanges.length === 0, r);

// ═════════════════════════════════════════════════════════════════════════════
section("4. busy");
const p2Domain = await prisma.orderDomain.findFirstOrThrow({ where: { adminAccountId: P2.id, domain: "bob.test" } });
// a) a new order domain still being provisioned on the pool
const busyOrder = await mkOrder(O2.clientId, { status: "provisioning" });
const provisioning = await prisma.orderDomain.create({
  data: { orderId: busyOrder.id, domain: "bob-three.test", adminAccountId: P2.id, seatsRequested: 1, status: "provisioning" },
});
await setStoredAudit(P2.id, [
  { email: "admin@bob.test", gid: "b-0", op: true },
  { email: "bob@bob.test", gid: "b-1", admin: true, name: "Bob Marley" },
  { email: "b2@bob.test", gid: "b-2", name: null },
  { email: "x@bob-two.test", gid: "b-3", name: "Xavier Two" },
  { email: "new@bob.test", gid: "b-4" },
]);
fp = await fingerprint();
r = await live(P2.id, true);
check("busy: order domain provisioning", r.mode === "busy" && r.message === "An order is still being set up on this pool", r);
r = await live(P2.id, false);
check("busy: apply refused too", r.mode === "busy" && r.dryRun === false, r);
check("busy: nothing written", fp === (await fingerprint()));
await prisma.orderDomain.delete({ where: { id: provisioning.id } });
await prisma.order.delete({ where: { id: busyOrder.id } });
// b) a domain being cancelled
await prisma.orderDomain.update({ where: { id: p2Domain.id }, data: { status: "cancelling" } });
r = await live(P2.id, true);
check("busy: domain cancelling", r.mode === "busy" && r.message === "A domain is still being removed from this pool", r);
await prisma.orderDomain.update({ where: { id: p2Domain.id }, data: { status: "active" } });
// c) a recycle running
const mrun = await prisma.migrationRun.create({ data: { label: "t" } });
const mtask = await prisma.migrationTask.create({ data: { migrationRunId: mrun.id, adminAccountId: P2.id, clientDomain: "bob.test", status: "running" } });
r = await live(P2.id, true);
check("busy: recycle running", r.mode === "busy" && r.message === "A domain is still being removed from this pool", r);
await prisma.migrationTask.delete({ where: { id: mtask.id } });
// d) a pending order user (an order being provisioned)
const pend = await prisma.orderUser.create({
  data: { orderId: p2Domain.orderId, orderDomainId: p2Domain.id, adminAccountId: P2.id, emailPrefix: "p", email: "p@bob.test", fullName: "P", status: "pending" },
});
r = await live(P2.id, true);
check("busy: pending order user", r.mode === "busy" && r.message === "An order is still being set up on this pool", r);
await prisma.orderUser.delete({ where: { id: pend.id } });
// e) records changed after the stored Google read
await setStoredAudit(P2.id, [
  { email: "admin@bob.test", gid: "b-0", op: true },
  { email: "bob@bob.test", gid: "b-1", admin: true, name: "Bob Marley" },
  { email: "b2@bob.test", gid: "b-2", name: null },
  { email: "x@bob-two.test", gid: "b-3", name: "Xavier Two" },
  { email: "new@bob.test", gid: "b-4" },
]);
await sleep(5);
await prisma.orderUser.updateMany({ where: { adminAccountId: P2.id, email: "bob@bob.test" }, data: { errorMessage: "touched" } });
r = await live(P2.id, false);
check("busy: stale Google read refused", r.mode === "busy" && r.message === "This pool's orders changed after Google was read, try again", r);
// f) import mode on a pool with no records while a recycle runs
const P6 = await mkPool("Recycling Pool", "recycling.test");
await setStoredAudit(P6.id, [
  { email: "admin@recycling.test", gid: "r-0", op: true },
  { email: "left@recycling.test", gid: "r-1" },
]);
const mtask2 = await prisma.migrationTask.create({ data: { migrationRunId: mrun.id, adminAccountId: P6.id, clientDomain: "old.test", status: "waiting" } });
r = await live(P6.id, false);
check("busy: no import while a recycle runs", r.mode === "busy" && (await prisma.orderDomain.count({ where: { adminAccountId: P6.id } })) === 0, r);
await prisma.migrationTask.delete({ where: { id: mtask2.id } });

// ═════════════════════════════════════════════════════════════════════════════
section("5. no_access and nothing");
const P3 = await mkPool("No DWD", "nodwd.test", { accessStatus: "dwd_missing", accessCheckedAt: new Date() });
r = await live(P3.id, true);
check("no_access: dwd_missing", r.mode === "no_access" && r.message === "Google could not be read for this pool: API access (DWD) is not granted", r);
check("no_access: empty lists", r.added.length + r.renamed.length + r.removed.length + r.newDomains.length + r.seatChanges.length === 0, r);
const P3b = await mkPool("Never Checked", "never.test");
r = await live(P3b.id, true);
check("no_access: never checked", r.mode === "no_access" && /it has not been checked yet$/.test(r.message), r);
const P4 = await mkPool("Empty Pool", "empty.test");
await setStoredAudit(P4.id, [{ email: "admin@empty.test", gid: "e-0", op: true }]);
r = await live(P4.id, false);
check("nothing: only our admin in Google", r.mode === "nothing" && noTrailingPeriod(r.message) && (await prisma.order.count({ where: { domains: { some: { adminAccountId: P4.id } } } })) === 0, r);
let threw = "";
try {
  await live("00000000-0000-0000-0000-00000000dead", true);
} catch (e) {
  threw = (e as Error).message;
}
check("unknown pool: not found", /not found/i.test(threw), threw);

// ═════════════════════════════════════════════════════════════════════════════
section("5b. edge cases: moves, clashes, null Google ids, our own records, other pools");
const otherClient = await prisma.client.create({ data: { fullName: "Other Co", email: "boss@other-pool.test" } });
const POther = await mkPool("Other Pool", "other-pool.test");
const oOther = await mkOrder(otherClient.id);
await prisma.orderDomain.create({ data: { orderId: oOther.id, domain: "other-pool.test", adminAccountId: POther.id, seatsRequested: 1, status: "active", verificationStatus: "verified" } });
const PE = await mkPool("Edge Pool", "e.test");
const CE = await prisma.client.create({ data: { fullName: "Edge Co", email: "r1@e.test" } });
const OE = await mkOrder(CE.id, { totalSeats: 5 });
const odE = await prisma.orderDomain.create({ data: { orderId: OE.id, domain: "e.test", adminAccountId: PE.id, seatsRequested: 5, status: "active", verificationStatus: "verified" } });
const mkUser = (email: string, extra: Record<string, unknown> = {}) =>
  prisma.orderUser.create({
    data: { orderId: OE.id, orderDomainId: odE.id, adminAccountId: PE.id, emailPrefix: email.split("@")[0]!, email, fullName: `${email.split("@")[0]} Person`, status: "active", ...extra },
  });
await mkUser("r1@e.test", { googleUserId: "e-1" });
await mkUser("r2@e.test", { googleUserId: "e-2" });
const r3 = await mkUser("r3@e.test", { googleUserId: null });
const ourRec = await mkUser("admin@e.test", { googleUserId: "e-0" });
const clashRec = await mkUser("clash@e.test", { status: "failed" });
await setStoredAudit(PE.id, [
  { email: "admin@e.test", gid: "e-0", op: true },
  { email: "r1@e-new.test", gid: "e-1" }, // renamed onto a domain the pool has no record of
  { email: "clash@e.test", gid: "e-2", name: "R Two Renamed" }, // renamed onto a failed user's email
  { email: "r3@e.test", gid: "e-3" }, // our record has no Google id
  { email: "n1@e-fresh.test", gid: "e-4" },
  { email: "n2@e-fresh.test", gid: "e-5" },
  { email: "o@other-pool.test", gid: "e-6" }, // a domain live on another pool
]);
r = await live(PE.id, true);
console.log("    dry:", r.message, JSON.stringify({ renamed: r.renamed, skipped: r.skipped, seat: r.seatChanges, nd: r.newDomains }));
check("edge: move to a new domain + name-only rename after a clash", same(r.renamed, [
  { from: "r1@e.test", to: "r1@e-new.test", fullName: "r1 Person" },
  { from: "r2@e.test", to: "r2@e.test", fullName: "R Two Renamed" },
]), r.renamed);
check("edge: two fresh users on one new domain", same(sorted(r.added.map((a) => a.email)), ["n1@e-fresh.test", "n2@e-fresh.test"]), r.added);
check("edge: new domains e-new.test and e-fresh.test", same(sorted(r.newDomains), ["e-fresh.test", "e-new.test"]), r.newDomains);
check("edge: skipped: the clash rename and the other pool's domain", r.skipped.length === 2 && r.skipped.some((s) => s.email === "clash@e.test" && /can't rename r2@e.test/.test(s.reason)) && r.skipped.some((s) => s.email === "o@other-pool.test" && /another pool/.test(s.reason)), r.skipped);
check("edge: nothing removed (null-id record matched by email, our record ignored)", r.removed.length === 0, r.removed);
r = await live(PE.id, false);
const peRows = await prisma.orderUser.findMany({ where: { adminAccountId: PE.id }, include: { orderDomain: true } });
const pe = (gid: string) => peRows.find((u: any) => u.googleUserId === gid);
check("edge apply: r1 moved to a new e-new.test order domain", pe("e-1")?.email === "r1@e-new.test" && pe("e-1")?.orderDomain.domain === "e-new.test" && pe("e-1")?.orderId === OE.id, pe("e-1"));
check("edge apply: r2 keeps its email, gets the new name", pe("e-2")?.email === "r2@e.test" && pe("e-2")?.fullName === "R Two Renamed", pe("e-2"));
const r3After = await prisma.orderUser.findUniqueOrThrow({ where: { id: r3.id } });
check("edge apply: r3 got its Google id", r3After.googleUserId === "e-3" && r3After.status === "active", r3After);
const ourAfter = await prisma.orderUser.findUniqueOrThrow({ where: { id: ourRec.id } });
const clashAfter = await prisma.orderUser.findUniqueOrThrow({ where: { id: clashRec.id } });
check("edge apply: our own record and the failed user untouched", ourAfter.status === "active" && ourAfter.updatedAt.getTime() === ourRec.updatedAt.getTime() && clashAfter.status === "failed" && clashAfter.updatedAt.getTime() === clashRec.updatedAt.getTime());
const peDomains = await prisma.orderDomain.findMany({ where: { adminAccountId: PE.id }, orderBy: { domain: "asc" } });
console.log("    domains:", peDomains.map((d: any) => `${d.domain}:${d.status}:${d.seatsRequested}`).join(", "), "order total:", (await prisma.order.findUniqueOrThrow({ where: { id: OE.id } })).totalSeats);
check("edge apply: new domains hold their users", peDomains.find((d: any) => d.domain === "e-fresh.test")?.seatsRequested === 2 && peDomains.find((d: any) => d.domain === "e-new.test")?.seatsRequested === 1);
check("edge apply: e.test loses only the moved user's seat (5 -> 4), order 5 + 3 - 1 = 7", peDomains.find((d: any) => d.domain === "e.test")?.seatsRequested === 4 && (await prisma.order.findUniqueOrThrow({ where: { id: OE.id } })).totalSeats === 7);
check("edge apply: the report's seat change matches", same(r.seatChanges, [{ orderNumber: OE.orderNumber, from: 5, to: 7 }]), r.seatChanges);
check("edge apply: other pool untouched", (await prisma.orderDomain.count({ where: { domain: "other-pool.test" } })) === 1);

section("5c. seats on an order that spans two pools, and one with a cancelled domain");
const PS1 = await mkPool("Span One", "span-one.test", { projectName: "Proj Span" });
const PS2 = await mkPool("Span Two", "span-two.test", { projectName: "Proj Span" });
await setStoredAudit(PS1.id, [
  { email: "admin@span-one.test", gid: "s1-0", op: true },
  { email: "a@span-one.test", gid: "s1-1", admin: true },
  { email: "b@span-one.test", gid: "s1-2" },
]);
await setStoredAudit(PS2.id, [
  { email: "admin@span-two.test", gid: "s2-0", op: true },
  { email: "c@span-two.test", gid: "s2-1", admin: true },
]);
const spanRep = await adoptPools({ adminIds: [PS1.id, PS2.id], dryRun: false, actor });
const OS = await prisma.order.findFirstOrThrow({ where: { domains: { some: { adminAccountId: PS1.id } } }, include: { domains: true } });
check("span: one order over two pools, 3 seats", spanRep.orders === 1 && OS.domains.length === 2 && OS.totalSeats === 3, { spanRep, total: OS.totalSeats });
await setStoredAudit(PS1.id, [
  { email: "admin@span-one.test", gid: "s1-0", op: true },
  { email: "a@span-one.test", gid: "s1-1", admin: true },
  { email: "b@span-one.test", gid: "s1-2" },
  { email: "d@span-one.test", gid: "s1-3" },
]);
r = await live(PS1.id, false);
check("span: adding a user on one pool makes the order 4 (the other pool's seat kept)", same(r.seatChanges, [{ orderNumber: OS.orderNumber, from: 3, to: 4 }]), r.seatChanges);
// An order whose second domain was cancelled earlier (its seats were never taken off the order).
const PC = await mkPool("Cancel Pool", "c1.test");
const CC = await prisma.client.create({ data: { fullName: "Cancel Co", email: "u1@c1.test" } });
const OC = await mkOrder(CC.id, { totalSeats: 5, status: "partially_active" });
const odC1 = await prisma.orderDomain.create({ data: { orderId: OC.id, domain: "c1.test", adminAccountId: PC.id, seatsRequested: 2, status: "active", verificationStatus: "verified" } });
const odC2 = await prisma.orderDomain.create({ data: { orderId: OC.id, domain: "c2.test", adminAccountId: PC.id, seatsRequested: 3, status: "cancelled", verificationStatus: "verified", removedAt: new Date(), createdAt: new Date(Date.now() - 60_000) } });
for (const [i, e] of ["u1@c1.test", "u2@c1.test"].entries()) {
  await prisma.orderUser.create({ data: { orderId: OC.id, orderDomainId: odC1.id, adminAccountId: PC.id, emailPrefix: e.split("@")[0]!, email: e, fullName: e, googleUserId: `c-${i}`, status: "active" } });
}
for (const e of ["x1@c2.test", "x2@c2.test", "x3@c2.test"]) {
  await prisma.orderUser.create({ data: { orderId: OC.id, orderDomainId: odC2.id, adminAccountId: PC.id, emailPrefix: e.split("@")[0]!, email: e, fullName: e, status: "deleted", deletedAt: new Date() } });
}
await setStoredAudit(PC.id, [
  { email: "admin@c1.test", gid: "c-op", op: true },
  { email: "u1@c1.test", gid: "c-0", admin: true },
  { email: "u2@c1.test", gid: "c-1" },
  { email: "u3@c1.test", gid: "c-2" },
]);
r = await live(PC.id, true);
console.log("    cancelled-domain order, one user added:", JSON.stringify(r.seatChanges));
check("cancelled domain: adding one user adds one seat to the order (5 -> 6)", same(r.seatChanges, [{ orderNumber: OC.orderNumber, from: 5, to: 6 }]), r.seatChanges);
void odC2;

section("5d. parallel applies never double-write");
await setStoredAudit(PC.id, [
  { email: "admin@c1.test", gid: "c-op", op: true },
  { email: "u1@c1.test", gid: "c-0", admin: true },
  { email: "u2@c1.test", gid: "c-1" },
  { email: "u3@c1.test", gid: "c-2" },
]);
const both = await Promise.all([live(PC.id, false), live(PC.id, false)]);
console.log("    modes:", both.map((x) => `${x.mode}: ${x.message}`));
check("parallel update: one update, one busy", same(sorted(both.map((x) => x.mode)), ["busy", "update"]), both.map((x) => x.mode));
check("parallel update: u3 recorded once", (await prisma.orderUser.count({ where: { email: "u3@c1.test", status: { not: "deleted" } } })) === 1);
const PP = await mkPool("Parallel Import", "par.test");
await setStoredAudit(PP.id, [
  { email: "admin@par.test", gid: "p-0", op: true },
  { email: "p1@par.test", gid: "p-1", admin: true },
]);
const both2 = await Promise.all([live(PP.id, false), live(PP.id, false)]);
console.log("    modes:", both2.map((x) => `${x.mode}: ${x.message}`));
check("parallel import: one order only", (await prisma.order.count({ where: { domains: { some: { adminAccountId: PP.id } } } })) === 1, both2);
check("parallel import: the loser says try again (busy)", same(sorted(both2.map((x) => x.mode)), ["busy", "import"]), both2.map((x) => [x.mode, x.message]));

section("5e. a failed import is an error, not 'nothing'; more seat cases");
await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom: refused by a test trigger'; END $$ LANGUAGE plpgsql`);
await prisma.$executeRawUnsafe(`CREATE TRIGGER test_boom BEFORE INSERT ON order_domains FOR EACH ROW WHEN (NEW.domain = 'boom.test') EXECUTE FUNCTION test_boom()`);
const PB = await mkPool("Boom Pool", "boom.test");
await setStoredAudit(PB.id, [
  { email: "admin@boom.test", gid: "bo-0", op: true },
  { email: "x@boom.test", gid: "bo-1", admin: true },
]);
r = await live(PB.id, true);
check("failed import: the dry run still plans it", r.mode === "import" && r.added.length === 1, r);
fp = await fingerprint();
let boom: any = null;
try {
  await live(PB.id, false);
} catch (e) {
  boom = e;
}
check("failed import: throws IMPORT_FAILED with the reason", boom?.statusCode === 500 && boom?.code === "IMPORT_FAILED" && /^The import failed: .*boom: refused by a test trigger/.test(boom?.message ?? ""), { code: boom?.code, message: boom?.message });
check("failed import: nothing written but the adopt audit entry", JSON.parse(fp).ous.length === (await prisma.orderUser.count()) && (await prisma.order.count({ where: { domains: { some: { adminAccountId: PB.id } } } })) === 0);
await prisma.$executeRawUnsafe(`DROP TRIGGER test_boom ON order_domains`);
// All of a domain's users deleted in Google: the domain stays, with 0 seats.
const PZ = await mkPool("Zero Pool", "zero.test");
const CZ = await prisma.client.create({ data: { fullName: "Zero Co", email: "z1@zero.test" } });
const OZ1 = await mkOrder(CZ.id, { totalSeats: 2, createdAt: new Date(Date.now() - 120_000) });
const OZ2 = await mkOrder(CZ.id, { totalSeats: 1 });
const odZ1 = await prisma.orderDomain.create({ data: { orderId: OZ1.id, domain: "zero.test", adminAccountId: PZ.id, seatsRequested: 2, status: "active", verificationStatus: "verified", createdAt: new Date(Date.now() - 120_000) } });
const odZ2 = await prisma.orderDomain.create({ data: { orderId: OZ2.id, domain: "zero-two.test", adminAccountId: PZ.id, seatsRequested: 1, status: "active", verificationStatus: "verified" } });
for (const [i, e] of ["z1@zero.test", "z2@zero.test"].entries()) {
  await prisma.orderUser.create({ data: { orderId: OZ1.id, orderDomainId: odZ1.id, adminAccountId: PZ.id, emailPrefix: e.split("@")[0]!, email: e, fullName: `${e.split("@")[0]} Person`, googleUserId: `z-${i}`, status: "active" } });
}
await prisma.orderUser.create({ data: { orderId: OZ2.id, orderDomainId: odZ2.id, adminAccountId: PZ.id, emailPrefix: "t", email: "t@zero-two.test", fullName: "t Person", googleUserId: "z-9", status: "active" } });
await setStoredAudit(PZ.id, [
  { email: "admin@zero.test", gid: "z-op", op: true },
  { email: "t@zero-two.test", gid: "z-9" },
  { email: "new@zero-three.test", gid: "z-10" },
]);
r = await live(PZ.id, false);
const zDomains = await prisma.orderDomain.findMany({ where: { adminAccountId: PZ.id }, orderBy: { domain: "asc" } });
console.log("    zero:", r.message, zDomains.map((d: any) => `${d.domain}:${d.status}:${d.seatsRequested}:${d.orderId === OZ2.id ? "newest" : "older"}`).join(", "), JSON.stringify(r.seatChanges));
check("zero: both users removed, the domain stays active with 0 seats", zDomains.find((d: any) => d.domain === "zero.test")?.seatsRequested === 0 && zDomains.find((d: any) => d.domain === "zero.test")?.status === "active");
check("zero: a user on an unknown domain goes to the pool's newest order", zDomains.find((d: any) => d.domain === "zero-three.test")?.orderId === OZ2.id);
check("zero: seat changes 2 -> 0 and 1 -> 2", same(sorted(r.seatChanges.map((s) => `${s.orderNumber}:${s.from}->${s.to}`)), sorted([`${OZ1.orderNumber}:2->0`, `${OZ2.orderNumber}:1->2`])), r.seatChanges);

section("5f. a rename onto a new domain keeps the user in its own order");
const PM = await mkPool("Two Orders", "m-old.test");
const CM = await prisma.client.create({ data: { fullName: "Two Orders Co", email: "u1@m-old.test" } });
const OMold = await mkOrder(CM.id, { totalSeats: 2, createdAt: new Date(Date.now() - 300_000) });
const OMnew = await mkOrder(CM.id, { totalSeats: 1 });
const odMold = await prisma.orderDomain.create({ data: { orderId: OMold.id, domain: "m-old.test", adminAccountId: PM.id, seatsRequested: 2, status: "active", verificationStatus: "verified", createdAt: new Date(Date.now() - 300_000) } });
const odMnew = await prisma.orderDomain.create({ data: { orderId: OMnew.id, domain: "m-new.test", adminAccountId: PM.id, seatsRequested: 1, status: "active", verificationStatus: "verified" } });
for (const [i, e] of ["u1@m-old.test", "u2@m-old.test"].entries()) {
  await prisma.orderUser.create({ data: { orderId: OMold.id, orderDomainId: odMold.id, adminAccountId: PM.id, emailPrefix: e.split("@")[0]!, email: e, fullName: `${e.split("@")[0]} Person`, googleUserId: `m-${i}`, status: "active" } });
}
await prisma.orderUser.create({ data: { orderId: OMnew.id, orderDomainId: odMnew.id, adminAccountId: PM.id, emailPrefix: "v1", email: "v1@m-new.test", fullName: "v1 Person", googleUserId: "m-9", status: "active" } });
await setStoredAudit(PM.id, [
  { email: "admin@m-old.test", gid: "m-op", op: true },
  { email: "u1@m-third.test", gid: "m-0" }, // renamed onto a new domain
  { email: "u2@m-old.test", gid: "m-1" },
  { email: "v1@m-new.test", gid: "m-9" },
  { email: "f@m-third.test", gid: "m-10" }, // new, on the same new domain
]);
r = await live(PM.id, false);
console.log("    two orders:", r.message, JSON.stringify(r.seatChanges));
const third = await prisma.orderDomain.findFirstOrThrow({ where: { adminAccountId: PM.id, domain: "m-third.test" } });
check("rename: the new domain is created under the renamed user's own order", third.orderId === OMold.id && third.seatsRequested === 2, third);
check("rename: the new user on that domain joins the same record", (await prisma.orderUser.findFirstOrThrow({ where: { email: "f@m-third.test" } })).orderDomainId === third.id);
check("rename: seats move inside the old order only (2 -> 3), the add-on order untouched", same(r.seatChanges, [{ orderNumber: OMold.orderNumber, from: 2, to: 3 }]), r.seatChanges);

// ═════════════════════════════════════════════════════════════════════════════
section("6. getAdminUsage google object (normal pool and recycled pool)");
const PN = await mkPool("Normal Pool", "normal.test", { totalLicenses: 3, customerId: "C0normal" });
const PR = await mkPool("Recycled Pool", "recycled.test", {
  totalLicenses: 3,
  placeholderDomain: "avail-r.sys.test",
  impersonationEmail: "ops@avail-r.sys.test",
});
const PX = await mkPool("Unsynced Pool", "unsynced.test");
workspaces.set("admin@normal.test", {
  users: [
    { email: "admin@normal.test", id: "n-0", admin: true },
    { email: "u1@normal.test", id: "n-1", admin: true },
    { email: "u2@normal.test", id: "n-2" },
  ],
  domains: [
    { domainName: "zz-alias.test", isPrimary: false, verified: false },
    { domainName: "normal.test", isPrimary: true, verified: true },
  ],
});
workspaces.set("ops@avail-r.sys.test", {
  users: [
    { email: "ops@avail-r.sys.test", id: "r-0", admin: true },
    { email: "c1@client-r.test", id: "r-1", admin: true },
    { email: "c2@client-r.test", id: "r-2" },
  ],
  domains: [
    { domainName: "client-r.test", isPrimary: true, verified: true },
    { domainName: "avail-r.sys.test", isPrimary: false, verified: true },
  ],
});
const syncN = await syncAdminLicense(PN.id);
const syncR = await syncAdminLicense(PR.id);
check("license sync: normal pool used 3 (operator holds a seat)", syncN.used === 3 && syncN.free === 0, syncN);
check("license sync: recycled pool mid-placement used 3 (our operator holds a real seat until the hand-over)", syncR.used === 3 && syncR.free === 0, syncR);
await auditPool(PN.id);
await auditPool(PR.id);
const usage = (await getAdminUsage([PN.id, PR.id, PX.id])) as any[];
const uN = usage.find((u) => u.admin.id === PN.id);
const uR = usage.find((u) => u.admin.id === PR.id);
const uX = usage.find((u) => u.admin.id === PX.id);
console.log("    normal:", JSON.stringify(uN?.google));
// [rule 9, 2026-12-03] a client pool's stored admin is the client's admin: 3 client users, no seat of ours
check("usage: normal pool numbers (rule 9: the client's admin is one of the 3 client users)", uN?.google.totalLicenses === 3 && uN.google.usedLicenses === 3 && uN.google.freeLicenses === 0 && uN.google.clientUsers === 3, uN?.google);
check("usage: normal pool ourAdminSeat 0 (rule 9: no admin of ours in a client pool)", uN?.google.ourAdminSeat === 0 && uN?.google.poolType === "client", uN?.google);
check("usage: recycled pool mid-placement ourAdminSeat 1 (our operator still holds its seat)", uR?.google.ourAdminSeat === 1 && uR.google.usedLicenses === 3 && uR.google.freeLicenses === 0 && uR.google.clientUsers === 2 && uR.google.runsAsClientAdmin === false && uR.google.runsAs === "ops@avail-r.sys.test", uR?.google);
check("usage: primaryDomain from the audit", uN?.google.primaryDomain === "normal.test" && uR?.google.primaryDomain === "client-r.test", [uN?.google.primaryDomain, uR?.google.primaryDomain]);
check("usage: workspaceDomains primary first", same(uN?.google.workspaceDomains, [{ domain: "normal.test", isPrimary: true, verified: true }, { domain: "zz-alias.test", isPrimary: false, verified: false }]), uN?.google.workspaceDomains);
check("usage: access fields", uN?.google.accessStatus === "ok" && uN.google.accessCheckedAt instanceof Date, uN?.google);
const json = JSON.parse(JSON.stringify(uN.google));
check("usage: dates serialise as ISO strings", typeof json.syncedAt === "string" && !Number.isNaN(Date.parse(json.syncedAt)) && typeof json.accessCheckedAt === "string", json);
check("usage: unsynced pool has nulls", uX?.google.usedLicenses === null && uX.google.freeLicenses === null && uX.google.syncedAt === null && uX.google.clientUsers === null && uX.google.ourAdminSeat === null && uX.google.primaryDomain === null && same(uX.google.workspaceDomains, []) && uX.google.totalLicenses === 5, uX?.google);
check("usage: admin object keeps its old fields only", same(sorted(Object.keys(uN.admin)), sorted(["id", "displayName", "domain", "primaryEmail", "impersonationEmail", "totalLicenses", "status", "skuId", "productId", "projectName", "projectSheet", "provider", "adminCreatedAt"])), Object.keys(uN.admin));
check("usage: stats/domains/users still there", !!uN.stats && Array.isArray(uN.domains) && Array.isArray(uN.users));
const listN = (await listAdmins({ search: "Normal Pool" })).items[0] as any;
const listR = (await listAdmins({ search: "Recycled Pool" })).items[0] as any;
check("usage matches the Admin pools list", listN.used_licenses === uN.google.usedLicenses && listN.free_licenses === uN.google.freeLicenses && listN.client_users === uN.google.clientUsers && listR.used_licenses === uR.google.usedLicenses && listR.client_users === uR.google.clientUsers, { listN, listR });
const wsN = await listWorkspaceUsers(PN.id);
const wsR = await listWorkspaceUsers(PR.id);
check("live users tab: used/free agree with the license sync", wsN.used === 3 && wsN.free === 0 && wsR.total === 3 && wsR.used === syncR.used && wsR.free === syncR.free && wsR.used === 3 && wsR.free === 0, { n: [wsN.total, wsN.used, wsN.free], r: [wsR.total, wsR.used, wsR.free] });
check("live users tab: isOurAdmin marks only our operator", same(wsR.users.filter((u: any) => u.isOurAdmin).map((u: any) => u.primaryEmail), ["ops@avail-r.sys.test"]), wsR.users);
const single = (await getAdminUsage([P1.id])) as any[];
check("usage: pool with records still lists its domains/users", single[0].domains.length === 2 && single[0].stats.activeUsers >= 5, single[0].stats);

// ═════════════════════════════════════════════════════════════════════════════
section("6b. seats in every pool state (T seats, k client users): sync, usage, live tab, candidates");
const { listPoolCandidates } = await import(`${SRC}/modules/admins/poolEligibility.ts`);
/** Sync (unless sync false), audit, then every seat number staff see for one pool. */
async function seatsOf(poolId: string, opts: { sync?: boolean } = {}) {
  const s = opts.sync === false ? null : await syncAdminLicense(poolId);
  await auditPool(poolId);
  const [u] = (await getAdminUsage([poolId])) as any[];
  const ws = await listWorkspaceUsers(poolId);
  const cand = (await listPoolCandidates({ clientId: null })).find((c: any) => c.id === poolId);
  const g = u.google;
  return {
    sync: s ? [s.used, s.free] : null,
    usage: [g.usedLicenses, g.freeLicenses, g.clientUsers, g.ourAdminSeat],
    runsAsClientAdmin: g.runsAsClientAdmin,
    primaryDomain: g.primaryDomain,
    tab: [ws.total, ws.used, ws.free],
    ours: sorted(ws.users.filter((x: any) => x.isOurAdmin).map((x: any) => x.primaryEmail)),
    eligible: cand?.eligible ?? null,
    reason: cand?.reason ?? null,
    candFree: cand?.freeLicenses ?? null,
  };
}
/** A recycled pool: our operator ops@<sub> runs it from the permanent sub-domain. */
async function mkRecycled6(name: string, sub: string, seats: number, extra: Record<string, unknown> = {}) {
  const label = sub.split(".")[0]!;
  return mkPool(name, `${label}-old.test`, {
    totalLicenses: seats,
    customerId: `C0${label}`,
    placeholderDomain: sub,
    placeholderEmail: `ops@${sub}`,
    impersonationEmail: `ops@${sub}`,
    ...extra,
  });
}
const idle6 = () => ({ isPlaceholder: true, idleSince: new Date(Date.now() - 86_400_000) });
/** The pool's workspace, read through `subject`; the first domain is the primary. */
function ws6(subject: string, users: Array<{ email: string; admin?: boolean }>, domains: string[]) {
  workspaces.set(subject, {
    users: users.map((u, i) => ({ email: u.email, id: `${subject}#${i}`, admin: !!u.admin })),
    domains: domains.map((d, i) => ({ domainName: d, isPrimary: i === 0, verified: true })),
  });
}
/** A client's order with one domain on the pool, and its users (the first is the designated admin). */
async function order6(poolId: string, domain: string, status: string, users: Array<[string, string]>, orderStatus = "active") {
  const c = await prisma.client.create({ data: { fullName: `${domain} Co`, email: `owner@${domain}` } });
  const o = await mkOrder(c.id, { status: orderStatus, totalSeats: users.length });
  const od = await prisma.orderDomain.create({
    data: { orderId: o.id, domain, adminAccountId: poolId, seatsRequested: users.length, status: status as any, verificationStatus: status === "pending_provision" ? "unverified" : "verified" },
  });
  for (const [i, [prefix, st]] of users.entries()) {
    await prisma.orderUser.create({
      data: { orderId: o.id, orderDomainId: od.id, adminAccountId: poolId, emailPrefix: prefix, email: `${prefix}@${domain}`, fullName: `${prefix} Person`, isWorkspaceAdmin: i === 0, status: st as any },
    });
  }
  return { c, o, od };
}
let st6: Awaited<ReturnType<typeof seatsOf>>;

// 1-2. idle (only our operator, no live order domain): its seat is for sale, being deleted at the next hand-over
const I3 = await mkRecycled6("Idle Three", "avail-i3.sys.test", 3, idle6());
ws6("ops@avail-i3.sys.test", [{ email: "ops@avail-i3.sys.test", admin: true }], ["avail-i3.sys.test"]);
st6 = await seatsOf(I3.id);
check("idle recycled pool, 3 seats: used 0, free 3, client users 0, our seat 0 (for sale), eligible", same(st6.sync, [0, 3]) && same(st6.usage, [0, 3, 0, 0]) && same(st6.tab, [1, 0, 3]) && same(st6.ours, ["ops@avail-i3.sys.test"]) && st6.runsAsClientAdmin === false && st6.eligible === true && st6.candFree === 3, st6);
const I2 = await mkRecycled6("Idle Two", "avail-i2.sys.test", 2, idle6());
ws6("ops@avail-i2.sys.test", [{ email: "ops@avail-i2.sys.test", admin: true }], ["avail-i2.sys.test"]);
st6 = await seatsOf(I2.id);
check("idle recycled pool, 2 seats (the smallest that takes a client): used 0, free 2, our seat 0, eligible", same(st6.sync, [0, 2]) && same(st6.usage, [0, 2, 0, 0]) && same(st6.tab, [1, 0, 2]) && st6.eligible === true && st6.candFree === 2, st6);

// 3-4. idle with 1 seat: our operator keeps the only seat until the client's admin works, so none is for sale
const I1 = await mkRecycled6("Idle One", "avail-i1.sys.test", 1, idle6());
ws6("ops@avail-i1.sys.test", [{ email: "ops@avail-i1.sys.test", admin: true }], ["avail-i1.sys.test"]);
st6 = await seatsOf(I1.id);
check("idle recycled pool, 1 seat: used 1, free 0, our seat 1 (not for sale)", same(st6.sync, [1, 0]) && same(st6.usage, [1, 0, 0, 1]) && same(st6.tab, [1, 1, 0]), st6);
check("idle recycled pool, 1 seat: not eligible, with a reason saying what to do, no seat offered", st6.eligible === false && /only 1 seat/.test(st6.reason ?? "") && /2 or more/.test(st6.reason ?? "") && /Add a seat in Google/.test(st6.reason ?? "") && st6.candFree === 0, st6);
const listI1 = (await listAdmins({ search: "Idle One" })).items.find((x: any) => x.id === I1.id) as any;
check("idle recycled pool, 1 seat: the Admin pools list says used 1, free 0", listI1?.used_licenses === 1 && listI1?.free_licenses === 0, listI1);
const I1n = await mkRecycled6("Idle Unsynced", "avail-i1n.sys.test", 1, { ...idle6(), accessStatus: "ok", workspaceUserCount: 0 });
ws6("ops@avail-i1n.sys.test", [{ email: "ops@avail-i1n.sys.test", admin: true }], ["avail-i1n.sys.test"]);
st6 = await seatsOf(I1n.id, { sync: false });
check("1-seat recycled pool audited but never synced (no snapshot): not eligible, no free seat offered", st6.eligible === false && /only 1 seat/.test(st6.reason ?? "") && st6.candFree === 0 && same(st6.tab, [1, 1, 0]), st6);

// 5. an order placed on an idle pool whose domain is not verified yet (the idle flag is cleared only when the placement starts)
const PO = await mkRecycled6("Order Waiting", "avail-po.sys.test", 3, idle6());
ws6("ops@avail-po.sys.test", [{ email: "ops@avail-po.sys.test", admin: true }], ["avail-po.sys.test"]);
await order6(PO.id, "po-client.test", "pending_provision", [["pia", "pending"], ["pat", "pending"]], "pending");
st6 = await seatsOf(PO.id);
check("order placed, domain not verified yet: our operator holds its seat until the hand-over: used 1, free 2, our seat 1, not eligible for another client", same(st6.sync, [1, 2]) && same(st6.usage, [1, 2, 0, 1]) && same(st6.tab, [1, 1, 2]) && st6.eligible === false, st6);

// 6. a client being placed, production quartzlark shape (sub-domain primary; nora super admin, liam active, ava failed)
const PQ = await mkRecycled6("Quartz Shape", "avail-pq.sys.test", 3, { isPlaceholder: false });
ws6("ops@avail-pq.sys.test", [{ email: "ops@avail-pq.sys.test", admin: true }, { email: "nora@pq-client.test", admin: true }, { email: "liam@pq-client.test" }], ["avail-pq.sys.test", "pq-client.test"]);
await order6(PQ.id, "pq-client.test", "provisioning", [["nora", "active"], ["liam", "active"], ["ava", "failed"]], "partially_active");
st6 = await seatsOf(PQ.id);
check("client being placed (quartzlark shape): used 3 = Google, free 0, client users 2, our seat 1, our operator in charge", same(st6.sync, [3, 0]) && same(st6.usage, [3, 0, 2, 1]) && same(st6.tab, [3, 3, 0]) && same(st6.ours, ["ops@avail-pq.sys.test"]) && st6.runsAsClientAdmin === false && st6.primaryDomain === "avail-pq.sys.test", st6);

// 7. the client holds the pool: it runs through the client's admin, our operator is deleted
const H6 = await mkRecycled6("Client Held", "avail-h.sys.test", 4, { impersonationEmail: "nora@h-client.test", isPlaceholder: false });
ws6("nora@h-client.test", [{ email: "nora@h-client.test", admin: true }, { email: "liam@h-client.test" }, { email: "joe@avail-h.sys.test" }], ["avail-h.sys.test", "h-client.test"]);
await order6(H6.id, "h-client.test", "active", [["nora", "active"], ["liam", "active"]]);
st6 = await seatsOf(H6.id);
check("client holds the pool (our operator deleted): used 3 = the client's users (one on the sub-domain), free 1, our seat 0, nobody ours", same(st6.sync, [3, 1]) && same(st6.usage, [3, 1, 3, 0]) && same(st6.tab, [3, 3, 1]) && same(st6.ours, []) && st6.runsAsClientAdmin === true, st6);

// 8. the client holds the pool and a hand-over left our operator behind (its removal is
// still pending: re-check round 2, an account at our deleted operator's address is the client's)
const L6 = await mkRecycled6("Operator Left", "avail-l.sys.test", 4, { impersonationEmail: "nora@l-client.test", isPlaceholder: false, operatorRemovalPending: true });
ws6("nora@l-client.test", [{ email: "nora@l-client.test", admin: true }, { email: "liam@l-client.test" }, { email: "joe@l-client.test" }, { email: "ops@avail-l.sys.test" }], ["avail-l.sys.test", "l-client.test"]);
await order6(L6.id, "l-client.test", "active", [["nora", "active"], ["liam", "active"], ["joe", "active"]]);
st6 = await seatsOf(L6.id);
check("client holds the pool, our operator left behind: used 4, free 0, client users 3, our seat 1, it is ours", same(st6.sync, [4, 0]) && same(st6.usage, [4, 0, 3, 1]) && same(st6.tab, [4, 4, 0]) && same(st6.ours, ["ops@avail-l.sys.test"]) && st6.runsAsClientAdmin === true, st6);

// 9. a hand-back in progress: our operator is back in charge, the client's users are not removed yet
const B6 = await mkRecycled6("Handing Back", "avail-b.sys.test", 4, { isPlaceholder: false });
ws6("ops@avail-b.sys.test", [{ email: "ops@avail-b.sys.test", admin: true }, { email: "nora@b-client.test", admin: true }, { email: "liam@b-client.test" }], ["avail-b.sys.test", "b-client.test"]);
await order6(B6.id, "b-client.test", "cancelling", [["nora", "active"], ["liam", "active"]]);
st6 = await seatsOf(B6.id);
check("hand-back in progress (operator back, 2 client users left): used 3, free 1, our seat 1, not eligible", same(st6.sync, [3, 1]) && same(st6.usage, [3, 1, 2, 1]) && same(st6.tab, [3, 3, 1]) && same(st6.ours, ["ops@avail-b.sys.test"]) && st6.eligible === false, st6);

// 10. a legacy pool after the primary swap of one of the client's two domains (the swap sets the idle flag)
const X6 = await mkRecycled6("Swapped Legacy", "avail-x.sys.test", 5, { consoleEmail: "ops@avail-x.sys.test", isPlaceholder: true });
ws6("ops@avail-x.sys.test", [{ email: "ops@avail-x.sys.test", admin: true }, { email: "sid@x-second.test", admin: true }, { email: "sue@x-second.test" }], ["avail-x.sys.test", "x-second.test"]);
await order6(X6.id, "x-second.test", "active", [["sid", "active"], ["sue", "active"]]);
st6 = await seatsOf(X6.id);
check("primary swapped, the client's other domain still live: used 3 = Google, free 2, our seat 1", same(st6.sync, [3, 2]) && same(st6.usage, [3, 2, 2, 1]) && same(st6.tab, [3, 3, 2]) && same(st6.ours, ["ops@avail-x.sys.test"]), st6);

// 11. a client set up outside the system on an idle pool, then imported
const XP6 = await mkRecycled6("Imported Idle", "avail-xp.sys.test", 4, idle6());
ws6("ops@avail-xp.sys.test", [{ email: "ops@avail-xp.sys.test", admin: true }, { email: "ida@xp-client.test", admin: true }, { email: "ike@xp-client.test" }], ["avail-xp.sys.test", "xp-client.test"]);
st6 = await seatsOf(XP6.id);
check("client set up outside the system on an idle pool: used 3 = Google, free 1, our seat 1, not eligible (not empty)", same(st6.sync, [3, 1]) && same(st6.usage, [3, 1, 2, 1]) && same(st6.tab, [3, 3, 1]) && st6.eligible === false && /not empty/.test(st6.reason ?? ""), st6);
const xpImport = await adoptPools({ adminIds: [XP6.id], dryRun: false, actor });
const xpPool = await prisma.adminAccount.findUniqueOrThrow({ where: { id: XP6.id } });
check("import: the client is recorded and the pool is no longer idle (isPlaceholder, idleSince cleared; operator and sub-domain kept)", xpImport.orders === 1 && xpImport.users === 2 && xpPool.isPlaceholder === false && xpPool.idleSince === null && xpPool.impersonationEmail === "ops@avail-xp.sys.test" && xpPool.placeholderDomain === "avail-xp.sys.test" && xpPool.placeholderEmail === "ops@avail-xp.sys.test", { xpImport, isPlaceholder: xpPool.isPlaceholder, idleSince: xpPool.idleSince });
st6 = await seatsOf(XP6.id);
check("after the import: used 3, free 1, our seat 1; the pool is the imported client's", same(st6.sync, [3, 1]) && same(st6.usage, [3, 1, 2, 1]) && st6.eligible === false && /another client/.test(st6.reason ?? ""), st6);

// 12. an idle pool with a stray account on its sub-domain
const Z6 = await mkRecycled6("Stray Account", "avail-z.sys.test", 3, idle6());
ws6("ops@avail-z.sys.test", [{ email: "ops@avail-z.sys.test", admin: true }, { email: "left@avail-z.sys.test" }], ["avail-z.sys.test"]);
st6 = await seatsOf(Z6.id);
check("idle pool with a stray account: used 2 = Google, free 1, client users 1, our seat 1, not eligible", same(st6.sync, [2, 1]) && same(st6.usage, [2, 1, 1, 1]) && same(st6.tab, [2, 2, 1]) && same(st6.ours, ["ops@avail-z.sys.test"]) && st6.eligible === false && /not empty/.test(st6.reason ?? ""), st6);

// 13-14. legacy 'Reset to available' pools (our operator plus a separate placeholder admin): unchanged
const LR6 = await mkPool("Legacy Reset", "legacy-r.test", { totalLicenses: 3, ...idle6(), placeholderEmail: "avail-lr@avail-lr.sys.test", placeholderDomain: "avail-lr.sys.test" });
ws6("admin@legacy-r.test", [{ email: "admin@legacy-r.test", admin: true }, { email: "avail-lr@avail-lr.sys.test", admin: true }], ["legacy-r.test", "avail-lr.sys.test"]);
st6 = await seatsOf(LR6.id);
// [rule 9] the stored admin is the client's (1 client user, no seat of ours); only the placeholder is ours.
// [placement, 2026-12-03] a legacy pool never takes a new client
check("legacy 'Reset to available': used 1 (the placeholder's seat is for sale), free 2, 1 client user (its admin), our seat 0, only the placeholder ours, not offered (old-style pool)", same(st6.sync, [1, 2]) && same(st6.usage, [1, 2, 1, 0]) && same(st6.tab, [2, 1, 2]) && same(st6.ours, ["avail-lr@avail-lr.sys.test"]) && st6.runsAsClientAdmin === false && st6.eligible === false && /old-style pool/.test(st6.reason ?? ""), st6);
const LK6 = await mkPool("Legacy Reset Import", "legacy-k.test", { totalLicenses: 3, ...idle6(), placeholderEmail: "avail-lk@avail-lk.sys.test", placeholderDomain: "avail-lk.sys.test" });
ws6("admin@legacy-k.test", [{ email: "admin@legacy-k.test", admin: true }, { email: "avail-lk@avail-lk.sys.test", admin: true }, { email: "kim@legacy-k.test", admin: true }], ["legacy-k.test", "avail-lk.sys.test"]);
await seatsOf(LK6.id);
const lkImport = await adoptPools({ adminIds: [LK6.id], dryRun: false, actor });
const lkPool = await prisma.adminAccount.findUniqueOrThrow({ where: { id: LK6.id } });
const [lkUsage] = (await getAdminUsage([LK6.id])) as any[];
// [rule 8, review 2026-12-03] an old-style pool's stored audit keeps marking its admin as before rule 9, so an
// import records kim only, as it always did; the placeholder is ours, never imported
check("legacy 'Reset to available' pool imported: its markers are kept (the placeholder goes only with a placement), still legacy", lkImport.users === 1 && lkPool.isPlaceholder === true && lkPool.idleSince !== null && lkPool.placeholderEmail === "avail-lk@avail-lk.sys.test" && lkPool.placeholderDomain === "avail-lk.sys.test" && lkUsage.google.runsAsClientAdmin === false, { lkImport, isPlaceholder: lkPool.isPlaceholder, placeholderEmail: lkPool.placeholderEmail });

// ═════════════════════════════════════════════════════════════════════════════
section("6c. a sync or an audit that read the pool through an account it no longer runs through saves nothing stale");
// Pause hooks: run `fn` inside the next users.list / domains.list made as `subject`.
const realAdmin6 = google.admin;
const hooks6: Array<{ call: string; subject: string; fn: () => Promise<void> }> = [];
google.admin = (opts: any) => {
  const api = realAdmin6(opts);
  const subject = String(opts?.auth?.subject ?? "");
  const wrap = (call: string, orig: (p: any) => Promise<any>) => async (p: any) => {
    const i = hooks6.findIndex((h) => h.call === call && h.subject === subject);
    if (i >= 0) await hooks6.splice(i, 1)[0]!.fn();
    return orig(p);
  };
  api.users.list = wrap("users.list", api.users.list);
  api.domains.list = wrap("domains.list", api.domains.list);
  return api;
};
/** What a hand-back leaves: our operator back in charge, the client's users and domain gone, the pool idle. */
async function handBack6(poolId: string, clientAdmin: string, operator: string, domain: string) {
  const w = workspaces.get(clientAdmin)!;
  workspaces.delete(clientAdmin);
  w.users = [{ email: operator, id: `${operator}#back`, admin: true }];
  w.domains = w.domains.filter((d) => d.domainName !== domain);
  workspaces.set(operator, w);
  await prisma.adminAccount.update({ where: { id: poolId }, data: { impersonationEmail: operator, consoleEmail: operator, placeholderEmail: operator } });
  await prisma.orderDomain.updateMany({ where: { adminAccountId: poolId, domain }, data: { status: "cancelled", removedAt: new Date() } });
  await prisma.adminAccount.update({ where: { id: poolId }, data: { isPlaceholder: true, idleSince: new Date() } });
}
/** What a hand-over leaves: the pool runs through the client's admin, our operator deleted. */
async function handOver6(poolId: string, operator: string, clientAdmin: string) {
  const w = workspaces.get(operator)!;
  workspaces.delete(operator);
  w.users = w.users.filter((u) => u.email !== operator);
  workspaces.set(clientAdmin, w);
  await prisma.adminAccount.update({ where: { id: poolId }, data: { impersonationEmail: clientAdmin, placeholderEmail: operator, isPlaceholder: false, idleSince: null, consoleEmail: null } });
}
const accessOf = async (id: string) => {
  const p = await prisma.adminAccount.findUniqueOrThrow({ where: { id } });
  return { accessStatus: p.accessStatus, accessError: p.accessError, runsAs: p.impersonationEmail, workspaceUserCount: p.workspaceUserCount };
};
const lostEvents = (id: string) => prisma.adminPoolEvent.count({ where: { adminAccountId: id, eventType: "access_lost" } });

// sync, hand-back direction: read through the client's admin, which the hand-back deletes meanwhile
const RB = await mkRecycled6("Race Back", "avail-rb.sys.test", 4, { impersonationEmail: "nora@rb-client.test", isPlaceholder: false });
ws6("nora@rb-client.test", [{ email: "nora@rb-client.test", admin: true }, { email: "liam@rb-client.test" }], ["avail-rb.sys.test", "rb-client.test"]);
await order6(RB.id, "rb-client.test", "active", [["nora", "active"], ["liam", "active"]]);
await syncAdminLicense(RB.id);
hooks6.push({ call: "users.list", subject: "nora@rb-client.test", fn: () => handBack6(RB.id, "nora@rb-client.test", "ops@avail-rb.sys.test", "rb-client.test") });
let r6: any = null;
let e6: any = null;
try {
  r6 = await syncAdminLicense(RB.id);
} catch (e) {
  e6 = e;
}
let a6 = await accessOf(RB.id);
check("sync, hand-back meanwhile: no 'admin missing' on the working pool; counted again through our operator: used 0, free 4", !e6 && r6?.used === 0 && r6?.free === 4 && a6.accessStatus === "ok" && a6.runsAs === "ops@avail-rb.sys.test" && a6.workspaceUserCount === 0, { r6, e6: e6?.message, a6 });
check("sync, hand-back meanwhile: no access_lost journaled", (await lostEvents(RB.id)) === 0);

// sync, hand-over direction: read through our operator, which the hand-over deletes meanwhile
const RO = await mkRecycled6("Race Over", "avail-ro.sys.test", 4, idle6());
ws6("ops@avail-ro.sys.test", [{ email: "ops@avail-ro.sys.test", admin: true }, { email: "nina@ro-client.test", admin: true }, { email: "nico@ro-client.test" }], ["avail-ro.sys.test", "ro-client.test"]);
await prisma.adminAccount.update({ where: { id: RO.id }, data: { isPlaceholder: false, idleSince: null } });
await order6(RO.id, "ro-client.test", "provisioning", [["nina", "active"], ["nico", "active"]], "partially_active");
hooks6.push({ call: "users.list", subject: "ops@avail-ro.sys.test", fn: () => handOver6(RO.id, "ops@avail-ro.sys.test", "nina@ro-client.test") });
r6 = null;
e6 = null;
try {
  r6 = await syncAdminLicense(RO.id);
} catch (e) {
  e6 = e;
}
a6 = await accessOf(RO.id);
check("sync, hand-over meanwhile: access stays ok; counted again through the client's admin: used 2, free 2", !e6 && r6?.used === 2 && r6?.free === 2 && a6.accessStatus === "ok" && a6.runsAs === "nina@ro-client.test" && a6.workspaceUserCount === 2, { r6, e6: e6?.message, a6 });

// audit, hand-back direction: the user list read through the client's admin, then the hand-back, then domains.list fails
const AB = await mkRecycled6("Audit Back", "avail-ab.sys.test", 4, { impersonationEmail: "nora@ab-client.test", isPlaceholder: false });
ws6("nora@ab-client.test", [{ email: "nora@ab-client.test", admin: true }, { email: "liam@ab-client.test" }], ["avail-ab.sys.test", "ab-client.test"]);
await order6(AB.id, "ab-client.test", "active", [["nora", "active"], ["liam", "active"]]);
await auditPool(AB.id);
hooks6.push({ call: "domains.list", subject: "nora@ab-client.test", fn: () => handBack6(AB.id, "nora@ab-client.test", "ops@avail-ab.sys.test", "ab-client.test") });
let au6: any = null;
e6 = null;
try {
  au6 = await auditPool(AB.id);
} catch (e) {
  e6 = e;
}
a6 = await accessOf(AB.id);
let rows6 = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: AB.id } });
check("audit, hand-back meanwhile: access ok, read again through our operator (only it, marked ours)", !e6 && au6?.accessStatus === "ok" && au6?.userCount === 0 && a6.accessStatus === "ok" && rows6.length === 1 && rows6[0]!.email === "ops@avail-ab.sys.test" && rows6[0]!.isOperator === true, { au6, e6: e6?.message, a6, rows: rows6.map((x: any) => [x.email, x.isOperator]) });
check("audit, hand-back meanwhile: no false access_lost journaled", (await lostEvents(AB.id)) === 0);

// audit, a list read in full through the client's admin, saved only after the switch: thrown away and read again
const AS = await mkRecycled6("Audit Stale", "avail-as.sys.test", 4, { impersonationEmail: "nora@as-client.test", isPlaceholder: false });
ws6("nora@as-client.test", [{ email: "nora@as-client.test", admin: true }, { email: "liam@as-client.test" }], ["avail-as.sys.test", "as-client.test"]);
await order6(AS.id, "as-client.test", "cancelling", [["nora", "active"], ["liam", "active"]]);
hooks6.push({
  call: "domains.list",
  subject: "nora@as-client.test",
  fn: async () => {
    // our operator is back in charge (a hand-back's switch); the client's users are still there
    const w = workspaces.get("nora@as-client.test")!;
    w.users.push({ email: "ops@avail-as.sys.test", id: "ops-as#back", admin: true });
    workspaces.set("ops@avail-as.sys.test", w);
    await prisma.adminAccount.update({ where: { id: AS.id }, data: { impersonationEmail: "ops@avail-as.sys.test", placeholderEmail: "ops@avail-as.sys.test" } });
  },
});
au6 = await auditPool(AS.id);
rows6 = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: AS.id } });
check("audit, switched after the read: the stored list is the one read through our operator (it is there, marked ours)", au6.accessStatus === "ok" && au6.userCount === 2 && sorted(rows6.map((x: any) => `${x.email}:${x.isOperator}`)).join() === ["liam@as-client.test:false", "nora@as-client.test:false", "ops@avail-as.sys.test:true"].join(), { au6, rows: rows6.map((x: any) => [x.email, x.isOperator]) });

// the pool changes hands again during the second read: nothing saved, a plain 409 telling staff to run it again
const RT = await mkRecycled6("Race Twice", "avail-rt.sys.test", 4, { impersonationEmail: "nora@rt-client.test", isPlaceholder: false });
ws6("nora@rt-client.test", [{ email: "nora@rt-client.test", admin: true }, { email: "liam@rt-client.test" }], ["avail-rt.sys.test", "rt-client.test"]);
await order6(RT.id, "rt-client.test", "active", [["nora", "active"], ["liam", "active"]]);
await syncAdminLicense(RT.id);
const snapsRT = await prisma.licenseSnapshot.count({ where: { adminAccountId: RT.id } });
hooks6.push({ call: "users.list", subject: "nora@rt-client.test", fn: () => handBack6(RT.id, "nora@rt-client.test", "ops@avail-rt.sys.test", "rt-client.test") });
hooks6.push({
  call: "users.list",
  subject: "ops@avail-rt.sys.test",
  fn: async () => {
    workspaces.delete("ops@avail-rt.sys.test");
    await prisma.adminAccount.update({ where: { id: RT.id }, data: { impersonationEmail: "ops-2@avail-rt.sys.test" } });
  },
});
e6 = null;
try {
  await syncAdminLicense(RT.id);
} catch (e) {
  e6 = e;
}
a6 = await accessOf(RT.id);
check("changed hands twice: a 409 saying what happened and to run it again; nothing saved", e6?.statusCode === 409 && /changed while Google was being read/.test(e6?.message ?? "") && /Run it again/.test(e6?.message ?? "") && a6.accessStatus === "ok" && (await prisma.licenseSnapshot.count({ where: { adminAccountId: RT.id } })) === snapsRT, { e6: e6?.message, code: e6?.statusCode, a6 });

// a pool whose admin really is gone is still marked, as before
const RG = await mkRecycled6("Really Gone", "avail-rg.sys.test", 3, { impersonationEmail: "gone@rg-client.test", isPlaceholder: false });
e6 = null;
try {
  await syncAdminLicense(RG.id);
} catch (e) {
  e6 = e;
}
a6 = await accessOf(RG.id);
check("an admin that is really gone: admin_missing saved and a POOL_ACCESS error, as before", e6?.code === "POOL_ACCESS" && a6.accessStatus === "admin_missing", { e6: e6?.message, a6 });
google.admin = realAdmin6;
check("pause hooks all used", hooks6.length === 0, hooks6.map((h) => `${h.call} ${h.subject}`));

// ═════════════════════════════════════════════════════════════════════════════
section("7. queue: import after add (before any worker runs)");
await poolAuditQueue.obliterate({ force: true });
const QA = await mkPool("Queue A", "queue-a.test");
const QB = await mkPool("Queue B", "queue-b.test");
const q1 = await enqueueAuditAndImport([QA.id, QB.id]);
const q2 = await enqueueAuditAndImport([QA.id]);
const plain = await enqueuePoolAudits({ adminIds: [QA.id] });
let jobs = await poolAuditQueue.getJobs(["waiting", "delayed", "prioritized", "active"]);
check("queue: two import jobs queued, the repeat deduped", q1.queued === 2 && q2.queued === 0 && q2.alreadyQueued === 1 && jobs.length === 2, { q1, q2, n: jobs.length });
check("queue: a plain audit is not queued over an import job", plain.queued === 0 && plain.alreadyQueued === 1, plain);
check("queue: jobs carry importAfter, 4 attempts, audit-import name", jobs.every((j: any) => j.data.importAfter === true && j.opts.attempts === 4 && j.name === "audit-import"), jobs.map((j: any) => [j.name, j.data, j.opts.attempts]));
await poolAuditQueue.obliterate({ force: true });
const plain2 = await enqueuePoolAudits({ adminIds: [QA.id] });
const imp2 = await enqueueAuditAndImport([QA.id]);
jobs = await poolAuditQueue.getJobs(["waiting", "delayed", "prioritized", "active"]);
check("queue: an import job is queued over a plain audit", plain2.queued === 1 && imp2.queued === 1 && jobs.length === 2, { plain2, imp2 });
const none = await enqueueAuditAndImport([]);
check("queue: empty list queues nothing", none.queued === 0 && none.alreadyQueued === 0);
await poolAuditQueue.obliterate({ force: true });

// ═════════════════════════════════════════════════════════════════════════════
section("8. Save live reading Google (fake) with refresh");
// [review 2026-12-03] a pool added through the console as a client's workspace (addedAs): an old-style
// pool's stored audit keeps marking its admin as ours (rule 8), so it would not stand for rule 9 here
const PF = await mkPool("Fake Pool", "fake.test", { totalLicenses: 4, addedAs: "client" });
workspaces.set("admin@fake.test", {
  users: [
    { email: "admin@fake.test", id: "f-0", admin: true },
    { email: "owner@fake.test", id: "f-1", admin: true, name: "Olive Owner" },
    { email: "two@fake.test", id: "f-2", name: "Tom Two" },
  ],
  domains: [{ domainName: "fake.test", isPrimary: true, verified: true }],
});
googleCalls.length = 0;
r = await saveLiveToRecords(PF.id, { actor });
check("refresh: Google read during the dry run", googleCalls.some((c) => c.startsWith("users.list admin@fake.test")), googleCalls);
// [rule 9] the client's admin admin@fake.test is recorded with the client's users
check("refresh: dry run plans the import (the client's admin too)", r.mode === "import" && r.dryRun === true && r.added.length === 3 && r.added.some((a) => a.email === "admin@fake.test"), r);
const pfStored = (await prisma.adminAccount.findUniqueOrThrow({ where: { id: PF.id } })).workspaceDomains as any[];
check("refresh: audit stored users and domains", (await prisma.poolWorkspaceUser.count({ where: { adminAccountId: PF.id } })) === 3 && pfStored.length === 1 && pfStored[0].domain === "fake.test" && pfStored[0].isPrimary === true && pfStored[0].verified === true, pfStored);
r = await saveLiveToRecords(PF.id, { dryRun: false, actor });
check("refresh: import applied", r.mode === "import" && (await prisma.orderUser.count({ where: { adminAccountId: PF.id, status: "active" } })) === 3, r);
workspaces.get("admin@fake.test")!.users = [
  { email: "admin@fake.test", id: "f-0", admin: true },
  { email: "owner@fake.test", id: "f-1", admin: true, name: "Olive Owner" },
  { email: "tom@fake.test", id: "f-2", name: "Tom Two" },
  { email: "three@fake.test", id: "f-3", name: "Tia Three" },
];
await sleep(5);
r = await saveLiveToRecords(PF.id, { actor });
console.log("    dry:", r.message);
check("refresh: update planned right after an import", r.mode === "update" && r.renamed.length === 1 && r.added.length === 1, r);
r = await saveLiveToRecords(PF.id, { dryRun: false, actor });
check("refresh: update applied", r.mode === "update" && (await prisma.orderUser.count({ where: { adminAccountId: PF.id, status: "active" } })) === 4 && !!(await prisma.orderUser.findFirst({ where: { email: "tom@fake.test", status: "active" } })), r);
r = await saveLiveToRecords(PF.id, { actor });
check("refresh: then nothing", r.mode === "nothing", r);
workspaces.get("admin@fake.test")!.error = DWD_ERROR;
r = await saveLiveToRecords(PF.id, { actor });
check("refresh: DWD revoked -> no_access", r.mode === "no_access" && /DWD/.test(r.message), r);
workspaces.get("admin@fake.test")!.error = "socket hang up";
r = await saveLiveToRecords(PF.id, { actor });
check("refresh: passing Google error -> no_access with try again", r.mode === "no_access" && /try again$/.test(r.message), r);
delete workspaces.get("admin@fake.test")!.error;

// ═════════════════════════════════════════════════════════════════════════════
section("9. audit worker: import right after add");
await poolAuditQueue.obliterate({ force: true });
process.env.__TEST_WORKER = "1";
await import(`${SRC}/workers/licenseSyncWorker.ts`);
// [review 2026-12-03] the import after add runs for pools added through the console: client pools (addedAs)
const W1 = await mkPool("W One", "w-one.test", { projectName: "Proj W", totalLicenses: 3, addedAs: "client" });
const W2 = await mkPool("W Two", "w-two.test", { projectName: "proj w ", totalLicenses: 3, addedAs: "client" });
const W3 = await mkPool("W NoDWD", "w-nodwd.test", { addedAs: "client" });
const W4 = await mkPool("W Empty", "w-empty.test", { addedAs: "client" });
const W5 = await mkPool("W Flaky", "w-flaky.test", { addedAs: "client" });
workspaces.set("admin@w-one.test", {
  users: [
    { email: "admin@w-one.test", id: "w1-0", admin: true },
    { email: "boss@w-one.test", id: "w1-1", admin: true, name: "Big Boss" },
    { email: "staff@w-one.test", id: "w1-2", name: "Some Staff" },
  ],
  domains: [{ domainName: "w-one.test", isPrimary: true, verified: true }],
});
workspaces.set("admin@w-two.test", {
  users: [
    { email: "admin@w-two.test", id: "w2-0", admin: true },
    { email: "boss2@w-two.test", id: "w2-1", admin: true, name: "Boss Two" },
  ],
  domains: [{ domainName: "w-two.test", isPrimary: true, verified: true }],
});
workspaces.set("admin@w-nodwd.test", { users: [], domains: [], error: DWD_ERROR });
workspaces.set("admin@w-empty.test", { users: [{ email: "admin@w-empty.test", id: "we-0", admin: true }], domains: [{ domainName: "w-empty.test", isPrimary: true }] });
workspaces.set("admin@w-flaky.test", { users: [], domains: [], error: "socket hang up" });
const wq = await enqueueAuditAndImport([W1.id, W2.id, W3.id, W4.id, W5.id]);
check("worker: 5 import jobs queued", wq.queued === 5, wq);
async function jobFor(poolId: string) {
  const all = await poolAuditQueue.getJobs(["waiting", "active", "delayed", "prioritized", "completed", "failed"]);
  return all.find((j: any) => j?.data?.adminAccountId === poolId);
}
async function settle(ids: string[], states: string[], ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const st = await Promise.all(ids.map(async (id) => (await jobFor(id))?.getState()));
    if (st.every((s) => s && states.includes(s))) return st;
    if (Date.now() > end) return st;
    await sleep(200);
  }
}
const st = await settle([W1.id, W2.id, W3.id, W4.id], ["completed", "failed"]);
const stFlaky = await settle([W5.id], ["delayed", "failed", "completed"]);
console.log("    job states:", st, stFlaky);
check("worker: jobs for W1..W4 completed", st.every((s) => s === "completed"), st);
const wOrders = await prisma.order.findMany({ where: { domains: { some: { adminAccountId: { in: [W1.id, W2.id] } } } }, include: { client: true, domains: true } });
check("worker: W1 and W2 imported (one order each)", wOrders.length === 2, wOrders.map((o: any) => o.domains.map((d: any) => d.domain)));
check("worker: the two pools of one project share one client", new Set(wOrders.map((o: any) => o.clientId)).size === 1, wOrders.map((o: any) => o.client.email));
check("worker: imported orders are paid", wOrders.every((o: any) => o.manuallyPaid === true));
// [rule 9] the client's admin admin@w-one.test is one of the client's users: recorded too, as a domain admin
check("worker: W1 users recorded, the client's admin too", same(sorted((await prisma.orderUser.findMany({ where: { adminAccountId: W1.id } })).map((u: any) => u.email)), ["admin@w-one.test", "boss@w-one.test", "staff@w-one.test"]) && (await prisma.orderUser.findFirst({ where: { email: "admin@w-one.test" } }))?.isWorkspaceAdmin === true);
const jw1 = await jobFor(W1.id);
check("worker: W1 job returned imported 3", jw1?.returnvalue?.imported === 3, jw1?.returnvalue);
const workerAudit = await prisma.auditLog.findFirst({ where: { eventType: "admin_pools.clients_adopted", adminAccountId: W1.id } });
check("worker: its import is audited as the system", workerAudit?.actorType === "system", workerAudit);
const w3 = await prisma.adminAccount.findUniqueOrThrow({ where: { id: W3.id } });
check("worker: W3 (no DWD) marked and not imported", w3.accessStatus === "dwd_missing" && (await prisma.orderDomain.count({ where: { adminAccountId: W3.id } })) === 0 && (await jobFor(W3.id))?.returnvalue?.imported === 0, { status: w3.accessStatus, rv: (await jobFor(W3.id))?.returnvalue });
// [rule 9] a client pool whose only user is the stored admin still records it
check("worker: W4 (only the client's admin) imported: its admin recorded as the domain's admin", (await prisma.orderDomain.count({ where: { adminAccountId: W4.id } })) === 1 && (await jobFor(W4.id))?.returnvalue?.imported === 1 && (await prisma.orderUser.findFirst({ where: { adminAccountId: W4.id } }))?.email === "admin@w-empty.test" && (await prisma.orderUser.findFirst({ where: { adminAccountId: W4.id } }))?.isWorkspaceAdmin === true, (await jobFor(W4.id))?.returnvalue);
const jw5 = await jobFor(W5.id);
check("worker: W5 (passing error) waits for a retry", stFlaky[0] === "delayed" && jw5?.attemptsMade === 1, { state: stFlaky[0], attemptsMade: jw5?.attemptsMade, reason: jw5?.failedReason });
await jw5?.remove().catch(() => {});

// ═════════════════════════════════════════════════════════════════════════════
section("10. add pool controllers queue the import (single + CSV)");
workspaces.set("admin@single-add.test", {
  users: [
    { email: "admin@single-add.test", id: "s-0", admin: true },
    { email: "cl@single-add.test", id: "s-1", admin: true, name: "Clara Lee" },
  ],
  domains: [{ domainName: "single-add.test", isPrimary: true, verified: true }],
});
const { res: cRes, out: cOut } = fakeRes();
await createAdminController(fakeReq({ body: { displayName: "Single Add", primaryEmail: "admin@single-add.test", impersonationEmail: "admin@single-add.test", totalLicenses: 3 } }), cRes);
check("single add: 201", cOut.status === 201 && !!cOut.body?.id, cOut);
const singleId = cOut.body.id as string;
await settle([singleId], ["completed", "failed"]);
// [rule 9] the client's admin is imported with cl@
check("single add: users imported in the background (the client's admin too)", (await prisma.orderUser.count({ where: { adminAccountId: singleId, status: "active" } })) === 2, await jobFor(singleId).then((j: any) => j?.returnvalue));
workspaces.set("admin@csv-one.test", {
  users: [
    { email: "admin@csv-one.test", id: "c1-0", admin: true },
    { email: "a@csv-one.test", id: "c1-1", admin: true, name: "A One" },
    { email: "b@csv-one.test", id: "c1-2", name: "B One" },
  ],
  domains: [{ domainName: "csv-one.test", isPrimary: true, verified: true }],
});
workspaces.set("admin@csv-two.test", {
  users: [{ email: "admin@csv-two.test", id: "c2-0", admin: true }],
  domains: [{ domainName: "csv-two.test", isPrimary: true, verified: true }],
});
const csv = [
  "displayName,primaryEmail,impersonationEmail,totalLicenses,projectName",
  "CSV One,admin@csv-one.test,admin@csv-one.test,3,Proj CSV",
  "CSV Two,admin@csv-two.test,admin@csv-two.test,5,Proj CSV",
  "Dup,admin@normal.test,admin@normal.test,3,",
].join("\n");
const bOut: any = await bulkImportController(fakeReq({ body: { csv, autoSync: true } }));
check("bulk import: 2 created, 1 skipped, importQueued 2", bOut.body?.created === 2 && bOut.body?.skipped === 1 && bOut.body?.importQueued === 2, bOut.body);
const csvIds = (bOut.body?.items ?? []).filter((i: any) => i.status === "created").map((i: any) => i.adminId as string);
await settle(csvIds, ["completed", "failed"]);
const csvOne = await prisma.adminAccount.findFirstOrThrow({ where: { domain: "csv-one.test" } });
check("bulk import: CSV One's users imported (the client's admin too)", (await prisma.orderUser.count({ where: { adminAccountId: csvOne.id, status: "active" } })) === 3);
// let the license sync jobs run too, then the numbers line up
for (let i = 0; i < 50; i++) {
  const c = await licenseSyncQueue.getJobCounts("waiting", "active", "delayed");
  if ((c.waiting ?? 0) + (c.active ?? 0) + (c.delayed ?? 0) === 0) break;
  await sleep(200);
}
await prisma.$executeRawUnsafe("REFRESH MATERIALIZED VIEW current_license_status");
const csvUsage = ((await getAdminUsage([csvOne.id])) as any[])[0];
// [rule 9] every Google user of a client pool is a client user: 3 of 3 used, 0 free, no seat of ours
check("bulk import: after the sync, used 3 = 3 client users (the client's admin included), free 0", csvUsage.google.usedLicenses === 3 && csvUsage.google.freeLicenses === 0 && csvUsage.google.clientUsers === 3 && csvUsage.google.ourAdminSeat === 0 && csvUsage.stats.activeUsers === 3, csvUsage.google);

// ═════════════════════════════════════════════════════════════════════════════
section("11. HTTP routes");
const { createApp } = await import(`${SRC}/app.ts`);
const { signToken } = await import(`${SRC}/modules/auth/auth.service.ts`);
const server = createApp().listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const tok = (role: string) => signToken({ sub: actor.actorId, email: actor.actorEmail, role } as any);
async function call(method: string, p: string, role: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { authorization: `Bearer ${tok(role)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const PH = await mkPool("Http Pool", "http.test", { addedAs: "client" });
workspaces.set("admin@http.test", {
  users: [
    { email: "admin@http.test", id: "h-0", admin: true },
    { email: "boss@http.test", id: "h-1", admin: true, name: "Http Boss" },
  ],
  domains: [{ domainName: "http.test", isPrimary: true, verified: true }],
});
fp = await fingerprint();
let h = await call("POST", `/api/pool-audit/pools/${PH.id}/save-live`, "admin");
check("route: no body means a dry run", h.status === 200 && h.body?.dryRun === true && h.body?.mode === "import", h);
check("route: the dry run wrote nothing", fp === (await fingerprint()));
h = await call("POST", `/api/pool-audit/pools/${PH.id}/save-live`, "support", { dryRun: false });
check("route: support role is refused", h.status === 403, h);
h = await call("POST", `/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: "no" });
check("route: a bad body is a 400", h.status === 400, h);
h = await call("POST", `/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: false });
// [rule 9] admin@http.test is recorded with boss@
check("route: dryRun false applies", h.status === 200 && h.body?.dryRun === false && h.body?.mode === "import" && (await prisma.orderUser.count({ where: { adminAccountId: PH.id } })) === 2, h);
h = await call("GET", `/api/admins/${PH.id}/usage`, "read_only");
check("route: usage has the google object", h.status === 200 && h.body?.google && "ourAdminSeat" in h.body.google && h.body.google.primaryDomain === "http.test" && Array.isArray(h.body.google.workspaceDomains), h.body?.google);
h = await call("POST", `/api/pool-audit/pools/00000000-0000-0000-0000-00000000dead/save-live`, "admin", {});
check("route: unknown pool is a 404", h.status === 404, h);

// ── 11b. long calls as background jobs (Prefer: respond-async) ──────────────
section("11b. long console calls run as background jobs");
const { sweepJobs, KEEP_FINISHED_MS } = await import(`${SRC}/lib/consoleJobs.ts`);
const OTHER_STAFF = "00000000-0000-0000-0000-0000000000ff";
const DEAD = "00000000-0000-0000-0000-00000000dead";
const bearer = (role: string, sub = actor.actorId) =>
  `Bearer ${signToken({ sub, email: actor.actorEmail, role } as any)}`;
async function startJob(p: string, role: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method: "POST",
    headers: { authorization: bearer(role), "content-type": "application/json", prefer: "respond-async" },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, location: res.headers.get("location"), body: await res.json().catch(() => null) as any };
}
async function poll(id: string, role = "read_only", sub = actor.actorId) {
  const res = await fetch(`${base}/api/jobs/${id}`, { headers: { authorization: bearer(role, sub) } });
  return { status: res.status, jobStatus: res.headers.get("job-status"), body: await res.json().catch(() => null) as any };
}
async function waitJob(id: string) {
  for (let i = 0; i < 400; i++) {
    const r = await poll(id);
    if (r.status !== 202) return r;
    await sleep(50);
  }
  throw new Error("job never ended");
}
async function viaJob(p: string, role: string, body?: unknown) {
  const start = await startJob(p, role, body);
  return { start, final: start.status === 202 ? await waitJob(start.body.job.id) : start };
}
/** Timestamps differ from run to run; everything else must match. */
function stripVolatile(v: any): any {
  if (Array.isArray(v)) return v.map(stripVolatile);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) if (!/(At|Time|time)$/.test(k)) o[k] = stripVolatile(x);
    return o;
  }
  return v;
}

// Save live data (dry run): inline and as a job give the same answer.
const inlineDry = await call("POST", `/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: true });
fp = await fingerprint();
fakeListDelayMs = 400;
const sj = await startJob(`/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: true });
check("job: starts with 202, a job id and a Location header", sj.status === 202 && typeof sj.body?.job?.id === "string" && sj.location === `/api/jobs/${sj.body?.job?.id}`, sj);
const running = await poll(sj.body.job.id);
check("job: a poll while it runs answers 202 running", running.status === 202 && running.body?.job?.status === "running" && typeof running.body?.job?.elapsedMs === "number", running);
const doneJob = await waitJob(sj.body.job.id);
fakeListDelayMs = 0;
check("job: the result is the endpoint's own answer", inlineDry.status === 200 && doneJob.status === 200 && same(stripVolatile(doneJob.body), stripVolatile(inlineDry.body)), { job: doneJob, inline: inlineDry });
check("job: a dry run as a job writes nothing", fp === (await fingerprint()));
check("job: Job-Status says running, then done", running.jobStatus === "running" && (doneJob as any).jobStatus === "done", [running.jobStatus, (doneJob as any).jobStatus]);
const again = await poll(sj.body.job.id);
check("job: a finished answer can be read again", again.status === 200 && same(again.body, doneJob.body), again.status);

// Refusals come back exactly as the endpoint gives them.
const inl404 = await call("POST", `/api/pool-audit/pools/${DEAD}/save-live`, "admin", {});
const job404 = await viaJob(`/api/pool-audit/pools/${DEAD}/save-live`, "admin", {});
check("job: a failed job's answer is marked done too", (job404.final as any).jobStatus === "done", (job404.final as any).jobStatus);
check("job: a refusal (404) comes back with the same status and body", job404.start.status === 202 && inl404.status === 404 && job404.final.status === 404 && same(job404.final.body, inl404.body), { inl404, job404 });
const inl400 = await call("POST", `/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: "no" });
const job400 = await viaJob(`/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: "no" });
check("job: bad input comes back as the same 400", inl400.status === 400 && job400.final.status === 400 && same(job400.final.body, inl400.body), { inl400, job400 });
const job403 = await startJob(`/api/pool-audit/pools/${PH.id}/save-live`, "support", { dryRun: false });
check("job: a role refusal is immediate (403, no job)", job403.status === 403 && !job403.body?.job, job403);
const badCsv = 'displayName,primaryEmail,impersonationEmail\n"never closed,a@b.test,a@b.test';
const inlCsv = await call("POST", "/api/admins/bulk-import", "admin", { csv: badCsv });
const jobCsv = await viaJob("/api/admins/bulk-import", "admin", { csv: badCsv });
check("job: a handler's own 400 (CSV that does not parse) comes back the same", inlCsv.status === 400 && inlCsv.body?.error === "csv_parse_error" && jobCsv.final.status === 400 && same(jobCsv.final.body, inlCsv.body), { inlCsv, jobCsv });

// Who can read a job.
const other = await poll(sj.body.job.id, "super_admin", OTHER_STAFF);
check("job: another staff member gets 404", other.status === 404 && other.body?.error === "JOB_NOT_FOUND", other);
const unknownJob = await poll("11111111-1111-1111-1111-111111111111");
check("job: an unknown id is a 404 that says to run it again", unknownJob.status === 404 && /Run it again/.test(unknownJob.body?.message ?? ""), unknownJob);
const noLogin = await fetch(`${base}/api/jobs/${sj.body.job.id}`);
check("job: reading a job needs a login", noLogin.status === 401, noLogin.status);

// The other long calls.
domainsGetEnabled = true;
const inlDetect = await call("POST", "/api/admins/detect-domain", "support", { domain: "HTTP.test" });
const jobDetect = await viaJob("/api/admins/detect-domain", "support", { domain: "HTTP.test" });
domainsGetEnabled = false;
const byPool = (a: any[]) => [...(a ?? [])].sort((x, y) => String(x.adminId).localeCompare(String(y.adminId)));
const normDetect = (b: any) => ({ ...b, matches: byPool(b?.matches), errors: byPool(b?.errors) });
check("job: detect-domain finds the pool, same answer as inline", jobDetect.start.status === 202 && jobDetect.final.status === 200 && jobDetect.final.body?.matches?.some((m: any) => m.adminId === PH.id) && same(normDetect(jobDetect.final.body), normDetect(inlDetect.body)), { inline: inlDetect, job: jobDetect.final });
/** Each audit stores its user rows anew (new row ids); compare what they say. */
const auditView = (b: any) => ({ ...stripVolatile(b), users: (b?.users ?? []).map((u: any) => { const { id: _rowId, ...rest } = stripVolatile(u); return rest; }) });
const inlAudit = await call("POST", `/api/pool-audit/pools/${PH.id}/run`, "support");
const jobAudit = await viaJob(`/api/pool-audit/pools/${PH.id}/run`, "support", {});
check("job: Run audit now gives the pool's workspace, same as inline", inlAudit.status === 200 && jobAudit.final.status === 200 && same(auditView(jobAudit.final.body), auditView(inlAudit.body)), { inline: inlAudit, job: jobAudit.final });
const inlAdopt = await call("POST", "/api/pool-audit/adopt", "admin", { adminIds: [PH.id], dryRun: true });
const jobAdopt = await viaJob("/api/pool-audit/adopt", "admin", { adminIds: [PH.id], dryRun: true });
check("job: an import plan (adopt dry run), same as inline", inlAdopt.status === 200 && jobAdopt.final.status === 200 && same(stripVolatile(jobAdopt.final.body), stripVolatile(inlAdopt.body)), { inline: inlAdopt, job: jobAdopt.final });
const jobProxies = await viaJob("/api/proxies/bulk", "admin", { text: "10.0.0.1:8080\n10.0.0.2:8080" });
check("job: bulk proxies add them", jobProxies.final.status === 200 && jobProxies.final.body?.created === 2, jobProxies.final);
const inlProxies = await call("POST", "/api/proxies/bulk", "admin", { text: "10.0.0.1:8080\n10.0.0.2:8080" });
check("inline: the same proxies again are skipped", inlProxies.status === 200 && inlProxies.body?.skipped === 2 && inlProxies.body?.created === 0, inlProxies);
const goodCsv = "displayName,primaryEmail,impersonationEmail,totalLicenses\nJob Csv,admin@job-csv.test,admin@job-csv.test,2";
workspaces.set("admin@job-csv.test", { users: [{ email: "admin@job-csv.test", id: "jc-0", admin: true }], domains: [{ domainName: "job-csv.test", isPrimary: true, verified: true }] });
const jobImport = await viaJob("/api/admins/bulk-import", "admin", { csv: goodCsv, autoSync: false });
check("job: a CSV import creates the pool", jobImport.final.status === 200 && jobImport.final.body?.created === 1 && (await prisma.adminAccount.count({ where: { domain: "job-csv.test" } })) === 1, jobImport.final);

// Finished answers are kept for a while, then forgotten.
sweepJobs(Date.now() + KEEP_FINISHED_MS - 60_000);
check("job: kept before KEEP_FINISHED_MS", (await poll(sj.body.job.id)).status === 200);
sweepJobs(Date.now() + KEEP_FINISHED_MS + 1000);
const swept = await poll(sj.body.job.id);
check("job: forgotten after KEEP_FINISHED_MS", swept.status === 404 && swept.body?.error === "JOB_NOT_FOUND", swept);

// Polls do not use up the rate limit (200 a minute).
fakeListDelayMs = 3000;
const longJob = await startJob(`/api/pool-audit/pools/${PH.id}/save-live`, "admin", { dryRun: true });
const pollStatuses = new Set<number>();
for (let i = 0; i < 230; i++) pollStatuses.add((await poll(longJob.body.job.id)).status);
fakeListDelayMs = 0;
const afterPolls = await call("GET", `/api/admins/${PH.id}/usage`, "read_only");
check("job: 230 polls in a row are never rate limited", !pollStatuses.has(429) && pollStatuses.has(202), [...pollStatuses]);
check("job: other calls still work after them", afterPolls.status === 200, afterPolls.status);
await waitJob(longJob.body.job.id);

// The console's own helper (frontend/src/api/jobs.ts) against this server.
const FRONT = path.resolve(BACKEND, "../frontend");
(globalThis as any).localStorage = { getItem: () => bearer("admin").slice(7), setItem() {}, removeItem() {} };
(globalThis as any).window ??= { location: { pathname: "/", href: "/" } };
const { api } = await import(`${FRONT}/src/api/client.ts`);
const { postAsJob } = await import(`${FRONT}/src/api/jobs.ts`);
api.defaults.baseURL = base;
fakeListDelayMs = 1500;
const tHelper = Date.now();
const viaHelper = await postAsJob(`/api/pool-audit/pools/${PH.id}/save-live`, { dryRun: true });
const helperMs = Date.now() - tHelper;
fakeListDelayMs = 0;
check("console helper: waits for the job and returns the endpoint's answer", helperMs >= 1500 && same(stripVolatile(viaHelper), stripVolatile(inlineDry.body)), { helperMs, viaHelper });
let helperErr: any = null;
try { await postAsJob(`/api/pool-audit/pools/${DEAD}/save-live`, {}); } catch (e) { helperErr = e; }
check("console helper: a refusal rejects with the endpoint's status and body", helperErr?.response?.status === 404 && helperErr?.response?.data?.error === "NOT_FOUND" && same(helperErr?.response?.data, inl404.body), helperErr?.response?.data ?? String(helperErr));
const inPlace = await postAsJob(`/api/admins/usage`, { adminIds: [PH.id] });
check("console helper: an endpoint that answers in place is returned as it is", Array.isArray(inPlace) && (inPlace as any[]).length === 1, inPlace);

// The helper with a fake transport: lost polls, a backend restart, a job that never ends.
const realAdapter = api.defaults.adapter;
const reply = (config: any, status: number, data: unknown) => ({ status, statusText: String(status), data, headers: {}, config });
const netErr = (config: any) => Object.assign(new Error("Network Error"), { code: "ERR_NETWORK", config, isAxiosError: true });
let n = 0;
api.defaults.adapter = (async (config: any) => {
  if (config.method === "post") return reply(config, 202, { job: { id: "fake-1", status: "running" } });
  n += 1;
  if (n <= 3) throw netErr(config);
  if (n === 4) return reply(config, 202, { job: { status: "running" } });
  return reply(config, 200, { done: true });
}) as any;
const survived = await postAsJob<any>("/api/x", {});
check("console helper: 3 lost polls in a row are ridden out", survived?.done === true && n === 5, { survived, n });
n = 0;
api.defaults.adapter = (async (config: any) => {
  if (config.method === "post") return reply(config, 202, { job: { id: "fake-2", status: "running" } });
  n += 1;
  throw netErr(config);
}) as any;
let gaveUp: any = null;
try { await postAsJob("/api/x", {}); } catch (e) { gaveUp = e; }
check("console helper: 5 lost polls in a row give up with the network error", gaveUp?.code === "ERR_NETWORK" && n === 5, { code: gaveUp?.code, n });
const httpErr = (config: any, status: number, headers: Record<string, string>, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, config, response: { status, headers, data, config } });
n = 0;
api.defaults.adapter = (async (config: any) => {
  if (config.method === "post") return reply(config, 202, { job: { id: "fake-4", status: "running" } });
  n += 1;
  throw httpErr(config, 502, { "job-status": "done" }, { error: "GOOGLE_API_ERROR", message: "Google said no" });
}) as any;
let jobOwn502: any = null;
try { await postAsJob("/api/x", {}); } catch (e) { jobOwn502 = e; }
check("console helper: a job that itself ended in a 502 is shown at once (no retries)", jobOwn502?.response?.status === 502 && jobOwn502?.response?.data?.message === "Google said no" && n === 1, { n, status: jobOwn502?.response?.status });
n = 0;
api.defaults.adapter = (async (config: any) => {
  if (config.method === "post") return reply(config, 202, { job: { id: "fake-5", status: "running" } });
  n += 1;
  if (n === 1) throw httpErr(config, 502, {}, "<html>Bad gateway</html>");
  return reply(config, 200, { done: true });
}) as any;
const after502 = await postAsJob<any>("/api/x", {});
check("console helper: a proxy's 502 (no Job-Status) is retried", after502?.done === true && n === 2, { after502, n });
const realNow = Date.now;
let jumped = false;
api.defaults.adapter = (async (config: any) => {
  if (config.method === "post") return reply(config, 202, { job: { id: "fake-3", status: "running" } });
  if (!jumped) { jumped = true; const t = realNow(); Date.now = () => t + 21 * 60_000; }
  return reply(config, 202, { job: { status: "running" } });
}) as any;
let tooLong: any = null;
try { await postAsJob("/api/x", {}); } catch (e) { tooLong = e; }
Date.now = realNow;
check("console helper: past 20 minutes it stops waiting with ECONNABORTED (pages say it may still run)", tooLong?.code === "ECONNABORTED", tooLong?.message);
api.defaults.adapter = realAdapter;

// ── 11c. Detect reads each pool's own domain list ───────────────────────────
section("11c. Detect reads each pool's own domain list (domains, aliases, refusals)");
const D1 = await mkPool("Detect One", "d1.test");
const D2 = await mkPool("Detect Two", "d2.test");
const D3 = await mkPool("Detect Three", "d3.test");
const D4 = await mkPool("Detect Four", "d4.test");
workspaces.set("admin@d1.test", { users: [], domains: [{ domainName: "d1.test", isPrimary: true, verified: true }, { domainName: "target-x.test", verified: false }] as any });
workspaces.set("admin@d2.test", { users: [], domains: [{ domainName: "d2.test", isPrimary: true, verified: true, domainAliases: [{ domainAliasName: "alias-x.test", verified: true }] }] as any });
workspaces.set("admin@d3.test", { users: [], domains: [], error: "Not Authorized to access this resource/api" });
workspaces.set("admin@d4.test", { users: [], domains: [{ domainName: "d4.test", isPrimary: true, verified: true }] });
googleCalls.length = 0;
const det1 = await call("POST", "/api/admins/detect-domain", "support", { domain: "TARGET-X.test " });
const m1 = det1.body?.matches ?? [];
const e1 = new Map((det1.body?.errors ?? []).map((e: any) => [e.adminId, e.error]));
check("detect: a secondary domain is found, case and spaces ignored, verified as Google says", det1.status === 200 && det1.body?.domain === "target-x.test" && m1.length === 1 && m1[0].adminId === D1.id && m1[0].verified === false, det1.body);
check("detect: a pool that refuses (403) is listed as not checked", e1.get(D3.id) === "Not Authorized to access this resource/api", [...e1.entries()].filter(([k]) => [D1.id, D2.id, D3.id, D4.id].includes(k as string)));
check("detect: pools that answer without the domain are neither matches nor errors", !e1.has(D1.id) && !e1.has(D2.id) && !e1.has(D4.id) && !m1.some((m: any) => m.adminId === D4.id), det1.body?.matches);
check("detect: only domains.list is used (one call per pool), never domains.get", googleCalls.some((c) => c === "domains.list admin@d4.test") && !googleCalls.some((c) => c.startsWith("domains.get")), googleCalls.filter((c) => c.startsWith("domains")).slice(0, 5));
const det2 = await call("POST", "/api/admins/detect-domain", "support", { domain: "alias-x.test" });
check("detect: a domain alias is found in its pool", det2.status === 200 && (det2.body?.matches ?? []).length === 1 && det2.body.matches[0].adminId === D2.id && det2.body.matches[0].verified === true, det2.body?.matches);
const det3 = await call("POST", "/api/admins/detect-domain", "support", { domain: "nowhere-x.test" });
check("detect: a domain in no pool has no matches", det3.status === 200 && (det3.body?.matches ?? []).length === 0, det3.body?.matches);

server.close();

// ═════════════════════════════════════════════════════════════════════════════
section("11d. pool type when a pool is added: detection (System Domains, active or not), Verify DWD, the override, the CSV column, a pool of ours that is not empty");
{
  const { detectPoolType } = await import(`${SRC}/modules/admins/admin.service.ts`);
  const { verifyAdminController } = await import(`${SRC}/modules/admins/admin.controller.ts`);
  await prisma.systemDomain.createMany({ data: [{ domain: "dukori-rt.test", active: true }, { domain: "dumiex-rt.test", active: false }] });
  const dt1 = await detectPoolType("Admin@QuartzLark.Dukori-RT.test");
  check("detect: an address on a sub-domain of an active System Domain is ours, with the reason", dt1.poolType === "ours" && dt1.reason === "quartzlark.dukori-rt.test is a sub-domain of dukori-rt.test, one of our System Domains", dt1);
  const dt2 = await detectPoolType("admin@pool9.dumiex-rt.test");
  check("detect: a sub-domain of an inactive System Domain is ours too", dt2.poolType === "ours" && dt2.reason === "pool9.dumiex-rt.test is a sub-domain of dumiex-rt.test, one of our System Domains", dt2);
  const dt3 = await detectPoolType("admin@acmecorp-rt.test");
  check("detect: a client's own domain is a client pool, with the reason", dt3.poolType === "client" && /^acmecorp-rt\.test is not one of our System Domains or a sub-domain of one/.test(dt3.reason), dt3);
  const dt4 = await detectPoolType("admin@dukori-rt.test");
  const dt5 = await detectPoolType("admin@notdukori-rt.test");
  check("detect: a System Domain itself is ours; a name that only ends like one is not", dt4.poolType === "ours" && dt4.reason === "dukori-rt.test is one of our System Domains" && dt5.poolType === "client", [dt4, dt5]);

  // Verify DWD says what it detected, on success and on a refusal
  workspaces.set("admin@verify.dukori-rt.test", { users: [{ email: "admin@verify.dukori-rt.test", id: "v-0", admin: true }], domains: [{ domainName: "verify.dukori-rt.test", isPrimary: true, verified: true }] });
  customersGetEnabled = true;
  const { res: v1Res, out: v1 } = fakeRes();
  await verifyAdminController(fakeReq({ body: { impersonationEmail: "admin@verify.dukori-rt.test" } }), v1Res);
  customersGetEnabled = false;
  check("Verify DWD: ok, with detectedPoolType 'ours' and its reason", v1.status === 200 && v1.body?.ok === true && v1.body?.detectedPoolType === "ours" && v1.body?.poolTypeReason === "verify.dukori-rt.test is a sub-domain of dukori-rt.test, one of our System Domains", v1);
  const { res: v2Res, out: v2 } = fakeRes();
  await verifyAdminController(fakeReq({ body: { impersonationEmail: "admin@acmecorp-rt.test" } }), v2Res);
  check("Verify DWD: a refusal still says what it detected ('client')", v2.status === 400 && v2.body?.ok === false && v2.body?.detectedPoolType === "client" && /not one of our System Domains/.test(v2.body?.poolTypeReason ?? ""), v2);

  // Add pool, detected ours, only our admin in Google: offered once the check after the add ran
  const addPool = async (body: Record<string, unknown>) => {
    const { res, out } = fakeRes();
    await createAdminController(fakeReq({ body: { totalLicenses: 3, ...body } }), res);
    if (out.status === 201) await settle([out.body.id], ["completed", "failed"]);
    return out;
  };
  workspaces.set("admin@ours-one.dukori-rt.test", { users: [{ email: "admin@ours-one.dukori-rt.test", id: "o1-0", admin: true }], domains: [{ domainName: "ours-one.dukori-rt.test", isPrimary: true, verified: true }] });
  const a1 = await addPool({ displayName: "Ours One", primaryEmail: "admin@ours-one.dukori-rt.test", impersonationEmail: "admin@ours-one.dukori-rt.test" });
  const p1 = await prisma.adminAccount.findUniqueOrThrow({ where: { id: a1.body.id } });
  const c1 = (await listPoolCandidates({ clientId: null, poolId: p1.id }))[0];
  check("add: detected ours; recorded as a pool of ours our admin runs on its own domain", a1.status === 201 && a1.body.poolType === "ours" && p1.addedAs === "ours" && p1.isPlaceholder === true && p1.placeholderEmail === "admin@ours-one.dukori-rt.test" && p1.placeholderDomain === "ours-one.dukori-rt.test", { body: a1.body, p1 });
  check("add: Google holds only our admin and its domain, so it is available (idleSince, our admin's Google id), nothing imported", !!p1.idleSince && p1.operatorGoogleId === "o1-0" && (await prisma.orderDomain.count({ where: { adminAccountId: p1.id } })) === 0 && (await prisma.adminPoolEvent.count({ where: { adminAccountId: p1.id, eventType: "pool_available" } })) === 1, { idle: p1.idleSince, gid: p1.operatorGoogleId });
  check("add: the pool is offered to a new client, every seat free", c1?.eligible === true && c1?.freeLicenses === 3, c1);
  const g1 = await getAdmin(p1.id);
  check("GET /api/admins/:id says poolType 'ours', not a legacy pool", g1.poolType === "ours" && g1.legacyPool === false, { poolType: g1.poolType, legacy: g1.legacyPool });

  // a pool of ours whose workspace holds more than our admin stays unavailable, saying why
  workspaces.set("admin@ours-two.dukori-rt.test", {
    users: [{ email: "admin@ours-two.dukori-rt.test", id: "o2-0", admin: true }, { email: "stray@ours-two.dukori-rt.test", id: "o2-1" }],
    domains: [{ domainName: "ours-two.dukori-rt.test", isPrimary: true, verified: true }, { domainName: "leftover-rt.test", isPrimary: false, verified: true }],
  });
  const a2 = await addPool({ displayName: "Ours Two", primaryEmail: "admin@ours-two.dukori-rt.test", impersonationEmail: "admin@ours-two.dukori-rt.test" });
  const p2 = await prisma.adminAccount.findUniqueOrThrow({ where: { id: a2.body.id } });
  const c2 = (await listPoolCandidates({ clientId: null, poolId: p2.id }))[0];
  const ev2 = await prisma.adminPoolEvent.findFirst({ where: { adminAccountId: p2.id, eventType: "pool_not_empty" } });
  check("an 'ours' workspace that holds another user and domain stays unavailable: no idleSince, nothing imported", a2.body.poolType === "ours" && p2.idleSince === null && (await prisma.orderDomain.count({ where: { adminAccountId: p2.id } })) === 0, { idle: p2.idleSince });
  check("  the journal says what else is there, and the picker says why it is not offered", /stray@ours-two\.dukori-rt\.test/.test(ev2?.detail ?? "") && /leftover-rt\.test/.test(ev2?.detail ?? "") && c2?.eligible === false && /added as one of our pools/.test(c2?.reason ?? ""), { ev: ev2?.detail, c2 });
  workspaces.get("admin@ours-two.dukori-rt.test")!.users.splice(1);
  workspaces.get("admin@ours-two.dukori-rt.test")!.domains.splice(1);
  await auditPool(p2.id);
  const p2b = await prisma.adminAccount.findUniqueOrThrow({ where: { id: p2.id } });
  check("  once staff clean it up in Google, an audit makes it available", !!p2b.idleSince && (await listPoolCandidates({ clientId: null, poolId: p2.id }))[0]?.eligible === true, { idle: p2b.idleSince });

  // the override, both ways
  workspaces.set("admin@forced-client.dukori-rt.test", {
    users: [{ email: "admin@forced-client.dukori-rt.test", id: "fc-0", admin: true }, { email: "kai@forced-client.dukori-rt.test", id: "fc-1" }],
    domains: [{ domainName: "forced-client.dukori-rt.test", isPrimary: true, verified: true }],
  });
  const a3 = await addPool({ displayName: "Forced Client", primaryEmail: "admin@forced-client.dukori-rt.test", impersonationEmail: "admin@forced-client.dukori-rt.test", poolType: "client" });
  const p3 = await prisma.adminAccount.findUniqueOrThrow({ where: { id: a3.body.id } });
  check("override 'client' on one of our sub-domains: a client pool, its users imported (its admin too)", a3.body.poolType === "client" && p3.addedAs === "client" && p3.placeholderDomain === null && p3.isPlaceholder === false && (await prisma.orderUser.count({ where: { adminAccountId: p3.id, status: "active" } })) === 2, { body: a3.body.poolType, p3: [p3.addedAs, p3.placeholderDomain] });
  workspaces.set("admin@forced-ours-rt.test", { users: [{ email: "admin@forced-ours-rt.test", id: "fo-0", admin: true }], domains: [{ domainName: "forced-ours-rt.test", isPrimary: true, verified: true }] });
  const a4 = await addPool({ displayName: "Forced Ours", primaryEmail: "admin@forced-ours-rt.test", impersonationEmail: "admin@forced-ours-rt.test", poolType: "ours" });
  const p4 = await prisma.adminAccount.findUniqueOrThrow({ where: { id: a4.body.id } });
  check("override 'ours' on a domain that is none of ours: a pool of ours, available once it shows only our admin", a4.body.poolType === "ours" && p4.addedAs === "ours" && p4.placeholderDomain === "forced-ours-rt.test" && !!p4.idleSince, { body: a4.body.poolType, p4: [p4.addedAs, p4.placeholderDomain, p4.idleSince] });
  const bad = fakeRes();
  let badErr: any = null;
  try {
    await createAdminController(fakeReq({ body: { displayName: "Bad", primaryEmail: "admin@bad-rt.test", impersonationEmail: "admin@bad-rt.test", poolType: "theirs" } }), bad.res);
  } catch (e) {
    badErr = e;
  }
  check("an unknown poolType is refused (validation)", !!badErr && (await prisma.adminAccount.count({ where: { domain: "bad-rt.test" } })) === 0, badErr?.message);

  // the CSV column
  for (const [sub, users] of [["csv-o.dukori-rt.test", 1], ["csv-d.dukori-rt.test", 1], ["csv-c-rt.test", 2], ["csv-e-rt.test", 2]] as const) {
    workspaces.set(`admin@${sub}`, {
      users: [{ email: `admin@${sub}`, id: `${sub}-0`, admin: true }, ...(users > 1 ? [{ email: `ann@${sub}`, id: `${sub}-1` }] : [])],
      domains: [{ domainName: sub, isPrimary: true, verified: true }],
    });
  }
  const csvPt = [
    "displayName,primaryEmail,impersonationEmail,totalLicenses,poolType",
    "CSV Ours,admin@csv-o.dukori-rt.test,admin@csv-o.dukori-rt.test,3,ours",
    "CSV Detected Ours,admin@csv-d.dukori-rt.test,admin@csv-d.dukori-rt.test,3,",
    "CSV Client,admin@csv-c-rt.test,admin@csv-c-rt.test,3,Client",
    "CSV Detected Client,admin@csv-e-rt.test,admin@csv-e-rt.test,3,",
    "CSV Bad Type,admin@csv-x-rt.test,admin@csv-x-rt.test,3,theirs",
  ].join("\n");
  const bp: any = await bulkImportController(fakeReq({ body: { csv: csvPt } }));
  const item = (d: string) => (bp.body?.items ?? []).find((i: any) => i.domain === d);
  check("CSV poolType column: explicit, empty (detected) and refused rows", bp.body?.created === 4 && bp.body?.failed === 1 && item("csv-o.dukori-rt.test")?.poolType === "ours" && item("csv-d.dukori-rt.test")?.poolType === "ours" && item("csv-c-rt.test")?.poolType === "client" && item("csv-e-rt.test")?.poolType === "client" && item("csv-x-rt.test")?.status === "failed" && /poolType "theirs" must be ours or client/.test(item("csv-x-rt.test")?.message ?? ""), bp.body?.items);
  const csvIdsPt = (bp.body?.items ?? []).filter((i: any) => i.status === "created").map((i: any) => i.adminId as string);
  await settle(csvIdsPt, ["completed", "failed"]);
  const rowsPt = await prisma.adminAccount.findMany({ where: { id: { in: csvIdsPt } }, select: { domain: true, addedAs: true, idleSince: true, placeholderDomain: true, _count: { select: { orderUsers: true } } } });
  const rowPt = (d: string) => rowsPt.find((r: any) => r.domain === d);
  check("  the pools of ours are available (only our admin), the client pools' users imported (their admin too)", rowPt("csv-o.dukori-rt.test")?.addedAs === "ours" && !!rowPt("csv-o.dukori-rt.test")?.idleSince && rowPt("csv-d.dukori-rt.test")?.placeholderDomain === "csv-d.dukori-rt.test" && rowPt("csv-c-rt.test")?.addedAs === "client" && rowPt("csv-c-rt.test")?._count.orderUsers === 2 && rowPt("csv-e-rt.test")?._count.orderUsers === 2, rowsPt);
}

// ═════════════════════════════════════════════════════════════════════════════
section("11e. rule 9, the owner's example: a project of 7 client workspaces (the client's domain primary, 3 users each: its admin + 2), added by CSV");
{
  const { getPoolWorkspace } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
  const { getProjectByName, listProjects } = await import(`${SRC}/modules/projects/projects.service.ts`);
  const PROJECT = "Umbrelly Seven RT";
  const header = "displayName,projectName,projectSheet,primaryEmail,password,impersonationEmail,totalLicenses,adminCreatedAt,provider,recoveryEmail";
  const lines = [header];
  for (let i = 1; i <= 7; i++) {
    const d = `umbrelly${i}-rt.test`;
    workspaces.set(`admin@${d}`, {
      users: [
        { email: `admin@${d}`, id: `u${i}-0`, admin: true, name: `Admin ${i}` },
        { email: `sara@${d}`, id: `u${i}-1`, name: `Sara ${i}` },
        { email: `tom@${d}`, id: `u${i}-2`, name: `Tom ${i}` },
      ],
      domains: [{ domainName: d, isPrimary: true, verified: true }],
    });
    lines.push(`Umbrelly ${i},${PROJECT},https://docs.google.com/spreadsheets/d/u${i},admin@${d},Pw${i}-secret!,admin@${d},3,2026-11-20,Provider U,rescue${i}@elsewhere-rt.test`);
  }
  // and one client workspace whose only user is its admin
  workspaces.set("admin@umbrelly-solo-rt.test", { users: [{ email: "admin@umbrelly-solo-rt.test", id: "us-0", admin: true }], domains: [{ domainName: "umbrelly-solo-rt.test", isPrimary: true, verified: true }] });
  lines.push("Umbrelly Solo,Umbrelly Solo RT,,admin@umbrelly-solo-rt.test,PwSolo!,admin@umbrelly-solo-rt.test,1,,Provider U,");
  const out: any = await bulkImportController(fakeReq({ body: { csv: lines.join("\n"), autoSync: true } }));
  const ids = (out.body?.items ?? []).filter((i: any) => i.status === "created").map((i: any) => i.adminId as string);
  check("the CSV (the owner's header) adds 8 pools, every one detected as a client's own workspace", out.body?.created === 8 && (out.body?.items ?? []).every((i: any) => i.poolType === "client"), out.body);
  await settle(ids, ["completed", "failed"]);
  for (let i = 0; i < 50; i++) {
    const c = await licenseSyncQueue.getJobCounts("waiting", "active", "delayed");
    if ((c.waiting ?? 0) + (c.active ?? 0) + (c.delayed ?? 0) === 0) break;
    await sleep(200);
  }
  await prisma.$executeRawUnsafe("REFRESH MATERIALIZED VIEW current_license_status");
  const pools = await prisma.adminAccount.findMany({ where: { projectName: PROJECT }, orderBy: { displayName: "asc" } });
  const usages = (await getAdminUsage(pools.map((p: any) => p.id))) as any[];
  const bad7: unknown[] = [];
  for (const p of pools) {
    const u = usages.find((x) => x.admin.id === p.id)!;
    const g = u.google;
    const recs = u.users.filter((x: any) => x.status === "active");
    const adminRec = recs.find((x: any) => x.email === p.impersonationEmail);
    const ok =
      g.usedLicenses === 3 && g.freeLicenses === 0 && g.clientUsers === 3 && g.ourAdminSeat === 0 && g.poolType === "client" &&
      u.stats.activeDomains === 1 && u.stats.activeUsers === 3 && recs.length === 3 && adminRec?.isWorkspaceAdmin === true && adminRec?.isRunAs === true &&
      g.clientUsers - u.stats.activeUsers === 0;
    if (!ok) bad7.push({ pool: p.displayName, google: g, stats: u.stats, recs: recs.map((x: any) => [x.email, x.isWorkspaceAdmin, x.isRunAs]) });
  }
  check("each of the 7 pools: 3 client users, 3 of 3 seats used, 0 free, no seat of ours; its 3 users recorded, the admin marked as the domain's admin and the account the system works through; none 'not in our records'", pools.length === 7 && bad7.length === 0, bad7);
  const live1 = await listWorkspaceUsers(pools[0]!.id);
  check("the live users tab: 3 users, 3 used, 0 free; nobody is 'our admin'; the client's admin is the run-as account", live1.total === 3 && live1.used === 3 && live1.free === 0 && live1.poolType === "client" && live1.users.every((x: any) => !x.isOurAdmin) && live1.users.find((x: any) => x.isRunAs)?.primaryEmail === pools[0]!.impersonationEmail, live1);
  const card1 = await getPoolWorkspace(pools[0]!.id);
  check("the audit card: 3 users, 1 super admin, nobody ours, the client's admin marked as the run-as account", card1.workspaceUserCount === 3 && card1.workspaceAdminCount === 1 && card1.users.every((x: any) => !x.isOperator) && card1.users.filter((x: any) => x.isRunAs).length === 1, { n: card1.workspaceUserCount, a: card1.workspaceAdminCount, users: card1.users.map((x: any) => [x.email, x.isOperator, x.isRunAs]) });
  const list = (await listAdmins({ search: "Umbrelly " })).items.filter((r: any) => r.project_name === PROJECT) as any[];
  check("the pools list: every row 3 client users, 3 used, 0 free, a client pool (not legacy)", list.length === 7 && list.every((r) => r.client_users === 3 && r.used_licenses === 3 && r.free_licenses === 0 && r.poolType === "client" && r.legacyPool === false), list.map((r) => [r.display_name, r.client_users, r.used_licenses, r.free_licenses, r.poolType, r.legacyPool]));
  const proj = await getProjectByName(PROJECT);
  check("the project shows the 7 domains and the 21 users, one client", proj.adminCount === 7 && proj.totals.activeDomains === 7 && proj.totals.activeUsers === 21 && proj.totals.uniqueClients === 1, proj.totals);
  const projRow = (await listProjects({ search: PROJECT })).items.find((x: any) => x.projectName === PROJECT);
  check("the projects list: 21 seats used of 21, 0 free", projRow?.totalLicenses === 21 && projRow?.used === 21 && projRow?.free === 0, projRow);
  const solo = await prisma.adminAccount.findFirstOrThrow({ where: { domain: "umbrelly-solo-rt.test" } });
  const soloUsers = await prisma.orderUser.findMany({ where: { adminAccountId: solo.id } });
  const [soloUsage] = (await getAdminUsage([solo.id])) as any[];
  check("a client pool whose only user is its admin still records it (1 of 1 used, 1 client user)", soloUsers.length === 1 && soloUsers[0]!.email === "admin@umbrelly-solo-rt.test" && soloUsers[0]!.isWorkspaceAdmin === true && soloUsage.google.usedLicenses === 1 && soloUsage.google.clientUsers === 1 && soloUsage.google.ourAdminSeat === 0, { users: soloUsers.map((u: any) => u.email), g: soloUsage.google });
}

// ═════════════════════════════════════════════════════════════════════════════
section("11f. review: an old-style pool's stored counts stay as before rule 9 (sync, audit); what staff see follows rule 9; a stored audit list is shown as saved");
{
  const { getPoolWorkspace } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
  // the same workspace shape twice: an old-style pool (added before pool types) and a client pool added now
  const OLD = await mkPool("Old Counts", "old-counts-rt.test", { totalLicenses: 4, accessStatus: "ok" });
  const NEW = await mkPool("New Counts", "new-counts-rt.test", { totalLicenses: 4, accessStatus: "ok", addedAs: "client" });
  for (const d of ["old-counts-rt.test", "new-counts-rt.test"]) {
    ws6(`admin@${d}`, [{ email: `admin@${d}`, admin: true }, { email: `amy@${d}` }, { email: `bob@${d}` }], [d]);
  }
  const so = await syncAdminLicense(OLD.id);
  const sn = await syncAdminLicense(NEW.id);
  const oldAfterSync = (await prisma.adminAccount.findUniqueOrThrow({ where: { id: OLD.id } })).workspaceUserCount;
  const newAfterSync = (await prisma.adminAccount.findUniqueOrThrow({ where: { id: NEW.id } })).workspaceUserCount;
  check("the license sync stores an old-style pool's user count as before (its admin left out: 2), a new client pool's by rule 9 (3); both use 3 seats", so.used === 3 && sn.used === 3 && oldAfterSync === 2 && newAfterSync === 3, { so, sn, oldAfterSync, newAfterSync });
  const ao = await auditPool(OLD.id);
  const an = await auditPool(NEW.id);
  const rowsOld = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: OLD.id } });
  const rowsNew = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: NEW.id } });
  check("the audit stores an old-style pool's list as before (its admin marked ours; 2 users, 0 super admins), a new client pool's by rule 9 (3 users, 1 super admin)", ao.userCount === 2 && ao.adminCount === 0 && rowsOld.find((x: any) => x.email === "admin@old-counts-rt.test")?.isOperator === true && an.userCount === 3 && an.adminCount === 1 && rowsNew.every((x: any) => !x.isOperator), { ao: [ao.userCount, ao.adminCount], an: [an.userCount, an.adminCount], rowsOld: rowsOld.map((x: any) => [x.email, x.isOperator]) });
  await prisma.$executeRawUnsafe("REFRESH MATERIALIZED VIEW current_license_status");
  const [uo] = (await getAdminUsage([OLD.id])) as any[];
  const cardOld = await getPoolWorkspace(OLD.id);
  check("what staff see on the old-style pool follows rule 9: 3 client users, no seat of ours, its admin shown as the client's (the run-as account, not ours); the stored count is shown as stored", uo.google.clientUsers === 3 && uo.google.ourAdminSeat === 0 && cardOld.users.find((x: any) => x.email === "admin@old-counts-rt.test")?.isOperator === false && cardOld.users.find((x: any) => x.email === "admin@old-counts-rt.test")?.isRunAs === true && cardOld.workspaceUserCount === 2, { g: uo.google, card: cardOld.users.map((x: any) => [x.email, x.isOperator, x.isRunAs]), n: cardOld.workspaceUserCount });
  // a recycled pool audited while idle, then a hand-back made our admin again (a new Google id); no audit since
  const RR = await mkRecycled6("Rebuilt Operator", "avail-rr.sys.test", 4, { ...idle6(), accessStatus: "ok", workspaceUserCount: 0, operatorGoogleId: "new-op-id" });
  await setStoredAudit(RR.id, [{ email: "ops@avail-rr.sys.test", gid: "old-op-id", op: true }], [{ domain: "avail-rr.sys.test", isPrimary: true, verified: true }]);
  await prisma.adminAccount.update({ where: { id: RR.id }, data: { workspaceUserCount: 0 } });
  const cardRR = await getPoolWorkspace(RR.id);
  check("a recycled pool's stored audit list is shown as saved: our admin's row stays ours although its Google id changed since, and the synced count (0) is kept", cardRR.users.length === 1 && cardRR.users[0]!.isOperator === true && cardRR.workspaceUserCount === 0, { users: cardRR.users.map((x: any) => [x.email, x.isOperator]), n: cardRR.workspaceUserCount });
}

// ═════════════════════════════════════════════════════════════════════════════
section("12. consistency of everything written above");
const mismatched = await prisma.$queryRawUnsafe<Array<{ email: string }>>(`
  SELECT u.email FROM order_users u JOIN order_domains d ON d.id = u.order_domain_id
  WHERE u.order_id <> d.order_id OR u.admin_account_id IS DISTINCT FROM d.admin_account_id`);
check("every order user sits in its order domain's order and pool", mismatched.length === 0, mismatched);
const dupDomains = await prisma.$queryRawUnsafe<Array<{ domain: string }>>(`
  SELECT domain FROM order_domains WHERE status::text <> 'cancelled' AND removed_at IS NULL
  GROUP BY domain HAVING COUNT(DISTINCT admin_account_id) > 1`);
check("no domain is live on two pools", dupDomains.length === 0, dupDomains);
const badTotals = await prisma.$queryRawUnsafe<Array<{ order_number: string }>>(`
  SELECT order_number FROM orders WHERE total_seats < 0
  UNION ALL SELECT d.domain FROM order_domains d WHERE d.seats_requested < 0`);
check("no negative seat counts", badTotals.length === 0, badTotals);

// ═════════════════════════════════════════════════════════════════════════════
console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
await poolAuditQueue.obliterate({ force: true }).catch(() => {});
await licenseSyncQueue.obliterate({ force: true }).catch(() => {});
await notificationQueue.obliterate({ force: true }).catch(() => {});
await redis.flushdb().catch(() => {});
process.exit(failures === 0 ? 0 : 1);
