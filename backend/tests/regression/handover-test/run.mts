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
if (!/^postgresql:\/\/[^@]+@localhost:5432\/alms_scratch_handover$/.test(dbUrl)) {
  throw new Error(`refusing to run: DATABASE_URL is not the local scratch DB (${dbUrl})`);
}
if (process.env.REDIS_URL !== "redis://localhost:6379/9") throw new Error("refusing to run: REDIS_URL must be db 9");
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
    const u = w.users.get(String(key).toLowerCase()) ?? [...w.users.values()].find((x) => x.id === key);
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

// ═════════════════════════════════════════════════════════════════════════════
section("1. who our accounts are");
{
  const legacy = { impersonationEmail: "admin@client.test", consoleEmail: null, isPlaceholder: false, placeholderEmail: null, placeholderDomain: null };
  check("legacy: not recycled", !po.isRecycledPool(legacy));
  // [rule 9, 2026-12-03] a client pool's stored admin is the client's admin: a client user that takes a seat, still the run-as account
  check("legacy: the stored admin is the client's (a client user), takes a seat, and is the run-as account", !po.isOurAccount(legacy, "admin@client.test") && po.takesSoldSeat(legacy, "admin@client.test") && po.isRunAsEmail(legacy, "admin@client.test"));
  check("legacy: client user is not ours", !po.isOurAccount(legacy, "bob@client.test"));
  const ph = { impersonationEmail: "admin@client.test", isPlaceholder: true, placeholderEmail: "avail-1@avail-1.sys.test", placeholderDomain: "avail-1.sys.test" };
  check("legacy placeholder pool: not recycled", !po.isRecycledPool(ph) && po.legacyPlaceholderEmail(ph) === "avail-1@avail-1.sys.test");
  // [rule 9] only the placeholder is ours; the stored admin is the client's
  check("legacy placeholder pool: the placeholder is ours, the stored admin is the client's", !po.isOurAccount(ph, "admin@client.test") && po.isOurAccount(ph, "avail-1@avail-1.sys.test"));
  check("legacy placeholder pool: placeholder seat is not sold, operator's is", !po.takesSoldSeat(ph, "avail-1@avail-1.sys.test") && po.takesSoldSeat(ph, "admin@client.test"));
  const fb = { impersonationEmail: "admin@client.test", isPlaceholder: true, placeholderEmail: "avail-2@client.test", placeholderDomain: "client.test" };
  check("legacy fallback placeholder (sub-domain = pool domain): not recycled", !po.isRecycledPool(fb) && !po.isOurAccount(fb, "bob@client.test"));
  const idle = { impersonationEmail: "s-patel@q.sys.test", consoleEmail: "s-patel@q.sys.test", isPlaceholder: true, placeholderEmail: "s-patel@q.sys.test", placeholderDomain: "q.sys.test" };
  check("recycled idle: sub-domain, our operator in charge", po.recycledSubdomain(idle) === "q.sys.test" && po.operatorOnSubdomain(idle) && !po.runsAsClientAdmin(idle));
  check("recycled idle: only our operator is ours, and its seat is for sale", po.isOurAccount(idle, "s-patel@q.sys.test") && !po.takesSoldSeat(idle, "s-patel@q.sys.test"));
  check("recycled idle: another account on the sub-domain is the client's and takes a seat (review #5)", !po.isOurAccount(idle, "x@q.sys.test") && po.takesSoldSeat(idle, "x@q.sys.test"));
  const placing = { ...idle, isPlaceholder: false };
  check("recycled, client being placed: our operator holds a real seat (review #1)", po.takesSoldSeat(placing, "s-patel@q.sys.test") && po.isOurAccount(placing, "s-patel@q.sys.test"));
  check("recycled idle: a client user takes a seat and is not ours", po.takesSoldSeat(idle, "ava@velnaxo.test") && !po.isOurAccount(idle, "ava@velnaxo.test"));
  const held = { impersonationEmail: "ava@velnaxo.test", consoleEmail: "s-patel@q.sys.test", isPlaceholder: false, placeholderEmail: "s-patel@q.sys.test", placeholderDomain: "q.sys.test" };
  check("client-held: runs as the client's admin", po.runsAsClientAdmin(held) && !po.operatorOnSubdomain(held) && po.isRecycledPool(held));
  check("client-held: the client's admin is not ours but is the run-as account", !po.isOurAccount(held, "ava@velnaxo.test") && po.isRunAsEmail(held, "ava@velnaxo.test"));
  check("client-held: our operator's address is kept", po.ourOperatorEmail(held) === "s-patel@q.sys.test" && po.isOurAccount(held, "s-patel@q.sys.test"));
  check("client-held: the client's admin takes a sold seat", po.takesSoldSeat(held, "ava@velnaxo.test"));
}

// ═════════════════════════════════════════════════════════════════════════════
section("2. rate limiter: an empty bucket refills while waiting");
{
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) await googleApiLimiter.acquire("burst-test");
  const ms = Date.now() - t0;
  check("20 acquires on one key finish in under 4 s (was: stall until the keys expire)", ms < 4000, ms);
}

// ═════════════════════════════════════════════════════════════════════════════
section("3. pool lock");
{
  const A = await mkLegacyPool("lockpool", "lockpool.test", 1);
  const B = await mkLegacyPool("lockpool2", "lockpool2.test", 1);
  let inner: any = null;
  let other: any = null;
  const outer = await withPoolLock(A.pool.id, async () => {
    inner = await withPoolLock(A.pool.id, async () => 1);
    other = await withPoolLock(B.pool.id, async () => 3);
    return 2;
  });
  check("lock: the holder gets it", outer.acquired && (outer as any).value === 2, outer);
  check("lock: a second taker on the same pool is turned away at once", inner && inner.acquired === false, inner);
  check("lock: another pool is independent", other && other.acquired === true && other.value === 3, other);
  const again = await withPoolLock(A.pool.id, async () => 4);
  check("lock: released after the holder ends", again.acquired && (again as any).value === 4, again);
  const err = await rejects(withPoolLock(A.pool.id, async () => { throw new Error("boom"); }));
  const after = await withPoolLock(A.pool.id, async () => 5);
  check("lock: an error is passed on and the lock released", err?.message === "boom" && after.acquired, { err: err?.message, after });
}

// ═════════════════════════════════════════════════════════════════════════════
section("4. placement on a recycled pool: hand over at once");
const A = await mkRecycledPool("quartzlark", "quartzlark.dukori.test", 3, { domain: "quartzlark.dukori.test" });
const OA = await mkOrder(A.pool.id, A.w, [{ domain: "velnaxo.test", users: ["ava", "bob", "carl"] }]);
const [avaRow, bobRow, carlRow] = OA.ods[0]!.users;
{
  calls.length = 0;
  const r = await provisionUsersForDomain(OA.ods[0]!.od.id);
  check("all 3 users created", r.ok === 3 && r.failed === 0 && r.allOk, r);
  const p = await pool(A.pool.id);
  check("pool runs through the client's admin", p.impersonationEmail === "ava@velnaxo.test", p.impersonationEmail);
  check("our operator's address kept, sub-domain kept", p.placeholderEmail === A.op && p.placeholderDomain === A.sub, p);
  check("idle markers cleared", p.isPlaceholder === false && p.idleSince === null, p);
  check("our operator is deleted in Google", !A.w.users.has(A.op));
  check("Google: 3 users on 3 seats, all licensed", A.w.users.size === 3 && [...A.w.users.values()].every((u) => u.licensed), [...A.w.users.values()]);
  check("ava is a super admin", A.w.users.get("ava@velnaxo.test")?.isAdmin === true);
  const iAva = idx(`users.insert ava@velnaxo.test by ${A.op}`);
  const iMake = idx(`users.makeAdmin(true) ava@velnaxo.test by ${A.op}`);
  const iBob = idx(`users.insert bob@velnaxo.test by ${A.op}`);
  check("designated admin created first and made super admin right after", iAva >= 0 && iMake > iAva && iBob > iMake, { iAva, iMake, iBob });
  check("only as many created as seats were free before the hand-over (ava, bob)", !has(`users.insert carl@velnaxo.test by ${A.op}`));
  const iProbe = idx("token ava@velnaxo.test");
  const iDemote = idx(`users.makeAdmin(false) ${A.op} by ava@velnaxo.test`);
  const iDelete = idx(`users.delete ${A.op} by ava@velnaxo.test`);
  const iCarl = idx("users.insert carl@velnaxo.test by ava@velnaxo.test");
  check("probe, then demote, then delete our operator as the client's admin, then the rest", iBob < iProbe && iProbe < iDemote && iDemote < iDelete && iDelete < iCarl, { iProbe, iDemote, iDelete, iCarl });
  const ev = await events(A.pool.id, "operator_handed_over");
  check("pool event operator_handed_over", ev.length === 1 && ev[0]!.adminEmail === "ava@velnaxo.test" && /removed, so its seat is free/.test(ev[0]!.detail ?? ""), ev);
  const od = await prisma.orderDomain.findUniqueOrThrow({ where: { id: OA.ods[0]!.od.id } });
  const order = await prisma.order.findUniqueOrThrow({ where: { id: OA.order.id } });
  check("domain and order active", od.status === "active" && order.status === "active", { od: od.status, order: order.status });

  const sync = await syncAdminLicense(A.pool.id);
  check("license sync: used = client users (3), free 0", sync.used === 3 && sync.free === 0, sync);
  const p2 = await pool(A.pool.id);
  check("license sync: client users 3", p2.workspaceUserCount === 3, p2.workspaceUserCount);
  const [usage] = await getAdminUsage([A.pool.id]);
  check("usage.google: runsAsClientAdmin and runsAs", usage.google.runsAsClientAdmin === true && usage.google.runsAs === "ava@velnaxo.test", usage.google);
  check("usage.google: our admin seat 0, used 3, client users 3", usage.google.ourAdminSeat === 0 && usage.google.usedLicenses === 3 && usage.google.clientUsers === 3, usage.google);
  check("usage.admin keeps its shape (no placeholder fields)", !("placeholderDomain" in usage.admin) && !("consoleEmail" in usage.admin), Object.keys(usage.admin));
  const live = await listWorkspaceUsers(A.pool.id);
  check("live tab: used 3, nobody is ours", live.used === 3 && live.users.every((u: any) => !u.isOurAdmin), live);
  const audit = await auditPool(A.pool.id);
  const stored = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: A.pool.id } });
  check("audit: 3 client users, 1 client admin, none marked ours", audit.userCount === 3 && audit.adminCount === 1 && stored.every((u: any) => !u.isOperator), { audit, stored: stored.map((s: any) => [s.email, s.isOperator]) });
  const saveLive = await saveLiveToRecords(A.pool.id, { dryRun: true, refresh: false });
  check("Save live data: records already match (the client's admin is the client's)", saveLive.mode === "nothing" && saveLive.removed.length === 0, saveLive);
  const rot = await rejects(rotatePoolToPlaceholder(A.pool.id));
  check("Reset to available is refused on a recycled pool", rot && /system sub-domain/.test(rot.message), rot?.message);
}

// ═════════════════════════════════════════════════════════════════════════════
section("5. placement waits until the client's admin works; the sweep resumes it");
const B = await mkRecycledPool("brightfin", "brightfin.dukori.test", 3);
B.w.tokenDelayMs = 10 * 60_000; // Google needs 10 minutes before a new account works through DWD
const OB = await mkOrder(B.pool.id, B.w, [{ domain: "solace.test", users: ["amy", "ben", "cid"] }]);
const [amyRow, benRow, cidRow] = OB.ods[0]!.users;
{
  const r1 = await provisionUsersForDomain(OB.ods[0]!.od.id);
  check("first run: 2 created, none failed, not all ok", r1.ok === 2 && r1.failed === 0 && !r1.allOk, r1);
  const cid = await userRow(cidRow.id);
  check("third user pending with the reason", cid.status === "pending" && /Waiting until the system can act through the client's admin amy@solace.test/.test(cid.errorMessage ?? ""), cid);
  const p = await pool(B.pool.id);
  check("still runs through our operator; operator still in Google", p.impersonationEmail === B.op && B.w.users.has(B.op), p.impersonationEmail);
  check("domain stays provisioning", (await prisma.orderDomain.findUniqueOrThrow({ where: { id: OB.ods[0]!.od.id } })).status === "provisioning");
  check("one client_admin_waiting event", (await events(B.pool.id, "client_admin_waiting")).length === 1);
  calls.length = 0;
  const r2 = await provisionUsersForDomain(OB.ods[0]!.od.id);
  check("second run while still waiting: nothing created, still waiting", r2.ok === 0 && !calls.some((c) => c.startsWith("users.insert")) && (await userRow(cidRow.id)).status === "pending", { r2, calls });
  check("the waiting event is not repeated", (await events(B.pool.id, "client_admin_waiting")).length === 1);
  check("second run went straight to the usable check (no re-grant)", !calls.some((c) => c.startsWith("users.makeAdmin(true) amy")), calls);
  // Google finishes setting amy up.
  B.w.users.get("amy@solace.test")!.readyAt = 0;
  const sw = await sweepPendingVerifications();
  check("sweep resumed the waiting domain", sw.resumed >= 1, sw);
  const p2 = await pool(B.pool.id);
  check("after the sweep: handed over to amy, operator deleted", p2.impersonationEmail === "amy@solace.test" && !B.w.users.has(B.op), p2.impersonationEmail);
  const cid2 = await userRow(cidRow.id);
  check("after the sweep: third user active, reason cleared", cid2.status === "active" && cid2.errorMessage === null, cid2);
  check("after the sweep: domain active", (await prisma.orderDomain.findUniqueOrThrow({ where: { id: OB.ods[0]!.od.id } })).status === "active");
  const sw2 = await sweepPendingVerifications();
  check("a later sweep finds nothing left to resume", sw2.resumed === 0, sw2);
}

// ═════════════════════════════════════════════════════════════════════════════
section("6. resume: the designated admin was created in Google, the run stopped before recording it");
{
  const C = await mkRecycledPool("coralbay", "coralbay.dukori.test", 3);
  const OC = await mkOrder(C.pool.id, C.w, [{ domain: "orbit.test", users: ["dan", "eve", "fay"] }]);
  addUser(C.w, "dan@orbit.test", { isAdmin: true, licensed: true });
  await prisma.orderUser.update({ where: { id: OC.ods[0]!.users[0].id }, data: { status: "failed", errorMessage: "worker restarted" } });
  calls.length = 0;
  const r = await provisionUsersForDomain(OC.ods[0]!.od.id);
  check("all 3 active", r.ok === 3 && r.allOk, r);
  check("dan not created again by our operator", !has(`users.insert dan@orbit.test by ${C.op}`), calls);
  check("free seats counted with dan: only eve created before the hand-over", has(`users.insert eve@orbit.test by ${C.op}`) && has("users.insert fay@orbit.test by dan@orbit.test"), calls);
  check("handed over to dan", (await pool(C.pool.id)).impersonationEmail === "dan@orbit.test" && !C.w.users.has(C.op));
}

// ═════════════════════════════════════════════════════════════════════════════
section("7. the live test pool's state: old flow left a third user without a seat; retry");
{
  const D = await mkRecycledPool("velnaxo-old", "oldflow.dukori.test", 3);
  const OD = await mkOrder(D.pool.id, D.w, [{ domain: "velnaxo-old.test", users: ["ava", "bob", "carl"] }]);
  addUser(D.w, "ava@velnaxo-old.test", { isAdmin: true, licensed: true });
  addUser(D.w, "bob@velnaxo-old.test", { licensed: true });
  addUser(D.w, "carl@velnaxo-old.test", { licensed: false });
  const [a, b, c] = OD.ods[0]!.users;
  await prisma.orderUser.update({ where: { id: a.id }, data: { status: "active" } });
  await prisma.orderUser.update({ where: { id: b.id }, data: { status: "active" } });
  await prisma.orderUser.update({ where: { id: c.id }, data: { status: "failed", errorMessage: "Not enough licenses available" } });
  await prisma.orderDomain.update({ where: { id: OD.ods[0]!.od.id }, data: { status: "failed" } });
  await prisma.adminAccount.update({ where: { id: D.pool.id }, data: { isPlaceholder: false, idleSince: null } });
  check("before: 4 accounts on 3 seats, carl unlicensed", D.w.users.size === 4 && !D.w.users.get("carl@velnaxo-old.test")!.licensed);
  calls.length = 0;
  await executeOrderProvisioning(OD.order.id);
  check("retry: carl active and licensed", (await userRow(c.id)).status === "active" && D.w.users.get("carl@velnaxo-old.test")!.licensed);
  check("retry: our operator removed, pool runs through ava", !D.w.users.has(D.op) && (await pool(D.pool.id)).impersonationEmail === "ava@velnaxo-old.test");
  check("retry: ava not created again", !calls.some((x) => x.startsWith("users.insert ava")), calls);
  check("retry: domain and order active", (await prisma.orderDomain.findUniqueOrThrow({ where: { id: OD.ods[0]!.od.id } })).status === "active" && (await prisma.order.findUniqueOrThrow({ where: { id: OD.order.id } })).status === "active");
  check("retry: 3 accounts on 3 seats, all licensed", D.w.users.size === 3 && [...D.w.users.values()].every((u) => u.licensed));
}

// ═════════════════════════════════════════════════════════════════════════════
section("8. no free seat for the client's admin");
{
  const E = await mkRecycledPool("tinypool", "tiny.dukori.test", 1);
  const OE = await mkOrder(E.pool.id, E.w, [{ domain: "tiny-client.test", users: ["gus", "hal"] }]);
  const r = await provisionUsersForDomain(OE.ods[0]!.od.id);
  const us = await prisma.orderUser.findMany({ where: { orderDomainId: OE.ods[0]!.od.id } });
  check("both users failed with a clear message", r.failed === 2 && us.every((u: any) => u.status === "failed" && /No free seat in Google for the client's admin gus@tiny-client.test/.test(u.errorMessage ?? "")), us);
  check("nothing created, our operator still in charge", E.w.users.size === 1 && (await pool(E.pool.id)).impersonationEmail === E.op);
  check("domain failed", (await prisma.orderDomain.findUniqueOrThrow({ where: { id: OE.ods[0]!.od.id } })).status === "failed");
}

// ═════════════════════════════════════════════════════════════════════════════
section("9. hand-over could not delete our operator: the next run finishes it");
{
  const F = await mkRecycledPool("ferngate", "ferngate.dukori.test", 4);
  // the hand-over tries the delete twice (once more at once): fail both
  F.w.failNext.set(`users.delete:${F.op}`, 2);
  const OF = await mkOrder(F.pool.id, F.w, [{ domain: "glade.test", users: ["ivy", "jon"] }], "fern@clients.test");
  await provisionUsersForDomain(OF.ods[0]!.od.id);
  const ev = await events(F.pool.id, "operator_handed_over");
  check("handed over, event says our admin is not removed yet", (await pool(F.pool.id)).impersonationEmail === "ivy@glade.test" && /could not be removed yet/.test(ev[0]?.detail ?? ""), ev);
  check("operator still in Google but demoted", F.w.users.has(F.op) && F.w.users.get(F.op)!.isAdmin === false);
  const OF2 = await mkOrder(F.pool.id, F.w, [{ domain: "glade-two.test", users: ["kim"] }], "fern@clients.test");
  calls.length = 0;
  const r = await provisionUsersForDomain(OF2.ods[0]!.od.id);
  check("next placement (client holds the pool) removes the leftover operator", !F.w.users.has(F.op) && (await events(F.pool.id, "operator_removed")).length === 1, calls);
  check("add-on user created through the client's admin", r.ok === 1 && has("users.insert kim@glade-two.test by ivy@glade.test"), calls);
  check("add-on domain's designated admin made super admin by the client's admin", F.w.users.get("kim@glade-two.test")?.isAdmin === true);
  check("still exactly one hand-over", (await events(F.pool.id, "operator_handed_over")).length === 1);
}

// ═════════════════════════════════════════════════════════════════════════════
section("10. single-user cancel on a pool the client holds");
{
  const err = await rejects(cancelOrderUser(avaRow.id, actor));
  check("the client's admin the pool runs through can't be cancelled alone", err && /works in this workspace through ava@velnaxo.test, the client's admin/.test(err.message) && /Cancel the domain or the whole order instead/.test(err.message), err?.message);
  const r = await cancelOrderUser(bobRow.id, actor);
  check("another user is deleted through the client's admin", r.ok && !A.w.users.has("bob@velnaxo.test") && (await userRow(bobRow.id)).status === "deleted", r);
  check("auto-licensing's license-revoke refusal is not reported when the account is gone", r.errors.length === 0 && (await userRow(bobRow.id)).errorMessage === null, r);
}

// ═════════════════════════════════════════════════════════════════════════════
section("11. cancel on a pool the client holds: hand-back task");
{
  A.w.tokenDelayMs = 5 * 60_000; // our restored admin takes Google a while
  calls.length = 0;
  const cr: any = await cancelOrderDomain(OA.ods[0]!.od.id, actor);
  check("cancel response keeps its shape and defers", cr.ok === true && cr.deferred === true && typeof cr.migrationTaskId === "string" && cr.usersCancelled === 0 && cr.otherUsersDeleted === 0 && Array.isArray(cr.errors), cr);
  check("no Google call at cancel time (nothing verified)", calls.length === 0, calls);
  const task = await prisma.migrationTask.findUniqueOrThrow({ where: { id: cr.migrationTaskId }, include: { migrationRun: true } });
  check("task kind client_handback with its steps", taskKindOf(task.steps) === "client_handback" && JSON.stringify((task.steps as any[]).filter((s) => !s.guard).map((s) => s.key)) === JSON.stringify(["restore_operator", "remove_users", "remove_client_domain"]), task.steps);
  check("run kind client_handback, target sub-domain set", task.migrationRun.kind === "client_handback" && task.targetSubdomain === A.sub, { kind: task.migrationRun.kind, sub: task.targetSubdomain });
  check("domain is cancelling", (await prisma.orderDomain.findUniqueOrThrow({ where: { id: OA.ods[0]!.od.id } })).status === "cancelling");
  const again = await rejects(cancelOrderDomain(OA.ods[0]!.od.id, actor));
  check("a second cancel while the hand-back runs is refused", again && /already running/.test(again.message), again?.message);

  const t1 = await executeTask(cr.migrationTaskId);
  const t1row = await prisma.migrationTask.findUniqueOrThrow({ where: { id: cr.migrationTaskId } });
  const s1 = (t1row.steps as any[])[0];
  check("first run waits for Google (no attempt used)", t1 === "waiting" && t1row.attempts === 0 && s1.status === "waiting" && /waiting until Google lets the system act through it/.test(s1.message), { t1, t1row });
  const op = A.w.users.get(A.op);
  check("our operator re-created with the same address, as super admin, by the client's admin", !!op && op.isAdmin && has(`users.insert ${A.op} by ava@velnaxo.test`), calls);
  const pw = await pool(A.pool.id);
  check("its password is saved on the pool once Google has it", pw.password === op?.password && pw.placeholderEmail === A.op, { stored: pw.password, google: op?.password });
  check("the pool still runs through the client's admin while waiting", pw.impersonationEmail === "ava@velnaxo.test");
  check("no client user deleted yet", A.w.users.has("ava@velnaxo.test") && A.w.users.has("carl@velnaxo.test"));

  A.w.users.get(A.op)!.readyAt = 0; // Google finished
  calls.length = 0;
  const t2 = await executeTask(cr.migrationTaskId);
  check("second run: task succeeded", t2 === "succeeded", t2);
  const p = await pool(A.pool.id);
  check("pool runs through our operator again", p.impersonationEmail === A.op && p.consoleEmail === A.op && p.placeholderEmail === A.op, p);
  check("pool is idle again", p.isPlaceholder === true && p.idleSince !== null && p.projectName === null, p);
  check("password still the one Google has", p.password === A.w.users.get(A.op)?.password);
  check("Google: only our operator left, client domain removed", A.w.users.size === 1 && A.w.users.has(A.op) && !A.w.domains.has("velnaxo.test") && A.w.domains.has(A.sub), [...A.w.users.keys()]);
  // [re-check r1, P7] at the switch the client's admin sets our operator's password and reads
  // (and, when the client set any, clears) its recovery details: nothing else acts as it
  const switchCalls = [`users.update ${A.op} by ava@velnaxo.test`, `users.get ${A.op} by ava@velnaxo.test`];
  check("the client's admin was deleted by our operator after the switch", has(`users.delete ava@velnaxo.test by ${A.op}`) && !calls.some((c) => c.endsWith("by ava@velnaxo.test") && !switchCalls.includes(c)) && has(`users.update ${A.op} by ava@velnaxo.test`), calls);
  const us = await prisma.orderUser.findMany({ where: { orderDomainId: OA.ods[0]!.od.id } });
  check("all order users deleted", us.every((u: any) => u.status === "deleted"), us.map((u: any) => [u.email, u.status]));
  const od = await prisma.orderDomain.findUniqueOrThrow({ where: { id: OA.ods[0]!.od.id } });
  check("order domain cancelled", od.status === "cancelled" && od.removedAt !== null, od);
  check("events: operator_restored, pool_available", (await events(A.pool.id, "operator_restored")).length === 1 && (await events(A.pool.id, "pool_available")).length === 1);
  const sync = await syncAdminLicense(A.pool.id);
  check("license sync on the idle recycled pool: every seat free", sync.used === 0 && sync.free === 3, sync);
  const [usage] = await getAdminUsage([A.pool.id]);
  check("usage.google: not client-held any more", usage.google.runsAsClientAdmin === false && usage.google.runsAs === A.op, usage.google);
}

// ═════════════════════════════════════════════════════════════════════════════
section("12. hand-back when Google still holds our operator's old address");
{
  B.w.tokenDelayMs = 0; // (section 5 slowed this workspace down)
  B.w.held.set(B.op, Date.now() + 3600_000);
  const cr: any = await cancelOrderDomain(OB.ods[0]!.od.id, actor);
  const t = await executeTask(cr.migrationTaskId);
  const p = await pool(B.pool.id);
  check("task succeeded", t === "succeeded", (await prisma.migrationTask.findUniqueOrThrow({ where: { id: cr.migrationTaskId } })).errorMessage);
  check("a new address on the same sub-domain is used", /^s-patel-\d{3}@brightfin\.dukori\.test$/.test(p.impersonationEmail) && p.placeholderEmail === p.impersonationEmail && p.consoleEmail === p.impersonationEmail, p);
  check("it is a super admin in Google with the saved password", B.w.users.get(p.impersonationEmail)?.isAdmin === true && B.w.users.get(p.impersonationEmail)?.password === p.password);
  check("pool idle, only our new operator left", p.isPlaceholder && B.w.users.size === 1, [...B.w.users.keys()]);
  check("console password cleared for the new account", p.consolePassword === null);
  // identity follows the new address
  check("the new operator is ours", po.isOurAccount(p, p.impersonationEmail) && po.operatorOnSubdomain(p));
}

// ═════════════════════════════════════════════════════════════════════════════
section("13. two domains on one pool: placed in one order, cancelled together");
{
  const G = await mkRecycledPool("twinpeak", "twinpeak.dukori.test", 5);
  const OG = await mkOrder(G.pool.id, G.w, [
    { domain: "alpha.test", users: ["lia", "max"] },
    { domain: "beta.test", users: ["ned"] },
  ]);
  await executeOrderProvisioning(OG.order.id);
  const p = await pool(G.pool.id);
  check("one hand-over, to the first domain's admin", (await events(G.pool.id, "operator_handed_over")).length === 1 && p.impersonationEmail === "lia@alpha.test", p.impersonationEmail);
  check("all 3 users active, order active", (await prisma.orderUser.count({ where: { orderId: OG.order.id, status: "active" } })) === 3 && (await prisma.order.findUniqueOrThrow({ where: { id: OG.order.id } })).status === "active");
  check("second domain's admin also a super admin", G.w.users.get("ned@beta.test")?.isAdmin === true);

  await cancelOrder(OG.order.id, actor);
  const tasks = await prisma.migrationTask.findMany({ where: { adminAccountId: G.pool.id } });
  check("two hand-back tasks", tasks.length === 2 && tasks.every((t: any) => taskKindOf(t.steps) === "client_handback"), tasks.length);
  calls.length = 0;
  const outs = await Promise.all(tasks.map((t: any) => executeTask(t.id)));
  check("run at once: our operator is created only once", calls.filter((c) => c.startsWith(`users.insert ${G.op}`)).length === 1, { outs, calls: calls.filter((c) => c.includes(G.op)) });
  for (let round = 0; round < 3; round++) {
    const left = await prisma.migrationTask.findMany({ where: { adminAccountId: G.pool.id, status: { not: "succeeded" } } });
    for (const t of left) await executeTask(t.id);
  }
  const done = await prisma.migrationTask.findMany({ where: { adminAccountId: G.pool.id } });
  check("both tasks succeed", done.every((t: any) => t.status === "succeeded"), done.map((t: any) => [t.status, t.errorMessage]));
  const p2 = await pool(G.pool.id);
  check("pool idle, our operator in charge, Google holds only it", p2.isPlaceholder && p2.impersonationEmail === G.op && G.w.users.size === 1 && !G.w.domains.has("alpha.test") && !G.w.domains.has("beta.test"), { p2, users: [...G.w.users.keys()] });
}

// ═════════════════════════════════════════════════════════════════════════════
section("14. hand-back when the client's admin no longer works");
{
  const H = await mkRecycledPool("lostkey", "lostkey.dukori.test", 3);
  const OH = await mkOrder(H.pool.id, H.w, [{ domain: "gone.test", users: ["oli"] }]);
  await provisionUsersForDomain(OH.ods[0]!.od.id);
  check("handed over to oli", (await pool(H.pool.id)).impersonationEmail === "oli@gone.test");
  H.w.users.delete("oli@gone.test"); // the client deleted their own admin
  const cr: any = await cancelOrderDomain(OH.ods[0]!.od.id, actor);
  let last = "";
  for (let i = 0; i < 6; i++) last = await executeTask(cr.migrationTaskId);
  const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: cr.migrationTaskId } });
  check("task fails after its attempts with what to fix by hand", last === "failed" && t.status === "failed" && /restore_operator: The system can no longer act through the client's admin oli@gone.test/.test(t.errorMessage ?? "") && /Fix it by hand/.test(t.errorMessage ?? ""), t.errorMessage);
  check("one operator_restore_failed event", (await events(H.pool.id, "operator_restore_failed")).length === 1);
  check("pool untouched (still the client's admin, domain cancelling)", (await pool(H.pool.id)).impersonationEmail === "oli@gone.test" && (await prisma.orderDomain.findUniqueOrThrow({ where: { id: OH.ods[0]!.od.id } })).status === "cancelling");
  // staff fixes it by hand: creates a super admin at our admin's address, presses Retry
  addUser(H.w, H.op, { isAdmin: true, password: "typed-by-staff" });
  await retryMigrationTask(cr.migrationTaskId);
  calls.length = 0;
  const r = await executeTask(cr.migrationTaskId);
  const p = await pool(H.pool.id);
  check("after the fix, Retry finishes the cancel", r === "succeeded" && p.isPlaceholder, { r, p });
  check("the staff-made account is only used to create a fresh admin (review #3): new address, then deleted", /^s-patel-\d{3}@lostkey\.dukori\.test$/.test(p.impersonationEmail) && has(`users.insert ${p.impersonationEmail} by ${H.op}`) && !H.w.users.has(H.op) && has(`users.delete ${H.op} by ${p.impersonationEmail}`), { imp: p.impersonationEmail, users: [...H.w.users.keys()], calls: calls.filter((c) => /insert|delete/.test(c)) });
  check("the password stored is the one the system set (not the staff's)", p.password === H.w.users.get(p.impersonationEmail)?.password && p.password !== "typed-by-staff");
  check("the gone user's record is settled as deleted", (await prisma.orderUser.findFirstOrThrow({ where: { orderDomainId: OH.ods[0]!.od.id } })).status === "deleted");
}

// ═════════════════════════════════════════════════════════════════════════════
section("15. no hand-over while a hand-back runs on the pool");
{
  const K = await mkRecycledPool("keystone", "keystone.dukori.test", 6);
  const OK1 = await mkOrder(K.pool.id, K.w, [{ domain: "first.test", users: ["pia"] }], "key@clients.test");
  await provisionUsersForDomain(OK1.ods[0]!.od.id);
  check("handed over to pia", (await pool(K.pool.id)).impersonationEmail === "pia@first.test");
  const OK2 = await mkOrder(K.pool.id, K.w, [{ domain: "second.test", users: ["ray", "sam"] }], "key@clients.test");
  const cr: any = await cancelOrderDomain(OK1.ods[0]!.od.id, actor);
  const rs = await restoreOperator(K.pool.id); // the task's first step, run on its own
  check("our operator back in charge", rs.status === "done" && (await pool(K.pool.id)).impersonationEmail === K.op, rs);
  const r = await provisionUsersForDomain(OK2.ods[0]!.od.id);
  const ray = await prisma.orderUser.findFirstOrThrow({ where: { orderDomainId: OK2.ods[0]!.od.id, emailPrefix: "ray" } });
  check("placement on the other domain holds its users back", r.ok === 0 && ray.status === "pending" && /bringing our admin back/.test(ray.errorMessage ?? ""), { r, ray });
  check("no hand-over happened", (await pool(K.pool.id)).impersonationEmail === K.op && K.w.users.has(K.op));
  const t = await executeTask(cr.migrationTaskId);
  check("the hand-back finishes; the pool keeps the other domain", t === "succeeded" && !(await pool(K.pool.id)).isPlaceholder, t);
  await sweepPendingVerifications();
  const p = await pool(K.pool.id);
  check("then the sweep places the other domain and hands over to its admin", p.impersonationEmail === "ray@second.test" && !K.w.users.has(K.op) && (await prisma.orderUser.count({ where: { orderDomainId: OK2.ods[0]!.od.id, status: "active" } })) === 2, p.impersonationEmail);
}

// ═════════════════════════════════════════════════════════════════════════════
section("16. cancel while our operator still runs a recycled pool (client admin never worked)");
{
  const N = await mkRecycledPool("northwind", "northwind.dukori.test", 3);
  N.w.tokenDelayMs = 60 * 60_000;
  const ON = await mkOrder(N.pool.id, N.w, [{ domain: "slowpoke.test", users: ["tia", "ugo", "vic"] }]);
  await provisionUsersForDomain(ON.ods[0]!.od.id);
  check("placement waiting, operator in charge", (await pool(N.pool.id)).impersonationEmail === N.op);
  const cr: any = await cancelOrderDomain(ON.ods[0]!.od.id, actor);
  check("cancel runs inline through our operator", cr.ok && !cr.deferred && cr.usersCancelled === 3, cr);
  check("pool idle, only our operator left", (await pool(N.pool.id)).isPlaceholder && N.w.users.size === 1 && N.w.users.has(N.op), [...N.w.users.keys()]);
  const users = await prisma.orderUser.findMany({ where: { orderDomainId: ON.ods[0]!.od.id } });
  check("all three records deleted (the pending one too)", users.every((u: any) => u.status === "deleted"), users.map((u: any) => [u.email, u.status]));
}

// ═════════════════════════════════════════════════════════════════════════════
section("17. legacy pools keep today's behaviour");
{
  const L = await mkLegacyPool("legacy1", "legacy-one.test", 3);
  const OL = await mkOrder(L.pool.id, L.w, [{ domain: "legacy-client.test", users: ["pat", "quinn"] }]);
  calls.length = 0;
  const r = await provisionUsersForDomain(OL.ods[0]!.od.id);
  check("users created through the operator", r.ok === 2 && has(`users.insert pat@legacy-client.test by ${L.op}`), r);
  check("no probe, no hand-over, operator stays", !calls.includes("token pat@legacy-client.test") && (await pool(L.pool.id)).impersonationEmail === L.op && L.w.users.has(L.op), calls);
  const sync = await syncAdminLicense(L.pool.id);
  // [rule 9] the stored admin is one of the client's users: 3 client users, no seat of ours (what staff
  // see, below). [rule 8, review 2026-12-03] the count the sync stores for an old pool stays as it was
  // before rule 9 (the admin left out: 2)
  check("license sync: used 3; the stored user count of an old pool unchanged by rule 9 (2)", sync.used === 3 && (await pool(L.pool.id)).workspaceUserCount === 2, { sync, stored: (await pool(L.pool.id)).workspaceUserCount });
  const [usage] = await getAdminUsage([L.pool.id]);
  check("usage.google: no admin seat of ours, 3 client users, not client-held", usage.google.ourAdminSeat === 0 && usage.google.clientUsers === 3 && usage.google.poolType === "client" && usage.google.runsAsClientAdmin === false && usage.google.runsAs === L.op, usage.google);
  const err = await rejects(cancelOrderUser(OL.ods[0]!.users[0].id, actor));
  check("legacy: a client user can be cancelled", err === null, err?.message);
  const cr: any = await cancelOrderDomain(OL.ods[0]!.od.id, actor);
  check("legacy: secondary domain removed inline", cr.ok && !cr.deferred && !L.w.domains.has("legacy-client.test"), cr);
}

// ═════════════════════════════════════════════════════════════════════════════
section("18. primary-swap tasks still run their own steps");
{
  const M = await mkLegacyPool("legacy-swap", "legacy-swap.test", 3);
  const OM = await mkOrder(M.pool.id, M.w, [{ domain: "swapme.test", users: ["wes"] }]);
  await prisma.orderUser.updateMany({ where: { orderId: OM.order.id }, data: { status: "deleted" } });
  await prisma.orderDomain.update({ where: { id: OM.ods[0]!.od.id }, data: { status: "cancelling" } });
  const run = await createMigrationRun({ label: "Recycle swapme.test" });
  const task = await enqueueMigrationTask({ migrationRunId: run.id, adminAccountId: M.pool.id, orderDomainId: OM.ods[0]!.od.id, clientDomain: "swapme.test", targetSubdomain: "avail-x.sys.test" });
  check("a task without a kind is a primary swap with the 4 usual steps", taskKindOf(task.steps) === "primary_swap" && JSON.stringify((task.steps as any[]).map((s) => s.key)) === JSON.stringify(["prepare", "verify_swap", "migrate_admin", "remove_domain"]) && run.kind === "primary_swap", task.steps);
  const steps = (task.steps as any[]).map((s) => (s.key === "remove_domain" ? s : { ...s, status: "done" }));
  await prisma.migrationTask.update({ where: { id: task.id }, data: { steps } });
  calls.length = 0;
  const r = await executeTask(task.id);
  check("only the steps not done yet run (remove_domain), task succeeds", r === "succeeded" && !M.w.domains.has("swapme.test") && !calls.some((c) => c.startsWith("users.update")), { r, calls });
}

// ═════════════════════════════════════════════════════════════════════════════
section("19. sweep bound: an old waiting domain is left to staff");
{
  const O = await mkRecycledPool("oldtimer", "oldtimer.dukori.test", 3);
  const OO = await mkOrder(O.pool.id, O.w, [{ domain: "ancient.test", users: ["xia"] }]);
  await prisma.orderDomain.update({ where: { id: OO.ods[0]!.od.id }, data: { status: "provisioning", createdAt: new Date(Date.now() - 4 * 24 * 3600 * 1000) } });
  calls.length = 0;
  await sweepPendingVerifications();
  check("not resumed by the sweep", (await prisma.orderUser.findFirstOrThrow({ where: { orderDomainId: OO.ods[0]!.od.id } })).status === "pending" && !calls.some((c) => c.includes("ancient.test")), calls);
}

// ═════════════════════════════════════════════════════════════════════════════
section("20. a token cached for a deleted account is refreshed (401)");
{
  const T = await mkRecycledPool("tokencache", "tokencache.dukori.test", 3);
  const { callGoogleApi } = await import(`${SRC}/lib/googleApiClient.ts`);
  await callGoogleApi(T.op, ({ directory }: any) => directory.users.list({ customer: "my_customer" }));
  // our operator deleted and created again under the same address (new account id)
  T.w.users.delete(T.op);
  addUser(T.w, T.op, { isAdmin: true });
  const res = await rejects(callGoogleApi(T.op, ({ directory }: any) => directory.users.list({ customer: "my_customer" })));
  check("the stale token is dropped and the call succeeds", res === null, res?.message);
}

// ═════════════════════════════════════════════════════════════════════════════
section("21. resume: the run stopped right after the hand-over (operator gone, rest pending)");
{
  const R = await mkRecycledPool("rivermouth", "rivermouth.dukori.test", 3);
  const OR = await mkOrder(R.pool.id, R.w, [{ domain: "delta.test", users: ["abe", "bea", "cal"] }]);
  const [abe, bea] = OR.ods[0]!.users;
  // what a crashed run left: abe and bea created, pool handed over, operator deleted, cal still pending
  addUser(R.w, "abe@delta.test", { isAdmin: true, licensed: true });
  addUser(R.w, "bea@delta.test", { licensed: true });
  R.w.users.delete(R.op);
  await prisma.orderUser.updateMany({ where: { id: { in: [abe.id, bea.id] } }, data: { status: "active" } });
  await prisma.adminAccount.update({
    where: { id: R.pool.id },
    data: { impersonationEmail: "abe@delta.test", isPlaceholder: false, idleSince: null },
  });
  calls.length = 0;
  const r = await provisionUsersForDomain(OR.ods[0]!.od.id);
  check("only the rest is created, through the client's admin", r.ok === 1 && has("users.insert cal@delta.test by abe@delta.test") && !calls.some((c) => c.startsWith("users.insert abe") || c.startsWith("users.insert bea")), calls);
  check("no second hand-over", (await events(R.pool.id, "operator_handed_over")).length === 0 && (await pool(R.pool.id)).impersonationEmail === "abe@delta.test");
}

// ═════════════════════════════════════════════════════════════════════════════
section("22. hand-back never reuses an operator the hand-over could only demote (review #3)");
{
  const S = await mkRecycledPool("stonebridge", "stonebridge.dukori.test", 4);
  S.w.failNext.set(`users.delete:${S.op}`, 2);
  const OS = await mkOrder(S.pool.id, S.w, [{ domain: "keep.test", users: ["dee", "eli"] }]);
  await prisma.adminAccount.update({ where: { id: S.pool.id }, data: { consolePassword: "old-console-pass" } });
  await provisionUsersForDomain(OS.ods[0]!.od.id);
  check("handed over; operator left demoted", (await pool(S.pool.id)).impersonationEmail === "dee@keep.test" && S.w.users.get(S.op)?.isAdmin === false);
  calls.length = 0;
  const leftoverId = S.w.users.get(S.op)!.id;
  const k22 = idCalls.length;
  const cr: any = await cancelOrderDomain(OS.ods[0]!.od.id, actor);
  const t = await executeTask(cr.migrationTaskId);
  const p = await pool(S.pool.id);
  check("task succeeded", t === "succeeded", (await prisma.migrationTask.findUniqueOrThrow({ where: { id: cr.migrationTaskId } })).errorMessage);
  // [re-check round 2: the fake logs a call keyed by a Google id under that account's
  // address; idCalls keeps the calls keyed by id: the leftover is deleted by its id]
  const iDel = idx(`users.delete ${S.op} by dee@keep.test`);
  const iIns = idx(`users.insert ${S.op} by dee@keep.test`);
  check("the leftover account is deleted (by its Google id), then a fresh one created (never taken over as-is)", iDel >= 0 && iIns > iDel && idCalls.slice(k22).includes(`users.delete ${S.op} by dee@keep.test`) && !S.w.users.has(leftoverId) && [...S.w.users.values()].every((u: any) => u.id !== leftoverId) && (await events(S.pool.id, "operator_replaced")).length === 1, { calls, idCalls: idCalls.slice(k22) });
  check("made super admin, password set by the system as itself, console password cleared", S.w.users.get(S.op)?.isAdmin === true && S.w.users.get(S.op)?.password === p.password && has(`users.update ${S.op} by dee@keep.test`) && p.consolePassword === null, p);
  check("pool idle with our operator", p.isPlaceholder && p.impersonationEmail === S.op && S.w.users.size === 1);
}

// ═════════════════════════════════════════════════════════════════════════════
section("23. an add-on domain hands over to the client's working admin without waiting for its new one");
{
  const U = await mkRecycledPool("upland", "upland.dukori.test", 6);
  // old flow: our operator still runs the pool next to the client's first domain
  const OU1 = await mkOrder(U.pool.id, U.w, [{ domain: "home.test", users: ["zoe"] }], "upland@clients.test");
  addUser(U.w, "zoe@home.test", { isAdmin: true, licensed: true });
  await prisma.orderUser.update({ where: { id: OU1.ods[0]!.users[0].id }, data: { status: "active" } });
  await prisma.orderDomain.update({ where: { id: OU1.ods[0]!.od.id }, data: { status: "active" } });
  U.w.tokenDelayMs = 30 * 60_000; // new accounts take Google a while
  const OU2 = await mkOrder(U.pool.id, U.w, [{ domain: "away.test", users: ["yan", "xen"] }], "upland@clients.test");
  const r = await provisionUsersForDomain(OU2.ods[0]!.od.id);
  check("both add-on users created", r.ok === 2 && r.allOk, r);
  check("handed over to the client's admin that already works", (await pool(U.pool.id)).impersonationEmail === "zoe@home.test" && !U.w.users.has(U.op));
  check("the new domain's admin is still made super admin", U.w.users.get("yan@away.test")?.isAdmin === true);
}

// ═════════════════════════════════════════════════════════════════════════════
section("24. the designated admin can't be created: the others fail with the reason (no endless retry)");
{
  const V = await mkRecycledPool("valewood", "valewood.dukori.test", 3);
  const OV = await mkOrder(V.pool.id, V.w, [{ domain: "broken.test", users: ["amos", "bree", "cole"] }]);
  V.w.failNext.set("users.insert:amos@broken.test", 1);
  const r = await provisionUsersForDomain(OV.ods[0]!.od.id);
  const us = await prisma.orderUser.findMany({ where: { orderDomainId: OV.ods[0]!.od.id }, orderBy: { emailPrefix: "asc" } });
  const amos = us.find((u: any) => u.emailPrefix === "amos");
  const cole = us.find((u: any) => u.emailPrefix === "cole");
  check("designated admin failed with Google's error", amos?.status === "failed" && /forced failure/.test(amos?.errorMessage ?? ""), amos);
  check("no user is left pending for the sweep", us.every((u: any) => u.status !== "pending"), us.map((u: any) => [u.email, u.status]));
  const bree = us.find((u: any) => u.emailPrefix === "bree");
  check("the others are failed with the reason, nothing else created", [bree, cole].every((u: any) => u?.status === "failed" && /The client's admin amos@broken.test is not in Google/.test(u?.errorMessage ?? "")) && V.w.users.size === 1, { bree, cole, users: [...V.w.users.keys()] });
  check("no hand-over, our operator still in charge", (await pool(V.pool.id)).impersonationEmail === V.op && V.w.users.has(V.op));
  // staff retries once the cause is fixed
  const r2 = await provisionUsersForDomain(OV.ods[0]!.od.id);
  check("retry: everything created and handed over", (await prisma.orderUser.count({ where: { orderDomainId: OV.ods[0]!.od.id, status: "active" } })) === 3 && (await pool(V.pool.id)).impersonationEmail === "amos@broken.test", { r, r2 });
}

// ═════════════════════════════════════════════════════════════════════════════
section("25. resume: our operator was deleted by hand while still recorded in charge");
{
  const W = await mkRecycledPool("westmoor", "westmoor.dukori.test", 3);
  const OW = await mkOrder(W.pool.id, W.w, [{ domain: "moor.test", users: ["ada", "bo"] }]);
  addUser(W.w, "ada@moor.test", { isAdmin: true, licensed: true });
  await prisma.orderUser.update({ where: { id: OW.ods[0]!.users[0].id }, data: { status: "active" } });
  W.w.users.delete(W.op); // gone from Google, the pool still says our operator runs it
  calls.length = 0;
  const r = await provisionUsersForDomain(OW.ods[0]!.od.id);
  check("handed to the working client admin, the rest created through it", r.ok === 1 && (await pool(W.pool.id)).impersonationEmail === "ada@moor.test" && has("users.insert bo@moor.test by ada@moor.test"), { r, calls });
  check("our operator's address kept for the hand-back", (await pool(W.pool.id)).placeholderEmail === W.op);
}

// ═════════════════════════════════════════════════════════════════════════════
console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
for (const q of [queues.poolAuditQueue, queues.licenseSyncQueue, queues.notificationQueue, queues.provisionQueue]) {
  await q.obliterate({ force: true }).catch(() => {});
}
await redis.flushdb().catch(() => {});
process.exit(failures === 0 ? 0 : 1);
