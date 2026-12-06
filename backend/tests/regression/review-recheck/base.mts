// Scratch-DB test of the recycled-pool hand-over (placement) and hand-back (cancel).
// Google is replaced by an in-memory fake that models seats, automatic licensing,
// DWD tokens that only work once Google has set a new account up, admin-only APIs,
// addresses held after deletion, and stale cached tokens. Every non-localhost request
// is blocked. Run from backend/ with DATABASE_URL = alms_scratch_handover, REDIS db 9.
import { createRequire, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import crypto from "node:crypto";

if (!process.env.ALMS_REPO) throw new Error("refusing to run: set ALMS_REPO to the ALMS repo (or a worktree of it)");
const BACKEND = `${process.env.ALMS_REPO}/backend`;
const SRC = `${BACKEND}/src`;
const HERE = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));

// ── 0. safety ────────────────────────────────────────────────────────────────
const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgresql:\/\/[^@]+@localhost:5432\/alms_scratch_review2$/.test(dbUrl)) {
  throw new Error(`refusing to run: DATABASE_URL is not the local scratch DB (${dbUrl})`);
}
if (process.env.REDIS_URL !== "redis://localhost:6379/12") throw new Error("refusing to run: REDIS_URL must be db 11");
if (process.env.CREDENTIAL_SOURCE !== "file" || process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH !== `${HERE}/fake-key.json`) {
  throw new Error("refusing to run: credentials must be the fake key file");
}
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

// ── fake Google ──────────────────────────────────────────────────────────────
interface FUser {
  email: string;
  id: string;
  given: string;
  family: string;
  isAdmin: boolean;
  adminAt: number;
  suspended: boolean;
  licensed: boolean;
  password: string | null;
  readyAt: number;
  aliases: string[];
  /** when Google created the account (users.get creationTime) */
  created?: string;
}
interface FWs {
  name: string;
  seats: number;
  autoLicense: boolean;
  dwd: boolean;
  tokenDelayMs: number;
  adminDelayMs: number;
  holdMs: number;
  users: Map<string, FUser>;
  domains: Map<string, { domainName: string; isPrimary: boolean; verified: boolean }>;
  held: Map<string, number>;
  failNext: Map<string, number>;
}
const workspaces: FWs[] = [];
const calls: string[] = [];
const DWD_ERROR =
  "unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.";
const httpErr = (code: number, message: string, reason = "invalid") =>
  Object.assign(new Error(message), { code, errors: [{ reason, message }] });
const wsOf = (email: string) => workspaces.find((w) => w.users.has(email.toLowerCase()));
const licensedCount = (w: FWs) => [...w.users.values()].filter((u) => u.licensed).length;

const req = createRequire(`${BACKEND}/package.json`);
const { google } = req("googleapis");
const { JWT } = req("google-auth-library");
JWT.prototype.authorize = async function () {
  const subject = String((this as any).subject ?? "").toLowerCase();
  calls.push(`token ${subject}`);
  const w = wsOf(subject);
  const u = w?.users.get(subject);
  if (!w || !u || u.readyAt > Date.now()) throw new Error("invalid_grant: Invalid email or User ID");
  if (!w.dwd) throw new Error(DWD_ERROR);
  (this as any).credentials = { access_token: `fake-${u.id}`, expiry_date: Date.now() + 3600_000 };
  (this as any).__uid = u.id;
  return (this as any).credentials;
};

function session(auth: any) {
  const subject = String(auth?.subject ?? "").toLowerCase();
  // a Google id as the user key is logged as the account's address (re-check round 2: the
  // code deletes our operator by id), so call checks read the same either way
  const shown = (target: unknown) => {
    const t = String(target).toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)) return t;
    return [...(wsOf(subject)?.users.values() ?? [])].find((x) => x.id === t)?.email ?? t;
  };
  const enter = (what: string, target = "") => {
    calls.push(`${what}${target ? " " + shown(target) : ""} by ${subject}`);
    const w = wsOf(subject);
    const me = w?.users.get(subject);
    if (!w || !me || me.id !== auth?.__uid) throw httpErr(401, "Invalid Credentials", "authError");
    if (!me.isAdmin || me.adminAt > Date.now()) throw httpErr(403, "Not Authorized to access this resource/api", "forbidden");
    return { w, me };
  };
  const need = (w: FWs, key: string) => {
    const u = w.users.get(String(key).toLowerCase());
    if (!u) throw httpErr(404, "Resource Not Found: userKey", "notFound");
    return u;
  };
  const forced = (w: FWs, key: string) => {
    const n = w.failNext.get(key) ?? 0;
    if (n > 0) {
      w.failNext.set(key, n - 1);
      throw httpErr(400, `TEST: forced failure of ${key}`);
    }
  };
  return { enter, need, forced };
}
const view = (u: FUser) => ({
  primaryEmail: u.email,
  id: u.id,
  isAdmin: u.isAdmin,
  isDelegatedAdmin: false,
  suspended: u.suspended,
  name: { givenName: u.given, familyName: u.family, fullName: `${u.given} ${u.family}` },
  aliases: u.aliases,
  orgUnitPath: "/",
  creationTime: u.created ?? "2026-01-01T00:00:00.000Z",
  lastLoginTime: "1970-01-01T00:00:00.000Z",
});
google.admin = (opts: any) => {
  const { enter, need, forced } = session(opts?.auth);
  return {
    users: {
      list: async (p: any) => {
        const { w } = enter("users.list", p?.domain ?? "");
        let list = [...w.users.values()];
        if (p?.domain) list = list.filter((u) => u.email.endsWith(`@${String(p.domain).toLowerCase()}`));
        return { data: { users: list.map(view) } };
      },
      get: async (p: any) => {
        const { w } = enter("users.get", p.userKey);
        return { data: view(need(w, p.userKey)) };
      },
      insert: async (p: any) => {
        const b = p.requestBody;
        const email = String(b.primaryEmail).toLowerCase();
        const { w } = enter("users.insert", email);
        forced(w, `users.insert:${email}`);
        if (!w.domains.get(email.split("@")[1]!)?.verified) throw httpErr(400, "Invalid Input: domain not verified");
        if (w.users.has(email)) throw httpErr(409, "Entity already exists.", "duplicate");
        if ((w.held.get(email) ?? 0) > Date.now()) throw httpErr(409, "Entity already exists.", "duplicate");
        const u: FUser = {
          email,
          id: crypto.randomUUID(),
          given: b.name?.givenName ?? "",
          family: b.name?.familyName ?? "",
          isAdmin: false,
          adminAt: 0,
          suspended: false,
          licensed: w.autoLicense && licensedCount(w) < w.seats,
          password: b.password ?? null,
          readyAt: Date.now() + w.tokenDelayMs,
          aliases: [],
          created: new Date().toISOString(),
        };
        w.users.set(email, u);
        return { data: view(u) };
      },
      delete: async (p: any) => {
        const { w, me } = enter("users.delete", p.userKey);
        const u = need(w, p.userKey);
        forced(w, `users.delete:${u.email}`);
        if (u.email === me.email) throw httpErr(400, "Cannot delete yourself");
        if (u.isAdmin) throw httpErr(412, "Cannot delete a super admin; revoke the role first", "conditionNotMet");
        w.users.delete(u.email);
        w.held.set(u.email, Date.now() + w.holdMs);
        return { data: {} };
      },
      makeAdmin: async (p: any) => {
        const on = p.requestBody?.status === true;
        const { w } = enter(`users.makeAdmin(${on})`, p.userKey);
        const u = need(w, p.userKey);
        forced(w, `users.makeAdmin:${u.email}`);
        if (on && !u.isAdmin) u.adminAt = Date.now() + w.adminDelayMs;
        u.isAdmin = on;
        return { data: {} };
      },
      update: async (p: any) => {
        const { w } = enter("users.update", p.userKey);
        const u = need(w, p.userKey);
        const b = p.requestBody ?? {};
        if (b.password !== undefined) u.password = b.password;
        if (b.suspended !== undefined) u.suspended = !!b.suspended;
        return { data: view(u) };
      },
      aliases: {
        delete: async (p: any) => {
          const { w } = enter("users.aliases.delete", p.alias);
          const u = need(w, p.userKey);
          u.aliases = u.aliases.filter((a) => a !== p.alias);
          return { data: {} };
        },
      },
    },
    domains: {
      get: async (p: any) => {
        const { w } = enter("domains.get", p.domainName);
        const d = w.domains.get(String(p.domainName).toLowerCase());
        if (!d) throw httpErr(404, "Domain not found.", "notFound");
        return { data: d };
      },
      insert: async (p: any) => {
        const n = String(p.requestBody.domainName).toLowerCase();
        const { w } = enter("domains.insert", n);
        if (w.domains.has(n)) throw httpErr(409, "Entity already exists.", "duplicate");
        const d = { domainName: n, isPrimary: false, verified: false };
        w.domains.set(n, d);
        return { data: d };
      },
      delete: async (p: any) => {
        const n = String(p.domainName).toLowerCase();
        const { w } = enter("domains.delete", n);
        const d = w.domains.get(n);
        if (!d) throw httpErr(404, "Domain not found.", "notFound");
        if (d.isPrimary) throw httpErr(400, "Cannot delete the primary domain");
        if ([...w.users.values()].some((u) => u.email.endsWith(`@${n}`))) throw httpErr(400, "Domain is in use");
        w.domains.delete(n);
        return { data: {} };
      },
      list: async () => {
        const { w } = enter("domains.list");
        return { data: { domains: [...w.domains.values()] } };
      },
    },
    customers: { get: async () => ({ data: {} }) },
  };
};
/** Calls whose user key was a Google id (re-check round 2). */
const idCalls: string[] = [];
// Re-check round 2: the code deletes our operator by its Google id. An id as a user key is
// turned into that account's address before any fake or test interceptor sees it, so fakes
// and call checks read the same whether the code acted by address or by id (within one
// call the account at an id can't change); idCalls keeps the calls made by id.
{
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const byAddress = (api: any, opts: any) => {
    const users = api?.users;
    if (!users) return api;
    const subject = String(opts?.auth?.subject ?? "").toLowerCase();
    const resolve = (what: string, p: any) => {
      const k = String(p?.userKey ?? "").toLowerCase();
      if (!UUID.test(k)) return p;
      const u = [...(wsOf(subject)?.users.values() ?? [])].find((x: any) => x.id === k);
      if (!u) return p;
      idCalls.push(`${what} ${u.email} by ${subject}`);
      return { ...p, userKey: u.email };
    };
    const wrapped: any = { ...users };
    for (const m of ["get", "delete", "makeAdmin", "update"]) {
      if (typeof users[m] !== "function") continue;
      wrapped[m] = (p: any) =>
        users[m](resolve(m === "makeAdmin" ? `users.makeAdmin(${p?.requestBody?.status === true})` : `users.${m}`, p));
    }
    return { ...api, users: wrapped };
  };
  let current = google.admin;
  Object.defineProperty(google, "admin", {
    configurable: true,
    get: () => {
      const f = current;
      return (opts: any) => byAddress(f(opts), opts);
    },
    set: (f: any) => {
      current = f;
    },
  });
}
google.licensing = (opts: any) => {
  const { enter, need } = session(opts?.auth);
  return {
    licenseAssignments: {
      insert: async (p: any) => {
        const { w } = enter("license.insert", p.requestBody.userId);
        const u = need(w, p.requestBody.userId);
        if (u.licensed) throw httpErr(409, "User already has a license for the specified product and SKU", "duplicate");
        if (licensedCount(w) >= w.seats) throw httpErr(400, "Not enough licenses available");
        u.licensed = true;
        return { data: {} };
      },
      delete: async (p: any) => {
        const { w } = enter("license.delete", p.userId);
        const u = need(w, p.userId);
        if (w.autoLicense) throw httpErr(400, "Invalid request: the product has auto-assigned feature enabled");
        if (!u.licensed) throw httpErr(404, "User does not have a license", "notFound");
        u.licensed = false;
        return { data: {} };
      },
    },
  };
};
google.siteVerification = () => ({
  webResource: {
    getToken: async () => ({ data: { token: "google-site-verification=fake" } }),
    insert: async () => ({ data: {} }),
  },
});

// ── backend modules ──────────────────────────────────────────────────────────
const { prisma } = await import(`${SRC}/lib/database.ts`);
const { provisionUsersForDomain, executeOrderProvisioning } = await import(`${SRC}/modules/orders/orderProvisioningEngine.ts`);
const { sweepPendingVerifications } = await import(`${SRC}/modules/orders/domainAutoVerify.service.ts`);
const { cancelOrderDomain, cancelOrderUser, cancelOrder } = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);
const { executeTask, enqueueMigrationTask, createMigrationRun, retryMigrationTask } = await import(`${SRC}/modules/migrations/migration.service.ts`);
const { taskKindOf } = await import(`${SRC}/modules/migrations/migrationKinds.ts`);
const { withPoolLock, restoreOperator } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
const po = await import(`${SRC}/modules/admins/poolOperator.ts`);
const { syncAdminLicense } = await import(`${SRC}/modules/licenses/license.service.ts`);
const { getAdminUsage, listWorkspaceUsers } = await import(`${SRC}/modules/admins/admin.service.ts`);
const { auditPool } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
const { saveLiveToRecords } = await import(`${SRC}/modules/poolAudit/reconcile.service.ts`);
const { rotatePoolToPlaceholder } = await import(`${SRC}/modules/admins/adminRotation.service.ts`);
const { googleApiLimiter } = await import(`${SRC}/lib/rateLimiter.ts`);
const { redis } = await import(`${SRC}/lib/redis.ts`);
const queues = await import(`${SRC}/lib/queues.ts`);

// ── helpers ──────────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) passes++;
  else failures++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  -> " + JSON.stringify(extra, null, 0)?.slice(0, 1500)}`);
}
const section = (s: string) => console.log(`\n=== ${s}`);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const actor = { actorId: "00000000-0000-0000-0000-000000000001", actorEmail: "tester@local" };
async function rejects(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e as Error;
  }
}

function mkWorkspace(name: string, seats: number): FWs {
  const w: FWs = {
    name,
    seats,
    autoLicense: true,
    dwd: true,
    tokenDelayMs: 0,
    adminDelayMs: 0,
    holdMs: 0,
    users: new Map(),
    domains: new Map(),
    held: new Map(),
    failNext: new Map(),
  };
  workspaces.push(w);
  return w;
}
function addUser(w: FWs, email: string, extra: Partial<FUser> = {}): FUser {
  const e = email.toLowerCase();
  const u: FUser = {
    email: e,
    id: crypto.randomUUID(),
    given: cap(e.split("@")[0]!),
    family: "Person",
    isAdmin: false,
    adminAt: 0,
    suspended: false,
    licensed: licensedCount(w) < w.seats,
    password: "pw",
    readyAt: 0,
    aliases: [],
    created: new Date().toISOString(),
    ...extra,
  };
  w.users.set(e, u);
  return u;
}
let poolSeq = 0;
async function mkRecycledPool(name: string, sub: string, seats: number, opts: { domain?: string } = {}) {
  poolSeq++;
  const op = `s-patel@${sub}`;
  const w = mkWorkspace(name, seats);
  w.domains.set(sub, { domainName: sub, isPrimary: true, verified: true });
  addUser(w, op, { isAdmin: true, licensed: true, password: "old-operator-pass" });
  const pool = await prisma.adminAccount.create({
    data: {
      displayName: name,
      primaryEmail: `owner${poolSeq}@${opts.domain ?? `${name}.test`}`,
      domain: opts.domain ?? `${name}.test`,
      impersonationEmail: op,
      consoleEmail: op,
      isPlaceholder: true,
      placeholderEmail: op,
      placeholderDomain: sub,
      idleSince: new Date(),
      totalLicenses: seats,
      accessStatus: "ok",
      workspaceUserCount: 0,
      password: "old-operator-pass",
      projectName: `Project ${name}`,
    },
  });
  return { pool, w, op, sub };
}
async function mkLegacyPool(name: string, domain: string, seats: number) {
  poolSeq++;
  const op = `admin@${domain}`;
  const w = mkWorkspace(name, seats);
  w.domains.set(domain, { domainName: domain, isPrimary: true, verified: true });
  addUser(w, op, { isAdmin: true, licensed: true });
  const pool = await prisma.adminAccount.create({
    data: {
      displayName: name,
      primaryEmail: op,
      domain,
      impersonationEmail: op,
      totalLicenses: seats,
      accessStatus: "ok",
      workspaceUserCount: 0,
    },
  });
  return { pool, w, op };
}
let orderSeq = 0;
async function mkOrder(
  poolId: string,
  w: FWs,
  domains: Array<{ domain: string; users: string[]; designated?: boolean }>,
  clientEmail?: string,
) {
  orderSeq++;
  const email = clientEmail ?? `client${orderSeq}@clients.test`;
  const client = await prisma.client.upsert({
    where: { email },
    create: { fullName: `Client ${orderSeq}`, email, status: "active" },
    update: {},
  });
  const now = new Date();
  const order = await prisma.order.create({
    data: {
      orderNumber: `ORD-T-${String(orderSeq).padStart(4, "0")}`,
      clientId: client.id,
      subscriptionType: "Google Workspace",
      totalSeats: domains.reduce((n, d) => n + d.users.length, 0),
      startDate: now,
      endDate: now,
      renewalDate: now,
      status: "pending",
    },
  });
  const ods: Array<{ od: any; users: any[] }> = [];
  for (const d of domains) {
    w.domains.set(d.domain, { domainName: d.domain, isPrimary: false, verified: true });
    const od = await prisma.orderDomain.create({
      data: {
        orderId: order.id,
        domain: d.domain,
        adminAccountId: poolId,
        seatsRequested: d.users.length,
        status: "pending_provision",
        verificationStatus: "verified",
        verifiedAt: now,
      },
    });
    const users: any[] = [];
    for (let i = 0; i < d.users.length; i++) {
      const p = d.users[i]!;
      users.push(
        await prisma.orderUser.create({
          data: {
            orderId: order.id,
            orderDomainId: od.id,
            adminAccountId: poolId,
            emailPrefix: p,
            email: `${p}@${d.domain}`,
            fullName: `${cap(p)} Test`,
            givenName: cap(p),
            familyName: "Test",
            isWorkspaceAdmin: i === 0 && d.designated !== false,
            status: "pending",
          },
        }),
      );
    }
    ods.push({ od, users });
  }
  return { order, client, ods };
}
const pool = (id: string) => prisma.adminAccount.findUniqueOrThrow({ where: { id } });
const userRow = (id: string) => prisma.orderUser.findUniqueOrThrow({ where: { id } });
const events = (id: string, type?: string) =>
  prisma.adminPoolEvent.findMany({ where: { adminAccountId: id, ...(type ? { eventType: type } : {}) }, orderBy: { createdAt: "asc" } });
const idx = (needle: string) => calls.findIndex((c) => c === needle);
const has = (needle: string) => calls.includes(needle);
