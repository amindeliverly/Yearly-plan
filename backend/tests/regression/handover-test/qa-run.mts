// QA test (independent of the builder's run.mts) of the recycled-pool hand-over rule:
// placement (operator in charge -> client admin), hand-back on cancel, legacy pools,
// counts, primary-swap tasks. Google is an in-memory fake:
//   - users: insert/get/list/update/delete/makeAdmin(on/off)/aliases
//   - automatic licensing ON: a new user takes a free seat; with no free seat insert
//     FAILS "Insufficient licenses ..." (mode "fail", the model given by the task) or
//     creates the user unlicensed (mode "unlicensed", for comparison)
//   - deleting a user frees its seat; licenseAssignments.delete fails "the product has
//     auto-assigned feature enabled"
//   - domains get/insert/delete/list
//   - per-account readiness counted in CALLS: tokenWait = DWD sign-ins refused for a new
//     account; adminWait = admin-only calls refused (403) after it became super admin
//   - optional "address held after deletion" (insert of that address -> 409)
// Every non-localhost request is blocked. DB = alms_scratch_handover_qa, Redis db 9.
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import crypto from "node:crypto";

if (!process.env.ALMS_REPO) throw new Error("refusing to run: set ALMS_REPO to the ALMS repo (or a worktree of it)");
const BACKEND = `${process.env.ALMS_REPO}/backend`;
// the older builds verify-final/setup-builds.sh unpacks (outside the repo)
const BUILDS = process.env.ALMS_REGRESSION_BUILDS ?? `${process.env.TMPDIR ?? "/tmp"}/alms-regression-builds`;
const SRC = `${BACKEND}/src`;
const HERE = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));

// ── 0. safety ────────────────────────────────────────────────────────────────
const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgresql:\/\/[^@]+@localhost:5432\/alms_scratch_handover_qa$/.test(dbUrl)) {
  throw new Error(`refusing to run: DATABASE_URL is not the local QA scratch DB (${dbUrl})`);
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
let blockedFetches = 0;
globalThis.fetch = (async (input: any, init?: any) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (!isLocal(u.hostname)) {
    blockedFetches++;
    throw new Error(`NETWORK BLOCKED: fetch to ${u.hostname}`);
  }
  return origFetch(input, init);
}) as typeof fetch;

// The browser automation (Playwright "Change primary domain") is never started: every
// import of primaryDomainAutomation.service.ts, by this build or an older one the rollback
// sections load, gets fake-primary-automation.mts, which calls globalThis.__qaPrimarySwap.
{
  const fakeBrowser = new URL(`file://${HERE}/fake-primary-automation.mts`).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const r = nextResolve(specifier, context);
      return r.url.endsWith("/modules/admins/primaryDomainAutomation.service.ts") ? { ...r, url: fakeBrowser, shortCircuit: true } : r;
    },
  });
}

// ── 1. fake Google ───────────────────────────────────────────────────────────
type FullMode = "fail" | "unlicensed";
interface FUser {
  email: string;
  id: string;
  given: string;
  family: string;
  isAdmin: boolean;
  suspended: boolean;
  licensed: boolean;
  password: string | null;
  aliases: string[];
  tokenWait: number;
  adminWait: number;
  /** when Google created the account (users.get creationTime) */
  created?: string;
}
interface FWs {
  name: string;
  customerId: string;
  seats: number;
  autoLicense: boolean;
  fullMode: FullMode;
  dwd: boolean;
  refuseDeleteAdmin: boolean;
  users: Map<string, FUser>;
  domains: Map<string, { domainName: string; isPrimary: boolean; verified: boolean }>;
  held: Map<string, number>;
  holdAttempts: number;
  newTokenWait: number;
  newAdminWait: number;
  failNext: Map<string, number>;
  /** HTTP status of a failNext failure (default 400) */
  failCode?: Map<string, number>;
  /** real-Google eventual consistency: a deleted account is still listed by the next listLag users.list calls */
  listLag?: number;
  ghosts?: Map<string, { u: FUser; left: number }>;
  /** Google refuses an admin's users.update of its own password (403) */
  refuseSelfPassword?: boolean;
  /** real-Google eventual consistency on a create: these accounts are left out of users.list */
  listHide?: Set<string>;
  /** a new account is left out of the next newListLag users.list calls */
  newListLag?: number;
  listLagNew?: Map<string, number>;
  /** siteVerification.insert verifies the domain (its DNS TXT is live in the fake Cloudflare) */
  verifyOnInsert?: boolean;
}
const workspaces: FWs[] = [];
const calls: string[] = [];
const DWD_ERROR =
  "unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.";
const INSUFFICIENT = "Insufficient licenses: there is no available Google Workspace license to assign to the new user";
const apiErr = (code: number, message: string, reason = "invalid") =>
  Object.assign(new Error(message), { code, status: code, errors: [{ domain: "global", reason, message }] });
const tokenErr = (status: number, message: string) =>
  Object.assign(new Error(message), { status, response: { status, data: {} } });
const lc = (s: unknown) => String(s ?? "").trim().toLowerCase();
const wsOf = (email: string) => workspaces.find((w) => w.users.has(lc(email)));
const licensedCount = (w: FWs) => [...w.users.values()].filter((u) => u.licensed).length;
const superAdmins = (w: FWs) => [...w.users.values()].filter((u) => u.isAdmin).length;
const findUser = (w: FWs, key: string) => {
  const k = lc(key);
  return w.users.get(k) ?? [...w.users.values()].find((u) => u.id === key || u.aliases.includes(k));
};

const req = createRequire(`${BACKEND}/package.json`);
const { google } = req("googleapis");
const { JWT } = req("google-auth-library");
JWT.prototype.authorize = async function () {
  const subject = lc((this as any).subject);
  const w = wsOf(subject);
  const u = w?.users.get(subject);
  if (!w || !u) {
    calls.push(`token ${subject} FAIL(missing)`);
    throw tokenErr(400, "invalid_grant: Invalid email or User ID");
  }
  if (!w.dwd) {
    calls.push(`token ${subject} FAIL(dwd)`);
    throw tokenErr(401, DWD_ERROR);
  }
  if (u.tokenWait > 0) {
    u.tokenWait -= 1;
    calls.push(`token ${subject} FAIL(not-ready)`);
    throw tokenErr(400, "invalid_grant: Invalid email or User ID");
  }
  calls.push(`token ${subject} ok`);
  (this as any).credentials = { access_token: `fake-${u.id}`, expiry_date: Date.now() + 3600_000 };
  (this as any).__uid = u.id;
  return (this as any).credentials;
};

/** Calls whose user key was a Google id (re-check round 2: the code deletes our operator by id). */
const idCalls: string[] = [];
function session(auth: any) {
  const subject = lc(auth?.subject);
  // A Google id as the user key is logged (and keyed for failNext) as the account's address,
  // so call checks read the same whether the code acted by address or by id; idCalls keeps
  // the id-keyed ones.
  const shown = (what: string, target: unknown) => {
    const t = lc(target);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(t)) return t;
    const u = [...(wsOf(subject)?.users.values() ?? [])].find((x) => x.id === t);
    if (!u) return t;
    idCalls.push(`${what} ${u.email} by ${subject}`);
    return u.email;
  };
  const enter = (what: string, rawTarget = "") => {
    const target = rawTarget ? shown(what, rawTarget) : "";
    calls.push(`${what}${target ? " " + lc(target) : ""} by ${subject}`);
    const w = wsOf(subject);
    const me = w?.users.get(subject);
    if (!w || !me || me.id !== auth?.__uid) throw apiErr(401, "Invalid Credentials", "authError");
    if (!w.dwd) throw apiErr(401, "Invalid Credentials", "authError");
    if (!me.isAdmin) throw apiErr(403, "Not Authorized to access this resource/api", "forbidden");
    if (me.adminWait > 0) {
      me.adminWait -= 1;
      throw apiErr(403, "Not Authorized to access this resource/api", "forbidden");
    }
    const key = `${what}:${lc(target)}`;
    const n = w.failNext.get(key) ?? 0;
    if (n > 0) {
      w.failNext.set(key, n - 1);
      throw apiErr(w.failCode?.get(key) ?? 400, `TEST: forced failure of ${key}`);
    }
    return { w, me };
  };
  const need = (w: FWs, key: string) => {
    const u = findUser(w, key);
    if (!u) throw apiErr(404, "Resource Not Found: userKey", "notFound");
    return u;
  };
  return { enter, need };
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
  creationTime: u.created ?? "2026-11-01T00:00:00.000Z",
  lastLoginTime: "1970-01-01T00:00:00.000Z",
});
google.admin = (opts: any) => {
  const { enter, need } = session(opts?.auth);
  return {
    users: {
      list: async (p: any) => {
        const { w } = enter("users.list", p?.domain ?? "");
        if (p?.customer && p.customer !== "my_customer" && p.customer !== w.customerId) {
          throw apiErr(400, "Bad Request: unknown customer");
        }
        let list = [...w.users.values()];
        if (p?.domain) {
          const d = lc(p.domain);
          if (!w.domains.has(d)) throw apiErr(404, "Domain not found.", "notFound");
          list = list.filter((u) => u.email.endsWith(`@${d}`));
        }
        // eventual consistency: an account created a moment ago is not listed yet
        if (w.listHide) list = list.filter((u) => !w.listHide!.has(u.email));
        if (w.listLagNew) {
          list = list.filter((u) => !((w.listLagNew!.get(u.email) ?? 0) > 0));
          for (const [k, v] of w.listLagNew) if (v > 0) w.listLagNew.set(k, v - 1);
        }
        // eventual consistency: an account deleted a moment ago is still listed for a few calls
        for (const [k, g] of [...(w.ghosts ?? new Map())]) {
          if (g.left > 0) {
            g.left -= 1;
            if (!p?.domain || g.u.email.endsWith(`@${lc(p.domain)}`)) list.push(g.u);
            calls.push(`(ghost listed ${g.u.email})`);
          }
          if (g.left <= 0) w.ghosts!.delete(k);
        }
        return { data: { users: list.map(view) } };
      },
      get: async (p: any) => {
        const { w } = enter("users.get", p.userKey);
        return { data: view(need(w, p.userKey)) };
      },
      insert: async (p: any) => {
        const b = p.requestBody ?? {};
        const email = lc(b.primaryEmail);
        const { w } = enter("users.insert", email);
        const d = w.domains.get(email.split("@")[1] ?? "");
        if (!d) throw apiErr(400, "Invalid Input: domain not in this account");
        if (!d.verified) throw apiErr(400, "Invalid Input: domain not verified");
        if (findUser(w, email)) throw apiErr(409, "Entity already exists.", "duplicate");
        const hold = w.held.get(email) ?? 0;
        if (hold > 0) {
          w.held.set(email, hold - 1);
          throw apiErr(409, "Entity already exists.", "duplicate");
        }
        let licensed = false;
        if (w.autoLicense) {
          if (licensedCount(w) < w.seats) licensed = true;
          else if (w.fullMode === "fail") throw apiErr(412, INSUFFICIENT, "conditionNotMet");
        }
        const u: FUser = {
          email,
          id: crypto.randomUUID(),
          given: b.name?.givenName ?? "",
          family: b.name?.familyName ?? "",
          isAdmin: false,
          suspended: false,
          licensed,
          password: b.password ?? null,
          aliases: [],
          tokenWait: w.newTokenWait,
          adminWait: 0,
          created: new Date().toISOString(),
        };
        w.users.set(email, u);
        w.ghosts?.delete(email);
        if (w.newListLag) (w.listLagNew ??= new Map()).set(email, w.newListLag);
        return { data: view(u) };
      },
      delete: async (p: any) => {
        const { w, me } = enter("users.delete", p.userKey);
        const u = need(w, p.userKey);
        if (u.email === me.email) throw apiErr(400, "Invalid Input: an admin cannot delete itself");
        if (u.isAdmin && superAdmins(w) <= 1) throw apiErr(412, "Cannot delete the last super admin", "conditionNotMet");
        if (u.isAdmin && w.refuseDeleteAdmin) {
          throw apiErr(412, "Precondition failed: revoke the super admin role before deleting this user", "conditionNotMet");
        }
        w.users.delete(u.email);
        if ((w.listLag ?? 0) > 0) (w.ghosts ??= new Map()).set(u.email, { u: { ...u }, left: w.listLag! });
        if (w.holdAttempts > 0) w.held.set(u.email, w.holdAttempts);
        return { data: {} };
      },
      makeAdmin: async (p: any) => {
        const on = p.requestBody?.status === true;
        const { w } = enter(`users.makeAdmin(${on})`, p.userKey);
        const u = need(w, p.userKey);
        if (on) {
          if (!u.isAdmin) {
            u.isAdmin = true;
            u.adminWait = w.newAdminWait;
          }
        } else {
          if (u.isAdmin && superAdmins(w) <= 1) throw apiErr(412, "Cannot revoke the last super admin", "conditionNotMet");
          u.isAdmin = false;
          u.adminWait = 0;
        }
        return { data: {} };
      },
      update: async (p: any) => {
        const { w, me } = enter("users.update", p.userKey);
        const u = need(w, p.userKey);
        const b = p.requestBody ?? {};
        if (b.password !== undefined && w.refuseSelfPassword && u.email === me.email) {
          throw apiErr(403, "Not Authorized to access this resource/api", "forbidden");
        }
        if (b.primaryEmail && lc(b.primaryEmail) !== u.email) {
          const to = lc(b.primaryEmail);
          if (!w.domains.get(to.split("@")[1] ?? "")?.verified) throw apiErr(400, "Invalid Input: domain not verified");
          if (findUser(w, to)) throw apiErr(409, "Entity already exists.", "duplicate");
          w.users.delete(u.email);
          u.aliases.push(u.email);
          u.email = to;
          w.users.set(to, u);
        }
        if (b.password !== undefined) u.password = b.password;
        if (b.suspended !== undefined) u.suspended = !!b.suspended;
        return { data: view(u) };
      },
      aliases: {
        delete: async (p: any) => {
          const { w } = enter("users.aliases.delete", p.alias);
          const u = need(w, p.userKey);
          u.aliases = u.aliases.filter((a) => a !== lc(p.alias));
          return { data: {} };
        },
      },
    },
    domains: {
      get: async (p: any) => {
        const { w } = enter("domains.get", p.domainName);
        const d = w.domains.get(lc(p.domainName));
        if (!d) throw apiErr(404, "Domain not found.", "notFound");
        return { data: { ...d } };
      },
      insert: async (p: any) => {
        const n = lc(p.requestBody?.domainName);
        const { w } = enter("domains.insert", n);
        if (w.domains.has(n)) throw apiErr(409, "Entity already exists.", "duplicate");
        const d = { domainName: n, isPrimary: false, verified: false };
        w.domains.set(n, d);
        return { data: { ...d } };
      },
      delete: async (p: any) => {
        const n = lc(p.domainName);
        const { w } = enter("domains.delete", n);
        const d = w.domains.get(n);
        if (!d) throw apiErr(404, "Domain not found.", "notFound");
        if (d.isPrimary) throw apiErr(400, "Invalid Input: cannot delete the primary domain");
        const inUse = [...w.users.values()].some((u) => u.email.endsWith(`@${n}`) || u.aliases.some((a) => a.endsWith(`@${n}`)));
        if (inUse) throw apiErr(400, "Invalid Input: domain is in use by users or aliases");
        w.domains.delete(n);
        return { data: {} };
      },
      list: async () => {
        const { w } = enter("domains.list");
        return { data: { domains: [...w.domains.values()].map((d) => ({ ...d })) } };
      },
    },
    customers: {
      get: async () => {
        const { w } = enter("customers.get");
        return { data: { id: w.customerId, customerDomain: [...w.domains.values()].find((d) => d.isPrimary)?.domainName } };
      },
    },
  };
};
// Re-check round 2: the code deletes our operator by its Google id. An id as a user key is
// turned into that account's address before any fake or test interceptor sees it, so fakes
// and call checks read the same whether the code acted by address or by id (within one
// call the account at an id can't change); idCalls keeps the calls made by id.
{
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const byAddress = (api: any, opts: any) => {
    const users = api?.users;
    if (!users) return api;
    const subject = lc(opts?.auth?.subject);
    const resolve = (what: string, p: any) => {
      const k = lc(p?.userKey);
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
        const { w } = enter("license.insert", p.requestBody?.userId);
        const u = need(w, p.requestBody?.userId);
        if (u.licensed) throw apiErr(412, "User already has a license for the specified product and SKU", "conditionNotMet");
        if (licensedCount(w) >= w.seats) throw apiErr(412, INSUFFICIENT, "conditionNotMet");
        u.licensed = true;
        return { data: {} };
      },
      delete: async (p: any) => {
        const { w } = enter("license.delete", p.userId);
        const u = need(w, p.userId);
        if (w.autoLicense) throw apiErr(400, "Invalid Input: the product has auto-assigned feature enabled");
        if (!u.licensed) throw apiErr(404, "User does not have a license", "notFound");
        u.licensed = false;
        return { data: {} };
      },
    },
  };
};
google.siteVerification = (opts: any) => {
  const subject = lc(opts?.auth?.subject);
  return {
    webResource: {
      getToken: async (p: any) => {
        calls.push(`siteVerification.getToken ${lc(p?.requestBody?.site?.identifier)} by ${subject}`);
        return { data: { token: "google-site-verification=fake-token" } };
      },
      insert: async (p: any) => {
        const id = lc(p?.requestBody?.site?.identifier);
        calls.push(`siteVerification.insert ${id} by ${subject}`);
        const w = wsOf(subject);
        const d = w?.verifyOnInsert ? w.domains.get(id) : undefined;
        if (d) d.verified = true;
        return { data: {} };
      },
    },
  };
};

// ── 2. backend modules (after the fakes) ─────────────────────────────────────
// cancels wait this long for a busy pool (production default 20 s)
process.env.POOL_LOCK_WAIT_MS ??= "3000";
const { prisma } = await import(`${SRC}/lib/database.ts`);
const { provisionUsersForDomain, executeOrderProvisioning } = await import(`${SRC}/modules/orders/orderProvisioningEngine.ts`);
const { sweepPendingVerifications } = await import(`${SRC}/modules/orders/domainAutoVerify.service.ts`);
const { cancelOrderDomain, cancelOrderUser, cancelOrder } = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);
const { executeTask, enqueueSoloMigration, retryMigrationTask } = await import(`${SRC}/modules/migrations/migration.service.ts`);
const { taskKindOf, TASK_STEPS } = await import(`${SRC}/modules/migrations/migrationKinds.ts`);
const { syncAdminLicense } = await import(`${SRC}/modules/licenses/license.service.ts`);
const { getAdminUsage, listWorkspaceUsers } = await import(`${SRC}/modules/admins/admin.service.ts`);
const { auditPool } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
const { rotatePoolToPlaceholder } = await import(`${SRC}/modules/admins/adminRotation.service.ts`);
const { redis } = await import(`${SRC}/lib/redis.ts`);
const queues = await import(`${SRC}/lib/queues.ts`);

// ── 3. helpers ───────────────────────────────────────────────────────────────
let failures = 0;
let passes = 0;
const failed: string[] = [];
let currentCase = "";
function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) passes++;
  else {
    failures++;
    failed.push(`[${currentCase}] ${name}`);
  }
  const ex = cond ? "" : "  -> " + (JSON.stringify(extra, null, 0) ?? "undefined").slice(0, 1800);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${ex}`);
}
const info = (s: string, v?: unknown) => console.log(`INFO  ${s}${v === undefined ? "" : " " + JSON.stringify(v)}`);
const section = (s: string) => {
  currentCase = s.split(" ")[0]!.replace(/\.$/, "");
  console.log(`\n=== ${s}`);
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const actor = { actorId: "00000000-0000-0000-0000-000000000001", actorEmail: "qa@local" };
async function rejects(p: Promise<unknown>): Promise<Error | null> {
  try {
    await p;
    return null;
  } catch (e) {
    return e as Error;
  }
}
const mark = () => calls.length;
const since = (m: number) => calls.slice(m);
const at = (list: string[], needle: string) => list.indexOf(needle);
const any = (list: string[], re: RegExp) => list.some((c) => re.test(c));
const count = (list: string[], re: RegExp) => list.filter((c) => re.test(c)).length;

let wsSeq = 0;
function mkWorkspace(name: string, seats: number, o: Partial<FWs> = {}): FWs {
  wsSeq++;
  const w: FWs = {
    name,
    customerId: `C0qa${wsSeq}`,
    seats,
    autoLicense: true,
    fullMode: "fail",
    dwd: true,
    refuseDeleteAdmin: true,
    users: new Map(),
    domains: new Map(),
    held: new Map(),
    holdAttempts: 0,
    newTokenWait: 0,
    newAdminWait: 0,
    failNext: new Map(),
    ...o,
  };
  workspaces.push(w);
  return w;
}
function addUser(w: FWs, email: string, extra: Partial<FUser> = {}): FUser {
  const e = lc(email);
  const u: FUser = {
    email: e,
    id: crypto.randomUUID(),
    given: cap(e.split("@")[0]!),
    family: "Person",
    isAdmin: false,
    suspended: false,
    licensed: licensedCount(w) < w.seats,
    password: "pw",
    aliases: [],
    tokenWait: 0,
    adminWait: 0,
    created: new Date().toISOString(),
    ...extra,
  };
  w.users.set(e, u);
  return u;
}
interface Pool {
  id: string;
  w: FWs;
  op: string;
  sub: string;
}
let poolSeq = 0;
/** An idle recycled pool as production has it (operator on the permanent sub-domain, the primary). */
async function mkRecycledPool(name: string, seats: number, o: Partial<FWs> = {}): Promise<Pool> {
  poolSeq++;
  const sub = `${name}.dukori.test`;
  const op = `s-patel@${sub}`;
  const w = mkWorkspace(name, seats, o);
  w.domains.set(sub, { domainName: sub, isPrimary: true, verified: true });
  addUser(w, op, { isAdmin: true, licensed: true, password: "old-operator-pass" });
  const p = await prisma.adminAccount.create({
    data: {
      displayName: `Pool — ${sub}`,
      primaryEmail: op,
      domain: sub,
      customerId: w.customerId,
      impersonationEmail: op,
      isPlaceholder: true,
      placeholderEmail: op,
      placeholderDomain: sub,
      idleSince: new Date(Date.now() - 86400_000),
      totalLicenses: seats,
      accessStatus: "ok",
      workspaceUserCount: 0,
      password: "old-operator-pass",
    },
  });
  return { id: p.id, w, op, sub };
}
async function mkLegacyPool(name: string, seats: number, o: Partial<FWs> = {}): Promise<Pool> {
  poolSeq++;
  const domain = `${name}.test`;
  const op = `ops@${domain}`;
  const w = mkWorkspace(name, seats, o);
  w.domains.set(domain, { domainName: domain, isPrimary: true, verified: true });
  addUser(w, op, { isAdmin: true, licensed: true });
  const p = await prisma.adminAccount.create({
    data: {
      displayName: `Legacy — ${domain}`,
      primaryEmail: op,
      domain,
      customerId: w.customerId,
      impersonationEmail: op,
      totalLicenses: seats,
      accessStatus: "ok",
      workspaceUserCount: 0,
      password: "legacy-pass",
    },
  });
  return { id: p.id, w, op, sub: "" };
}
/**
 * A legacy "Reset to available" pool as older builds left it (the reset itself is refused
 * on every pool now, review 2026-12-03): a separate placeholder super admin of ours on the
 * pool's own domain (the reset's fallback without a System Domain), the pool marked idle.
 */
async function legacyReset(P: Pool): Promise<string> {
  const p = await prisma.adminAccount.findUniqueOrThrow({ where: { id: P.id } });
  const placeholderEmail = `avail-${P.id.slice(0, 8)}@${p.domain}`;
  addUser(P.w, placeholderEmail, { isAdmin: true });
  await prisma.adminAccount.update({
    where: { id: P.id },
    data: { isPlaceholder: true, placeholderEmail, placeholderDomain: p.domain, idleSince: new Date(), projectId: null, projectName: null },
  });
  return placeholderEmail;
}
let orderSeq = 0;
interface Made {
  order: any;
  ods: Array<{ od: any; users: any[] }>;
}
async function mkOrder(P: Pool, domains: Array<{ domain: string; users: string[]; addToGoogle?: boolean }>): Promise<Made> {
  orderSeq++;
  const email = `client${orderSeq}@clients.test`;
  const client = await prisma.client.create({ data: { fullName: `Client ${orderSeq}`, email, status: "active" } });
  const now = new Date();
  const order = await prisma.order.create({
    data: {
      orderNumber: `ORD-QA-${String(orderSeq).padStart(4, "0")}`,
      clientId: client.id,
      subscriptionType: "Google Workspace Business Starter",
      totalSeats: domains.reduce((n, d) => n + d.users.length, 0),
      startDate: now,
      endDate: now,
      renewalDate: now,
      status: "pending",
    },
  });
  const ods: Made["ods"] = [];
  for (const d of domains) {
    if (d.addToGoogle !== false) P.w.domains.set(d.domain, { domainName: d.domain, isPrimary: false, verified: true });
    const od = await prisma.orderDomain.create({
      data: {
        orderId: order.id,
        domain: d.domain,
        adminAccountId: P.id,
        seatsRequested: d.users.length,
        status: "pending_provision",
      },
    });
    const users: any[] = [];
    for (let i = 0; i < d.users.length; i++) {
      const p = d.users[i]!;
      const [g, ...f] = p.split(".");
      users.push(
        await prisma.orderUser.create({
          data: {
            orderId: order.id,
            orderDomainId: od.id,
            adminAccountId: P.id,
            emailPrefix: p,
            email: `${p}@${d.domain}`,
            fullName: `${cap(g!)} ${cap(f.join(" ") || "Test")}`,
            givenName: cap(g!),
            familyName: cap(f.join(" ") || "Test"),
            isWorkspaceAdmin: i === 0,
            status: "pending",
          },
        }),
      );
    }
    ods.push({ od, users });
  }
  return { order, ods };
}
const pool = (id: string) => prisma.adminAccount.findUniqueOrThrow({ where: { id } });
const userRow = (id: string) => prisma.orderUser.findUniqueOrThrow({ where: { id } });
const domRow = (id: string) => prisma.orderDomain.findUniqueOrThrow({ where: { id } });
const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
const events = (id: string, type?: string) =>
  prisma.adminPoolEvent.findMany({ where: { adminAccountId: id, ...(type ? { eventType: type } : {}) }, orderBy: { createdAt: "asc" } });
const usersOf = (odId: string) => prisma.orderUser.findMany({ where: { orderDomainId: odId }, orderBy: { createdAt: "asc" } });
const gUsers = (w: FWs) => [...w.users.keys()].sort();
/** Keep a finished case's domains out of later sweeps (the sweep only looks 3 days back). */
async function retire(m: Made) {
  await prisma.orderDomain.updateMany({
    where: { orderId: m.order.id },
    data: { createdAt: new Date(Date.now() - 10 * 86400_000) },
  });
}
async function runTaskUntilDone(taskId: string, max = 12): Promise<{ outcomes: string[]; task: any }> {
  const outcomes: string[] = [];
  for (let i = 0; i < max; i++) {
    const r = await executeTask(taskId);
    outcomes.push(r);
    if (r === "succeeded" || r === "failed") break;
  }
  return { outcomes, task: await prisma.migrationTask.findUniqueOrThrow({ where: { id: taskId } }) };
}
const stepsOf = (t: any) => (t.steps as any[]).map((s) => `${s.key}:${s.status}`);

// ═════════════════════════════════════════════════════════════════════════════
if (process.env.QA_ONLY === "connlimit") {
  section(`X7. API-process DB pool (DB_CONNECTION_LIMIT=${process.env.DB_CONNECTION_LIMIT}): placements on 5 recycled pools at once`);
  let k = 0;
  for (const n of [3, 4, 5]) {
    const ps: Pool[] = [];
    const os: Made[] = [];
    for (let i = 0; i < n; i++, k++) {
      const p = await mkRecycledPool(`conn${k}`, 3);
      const o = await mkOrder(p, [{ domain: `conn${k}-client.test`, users: ["aa", "bb"] }]);
      await prisma.orderDomain.update({ where: { id: o.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
      ps.push(p);
      os.push(o);
    }
    const t0 = Date.now();
    const rs = await Promise.allSettled(os.map((o) => provisionUsersForDomain(o.ods[0]!.od.id)));
    const ms = Date.now() - t0;
    const errs = rs.filter((r) => r.status === "rejected").map((r: any) => String(r.reason?.message ?? r.reason).replace(/\s+/g, " ").slice(-300));
    info(`X7 ${n} fresh pools at once: ${ms} ms`, { fulfilled: rs.filter((r) => r.status === "fulfilled").length, errors: errs });
    check(`${n} concurrent placements (each holding its pool lock) all complete`, errs.length === 0, errs);
    for (let i = 0; i < n; i++) {
      const st = await usersOf(os[i]!.ods[0]!.od.id);
      info(`  pool ${i}`, { imp: (await pool(ps[i]!.id)).impersonationEmail, users: st.map((u: any) => `${u.status}${u.errorMessage ? ": " + u.errorMessage.slice(0, 80) : ""}`) });
    }
  }
  // the same limit for hand-back tasks running at once (each restore holds its pool lock)
  const hp: Pool[] = [];
  const tasks: string[] = [];
  for (let i = 0; i < 5; i++, k++) {
    const p = await mkRecycledPool(`hb${k}`, 4);
    const o = await mkOrder(p, [{ domain: `hb${k}-client.test`, users: ["aa", "bb"] }]);
    await executeOrderProvisioning(o.order.id);
    const r: any = await cancelOrderDomain(o.ods[0]!.od.id, actor);
    hp.push(p);
    tasks.push(r.migrationTaskId);
  }
  const t1 = Date.now();
  const outs = await Promise.all(tasks.map((t) => executeTask(t)));
  const ms1 = Date.now() - t1;
  const rows = await prisma.migrationTask.findMany({ where: { id: { in: tasks } } });
  info(`X7 5 hand-back tasks at once: ${ms1} ms`, { outcomes: outs, tasks: rows.map((t: any) => ({ status: t.status, attempts: t.attempts, err: (t.errorMessage ?? "").replace(/\s+/g, " ").slice(-160) })) });
  check("5 concurrent hand-back tasks: none hard-fails on a DB pool timeout", rows.every((t: any) => t.status !== "failed"), rows.map((t: any) => t.status));
  console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
  await prisma.$disconnect();
  for (const q of Object.values(queues) as any[]) if (q && typeof q.close === "function") await q.close().catch(() => {});
  await redis.quit().catch(() => {});
  process.exit(failures === 0 ? 0 : 1);
}

// QA_ONLY=rc: only the re-check round 1 sections (rcSections, at the end of this file)
if (process.env.QA_ONLY === "rc") {
  await rcSections();
  console.log(`\nfetches blocked: ${blockedFetches}`);
  console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
  for (const f of failed) console.log(`  FAILED: ${f}`);
  await prisma.$disconnect();
  for (const q of Object.values(queues) as any[]) if (q && typeof q.close === "function") await q.close().catch(() => {});
  await redis.quit().catch(() => {});
  process.exit(failures === 0 ? 0 : 1);
}

// QA_ONLY=rollback: this build's hand-back tasks run by the previous build's real worker
// (d43b921), and the rollback runbook's SQL (rollbackSections, at the end of this file).
// QA_ONLY=rc2: only the re-check round 2 sections (rc2Sections, at the end of this file).
// QA_ONLY=selftest: one check that fails on purpose (the run must exit 1: re-check round 2, P6).
// QA_ONLY=recycle: only the pool recycle sections (recycleSections, at the end of this file).
// QA_ONLY=pooltype: only the frontend pool type checks FE15-FE20 (fePoolTypeAlone, at the end of this file).
// QA_ONLY=progress: only the order progress sections PG1-PG11 (progressSections, at the end of this file).
// QA_ONLY=feprogress: only the order page's Progress card checks FE21-FE23 (feProgressAlone, at the end of this file).
if (process.env.QA_ONLY === "rollback" || process.env.QA_ONLY === "rc2" || process.env.QA_ONLY === "selftest" || process.env.QA_ONLY === "recycle" || process.env.QA_ONLY === "pooltype" || process.env.QA_ONLY === "progress" || process.env.QA_ONLY === "feprogress") {
  if (process.env.QA_ONLY === "rollback") await rollbackSections();
  else if (process.env.QA_ONLY === "rc2") await rc2Sections();
  else if (process.env.QA_ONLY === "recycle") await recycleSections();
  else if (process.env.QA_ONLY === "pooltype") await fePoolTypeAlone();
  else if (process.env.QA_ONLY === "progress") await progressSections();
  else if (process.env.QA_ONLY === "feprogress") await feProgressAlone();
  else {
    section("SELFTEST. a failing check makes the harness exit non-zero");
    check("this check fails on purpose", false, "expected");
  }
  console.log(`
fetches blocked: ${blockedFetches}`);
  console.log(`
${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
  for (const f of failed) console.log(`  FAILED: ${f}`);
  await prisma.$disconnect();
  for (const q of Object.values(queues) as any[]) if (q && typeof q.close === "function") await q.close().catch(() => {});
  await redis.quit().catch(() => {});
  process.exit(failures === 0 ? 0 : 1);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C1. 3-seat recycled pool, only our operator, 3-user order; client admin not usable at first");
const P1 = await mkRecycledPool("quartzlark", 3, { newTokenWait: 1, newAdminWait: 1 });
const O1 = await mkOrder(P1, [{ domain: "velnaxo.test", users: ["nora", "liam.park", "ava.reyes"] }]);
const nora1 = "nora@velnaxo.test";
{
  const m = mark();
  await executeOrderProvisioning(O1.order.id);
  const c = since(m);
  const inserts = c.filter((x) => x.startsWith("users.insert "));
  check("run 1: exactly 2 accounts created (the free seats: 3 - 1 operator)", inserts.length === 2, inserts);
  check("run 1: the designated admin nora is created first", inserts[0] === `users.insert ${nora1} by ${P1.op}`, inserts);
  const iNora = at(c, `users.insert ${nora1} by ${P1.op}`);
  const iMake = at(c, `users.makeAdmin(true) ${nora1} by ${P1.op}`);
  const iSecond = c.indexOf(inserts[1]!);
  check("run 1: nora made super admin right after its creation, before the next user", iNora >= 0 && iMake > iNora && iMake < iSecond, { iNora, iMake, iSecond });
  check("run 1: nora is a super admin in Google", P1.w.users.get(nora1)?.isAdmin === true);
  check("run 1: operator NOT demoted or deleted", !any(c, new RegExp(`(makeAdmin\\(false\\)|users\\.delete) ${P1.op.replace(/\./g, "\\.")}`)) && P1.w.users.get(P1.op)?.isAdmin === true, c);
  const p = await pool(P1.id);
  check("run 1: pool still runs through our operator", p.impersonationEmail === P1.op, p.impersonationEmail);
  const us = await usersOf(O1.ods[0]!.od.id);
  const pending = us.filter((u: any) => u.status === "pending");
  check("run 1: the 3rd user is pending, not failed", pending.length === 1 && us.filter((u: any) => u.status === "active").length === 2, us.map((u: any) => [u.email, u.status]));
  check("run 1: pending user's message says why (waiting for the client's admin)", /Waiting until the system can act through the client's admin nora@velnaxo\.test/.test(pending[0]?.errorMessage ?? ""), pending[0]?.errorMessage);
  check("run 1: pool event client_admin_waiting recorded", (await events(P1.id, "client_admin_waiting")).length >= 1);
  check("run 1: domain stays provisioning", (await domRow(O1.ods[0]!.od.id)).status === "provisioning", (await domRow(O1.ods[0]!.od.id)).status);
  info("run 1: order status", (await orderRow(O1.order.id)).status);
  info("run 1: pool isPlaceholder/idleSince (rule says cleared at hand-over)", { isPlaceholder: p.isPlaceholder, idleSince: p.idleSince });
  // counts while waiting (operator + 2 client users in Google on 3 seats)
  const s = await syncAdminLicense(P1.id);
  info("run 1: license sync while waiting (Google: 3 accounts on 3 seats)", s);
}
{
  const m = mark();
  const r = await sweepPendingVerifications();
  const c = since(m);
  check("sweep 2: still waiting (admin role not yet usable), operator kept", P1.w.users.has(P1.op) && (await pool(P1.id)).impersonationEmail === P1.op, c);
  check("sweep 2: no new account created", count(c, /^users\.insert /) === 0, c);
  info("sweep 2 result", r);
}
{
  const m = mark();
  const r = await sweepPendingVerifications();
  const c = since(m);
  check("sweep 3: resumed >= 1", r.resumed >= 1, r);
  const p = await pool(P1.id);
  check("sweep 3: impersonationEmail switched to the client admin", p.impersonationEmail === nora1, p.impersonationEmail);
  check("sweep 3: placeholderEmail keeps our operator's address", p.placeholderEmail === P1.op, p.placeholderEmail);
  check("sweep 3: placeholderDomain kept", p.placeholderDomain === P1.sub, p.placeholderDomain);
  check("sweep 3: isPlaceholder false, idleSince null", p.isPlaceholder === false && p.idleSince === null, { isPlaceholder: p.isPlaceholder, idleSince: p.idleSince });
  const iDemote = at(c, `users.makeAdmin(false) ${P1.op} by ${nora1}`);
  const iDelete = at(c, `users.delete ${P1.op} by ${nora1}`);
  const iLiam = at(c, `users.insert liam.park@velnaxo.test by ${nora1}`);
  check("sweep 3: operator demoted, then deleted, acting as the client admin", iDemote >= 0 && iDelete > iDemote, { iDemote, iDelete, c });
  check("sweep 3: 3rd user created after the operator is gone, through the client admin", iLiam > iDelete, { iLiam, iDelete });
  check("sweep 3: Google has exactly the 3 client users, all licensed", gUsers(P1.w).join() === ["ava.reyes@velnaxo.test", "liam.park@velnaxo.test", nora1].join() && [...P1.w.users.values()].every((u) => u.licensed), gUsers(P1.w));
  const us = await usersOf(O1.ods[0]!.od.id);
  check("sweep 3: all 3 order users active", us.every((u: any) => u.status === "active"), us.map((u: any) => [u.email, u.status, u.errorMessage]));
  check("sweep 3: domain active, order active", (await domRow(O1.ods[0]!.od.id)).status === "active" && (await orderRow(O1.order.id)).status === "active", [(await domRow(O1.ods[0]!.od.id)).status, (await orderRow(O1.order.id)).status]);
  const ev = await events(P1.id, "operator_handed_over");
  check("sweep 3: one operator_handed_over event", ev.length === 1 && ev[0]!.adminEmail === nora1, ev.map((e: any) => e.detail));
  const waits = await events(P1.id, "client_admin_waiting");
  info("client_admin_waiting events recorded", waits.length);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C6. counts during the client's tenure (C1 pool after the hand-over)");
{
  const s = await syncAdminLicense(P1.id);
  check("license sync: used = 3 client users, free 0", s.used === 3 && s.free === 0 && s.total === 3, s);
  const a = await auditPool(P1.id);
  check("audit through the client admin: ok, 3 client users, 1 client admin", a.accessStatus === "ok" && a.userCount === 3 && a.adminCount === 1, a);
  const rows = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: P1.id } });
  check("audit: no account flagged as ours (client admin is the client's)", rows.length === 3 && rows.every((r: any) => r.isOperator === false), rows.map((r: any) => [r.email, r.isOperator]));
  const [u] = await getAdminUsage([P1.id]);
  const g = (u as any).google;
  check("usage.google: used 3, clientUsers 3, ourAdminSeat 0", g.usedLicenses === 3 && g.clientUsers === 3 && g.ourAdminSeat === 0, g);
  check("usage.google: runsAsClientAdmin true, runsAs nora", g.runsAsClientAdmin === true && g.runsAs === nora1, g);
  const lw = await listWorkspaceUsers(P1.id);
  check("workspace users tab: total 3, used 3, free 0, nobody is ours", (lw as any).total === 3 && (lw as any).used === 3 && (lw as any).free === 0 && (lw as any).users.every((x: any) => !x.isOurAdmin), lw);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C10. single-user cancel on the client-held pool (C1)");
{
  const m = mark();
  const e = await rejects(cancelOrderUser(O1.ods[0]!.users[0].id, actor));
  check("cancelling the impersonation account (client admin nora) is refused", !!e && /Cancel the domain or the whole order instead/.test(e.message), e?.message);
  check("  nothing was called in Google, nora intact", since(m).length === 0 && P1.w.users.get(nora1)?.isAdmin === true, since(m));
  check("  nora's record unchanged (active)", (await userRow(O1.ods[0]!.users[0].id)).status === "active");
}

// ═════════════════════════════════════════════════════════════════════════════
section("C7s. cancel the C1 pool (full: 3 client users on 3 seats), Google model 'insert fails with no free seat'");
{
  P1.w.newTokenWait = 1;
  P1.w.newAdminWait = 0;
  // the client's accounts when the cancel starts (address -> super admin)
  const clients = new Map([...P1.w.users.values()].map((u) => [u.email, u.isAdmin]));
  const m = mark();
  const r: any = await cancelOrderDomain(O1.ods[0]!.od.id, actor);
  check("cancel response shape: deferred hand-back, nothing done inline", r.ok === true && r.deferred === true && !!r.migrationTaskId && r.usersCancelled === 0 && r.otherUsersDeleted === 0 && Array.isArray(r.errors) && r.errors.length === 0, r);
  check("cancel itself makes no Google call", since(m).length === 0, since(m));
  const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId }, include: { migrationRun: true } });
  check("task kind client_handback with steps restore_operator, remove_users, remove_client_domain (+ done guard entries for older versions)", taskKindOf(t.steps) === "client_handback" && (t.steps as any[]).filter((s) => !s.guard).map((s) => s.key).join() === "restore_operator,remove_users,remove_client_domain" && (t.steps as any[]).filter((s) => s.guard).map((s) => s.key + ":" + s.status).join() === "prepare:done,verify_swap:done,migrate_admin:done,remove_domain:done", t.steps);
  check("run label 'Cancel velnaxo.test', kind client_handback", t.migrationRun.label === "Cancel velnaxo.test" && t.migrationRun.kind === "client_handback", t.migrationRun);
  check("domain is cancelling", (await domRow(O1.ods[0]!.od.id)).status === "cancelling");
  const m2 = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 8);
  const c = since(m2);
  const p = await pool(P1.id);
  info("C7s outcomes", res.outcomes);
  info("C7s task", { status: res.task.status, attempts: res.task.attempts, error: res.task.errorMessage, steps: stepsOf(res.task) });
  info("C7s operator inserts tried", c.filter((x) => /^users\.insert s-patel/.test(x)));
  check("EXPECTED (rule): our operator is restored on a full workspace and the hand-back succeeds", res.task.status === "succeeded" && p.impersonationEmail === P1.op, { status: res.task.status, error: res.task.errorMessage, imp: p.impersonationEmail, placeholderEmail: p.placeholderEmail });
  // I3 from the call log: before our admin is back, only the one seat-freeing deletion
  const early = c
    .filter((x) => /^users\.(delete|makeAdmin\(false\)) \S+ by /.test(x) && !x.endsWith(` by ${P1.op}`) && clients.has(x.split(" ")[1]!))
    .map((x) => x.split(" ")[1]!);
  const freed = (await events(P1.id, "seat_freed")).map((e: any) => e.adminEmail);
  check(
    "full workspace: exactly one client user, a non-admin of the cancelled domain (the seat_freed one), is deleted before our admin is back",
    new Set(early).size === 1 && freed.length === 1 && early.every((e) => e === freed[0]) && clients.get(freed[0]) === false && String(freed[0]).endsWith("@velnaxo.test"),
    { early, freed },
  );
  info("C7s Google accounts now", gUsers(P1.w));
  info("C7s pool now", { imp: p.impersonationEmail, placeholderEmail: p.placeholderEmail, password: p.password === "old-operator-pass" ? "unchanged" : "changed" });
}
await retire(O1);

// ═════════════════════════════════════════════════════════════════════════════
section("C2s. production state ORD-2026-0001 (nora active+super admin, liam active, ava failed, s-patel in charge); Google: ava NOT created ('insert fails' model); retry");
async function prodState(tag: string, fullMode: FullMode) {
  const P = await mkRecycledPool(`qlark-${tag}`, 3, { fullMode });
  const dom = `velnaxo-${tag}.test`;
  const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam.park", "ava.reyes"] }]);
  const [nora, liam, ava] = O.ods[0]!.users;
  addUser(P.w, nora.email, { isAdmin: true, licensed: true });
  addUser(P.w, liam.email, { licensed: true });
  if (fullMode === "unlicensed") addUser(P.w, ava.email, { licensed: false });
  await prisma.orderUser.update({ where: { id: nora.id }, data: { status: "active", provisionedAt: new Date() } });
  await prisma.orderUser.update({ where: { id: liam.id }, data: { status: "active", provisionedAt: new Date() } });
  await prisma.orderUser.update({ where: { id: ava.id }, data: { status: "failed", errorMessage: INSUFFICIENT } });
  await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "failed", verificationStatus: "verified", verifiedAt: new Date() } });
  await prisma.order.update({ where: { id: O.order.id }, data: { status: "partially_active" } });
  await prisma.adminAccount.update({ where: { id: P.id }, data: { isPlaceholder: false, idleSince: null } });
  const m = mark();
  await executeOrderProvisioning(O.order.id);
  const c = since(m);
  const p = await pool(P.id);
  check("retry: nora not created again", !any(c, new RegExp(`^users\\.insert ${nora.email}`)), c);
  check("retry: handed over to nora (impersonationEmail)", p.impersonationEmail === nora.email, p.impersonationEmail);
  const iDemote = at(c, `users.makeAdmin(false) ${P.op} by ${nora.email}`);
  const iDelete = at(c, `users.delete ${P.op} by ${nora.email}`);
  check("retry: s-patel demoted then deleted by nora", iDemote >= 0 && iDelete > iDemote && !P.w.users.has(P.op), { iDemote, iDelete });
  check("retry: placeholderEmail keeps s-patel's address", p.placeholderEmail === P.op, p.placeholderEmail);
  const a = await userRow(ava.id);
  check("retry: ava active and licensed in Google", a.status === "active" && P.w.users.get(ava.email)?.licensed === true, { status: a.status, err: a.errorMessage, g: P.w.users.get(ava.email) });
  check("retry: liam untouched (no insert)", !any(c, new RegExp(`^users\\.insert ${liam.email}`)), c);
  check("retry: domain active, order active", (await domRow(O.ods[0]!.od.id)).status === "active" && (await orderRow(O.order.id)).status === "active", [(await domRow(O.ods[0]!.od.id)).status, (await orderRow(O.order.id)).status]);
  check("retry: Google = 3 client accounts, all licensed", P.w.users.size === 3 && [...P.w.users.values()].every((u) => u.licensed), gUsers(P.w));
  return { P, O };
}
const C2s = await prodState("s", "fail");
await retire(C2s.O);

// ═════════════════════════════════════════════════════════════════════════════
section("C2u. production state, Google model 'insert with no free seat creates the user unlicensed' (ava exists unlicensed); retry");
const C2u = await prodState("u", "unlicensed");

// ═════════════════════════════════════════════════════════════════════════════
section("C7u. cancel the C2u pool (full workspace, 'unlicensed' model): restore (waits once) -> users -> domain -> idle");
{
  const P = C2u.P;
  const O = C2u.O;
  const [nora, liam, ava] = O.ods[0]!.users;
  // the client added its own users: one on its domain, one on our sub-domain
  addUser(P.w, `extra@velnaxo-u.test`, { licensed: false });
  addUser(P.w, `boss@${P.sub}`, { licensed: false });
  P.w.newTokenWait = 1;
  // a browser-login password saved for the old operator account
  await prisma.adminAccount.update({ where: { id: P.id }, data: { consolePassword: "old-console-pass" } });
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  check("cancel queued (deferred)", r.deferred === true && !!r.migrationTaskId, r);
  const m = mark();
  const r1 = await executeTask(r.migrationTaskId);
  const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
  const c1 = since(m);
  check("1st run: waiting (new operator not usable yet), no attempt used", r1 === "waiting" && t1.attempts === 0, { r1, attempts: t1.attempts, steps: stepsOf(t1), msg: (t1.steps as any[])[0].message });
  check("1st run: operator created with the SAME address, by the client admin", at(c1, `users.insert ${P.op} by ${nora.email}`) >= 0, c1.filter((x) => /insert/.test(x)));
  check("1st run: operator made super admin by the client admin", at(c1, `users.makeAdmin(true) ${P.op} by ${nora.email}`) >= 0 && P.w.users.get(P.op)?.isAdmin === true);
  const p1 = await pool(P.id);
  check("1st run: generated password stored on the pool = the password Google got", !!p1.password && p1.password !== "old-operator-pass" && p1.password === P.w.users.get(P.op)?.password, { db: p1.password, google: P.w.users.get(P.op)?.password });
  check("1st run: impersonation still the client admin (not switched before usable)", p1.impersonationEmail === nora.email, p1.impersonationEmail);
  check("1st run: no client user deleted yet", P.w.users.has(nora.email) && P.w.users.has(liam.email) && P.w.users.has(ava.email) && !any(c1, /^users\.delete /), c1.filter((x) => /delete/.test(x)));
  const m2 = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 6);
  const c2 = since(m2);
  check("task succeeded", res.task.status === "succeeded", { outcomes: res.outcomes, err: res.task.errorMessage, steps: stepsOf(res.task) });
  const p = await pool(P.id);
  check("pool runs through our operator again (impersonation + console)", p.impersonationEmail === P.op && p.consoleEmail === P.op, { imp: p.impersonationEmail, console: p.consoleEmail });
  check("pool idle: isPlaceholder true, idleSince set, sub-domain kept", p.isPlaceholder === true && !!p.idleSince && p.placeholderDomain === P.sub && p.placeholderEmail === P.op, { isPlaceholder: p.isPlaceholder, idleSince: p.idleSince, placeholderDomain: p.placeholderDomain });
  const firstClientDelete = c2.findIndex((x) => /^users\.delete /.test(x));
  check("client users deleted by our operator only (never by the client admin)", firstClientDelete >= 0 && c2.filter((x) => /^users\.delete /.test(x)).every((x) => x.endsWith(`by ${P.op}`)), c2.filter((x) => /^users\.delete /.test(x)));
  check("client admin nora demoted before its delete", at(c2, `users.makeAdmin(false) ${nora.email} by ${P.op}`) >= 0 && at(c2, `users.makeAdmin(false) ${nora.email} by ${P.op}`) < at(c2, `users.delete ${nora.email} by ${P.op}`));
  check("Google: only our operator left (client users, extra user and the client's sub-domain user removed)", gUsers(P.w).join() === P.op, gUsers(P.w));
  check("Google: client domain removed, sub-domain still primary", !P.w.domains.has("velnaxo-u.test") && P.w.domains.get(P.sub)?.isPrimary === true, [...P.w.domains.keys()]);
  check("no domain verification during the cancel (no siteVerification, no domains.insert)", !any([...c1, ...c2], /siteVerification|domains\.insert/), [...c1, ...c2].filter((x) => /siteVerification|domains\.insert/.test(x)));
  const us = await usersOf(O.ods[0]!.od.id);
  check("all order users deleted (client admin included)", us.every((u: any) => u.status === "deleted"), us.map((u: any) => [u.email, u.status, u.errorMessage]));
  const d = await domRow(O.ods[0]!.od.id);
  check("order domain cancelled with removedAt", d.status === "cancelled" && !!d.removedAt, d);
  check("pool event operator_restored", (await events(P.id, "operator_restored")).length === 1);
  check("restored operator is super admin in Google", P.w.users.get(P.op)?.isAdmin === true);
  check(
    "the old operator's saved console password is not left in place after the restore (operator got a new password)",
    p.consolePassword === null || p.consolePassword === P.w.users.get(P.op)?.password,
    { consolePassword: p.consolePassword, password: p.password, google: P.w.users.get(P.op)?.password },
  );
  info("C7u order status after the single-domain cancel", (await orderRow(O.order.id)).status);
}
await retire(C2u.O);

// ═════════════════════════════════════════════════════════════════════════════
section("C3a. 2-domain order on one 6-seat pool, client admin usable at once: one hand-over");
const P3 = await mkRecycledPool("brightfin", 6);
const O3 = await mkOrder(P3, [
  { domain: "alpha-one.test", users: ["adm1", "u1"] },
  { domain: "beta-two.test", users: ["adm2", "u2a", "u2b"] },
]);
{
  const m = mark();
  await executeOrderProvisioning(O3.order.id);
  const c = since(m);
  const p = await pool(P3.id);
  check("one operator_handed_over event", (await events(P3.id, "operator_handed_over")).length === 1);
  check("operator deleted exactly once", count(c, new RegExp(`^users\\.delete ${P3.op}`)) === 1 && !P3.w.users.has(P3.op), c.filter((x) => /delete/.test(x)));
  check("pool runs through adm1", p.impersonationEmail === "adm1@alpha-one.test", p.impersonationEmail);
  const all = [...(await usersOf(O3.ods[0]!.od.id)), ...(await usersOf(O3.ods[1]!.od.id))];
  check("all 5 users active", all.every((u: any) => u.status === "active"), all.map((u: any) => [u.email, u.status, u.errorMessage]));
  check("2nd domain's admin adm2 made super admin", P3.w.users.get("adm2@beta-two.test")?.isAdmin === true);
  check("2nd domain's users created through the client admin", any(c, /^users\.insert adm2@beta-two\.test by adm1@alpha-one\.test$/), c.filter((x) => /insert/.test(x)));
  check("both domains active, order active", (await domRow(O3.ods[0]!.od.id)).status === "active" && (await domRow(O3.ods[1]!.od.id)).status === "active" && (await orderRow(O3.order.id)).status === "active");
}

// ═════════════════════════════════════════════════════════════════════════════
section("C8. cancel the whole C3a order (2 domains, 1 pool): two hand-back tasks at once -> one restore");
{
  const r: any = await cancelOrder(O3.order.id, actor);
  check("cancelOrder ok", r.ok === true && r.domainsCancelled === 2, r);
  info("C8 order status right after cancelOrder (tasks not run yet)", (await orderRow(O3.order.id)).status);
  const tasks = await prisma.migrationTask.findMany({ where: { adminAccountId: P3.id }, orderBy: { createdAt: "asc" } });
  check("two client_handback tasks queued", tasks.length === 2 && tasks.every((t: any) => taskKindOf(t.steps) === "client_handback"), tasks.map((t: any) => t.steps));
  const m = mark();
  const outcomes: string[][] = [[], []];
  for (let round = 0; round < 8; round++) {
    const rs = await Promise.all(tasks.map((t: any) => executeTask(t.id)));
    rs.forEach((x, i) => outcomes[i]!.push(x));
    if (rs.every((x) => x === "succeeded" || x === "failed")) break;
  }
  const c = since(m);
  const after = await prisma.migrationTask.findMany({ where: { adminAccountId: P3.id }, orderBy: { createdAt: "asc" } });
  check("both tasks succeeded", after.every((t: any) => t.status === "succeeded"), { outcomes, tasks: after.map((t: any) => ({ s: t.status, e: t.errorMessage, steps: stepsOf(t) })) });
  check("our operator created exactly once", count(c, new RegExp(`^users\\.insert s-patel`)) === 1, c.filter((x) => /^users\.insert/.test(x)));
  check("one operator_restored event", (await events(P3.id, "operator_restored")).length === 1);
  const p = await pool(P3.id);
  check("pool idle with our operator in charge", p.impersonationEmail === P3.op && p.isPlaceholder === true && !!p.idleSince, { imp: p.impersonationEmail, isPlaceholder: p.isPlaceholder, idleSince: p.idleSince });
  check("Google: only our operator", gUsers(P3.w).join() === P3.op, gUsers(P3.w));
  check("both order domains cancelled", (await domRow(O3.ods[0]!.od.id)).status === "cancelled" && (await domRow(O3.ods[1]!.od.id)).status === "cancelled");
  const os = (await orderRow(O3.order.id)).status;
  check("EXPECTED: the cancelled order stays 'cancelled' after its hand-back tasks finish", os === "cancelled", os);
}
await retire(O3);

// ═════════════════════════════════════════════════════════════════════════════
section("C3b. 2-domain order on one 5-seat pool, new admins usable only on their 2nd sign-in: still one hand-over");
{
  const P = await mkRecycledPool("coralbay", 5, { newTokenWait: 1 });
  const O = await mkOrder(P, [
    { domain: "gamma-one.test", users: ["adm1", "u1"] },
    { domain: "delta-two.test", users: ["adm2", "u2a", "u2b"] },
  ]);
  const m = mark();
  await executeOrderProvisioning(O.order.id);
  const c = since(m);
  const p = await pool(P.id);
  check("one hand-over, operator deleted once", (await events(P.id, "operator_handed_over")).length === 1 && count(c, new RegExp(`^users\\.delete ${P.op}`)) === 1, c.filter((x) => /delete|token/.test(x)));
  check("pool runs through a client admin", ["adm1@gamma-one.test", "adm2@delta-two.test"].includes(p.impersonationEmail), p.impersonationEmail);
  const all = [...(await usersOf(O.ods[0]!.od.id)), ...(await usersOf(O.ods[1]!.od.id))];
  check("all 5 users active", all.every((u: any) => u.status === "active"), all.map((u: any) => [u.email, u.status, u.errorMessage]));
  check("both designated admins are super admins", P.w.users.get("adm1@gamma-one.test")?.isAdmin === true && P.w.users.get("adm2@delta-two.test")?.isAdmin === true);
  check("Google: 5 accounts, all licensed, operator gone", P.w.users.size === 5 && [...P.w.users.values()].every((u) => u.licensed) && !P.w.users.has(P.op), gUsers(P.w));
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C4. no free seat and no client admin: clear failure, nothing deleted");
for (const v of ["1-seat pool", "2-seat pool with a stray account on the sub-domain"]) {
  const P = await mkRecycledPool(v.startsWith("1") ? "tinyone" : "tinytwo", v.startsWith("1") ? 1 : 2);
  if (!v.startsWith("1")) addUser(P.w, `stray@${P.sub}`, { licensed: true });
  const O = await mkOrder(P, [{ domain: v.startsWith("1") ? "tiny-a.test" : "tiny-b.test", users: ["gus", "hal"] }]);
  const before = gUsers(P.w);
  const m = mark();
  await executeOrderProvisioning(O.order.id);
  const c = since(m);
  const us = await usersOf(O.ods[0]!.od.id);
  check(`${v}: both users failed with a clear message`, us.every((u: any) => u.status === "failed" && /No free seat in Google for the client's admin gus@/.test(u.errorMessage ?? "")), us.map((u: any) => [u.status, u.errorMessage]));
  check(`${v}: nothing created or deleted in Google`, !any(c, /^users\.(insert|delete) |makeAdmin/) && gUsers(P.w).join() === before.join(), c);
  check(`${v}: operator still in charge`, (await pool(P.id)).impersonationEmail === P.op && P.w.users.get(P.op)?.isAdmin === true);
  check(`${v}: domain failed`, (await domRow(O.ods[0]!.od.id)).status === "failed", (await domRow(O.ods[0]!.od.id)).status);
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C5. legacy pool (operator on a client domain): unchanged behaviour");
{
  const P = await mkLegacyPool("legacy-one", 5);
  const O = await mkOrder(P, [{ domain: "lclient.test", users: ["lina", "lars", "lou"] }]);
  const m = mark();
  await executeOrderProvisioning(O.order.id);
  const c = since(m);
  const us = await usersOf(O.ods[0]!.od.id);
  check("all 3 users active, created by the operator", us.every((u: any) => u.status === "active") && count(c, new RegExp(`^users\\.insert .*@lclient\\.test by ${P.op}$`)) === 3, c.filter((x) => /insert/.test(x)));
  check("designated admin lina made super admin by the operator", at(c, `users.makeAdmin(true) lina@lclient.test by ${P.op}`) >= 0 && P.w.users.get("lina@lclient.test")?.isAdmin === true);
  check("no probe of the client admin, no hand-over", !any(c, /^token lina@/) && (await events(P.id, "operator_handed_over")).length === 0 && (await events(P.id, "client_admin_waiting")).length === 0, c.filter((x) => /token/.test(x)));
  check("operator kept (still admin, still run-as)", P.w.users.get(P.op)?.isAdmin === true && (await pool(P.id)).impersonationEmail === P.op);
  const s = await syncAdminLicense(P.id);
  check("license sync: used 4 (operator holds a seat), free 1", s.used === 4 && s.free === 1, s);
  await auditPool(P.id);
  const [u] = await getAdminUsage([P.id]);
  const g = (u as any).google;
  // [rule 9, 2026-12-03] a client pool's stored admin is the client's admin: 4 client users, no seat of ours
  check("usage.google: ourAdminSeat 0, clientUsers 4 (the client's admin counted), not client-held", g.ourAdminSeat === 0 && g.clientUsers === 4 && g.poolType === "client" && g.runsAsClientAdmin === false && g.runsAs === P.op, g);
  const m2 = mark();
  const r1: any = await cancelOrderUser(us.find((x: any) => x.email === "lou@lclient.test")!.id, actor);
  check("single-user cancel works inline (license-revoke refusal not reported, user deleted)", r1.ok === true && !P.w.users.has("lou@lclient.test"), { r1, c: since(m2) });
  const e = await rejects(cancelOrderUser((await prisma.orderUser.create({ data: { orderId: O.order.id, orderDomainId: O.ods[0]!.od.id, adminAccountId: P.id, emailPrefix: "ops", email: P.op, fullName: "Ops Admin", status: "active" } })).id, actor));
  // [rule 9] the stored admin is the client's admin the system works through: still never deleted on its own
  check("cancelling the stored admin's own record is refused (the system works through it)", !!e && /works in this workspace through/.test(e.message) && /can't be deleted on its own/.test(e.message), e?.message);
  await prisma.orderUser.deleteMany({ where: { email: P.op } });
  const m3 = mark();
  const r2: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const c3 = since(m3);
  check("domain cancel runs inline (not deferred), no migration task", !r2.deferred && (await prisma.migrationTask.count({ where: { adminAccountId: P.id } })) === 0, r2);
  check("users deleted by the operator, domain removed, operator kept", gUsers(P.w).join() === P.op && !P.w.domains.has("lclient.test") && c3.filter((x) => /^users\.delete /.test(x)).every((x) => x.endsWith(`by ${P.op}`)), { g: gUsers(P.w), c3 });
  check("domain cancelled", (await domRow(O.ods[0]!.od.id)).status === "cancelled");
}

// ═════════════════════════════════════════════════════════════════════════════
section("C5b. legacy 'Reset to available' pool (separate placeholder admin) is still legacy");
{
  // unchanged legacy code deletes the placeholder super admin without demoting it first:
  // run it with a Google that allows that (a stricter Google is reported as INFO below)
  const P = await mkLegacyPool("legacy-two", 4, { refuseDeleteAdmin: false });
  await legacyReset(P);
  const p0 = await pool(P.id);
  check("placeholder created (separate account), pool not treated as recycled", !!p0.placeholderEmail && p0.placeholderEmail !== P.op && P.w.users.has(p0.placeholderEmail!), p0);
  const O = await mkOrder(P, [{ domain: "l2client.test", users: ["kim", "kai"] }]);
  const m = mark();
  await executeOrderProvisioning(O.order.id);
  const c = since(m);
  const p = await pool(P.id);
  check("placeholder deleted on reclaim, bookkeeping cleared", !P.w.users.has(p0.placeholderEmail!) && p.placeholderEmail === null && p.placeholderDomain === null, { p: [p.placeholderEmail, p.placeholderDomain], g: gUsers(P.w) });
  check("users created through the operator, no hand-over", (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active") && p.impersonationEmail === P.op && !any(c, /^token kim@/));
  await retire(O);
  // same with a Google that refuses deleting a super admin (as the code's own comments assume)
  const Q = await mkLegacyPool("legacy-three", 4);
  await legacyReset(Q);
  const q0 = await pool(Q.id);
  const OQ = await mkOrder(Q, [{ domain: "l3client.test", users: ["kip"] }]);
  await executeOrderProvisioning(OQ.order.id);
  const q1 = await pool(Q.id);
  info("C5b strict Google: placeholder still in Google after reclaim / pool bookkeeping", { stillInGoogle: Q.w.users.has(q0.placeholderEmail!), placeholderEmail: q1.placeholderEmail });
  await retire(OQ);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C7h. cancel when Google still holds our operator's old address: a new address on the sub-domain");
{
  const P = await mkRecycledPool("ferngate", 4, { holdAttempts: 99 });
  const O = await mkOrder(P, [{ domain: "glade.test", users: ["ivy", "jon"] }]);
  await executeOrderProvisioning(O.order.id);
  check("setup: handed over to ivy, operator deleted", (await pool(P.id)).impersonationEmail === "ivy@glade.test" && !P.w.users.has(P.op));
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const m = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 6);
  const c = since(m);
  const p = await pool(P.id);
  check("task succeeded", res.task.status === "succeeded", { outcomes: res.outcomes, err: res.task.errorMessage, steps: stepsOf(res.task) });
  check("old address tried first and refused", at(c, `users.insert ${P.op} by ivy@glade.test`) >= 0 && !P.w.users.has(P.op), c.filter((x) => /insert/.test(x)));
  check("new address on the same sub-domain (s-patel-NNN@sub) is our operator now", /^s-patel-\d{3}@ferngate\.dukori\.test$/.test(p.impersonationEmail) && p.placeholderEmail === p.impersonationEmail && P.w.users.get(p.impersonationEmail)?.isAdmin === true, { imp: p.impersonationEmail, ph: p.placeholderEmail });
  check("password stored for the new address", !!p.password && p.password === P.w.users.get(p.impersonationEmail)?.password);
  check("pool idle, Google has only the new operator", p.isPlaceholder === true && !!p.idleSince && gUsers(P.w).join() === p.impersonationEmail, gUsers(P.w));
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C9. the client's admin no longer works: restore fails with the clear message; fixed -> Retry");
for (const v of ["dwd", "demoted", "deleted"] as const) {
  const P = await mkRecycledPool(`lost-${v}`, 4);
  const O = await mkOrder(P, [{ domain: `lost-${v}.test`, users: ["max", "mia"] }]);
  await executeOrderProvisioning(O.order.id);
  const clientAdmin = `max@lost-${v}.test`;
  check(`${v}: setup handed over to max`, (await pool(P.id)).impersonationEmail === clientAdmin);
  if (v === "dwd") P.w.dwd = false;
  if (v === "demoted") {
    addUser(P.w, `owner@lost-${v}.test`, { isAdmin: true, licensed: false });
    P.w.users.get(clientAdmin)!.isAdmin = false;
  }
  if (v === "deleted") {
    addUser(P.w, `owner@lost-${v}.test`, { isAdmin: true, licensed: false });
    P.w.users.delete(clientAdmin);
  }
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const m = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 8);
  const c = since(m);
  const want = { dwd: /API access \(DWD\)/, demoted: /no longer a super admin/, deleted: /Google no longer has this account/ }[v];
  check(`${v}: task failed after the attempt budget`, res.task.status === "failed" && res.task.attempts >= 6, { outcomes: res.outcomes, attempts: res.task.attempts });
  check(`${v}: message says what happened and what to fix, then Retry`, /can no longer act through the client's admin/.test(res.task.errorMessage ?? "") && want.test(res.task.errorMessage ?? "") && /Fix it by hand/.test(res.task.errorMessage ?? "") && /press Retry/.test(res.task.errorMessage ?? ""), res.task.errorMessage);
  check(`${v}: operator_restore_failed recorded once`, (await events(P.id, "operator_restore_failed")).length === 1, (await events(P.id, "operator_restore_failed")).length);
  check(`${v}: nothing deleted in Google, pool unchanged, domain still cancelling`, !any(c, /^users\.delete |domains\.delete/) && (await pool(P.id)).impersonationEmail === clientAdmin && (await domRow(O.ods[0]!.od.id)).status === "cancelling", c.filter((x) => /delete/.test(x)));
  if (v === "dwd") {
    P.w.dwd = true;
    await retryMigrationTask(r.migrationTaskId);
    const res2 = await runTaskUntilDone(r.migrationTaskId, 6);
    check("dwd: after the client grants access again, Retry finishes the hand-back", res2.task.status === "succeeded" && (await pool(P.id)).impersonationEmail === P.op && gUsers(P.w).join() === P.op, { outcomes: res2.outcomes, err: res2.task.errorMessage, g: gUsers(P.w) });
  }
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C11. primary-swap migration tasks still run their own 4 steps");
{
  const P = await mkLegacyPool("lfirst", 3);
  const O = await mkOrder(P, [{ domain: "lfirst.test", users: ["owner"], addToGoogle: false }]);
  await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "cancelling", verificationStatus: "verified" } });
  await prisma.orderUser.updateMany({ where: { orderDomainId: O.ods[0]!.od.id }, data: { status: "deleted", deletedAt: new Date() } });
  const t0 = await enqueueSoloMigration({ adminAccountId: P.id, orderDomainId: O.ods[0]!.od.id, clientDomain: "lfirst.test" });
  check("a task without a kind gets the 4 primary-swap steps", (t0.steps as any[]).map((s) => s.key).join() === "prepare,verify_swap,migrate_admin,remove_domain" && taskKindOf(t0.steps) === "primary_swap", t0.steps);
  // no System Domain / Cloudflare here: give the task its sub-domain as an earlier run would have
  await prisma.migrationTask.update({ where: { id: t0.id }, data: { targetSubdomain: `avail-${P.id.slice(0, 8)}.sys.test` } });
  // 1) all pending: the runner starts with 'prepare' (fails here: Cloudflare not configured)
  const m = mark();
  const r0 = await executeTask(t0.id);
  const t0b = await prisma.migrationTask.findUniqueOrThrow({ where: { id: t0.id } });
  check("all-pending primary swap runs 'prepare' first (sub-domain insert), not a hand-back step", any(since(m), /^domains\.insert avail-/) && /prepare: No DNS account is set up/.test(t0b.errorMessage ?? "") && r0 === "waiting" && t0b.attempts === 1, { r0, err: t0b.errorMessage, c: since(m) });
  // 2) an existing task stored before kinds existed, swap already done: migrate_admin + remove_domain
  const sub = (t0b.targetSubdomain as string) ?? "";
  P.w.domains.set(sub, { domainName: sub, isPrimary: true, verified: true });
  P.w.domains.get("lfirst.test")!.isPrimary = false;
  const oldSteps = [
    { key: "prepare", label: "Add sub-domain + DNS TXT", status: "done" },
    { key: "verify_swap", label: "Verify + change primary (browser)", status: "done" },
    { key: "migrate_admin", label: "Move operator admin onto sub-domain", status: "pending" },
    { key: "remove_domain", label: "Remove client domain + finalize cancel", status: "pending" },
  ];
  await prisma.migrationTask.update({ where: { id: t0.id }, data: { steps: oldSteps, status: "pending", attempts: 0, errorMessage: null } });
  const m2 = mark();
  const res = await runTaskUntilDone(t0.id, 4);
  const c2 = since(m2);
  const p = await pool(P.id);
  check("old-format task: migrate_admin then remove_domain, task succeeded", res.task.status === "succeeded" && stepsOf(res.task).join() === "prepare:done,verify_swap:done,migrate_admin:done,remove_domain:done", { outcomes: res.outcomes, err: res.task.errorMessage, steps: stepsOf(res.task) });
  check("operator moved (renamed) onto the sub-domain, not deleted", p.impersonationEmail === `ops@${sub}` && P.w.users.has(`ops@${sub}`) && any(c2, new RegExp(`^users\\.update ${P.op} by ${P.op}$`)), { imp: p.impersonationEmail, g: gUsers(P.w) });
  check("client domain removed, pool idle and recycled now", !P.w.domains.has("lfirst.test") && p.isPlaceholder === true && !!p.idleSince && p.placeholderDomain === sub, { domains: [...P.w.domains.keys()], p: [p.isPlaceholder, p.idleSince, p.placeholderDomain] });
  // 3) a task with empty steps is a primary swap too
  const t2 = await enqueueSoloMigration({ adminAccountId: P.id, clientDomain: "nothing.test" });
  await prisma.migrationTask.update({ where: { id: t2.id }, data: { steps: [] } });
  const r2 = await executeTask(t2.id);
  const t2b = await prisma.migrationTask.findUniqueOrThrow({ where: { id: t2.id } });
  check("a task with empty steps runs as a primary swap ('prepare' first)", taskKindOf([]) === "primary_swap" && /^prepare:/.test(t2b.errorMessage ?? ""), { r2, err: t2b.errorMessage });
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("X1. every user fits in the free seats and the client admin is not usable on the first run");
{
  const P = await mkRecycledPool("roomy", 5, { newTokenWait: 1 });
  const O = await mkOrder(P, [{ domain: "roomy-client.test", users: ["rae", "rob", "ria"] }]);
  await executeOrderProvisioning(O.order.id);
  const us = await usersOf(O.ods[0]!.od.id);
  check("all 3 users created and active", us.every((u: any) => u.status === "active"), us.map((u: any) => [u.email, u.status]));
  const s1 = await sweepPendingVerifications();
  const s2 = await sweepPendingVerifications();
  const p = await pool(P.id);
  info("X1 sweeps", [s1, s2]);
  check("EXPECTED (rule step 3): once the client admin works, the pool is handed over and our operator removed", p.impersonationEmail === "rae@roomy-client.test" && !P.w.users.has(P.op), { imp: p.impersonationEmail, google: gUsers(P.w), waiting: (await events(P.id, "client_admin_waiting")).length });
  const s = await syncAdminLicense(P.id);
  info("X1 license sync (Google: 4 licensed accounts of 5 seats)", s);
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("X3. hand-over could not delete our operator (one transient failure): what happens to the last user");
{
  const P = await mkRecycledPool("flaky", 3);
  P.w.failNext.set(`users.delete:${P.op}`, 1);
  const O = await mkOrder(P, [{ domain: "flaky-client.test", users: ["fay", "fio", "fox"] }]);
  await executeOrderProvisioning(O.order.id);
  const us = await usersOf(O.ods[0]!.od.id);
  info("X3 after the run", us.map((u: any) => [u.email, u.status, u.errorMessage]));
  info("X3 Google", gUsers(P.w));
  const ev = await events(P.id, "operator_handed_over");
  check("hand-over event says the operator could not be removed yet", ev.length === 1 && /could not be removed yet/.test(ev[0]!.detail ?? ""), ev.map((e: any) => e.detail));
  const s = await sweepPendingVerifications();
  const us2 = await usersOf(O.ods[0]!.od.id);
  info("X3 after one sweep", { s, users: us2.map((u: any) => [u.email, u.status]), google: gUsers(P.w) });
  check("EXPECTED: without staff action the leftover operator is removed and the last user gets its seat", us2.every((u: any) => u.status === "active") && !P.w.users.has(P.op), { users: us2.map((u: any) => [u.email, u.status]), google: gUsers(P.w) });
  await executeOrderProvisioning(O.order.id);
  const us3 = await usersOf(O.ods[0]!.od.id);
  check("order Retry: leftover operator removed, last user created", us3.every((u: any) => u.status === "active") && !P.w.users.has(P.op) && (await events(P.id, "operator_removed")).length === 1, { users: us3.map((u: any) => [u.email, u.status, u.errorMessage]), google: gUsers(P.w) });
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("X4. two placement runs of the same domain at once (sweep + Verify Now)");
{
  const P = await mkRecycledPool("twinrun", 3);
  const O = await mkOrder(P, [{ domain: "twin-client.test", users: ["tia", "tom", "tea"] }]);
  await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
  const m = mark();
  const rs = await Promise.all([provisionUsersForDomain(O.ods[0]!.od.id), provisionUsersForDomain(O.ods[0]!.od.id)]);
  const c = since(m);
  info("X4 results", rs);
  check("no account inserted twice, one hand-over", count(c, /^users\.insert tia@/) === 1 && count(c, /^users\.insert tom@/) <= 1 && (await events(P.id, "operator_handed_over")).length === 1, c.filter((x) => /insert|delete/.test(x)));
  const us = await usersOf(O.ods[0]!.od.id);
  check("all 3 active after both runs", us.every((u: any) => u.status === "active"), us.map((u: any) => [u.email, u.status, u.errorMessage]));
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("X5. cancel a domain while the placement is still waiting (operator in charge): inline cancel");
{
  const P = await mkRecycledPool("waitcancel", 3, { newTokenWait: 5 });
  const O = await mkOrder(P, [{ domain: "wc-client.test", users: ["wes", "wil", "wyn"] }]);
  await executeOrderProvisioning(O.order.id);
  check("setup: waiting, operator in charge", (await pool(P.id)).impersonationEmail === P.op && P.w.users.has(P.op));
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const p = await pool(P.id);
  check("inline cancel (not deferred), client users and domain removed, pool idle with our operator", !r.deferred && gUsers(P.w).join() === P.op && !P.w.domains.has("wc-client.test") && p.isPlaceholder === true && !!p.idleSince && p.impersonationEmail === P.op, { r, g: gUsers(P.w), p: [p.isPlaceholder, p.idleSince] });
  check("no pending user left behind (all deleted)", (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "deleted"), (await usersOf(O.ods[0]!.od.id)).map((u: any) => [u.email, u.status]));
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("C2r. resume: designated admin already in Google but its record still pending, and not usable yet");
{
  const P = await mkRecycledPool("resumer", 3, { newTokenWait: 0 });
  const O = await mkOrder(P, [{ domain: "resume-client.test", users: ["rhea", "ray", "roy"] }]);
  addUser(P.w, "rhea@resume-client.test", { isAdmin: false, licensed: true, tokenWait: 2 });
  const m = mark();
  await executeOrderProvisioning(O.order.id);
  const c = since(m);
  check("run 1: rhea not inserted again; only 1 more account (the free seat)", !any(c, /^users\.insert rhea@/) && count(c, /^users\.insert /) === 1, c.filter((x) => /insert/.test(x)));
  check("run 1: rhea made super admin before the probe", P.w.users.get("rhea@resume-client.test")?.isAdmin === true);
  check("run 1: operator kept while rhea is not usable", P.w.users.has(P.op) && (await pool(P.id)).impersonationEmail === P.op);
  const us1 = await usersOf(O.ods[0]!.od.id);
  info("run 1 records", us1.map((u: any) => [u.email, u.status, (u.errorMessage ?? "").slice(0, 70)]));
  await sweepPendingVerifications();
  await sweepPendingVerifications();
  const p = await pool(P.id);
  const us = await usersOf(O.ods[0]!.od.id);
  check("after sweeps: handed over to rhea, operator gone, all 3 active", p.impersonationEmail === "rhea@resume-client.test" && !P.w.users.has(P.op) && us.every((u: any) => u.status === "active"), { imp: p.impersonationEmail, users: us.map((u: any) => [u.email, u.status, u.errorMessage]) });
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("X8. granting super admin to the designated admin fails once: granted again before the probe, same run");
{
  const P = await mkRecycledPool("grantflaky", 3);
  P.w.failNext.set("users.makeAdmin(true):gia@grant-client.test", 1);
  const O = await mkOrder(P, [{ domain: "grant-client.test", users: ["gia", "gil", "gus"] }]);
  await executeOrderProvisioning(O.order.id);
  const p = await pool(P.id);
  const us = await usersOf(O.ods[0]!.od.id);
  check("handed over to gia in the same run, gia super admin, all active", p.impersonationEmail === "gia@grant-client.test" && P.w.users.get("gia@grant-client.test")?.isAdmin === true && us.every((u: any) => u.status === "active"), { imp: p.impersonationEmail, users: us.map((u: any) => [u.email, u.status]) });
  await retire(O);
}

// ═════════════════════════════════════════════════════════════════════════════
section("X6. contrast for C8: whole-order cancels that run inline keep the order 'cancelled'");
{
  const L = await mkLegacyPool("legacy-four", 4);
  const OL = await mkOrder(L, [{ domain: "l4client.test", users: ["zed", "zoe"] }]);
  await executeOrderProvisioning(OL.order.id);
  await cancelOrder(OL.order.id, actor);
  check("legacy pool, cancelOrder (inline): order ends 'cancelled'", (await orderRow(OL.order.id)).status === "cancelled", (await orderRow(OL.order.id)).status);
  const R = await mkRecycledPool("opcharge", 4, { newTokenWait: 9 });
  const OR = await mkOrder(R, [{ domain: "oc-client.test", users: ["oli", "ona", "oz"] }]);
  await executeOrderProvisioning(OR.order.id);
  check("setup: recycled pool still run by our operator (client admin never usable)", (await pool(R.id)).impersonationEmail === R.op);
  await cancelOrder(OR.order.id, actor);
  check("recycled pool run by our operator, cancelOrder (inline): order ends 'cancelled'", (await orderRow(OR.order.id)).status === "cancelled", (await orderRow(OR.order.id)).status);
  await retire(OL);
  await retire(OR);
}

// ═════════════════════════════════════════════════════════════════════════════
// Cases added with the fixes (N*): one or more per finding of the QA report and the review.
// ═════════════════════════════════════════════════════════════════════════════
const { withPoolLock } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
const { withRedisLock } = await import(`${SRC}/lib/redisLock.ts`);
const { saveLiveToRecords } = await import(`${SRC}/modules/poolAudit/reconcile.service.ts`);
const { listPoolCandidates } = await import(`${SRC}/modules/admins/poolEligibility.ts`);
const { verifyOrderDomain } = await import(`${SRC}/modules/orders/domainVerify.service.ts`);
const { enqueueOrderProvisioning } = await import(`${SRC}/modules/orders/orderProvisioningEngine.ts`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const licensedOf = (w: FWs) => [...w.users.values()].filter((u) => u.licensed).length;

// ─────────────────────────────────────────────────────────────────────────────
section("N1. review #1 / QA X1: every user fits, the admin works only later; seat counts while waiting");
{
  const P = await mkRecycledPool("fitsall", 4, { newTokenWait: 3 });
  const O = await mkOrder(P, [{ domain: "fits-client.test", users: ["amy", "ben"] }]);
  await executeOrderProvisioning(O.order.id);
  check("setup: both created, nothing pending, our operator still in charge", (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active") && (await pool(P.id)).impersonationEmail === P.op);
  const s0 = await syncAdminLicense(P.id);
  check("while waiting: the sync's free seats match Google (our operator holds a real seat)", s0.used === licensedOf(P.w) && s0.free === P.w.seats - licensedOf(P.w), { s0, licensed: licensedOf(P.w) });
  await auditPool(P.id);
  const [u0] = await getAdminUsage([P.id]);
  check("while waiting: usage shows our admin's seat (1)", (u0 as any).google.ourAdminSeat === 1, (u0 as any).google);
  const sweeps: any[] = [];
  for (let i = 0; i < 4 && (await pool(P.id)).impersonationEmail === P.op; i++) sweeps.push(await sweepPendingVerifications());
  check("sweeps keep trying until the admin works, then hand the pool over and delete our operator", sweeps.length >= 2 && (await pool(P.id)).impersonationEmail === "amy@fits-client.test" && !P.w.users.has(P.op) && sweeps[sweeps.length - 1].handedOver === 1 && sweeps.slice(0, -1).every((s) => s.handedOver === 0), sweeps);
  const s1 = await syncAdminLicense(P.id);
  check("after: used = the client's 2 users, 2 free, our seat 0", s1.used === 2 && s1.free === 2, s1);
  const s2 = await sweepPendingVerifications();
  check("a later sweep has nothing to do", s2.handedOver === 0 && s2.resumed === 0 && s2.operatorsRemoved === 0, s2);
  await retire(O);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N2. review #4: no hand-over while a primary swap still runs on the pool");
{
  const P = await mkRecycledPool("swapping", 3); // the swap already moved our operator onto the sub-domain
  const O = await mkOrder(P, [
    { domain: "oldprimary.test", users: ["pat"] },
    { domain: "second-dom.test", users: ["sam", "sue"] },
  ]);
  const [Pd, Sd] = O.ods;
  await prisma.orderDomain.update({ where: { id: Pd!.od.id }, data: { status: "cancelling", verificationStatus: "verified" } });
  await prisma.orderUser.update({ where: { id: Pd!.users[0].id }, data: { status: "deleted", deletedAt: new Date() } });
  addUser(P.w, "sam@second-dom.test", { isAdmin: true, licensed: true });
  await prisma.orderUser.update({ where: { id: Sd!.users[0].id }, data: { status: "active" } });
  await prisma.orderDomain.update({ where: { id: Sd!.od.id }, data: { status: "provisioning", verificationStatus: "verified" } });
  await prisma.adminAccount.update({ where: { id: P.id }, data: { isPlaceholder: false, idleSince: null } });
  const t0 = await enqueueSoloMigration({ adminAccountId: P.id, orderDomainId: Pd!.od.id, clientDomain: "oldprimary.test" });
  await prisma.migrationTask.update({
    where: { id: t0.id },
    data: { targetSubdomain: P.sub, steps: (t0.steps as any[]).map((s) => (s.key === "remove_domain" ? s : { ...s, status: "done" })) },
  });
  const r = await provisionUsersForDomain(Sd!.od.id);
  const sue = await userRow(Sd!.users[1].id);
  check("placement on the client's other domain holds its users while the swap runs", r.ok === 0 && r.held === 1 && sue.status === "pending" && /recycle of this pool/.test(sue.errorMessage ?? ""), { r, sue: [sue.status, sue.errorMessage] });
  check("no hand-over during the swap", (await pool(P.id)).impersonationEmail === P.op && P.w.users.has(P.op));
  const t = await runTaskUntilDone(t0.id, 3);
  check("the primary swap finishes", t.task.status === "succeeded" && !P.w.domains.has("oldprimary.test"), { outcomes: t.outcomes, err: t.task.errorMessage });
  await sweepPendingVerifications();
  const p = await pool(P.id);
  check("then the sweep places the other domain and hands over to its admin", p.impersonationEmail === "sam@second-dom.test" && !P.w.users.has(P.op) && (await userRow(Sd!.users[1].id)).status === "active", { imp: p.impersonationEmail, sue: (await userRow(Sd!.users[1].id)).status });
  await retire(O);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N3. review #2: a whole-order cancel never skips a busy pool silently");
{
  // (a) another job holds the pool for a moment: the cancel waits, then goes on
  const P = await mkRecycledPool("busywait", 3, { newTokenWait: 50 });
  const O = await mkOrder(P, [{ domain: "busy-a.test", users: ["amy", "ben", "cid"] }]);
  await executeOrderProvisioning(O.order.id);
  let release!: () => void;
  const holder = withPoolLock(P.id, () => new Promise<void>((r) => (release = r)));
  await sleep(100);
  setTimeout(() => release(), 800);
  const t0 = Date.now();
  const res: any = await cancelOrder(O.order.id, actor);
  await holder;
  check("(a) the cancel waits for the pool, then cancels inline", res.ok === true && res.domainsCancelled === 1 && Date.now() - t0 >= 600 && (await orderRow(O.order.id)).status === "cancelled" && (await domRow(O.ods[0]!.od.id)).status === "cancelled", { res, ms: Date.now() - t0 });
  const m = mark();
  await sweepPendingVerifications();
  check("(a) no sweep hands the cancelled client's pool over", (await pool(P.id)).impersonationEmail === P.op && (await pool(P.id)).isPlaceholder === true && !any(since(m), /^users\.(insert|delete) /), since(m).filter((x) => /insert|delete/.test(x)));
  await retire(O);

  // (b) the pool stays busy past the wait: the cancel fails, naming the domain, and the order is not marked cancelled
  const Q = await mkRecycledPool("busylong", 3, { newTokenWait: 50 });
  const OQ = await mkOrder(Q, [{ domain: "busy-b.test", users: ["dan", "eve"] }]);
  await executeOrderProvisioning(OQ.order.id);
  let releaseQ!: () => void;
  const holderQ = withPoolLock(Q.id, () => new Promise<void>((r) => (releaseQ = r)));
  await sleep(100);
  const err = await rejects(cancelOrder(OQ.order.id, actor));
  releaseQ();
  await holderQ;
  const st = (await orderRow(OQ.order.id)).status;
  check("(b) cancelOrder fails naming the busy domain; the order is not marked cancelled", !!err && /could not be cancelled, so the order is not marked cancelled/.test(err.message) && /busy-b\.test: /.test(err.message) && st !== "cancelled" && (await domRow(OQ.ods[0]!.od.id)).status !== "cancelled", { err: err?.message, st });
  const again: any = await cancelOrder(OQ.order.id, actor);
  check("(b) cancelling again once the pool is free works", again.ok === true && (await orderRow(OQ.order.id)).status === "cancelled" && (await domRow(OQ.ods[0]!.od.id)).status === "cancelled", again);
  await retire(OQ);

  // (c) an order already marked cancelled whose domain was left provisioning (what the old silent skip left)
  const R = await mkRecycledPool("oldskip", 3, { newTokenWait: 1 });
  const OR = await mkOrder(R, [{ domain: "oldskip.test", users: ["fay", "gil", "hal"] }]);
  await executeOrderProvisioning(OR.order.id); // fay + gil created; hal waits for fay
  await prisma.order.update({ where: { id: OR.order.id }, data: { status: "cancelled" } });
  const m2 = mark();
  const sw = await sweepPendingVerifications();
  const direct = await provisionUsersForDomain(OR.ods[0]!.od.id);
  check("(c) neither the sweep nor a direct call places its users or hands the pool to the cancelled client", (await pool(R.id)).impersonationEmail === R.op && R.w.users.has(R.op) && (await userRow(OR.ods[0]!.users[2].id)).status === "pending" && !any(since(m2), /^users\.(insert|delete) /) && direct.ok === 0 && /cancelled/.test(direct.note ?? ""), { sw, direct, c: since(m2).filter((x) => /insert|delete/.test(x)) });
  await retire(OR);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N4. review #3/#9/#10: sign-in details at the hand-over; the hand-back never takes over an account it did not create");
{
  const P = await mkRecycledPool("slyclient", 3);
  await prisma.adminAccount.update({ where: { id: P.id }, data: { consoleEmail: P.op, consolePassword: "old-console" } });
  const O = await mkOrder(P, [{ domain: "sly.test", users: ["amy", "ben", "cid"] }]);
  await executeOrderProvisioning(O.order.id);
  const p0 = await pool(P.id);
  check("#9: after the hand-over no sign-in detail names the deleted operator", p0.impersonationEmail === "amy@sly.test" && p0.consoleEmail === null && p0.password === null && p0.consolePassword === null && p0.placeholderEmail === P.op, p0);
  // the client (a super admin) makes its own account at our operator's address, with its own password
  addUser(P.w, P.op, { isAdmin: true, licensed: false, password: "client-knows-this" });
  const sneaky = P.w.users.get(P.op)!.id;
  P.w.failNext.set(`users.update:${P.op}`, 1); // #10: the first new-password call fails
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const m = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 6);
  const c = since(m);
  const p = await pool(P.id);
  const op = P.w.users.get(P.op);
  const ours = P.w.users.get(p.impersonationEmail);
  const esc = (x: string) => x.replace(/\./g, "\\.");
  check("#3: the client's account at our address is left alone until our admin is back (never by amy); our admin comes back at a new address; the empty pool's sub-domain purge removes it afterwards, acting as our admin", !any(c, new RegExp(`^users\\.(delete|makeAdmin\\(false\\)) ${esc(P.op)} by amy@sly\\.test$`)) && /^s-patel-\d{3}@slyclient\.dukori\.test$/.test(p.impersonationEmail) && (await events(P.id, "operator_replaced")).length === 0 && at(c, `users.delete ${P.op} by ${p.impersonationEmail}`) >= 0 && !op, c.filter((x) => x.includes("s-patel")));
  check("#3/#10: the hand-back finishes and only the system knows our operator's password", res.task.status === "succeeded" && ours?.password === p.password && p.password !== "client-knows-this" && p.consolePassword === null, { outcomes: res.outcomes, err: res.task.errorMessage, stored: p.password, google: ours?.password });
  check("#10: our admin's new password is set acting as the client's admin amy (a super admin), and saved", any(c, /^users\.update s-patel-\d{3}@slyclient\.dukori\.test by amy@sly\.test$/), c.filter((x) => x.startsWith("users.update")));
  check("#3: Google created the fresh account only after a seat was freed, by deleting a non-admin user of the cancelled domain", (await events(P.id, "seat_freed")).length === 1 && !/amy@/.test((await events(P.id, "seat_freed"))[0]!.adminEmail ?? "amy@"), (await events(P.id, "seat_freed")).map((e: any) => e.adminEmail));
  await retire(O);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N5. review #5: a client user on our sub-domain is the client's");
{
  const P = await mkRecycledPool("subuser", 4);
  const O = await mkOrder(P, [{ domain: "own-client.test", users: ["amy", "ben", "cid"] }]);
  await executeOrderProvisioning(O.order.id);
  addUser(P.w, `joe@${P.sub}`, { licensed: true });
  const s = await syncAdminLicense(P.id);
  check("license sync counts it: used = every licensed account, free 0, client users 4", s.used === licensedOf(P.w) && s.free === 0 && (await pool(P.id)).workspaceUserCount === 4, { s, licensed: licensedOf(P.w), wuc: (await pool(P.id)).workspaceUserCount });
  const a = await auditPool(P.id);
  const joe = await prisma.poolWorkspaceUser.findFirstOrThrow({ where: { adminAccountId: P.id, email: `joe@${P.sub}` } });
  check("audit: a client user, not ours", a.userCount === 4 && !joe.isOperator, { a, joe: joe.isOperator });
  const plan: any = await saveLiveToRecords(P.id, { dryRun: true, refresh: false });
  check("Save live data reports it but never records our sub-domain as a client domain", !plan.newDomains.includes(P.sub) && !plan.added.some((x: any) => x.email === `joe@${P.sub}`) && plan.skipped.some((x: any) => x.email === `joe@${P.sub}` && /system sub-domain/.test(x.reason)), plan);
  await retire(O);
  // an idle pool with a stray account on its sub-domain is not handed to the next client
  const Q = await mkRecycledPool("straysub", 3);
  addUser(Q.w, `left@${Q.sub}`, { licensed: true });
  await auditPool(Q.id);
  const me = (await listPoolCandidates({ clientId: null })).find((c: any) => c.id === Q.id);
  check("an idle pool with a stray sub-domain account is not empty, so not eligible", !!me && me.eligible === false && /not empty/.test(me.reason ?? ""), me);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N6. review #6: the client made its own domain the workspace primary, then is cancelled");
{
  const P = await mkRecycledPool("primeclient", 4);
  const O = await mkOrder(P, [{ domain: "prime-now.test", users: ["amy", "ben", "cid"] }]);
  await executeOrderProvisioning(O.order.id);
  P.w.domains.get("prime-now.test")!.isPrimary = true;
  P.w.domains.get(P.sub)!.isPrimary = false;
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const m = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 8);
  const c = since(m);
  const e = res.task.errorMessage ?? "";
  check("the task fails with what to do, instead of waiting for ever", res.task.status === "failed" && /prime-now\.test is the workspace's primary domain/.test(e) && e.includes(`make ${P.sub} the primary domain again`) && /Nothing was deleted yet/.test(e), { outcomes: res.outcomes, e });
  check("no client user deleted", ["amy", "ben", "cid"].every((x) => P.w.users.has(`${x}@prime-now.test`)) && !any(c, /^users\.delete (amy|ben|cid)@/), c.filter((x) => /delete/.test(x)));
  // staff makes the sub-domain primary again and presses Retry
  P.w.domains.get("prime-now.test")!.isPrimary = false;
  P.w.domains.get(P.sub)!.isPrimary = true;
  await retryMigrationTask(r.migrationTaskId);
  const res2 = await runTaskUntilDone(r.migrationTaskId, 4);
  const p = await pool(P.id);
  check("after the fix, Retry finishes the cancel", res2.task.status === "succeeded" && p.impersonationEmail === P.op && p.isPlaceholder === true && gUsers(P.w).join() === P.op, { err: res2.task.errorMessage, g: gUsers(P.w) });
  await retire(O);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N7. review #8: a domain with two designated admins");
{
  const P = await mkRecycledPool("twoadmins", 4);
  const O = await mkOrder(P, [{ domain: "two-admins.test", users: ["zed", "amy"] }]);
  const [zed, amy] = O.ods[0]!.users;
  await prisma.orderUser.update({ where: { id: zed.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
  await prisma.orderUser.update({ where: { id: amy.id }, data: { isWorkspaceAdmin: true } });
  await executeOrderProvisioning(O.order.id);
  const us = await usersOf(O.ods[0]!.od.id);
  check("both created and super admins; handed over to the first one created", us.every((u: any) => u.status === "active") && P.w.users.get("amy@two-admins.test")?.isAdmin === true && P.w.users.get("zed@two-admins.test")?.isAdmin === true && (await pool(P.id)).impersonationEmail === "amy@two-admins.test", { us: us.map((u: any) => [u.email, u.status, u.errorMessage]), imp: (await pool(P.id)).impersonationEmail });
  await retire(O);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N8. review #7: an error inside a step is a retried attempt; the pool lock lives as long as its holder");
{
  const P = await mkRecycledPool("throwstep", 4);
  const O = await mkOrder(P, [{ domain: "throw-step.test", users: ["amy", "ben"] }]);
  await executeOrderProvisioning(O.order.id);
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  P.w.failNext.set("domains.get:throw-step.test", 1); // the primary check in remove_users throws once
  const first = await executeTask(r.migrationTaskId);
  const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
  check("a thrown error is one failed attempt (task waiting, attempts 1), not a dead task", first === "waiting" && t1.status === "waiting" && t1.attempts === 1 && /^remove_users: /.test(t1.errorMessage ?? ""), { first, status: t1.status, attempts: t1.attempts, err: t1.errorMessage });
  const res = await runTaskUntilDone(r.migrationTaskId, 4);
  check("the next run finishes the hand-back", res.task.status === "succeeded", res.task.errorMessage);
  await retire(O);

  const key = `qa-lock-${Date.now()}`;
  const held = withRedisLock(key, async () => {
    await sleep(2600);
    return "done";
  }, { leaseMs: 1000 });
  await sleep(1800);
  const inner = await withRedisLock(key, async () => "stolen", { leaseMs: 1000 });
  const outer = await held;
  const after = await withRedisLock(key, async () => "free");
  check("a holder working past its lease keeps the lock (renewed), and frees it when done", inner.acquired === false && (outer as any).value === "done" && (after as any).value === "free", { inner, outer, after });
  const thrown = await rejects(withRedisLock(key, async () => { throw new Error("boom"); }));
  const after2 = await withRedisLock(key, async () => 1);
  check("an error is passed on and the lock released", thrown?.message === "boom" && after2.acquired === true);
  let rel!: () => void;
  const h2 = withRedisLock(key, () => new Promise<void>((r2) => (rel = r2)));
  await sleep(50);
  const waitAt = Date.now();
  setTimeout(() => rel(), 500);
  const waited = await withRedisLock(key, async () => "got it", { waitMs: 3000 });
  await h2;
  check("waitMs waits for the holder", waited.acquired === true && Date.now() - waitAt >= 400, { waited, ms: Date.now() - waitAt });
}

// ─────────────────────────────────────────────────────────────────────────────
section("N9. QA #1, full workspace ('insert fails'): only a user of a cancelled domain is deleted to free a seat");
{
  const P = await mkRecycledPool("fullpool", 3);
  const O = await mkOrder(P, [
    { domain: "only-admin.test", users: ["adm"] },
    { domain: "staying.test", users: ["bob", "bea"] },
  ]);
  // place only-admin.test first, so its admin is the one the pool is handed to
  for (const d of O.ods) {
    await prisma.orderDomain.update({ where: { id: d.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
    await provisionUsersForDomain(d.od.id);
  }
  check("setup: handed over to adm, the workspace is full", (await pool(P.id)).impersonationEmail === "adm@only-admin.test" && P.w.users.size === 3 && licensedOf(P.w) === 3 && !P.w.users.has(P.op), gUsers(P.w));
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const m = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 8);
  const c = since(m);
  check("(a) only the client's admin the system works through is on the cancelled domain: the task fails saying so; nothing deleted", res.task.status === "failed" && /no free seat for our admin/.test(res.task.errorMessage ?? "") && /Free or add a seat/.test(res.task.errorMessage ?? "") && !any(c, /^users\.delete /) && P.w.users.size === 3 && (await pool(P.id)).impersonationEmail === "adm@only-admin.test", { err: res.task.errorMessage, c: c.filter((x) => /delete|insert/.test(x)) });
  check("(a) a seat problem never makes it try other addresses", count(c, /^users\.insert s-patel-/) === 0, c.filter((x) => /insert/.test(x)));
  // (b) the whole order is cancelled: a non-admin user of the other cancelled domain frees the seat
  const rr: any = await cancelOrder(O.order.id, actor);
  const tasks = await prisma.migrationTask.findMany({ where: { adminAccountId: P.id, status: { not: "failed" } }, orderBy: { createdAt: "asc" } });
  const outs: string[][] = tasks.map(() => []);
  for (let round = 0; round < 6; round++) {
    const rs = await Promise.all(tasks.map((t: any) => executeTask(t.id)));
    rs.forEach((x, i) => outs[i]!.push(x));
    if (rs.every((x) => x === "succeeded" || x === "failed")) break;
  }
  const after = await prisma.migrationTask.findMany({ where: { id: { in: tasks.map((t: any) => t.id) } } });
  const p = await pool(P.id);
  const freed = await events(P.id, "seat_freed");
  check("(b) both hand-backs succeed; bea (not an admin) was deleted first to free the seat", rr.ok === true && after.length === 2 && after.every((t: any) => t.status === "succeeded") && freed.length === 1 && freed[0]!.adminEmail === "bea@staying.test" && p.impersonationEmail === P.op && p.isPlaceholder === true && gUsers(P.w).join() === P.op, { rr, outs, tasks: after.map((t: any) => [t.status, t.errorMessage]), freed: freed.map((e: any) => e.adminEmail), g: gUsers(P.w) });
  check("(b) the order ends cancelled and stays so", (await orderRow(O.order.id)).status === "cancelled");
  await retire(O);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N10. QA #4: a hand-over that keeps failing to delete our operator: users wait, the sweep finishes it");
{
  const P = await mkRecycledPool("stubborn", 3);
  P.w.failNext.set(`users.delete:${P.op}`, 2);
  const O = await mkOrder(P, [{ domain: "stubborn-client.test", users: ["fay", "fio", "fox"] }]);
  await executeOrderProvisioning(O.order.id);
  const fox = (await usersOf(O.ods[0]!.od.id)).find((u: any) => u.emailPrefix === "fox");
  check("the user without a seat waits (pending, with the reason), not failed", fox?.status === "pending" && /still in the workspace and holds a seat/.test(fox?.errorMessage ?? "") && P.w.users.has(P.op), { fox: [fox?.status, fox?.errorMessage], g: gUsers(P.w) });
  check("the operator is demoted and operator_remove_failed is journaled once", P.w.users.get(P.op)?.isAdmin === false && (await events(P.id, "operator_remove_failed")).length === 1);
  const s0 = await syncAdminLicense(P.id);
  check("meanwhile the sync counts the leftover operator's seat", s0.used === 3 && s0.free === 0, s0);
  // out of the 3-day domain sweep: only the pool sweep can finish it
  await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { createdAt: new Date(Date.now() - 10 * 86400_000) } });
  const s = await sweepPendingVerifications();
  const us2 = await usersOf(O.ods[0]!.od.id);
  check("the sweep deletes the leftover operator, then creates the waiting user, however old the order", !P.w.users.has(P.op) && us2.every((u: any) => u.status === "active") && s.operatorsRemoved === 1 && (await events(P.id, "operator_removed")).length === 1, { s, users: us2.map((u: any) => [u.email, u.status]), g: gUsers(P.w) });
  const s2 = await sweepPendingVerifications();
  check("then nothing is left to do", s2.operatorsRemoved === 0 && s2.resumed === 0, s2);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N11. review #11: plain messages and results");
{
  // (a) Verify Now says why users were not created
  const P = await mkRecycledPool("verifynow", 3, { newTokenWait: 5 });
  const O = await mkOrder(P, [{ domain: "vn-client.test", users: ["amy", "ben", "cid"] }]);
  await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "pending_provision", verificationStatus: "pending_dns" } });
  const v: any = await verifyOrderDomain(O.ods[0]!.od.id, "qa@local");
  check("(a) Verify Now reports the held user and why", v.ok === true && v.usersProvisioned === 2 && v.usersFailed === 0 && v.usersHeld === 1 && /Waiting until the system can act through the client's admin amy@vn-client\.test/.test(v.note ?? ""), v);
  let rel!: () => void;
  const h = withPoolLock(P.id, () => new Promise<void>((r) => (rel = r)));
  await sleep(50);
  const vb: any = await verifyOrderDomain(O.ods[0]!.od.id, "qa@local");
  rel();
  await h;
  check("(a) Verify Now on a busy pool says so", vb.ok === true && vb.usersProvisioned === 0 && /Another job is working on this pool/.test(vb.note ?? ""), vb);
  // (b) a hand-over wait older than the domain sweep's 3 days is still finished
  await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { createdAt: new Date(Date.now() - 10 * 86400_000) } });
  P.w.users.get("amy@vn-client.test")!.tokenWait = 0;
  await sweepPendingVerifications();
  check("(b) 'checked again every few minutes' holds after 3 days: handed over, the held user created", (await pool(P.id)).impersonationEmail === "amy@vn-client.test" && (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active"), (await usersOf(O.ods[0]!.od.id)).map((u: any) => [u.email, u.status]));

  // (c) the DWD message names the real fix
  const D = await mkRecycledPool("dwdmsg", 4);
  const OD = await mkOrder(D, [{ domain: "dwd-msg.test", users: ["max", "mia"] }]);
  await executeOrderProvisioning(OD.order.id);
  D.w.dwd = false;
  const rd: any = await cancelOrderDomain(OD.ods[0]!.od.id, actor);
  const resd = await runTaskUntilDone(rd.migrationTaskId, 8);
  const ed = resd.task.errorMessage ?? "";
  check("(c) lost DWD: the message points at domain-wide delegation, not at re-creating our admin", /Domain-wide delegation/.test(ed) && !/create .* as a super admin/.test(ed), ed);
  D.w.dwd = true;
  await retryMigrationTask(rd.migrationTaskId);
  await runTaskUntilDone(rd.migrationTaskId, 4);

  // (d) a retry when every domain is being or has been cancelled never marks the order active
  const E = await mkRecycledPool("retryclosed", 4);
  const OE = await mkOrder(E, [{ domain: "rc-client.test", users: ["ray", "rob"] }]);
  await executeOrderProvisioning(OE.order.id);
  const re: any = await cancelOrderDomain(OE.ods[0]!.od.id, actor); // hand-back queued, domain cancelling
  await executeOrderProvisioning(OE.order.id);
  const st1 = (await orderRow(OE.order.id)).status;
  check("(d) a retry while the only domain is cancelling does not mark the order active", st1 !== "active" && st1 !== "cancelled", st1);
  await runTaskUntilDone(re.migrationTaskId, 4);
  const st2 = (await orderRow(OE.order.id)).status;
  const enq = await rejects(enqueueOrderProvisioning(OE.order.id));
  check("(d) once its last domain is cancelled the order is cancelled, and a retry is refused", st2 === "cancelled" && !!enq && /is cancelled, so there is nothing to set up/.test(enq.message), { st2, enq: enq?.message });

  // (e) a lifecycle-deleted order stays deleted when its hand-backs finish
  const F = await mkRecycledPool("deletedorder", 4);
  const OF = await mkOrder(F, [{ domain: "del-client.test", users: ["dee", "dan"] }]);
  await executeOrderProvisioning(OF.order.id);
  await cancelOrder(OF.order.id, actor);
  await prisma.order.update({ where: { id: OF.order.id }, data: { status: "deleted" } });
  const tf = await prisma.migrationTask.findFirstOrThrow({ where: { orderDomainId: OF.ods[0]!.od.id } });
  const rf = await runTaskUntilDone(tf.id, 4);
  check("(e) the order stays 'deleted'", rf.task.status === "succeeded" && (await orderRow(OF.order.id)).status === "deleted", { t: rf.task.status, st: (await orderRow(OF.order.id)).status });
  await retire(O);
  await retire(OD);
  await retire(OE);
  await retire(OF);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N12. hand-back details: other addresses only when Google holds ours; one hand-back per pool acts");
{
  // (a) a refusal that is not 'address taken' is a plain failure, retried; no other address is tried
  const P = await mkRecycledPool("plainrefuse", 4);
  const O = await mkOrder(P, [{ domain: "pr-client.test", users: ["amy", "ben"] }]);
  await executeOrderProvisioning(O.order.id);
  P.w.failNext.set(`users.insert:${P.op}`, 1);
  const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  const m = mark();
  const res = await runTaskUntilDone(r.migrationTaskId, 4);
  const c = since(m);
  check("(a) a 400 on our address: one failed attempt, then the same address works; no s-patel-NNN tried", res.task.status === "succeeded" && res.outcomes[0] === "waiting" && count(c, /^users\.insert s-patel-/) === 0 && (await pool(P.id)).impersonationEmail === P.op, { outcomes: res.outcomes, c: c.filter((x) => /insert/.test(x)) });
  await retire(O);

  // (b) two hand-backs of one pool, the younger run first: it waits for the older, our operator is created once
  const Q = await mkRecycledPool("ownertest", 6, { newTokenWait: 1 });
  const OQ = await mkOrder(Q, [{ domain: "own-a.test", users: ["aa", "ab"] }, { domain: "own-b.test", users: ["ba"] }]);
  await executeOrderProvisioning(OQ.order.id);
  for (let i = 0; i < 3 && (await pool(Q.id)).impersonationEmail === Q.op; i++) await sweepPendingVerifications();
  check("(b) setup: handed over", (await pool(Q.id)).impersonationEmail !== Q.op && !Q.w.users.has(Q.op), (await pool(Q.id)).impersonationEmail);
  await cancelOrder(OQ.order.id, actor);
  const [older, younger] = await prisma.migrationTask.findMany({ where: { adminAccountId: Q.id }, orderBy: { createdAt: "asc" } });
  const m2 = mark();
  const y1 = await executeTask(younger!.id);
  const yRow = await prisma.migrationTask.findUniqueOrThrow({ where: { id: younger!.id } });
  check("(b) the younger hand-back waits for the older, touches nothing, uses no attempt", y1 === "waiting" && yRow.attempts === 0 && /Another cancel on this pool/.test((yRow.steps as any[])[0].message ?? "") && !any(since(m2), /^users\./), { y1, msg: (yRow.steps as any[])[0].message, c: since(m2) });
  const outs: string[] = [];
  for (let i = 0; i < 8; i++) {
    const a = await executeTask(older!.id);
    const b = await executeTask(younger!.id);
    outs.push(`${a}/${b}`);
    if ([a, b].every((x) => x === "succeeded" || x === "failed")) break;
  }
  const done = await prisma.migrationTask.findMany({ where: { adminAccountId: Q.id } });
  check("(b) both succeed; our operator created once; the pool is idle", done.every((t: any) => t.status === "succeeded") && count(since(m2), /^users\.insert s-patel/) === 1 && (await pool(Q.id)).isPlaceholder === true && gUsers(Q.w).join() === Q.op, { outs, tasks: done.map((t: any) => [t.status, t.errorMessage]) });
  await retire(OQ);

  // (c) QA C5b note: the legacy placeholder is demoted before it is deleted, so a strict Google deletes it too
  const L = await mkLegacyPool("legacy-five", 4);
  await legacyReset(L);
  const l0 = await pool(L.id);
  const OL = await mkOrder(L, [{ domain: "l5client.test", users: ["kip"] }]);
  await executeOrderProvisioning(OL.order.id);
  check("(c) the 'Reset to available' placeholder is gone from Google after the reclaim", !L.w.users.has(l0.placeholderEmail!) && (await pool(L.id)).placeholderEmail === null, gUsers(L.w));
  await retire(OL);
}

// ─────────────────────────────────────────────────────────────────────────────
section("N13. review #11: users held while a cancel ran are placed after it, however old the order");
{
  const P = await mkRecycledPool("heldold", 6);
  const O1 = await mkOrder(P, [{ domain: "first-c.test", users: ["pia"] }]);
  await executeOrderProvisioning(O1.order.id);
  check("setup: handed over to pia", (await pool(P.id)).impersonationEmail === "pia@first-c.test");
  const O2 = await mkOrder(P, [{ domain: "second-c.test", users: ["ray", "sam"] }]);
  const r: any = await cancelOrderDomain(O1.ods[0]!.od.id, actor);
  await executeOrderProvisioning(O2.order.id);
  const ray = await userRow(O2.ods[0]!.users[0].id);
  check("the other order's users wait while the hand-back runs", ray.status === "pending" && /bringing our admin back/.test(ray.errorMessage ?? "") && /every few minutes/.test(ray.errorMessage ?? ""), [ray.status, ray.errorMessage]);
  await prisma.orderDomain.update({ where: { id: O2.ods[0]!.od.id }, data: { createdAt: new Date(Date.now() - 10 * 86400_000) } });
  const t = await runTaskUntilDone(r.migrationTaskId, 4);
  const s = await sweepPendingVerifications();
  const p = await pool(P.id);
  check("after the hand-back, the sweep places them (older than 3 days) and hands over to their admin", t.task.status === "succeeded" && p.impersonationEmail === "ray@second-c.test" && !P.w.users.has(P.op) && (await usersOf(O2.ods[0]!.od.id)).every((u: any) => u.status === "active") && s.resumed >= 1, { t: t.task.status, imp: p.impersonationEmail, s, users: (await usersOf(O2.ods[0]!.od.id)).map((u: any) => [u.email, u.status]) });
  await retire(O1);
  await retire(O2);
}

// ═════════════════════════════════════════════════════════════════════════════
// ── integrated sections of the seats fixer ──
// ═════════════════════════════════════════════════════════════════════════════
// seats group (seats#2, seats#3, resume#4). Paste just before the final summary line.
// Uses the harness's own helpers (mkRecycledPool, mkOrder, addUser, pool, events, ...);
// every pool and domain name starts with "seats-". The pools are decommissioned at the
// end of each section, so later sections never see them as candidates.
// ═════════════════════════════════════════════════════════════════════════════
section("SEATS1. seats#2: a 1-seat recycled pool never takes a client: not eligible, with the reason, and its seat is not for sale");
{
  const { createOrder: seatsCreateOrder } = await import(`${SRC}/modules/orders/order.service.ts`);
  const one = await mkRecycledPool("seats-oneseat", 1);
  const three = await mkRecycledPool("seats-threeseat", 3);
  // auto-pick takes the tightest fit and breaks ties by name: make the 1-seat pool sort first
  await prisma.adminAccount.update({ where: { id: one.id }, data: { displayName: "AAA seats one-seat pool" } });
  const s1 = await syncAdminLicense(one.id);
  const s3 = await syncAdminLicense(three.id);
  check("1-seat idle pool: used 1, free 0 (our admin keeps the only seat); 3-seat idle pool: used 0, free 3", s1.used === 1 && s1.free === 0 && s3.used === 0 && s3.free === 3, { s1, s3 });
  const [u1] = await getAdminUsage([one.id]);
  check("  usage: our admin's seat 1, free 0", (u1 as any).google.ourAdminSeat === 1 && (u1 as any).google.freeLicenses === 0 && (u1 as any).google.clientUsers === 0, (u1 as any).google);
  const lw1: any = await listWorkspaceUsers(one.id);
  check("  live users tab agrees: used 1, free 0", lw1.used === 1 && lw1.free === 0, { used: lw1.used, free: lw1.free });
  const cands = await listPoolCandidates({ clientId: null });
  const c1 = cands.find((c: any) => c.id === one.id);
  const c3 = cands.find((c: any) => c.id === three.id);
  check("candidates: the 1-seat pool is not eligible, says why and what to do, offers no seat", !!c1 && c1.eligible === false && /only 1 seat/.test(c1.reason ?? "") && /Add a seat in Google/.test(c1.reason ?? "") && c1.freeLicenses === 0, c1);
  check("candidates: the 3-seat pool is eligible with 3 free", !!c3 && c3.eligible === true && c3.freeLicenses === 3, c3);
  let autoPool: string | null = null;
  let autoOrder: string | null = null;
  const autoErr = await rejects(
    (async () => {
      const o = await seatsCreateOrder({
        newClient: { fullName: "Seats Auto", email: "auto@seats-auto.test" },
        subscriptionType: "Google Workspace Business Starter",
        domains: [{ domain: "seats-auto.test", users: [{ emailPrefix: "auto", fullName: "Auto Person" }] }],
      });
      autoOrder = o.id;
      autoPool = (await prisma.orderDomain.findFirst({ where: { orderId: o.id } }))?.adminAccountId ?? null;
    })(),
  );
  check("auto-pick never puts a new client's 1-user domain on the 1-seat pool", autoPool !== one.id, { autoPool, one: one.id, error: autoErr?.message });
  if (autoOrder) {
    // leave whichever pool was picked exactly as it was
    await prisma.orderUser.deleteMany({ where: { orderId: autoOrder } });
    await prisma.orderDomain.deleteMany({ where: { orderId: autoOrder } });
    await prisma.order.delete({ where: { id: autoOrder } });
  }
  const picked = await rejects(
    seatsCreateOrder({
      newClient: { fullName: "Seats Solo", email: "solo@seats-solo.test" },
      subscriptionType: "Google Workspace Business Starter",
      domains: [{ domain: "seats-solo.test", users: [{ emailPrefix: "solo", fullName: "Solo Person" }], adminAccountId: one.id }],
    }),
  );
  check("a staff pick of the 1-seat pool is refused with the reason", !!picked && /can't take seats-solo\.test/.test(picked.message) && /only 1 seat/.test(picked.message), picked?.message);
  check("  nothing recorded on the 1-seat pool", (await prisma.orderDomain.count({ where: { adminAccountId: one.id } })) === 0);
  // an order a pick let through would hold the pool: drop it, so what follows starts from an empty pool
  for (const o of await prisma.order.findMany({ where: { domains: { some: { adminAccountId: one.id } } }, select: { id: true } })) {
    await prisma.orderUser.deleteMany({ where: { orderId: o.id } });
    await prisma.orderDomain.deleteMany({ where: { orderId: o.id } });
    await prisma.order.delete({ where: { id: o.id } });
  }
  // the way out the reason gives: a seat added in Google, then on the pool
  one.w.seats = 2;
  await prisma.adminAccount.update({ where: { id: one.id }, data: { totalLicenses: 2 } });
  const s1b = await syncAdminLicense(one.id);
  const c1b = (await listPoolCandidates({ clientId: null })).find((c: any) => c.id === one.id);
  check("after a seat is added in Google and on the pool: used 0, free 2, eligible", s1b.used === 0 && s1b.free === 2 && c1b?.eligible === true && c1b?.freeLicenses === 2, { s1b, c1b });
  await prisma.adminAccount.updateMany({ where: { id: { in: [one.id, three.id] } }, data: { status: "decommissioned" } });
}

// ─────────────────────────────────────────────────────────────────────────────
section("SEATS2. seats#3: 'idle' comes from the records and Google, not the flag alone; an import clears the idle markers");
{
  // an order placed on an idle pool whose domain is not verified yet: the flag is still set
  const P = await mkRecycledPool("seats-waiting", 3);
  const O = await mkOrder(P, [{ domain: "seats-waiting-client.test", users: ["wes", "wyn"], addToGoogle: false }]);
  const s = await syncAdminLicense(P.id);
  check("order placed, domain not verified yet: our operator still holds its seat (used 1, free 2), though the flag says idle", s.used === 1 && s.free === 2 && (await pool(P.id)).isPlaceholder === true, s);
  const [uP] = await getAdminUsage([P.id]);
  check("  usage: our admin's seat 1", (uP as any).google.ourAdminSeat === 1, (uP as any).google);
  await prisma.orderUser.deleteMany({ where: { orderId: O.order.id } });
  await prisma.orderDomain.deleteMany({ where: { orderId: O.order.id } });
  await prisma.order.delete({ where: { id: O.order.id } });
  const s0p = await syncAdminLicense(P.id);
  check("  that order gone, the pool is idle again: used 0, free 3", s0p.used === 0 && s0p.free === 3, s0p);

  // a client set up in Google outside the system on an idle pool, imported with Save live data, then cancelled
  const Q = await mkRecycledPool("seats-import", 4);
  Q.w.domains.set("seats-import-client.test", { domainName: "seats-import-client.test", isPrimary: false, verified: true });
  addUser(Q.w, "ida@seats-import-client.test", { isAdmin: true });
  addUser(Q.w, "ike@seats-import-client.test");
  const q0 = await syncAdminLicense(Q.id);
  check("client made outside the system on an idle pool: used 3 = Google's licensed accounts, free 1", q0.used === licensedOf(Q.w) && q0.used === 3 && q0.free === 1, { q0, licensed: licensedOf(Q.w) });
  await auditPool(Q.id);
  const [uQ] = await getAdminUsage([Q.id]);
  check("  usage: our admin's seat 1, 2 client users", (uQ as any).google.ourAdminSeat === 1 && (uQ as any).google.clientUsers === 2, (uQ as any).google);
  const imp: any = await saveLiveToRecords(Q.id, { dryRun: false, refresh: false, actor });
  const q1 = await pool(Q.id);
  check("Save live data imports the client and clears the idle markers (operator and sub-domain kept)", imp.mode === "import" && imp.added.length === 2 && q1.isPlaceholder === false && q1.idleSince === null && q1.impersonationEmail === Q.op && q1.placeholderDomain === Q.sub, { mode: imp.mode, added: imp.added, isPlaceholder: q1.isPlaceholder, idleSince: q1.idleSince });
  const q2s = await syncAdminLicense(Q.id);
  check("  after the import: used 3, free 1", q2s.used === 3 && q2s.free === 1, q2s);
  const od = await prisma.orderDomain.findFirstOrThrow({ where: { adminAccountId: Q.id, domain: "seats-import-client.test" } });
  const r: any = await cancelOrderDomain(od.id, actor);
  if (r?.deferred && r.migrationTaskId) await runTaskUntilDone(r.migrationTaskId, 8);
  const q3 = await pool(Q.id);
  check("cancelling the imported client returns the pool to the available pool (pool_available journaled, idle again)", (await events(Q.id, "pool_available")).length === 1 && q3.isPlaceholder === true && q3.idleSince !== null && gUsers(Q.w).join() === Q.op, { r, events: (await events(Q.id)).map((e: any) => e.eventType), isPlaceholder: q3.isPlaceholder, idleSince: q3.idleSince, g: gUsers(Q.w) });
  const q4 = await syncAdminLicense(Q.id);
  check("  idle again: used 0, free 4", q4.used === 0 && q4.free === 4, q4);
  await prisma.adminAccount.updateMany({ where: { id: { in: [P.id, Q.id] } }, data: { status: "decommissioned" } });
}

// ─────────────────────────────────────────────────────────────────────────────
section("SEATS3. resume#4: a sync or an audit that read the pool before a hand-back writes no stale access state");
{
  // Pause hooks: run `fn` inside the next full users.list / domains.list made as `subject`.
  const seatsRealAdmin = google.admin;
  const seatsHooks: Array<{ call: string; subject: string; fn: () => Promise<void> }> = [];
  google.admin = (opts: any) => {
    const api = seatsRealAdmin(opts);
    const subject = lc(opts?.auth?.subject);
    const wrap = (call: string, orig: (p: any) => Promise<any>) => async (p: any) => {
      const i = seatsHooks.findIndex((h) => h.call === call && h.subject === subject && !p?.domain);
      if (i >= 0) await seatsHooks.splice(i, 1)[0]!.fn();
      return orig(p);
    };
    api.users.list = wrap("users.list", api.users.list);
    api.domains.list = wrap("domains.list", api.domains.list);
    return api;
  };
  try {
    // license sync, paused at its users.list through the client's admin while the cancel brings our operator back
    const P = await mkRecycledPool("seats-race-sync", 4);
    const O = await mkOrder(P, [{ domain: "seats-race-sync.test", users: ["nina", "nico"] }]);
    await executeOrderProvisioning(O.order.id);
    const nina = "nina@seats-race-sync.test";
    check("setup: the pool runs through the client's admin, our operator deleted", (await pool(P.id)).impersonationEmail === nina && !P.w.users.has(P.op), (await pool(P.id)).impersonationEmail);
    await syncAdminLicense(P.id);
    let handBack: any = null;
    seatsHooks.push({
      call: "users.list",
      subject: nina,
      fn: async () => {
        const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
        handBack = await runTaskUntilDone(r.migrationTaskId, 8);
      },
    });
    let res: any = null;
    let err: any = null;
    try {
      res = await syncAdminLicense(P.id);
    } catch (e) {
      err = e;
    }
    const p = await pool(P.id);
    check("sync: the hand-back finished while it waited (our operator back, the client's admin deleted)", handBack?.task.status === "succeeded" && p.impersonationEmail === P.op && !P.w.users.has(nina), { task: handBack?.task.status, steps: handBack ? stepsOf(handBack.task) : null, imp: p.impersonationEmail });
    check("sync: no 'admin missing' written; counted again through our operator: used 0, free 4", !err && res?.used === 0 && res?.free === 4 && p.accessStatus === "ok", { res, err: err?.message, accessStatus: p.accessStatus, accessError: p.accessError });
    const c = (await listPoolCandidates({ clientId: null })).find((x: any) => x.id === P.id);
    check("  the idle pool is eligible again at once", c?.eligible === true, c);
    await retire(O);

    // audit, paused at its domains.list through the client's admin (its user list already read)
    const Q = await mkRecycledPool("seats-race-audit", 4);
    const OQ = await mkOrder(Q, [{ domain: "seats-race-audit.test", users: ["nell", "ned"] }]);
    await executeOrderProvisioning(OQ.order.id);
    const nell = "nell@seats-race-audit.test";
    check("setup: the pool runs through the client's admin", (await pool(Q.id)).impersonationEmail === nell, (await pool(Q.id)).impersonationEmail);
    await auditPool(Q.id);
    const lostBefore = (await events(Q.id, "access_lost")).length;
    let handBack2: any = null;
    seatsHooks.push({
      call: "domains.list",
      subject: nell,
      fn: async () => {
        const r: any = await cancelOrderDomain(OQ.ods[0]!.od.id, actor);
        handBack2 = await runTaskUntilDone(r.migrationTaskId, 8);
      },
    });
    let a: any = null;
    let aerr: any = null;
    try {
      a = await auditPool(Q.id);
    } catch (e) {
      aerr = e;
    }
    const q = await pool(Q.id);
    const rows = await prisma.poolWorkspaceUser.findMany({ where: { adminAccountId: Q.id } });
    check("audit: the hand-back finished while it waited", handBack2?.task.status === "succeeded" && q.impersonationEmail === Q.op, { task: handBack2?.task.status, imp: q.impersonationEmail });
    check("audit: no 'admin missing', no false access_lost; the stored list is our operator alone, marked ours", !aerr && a?.accessStatus === "ok" && q.accessStatus === "ok" && (await events(Q.id, "access_lost")).length === lostBefore && rows.length === 1 && rows[0]!.email === Q.op && rows[0]!.isOperator === true, { a, aerr: aerr?.message, accessStatus: q.accessStatus, rows: rows.map((x: any) => [x.email, x.isOperator]) });
    check("pause hooks all used", seatsHooks.length === 0, seatsHooks.map((h) => `${h.call} ${h.subject}`));
    await retire(OQ);
    await prisma.adminAccount.updateMany({ where: { id: { in: [P.id, Q.id] } }, data: { status: "decommissioned" } });
  } finally {
    google.admin = seatsRealAdmin;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ── integrated sections of the orders fixer ──
// ═════════════════════════════════════════════════════════════════════════════
// "orders" fixer sections: sweeps, cancels and billing on every kind of pool.
// Paste before the final summary line of the QA harness. Every pool and domain name
// starts with "orders-". Each case fails on the base tree (snapshots/base2) and passes
// with the orders fixes.
// ═════════════════════════════════════════════════════════════════════════════
{
  const { cancelProjectByName: ordCancelProject } = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);
  const ordBilling = await import(`${SRC}/modules/billing/billing-lifecycle.service.ts`);
  const { config: ordConfig } = await import(`${SRC}/lib/config.ts`);
  const { stripeConfigured: ordStripeConfigured } = await import(`${SRC}/modules/billing/stripe.client.ts`);
  const { hardDeleteAdmin: ordHardDelete } = await import(`${SRC}/modules/admins/admin.service.ts`);
  const { isPoolEmpty: ordIsPoolEmpty } = await import(`${SRC}/modules/admins/adminRotation.service.ts`);
  const { POOL_LOCK_WAIT_MS: ordLockWait } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
  const ordSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** The call's value, or { error } when it throws (a section never stops the run). */
  const ordTry = <T,>(p: Promise<T>): Promise<T | { error: any }> => p.then((v) => v, (error) => ({ error }));
  const ordAudit = (targetId: string, eventType: string) => prisma.auditLog.findMany({ where: { targetId, eventType } });
  /** Google calls of one workspace (by its accounts or about its domains). */
  const ordCallsOf = (list: string[], needles: string[]) => list.filter((c) => needles.some((n) => c.includes(n)));
  /** Make Google refuse to remove `domain`: a user the client made on another domain keeps an alias on it. */
  const ordBlockRemoval = (P: Pool, domain: string, holder: string) => addUser(P.w, holder, { aliases: [`alias@${domain}`] });
  const ordUnblockRemoval = (P: Pool, holder: string) => P.w.users.delete(lc(holder));

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD1. deploy#2 / legacy#4: the 3-minute sweep places no users on legacy pools or for suspended orders");
  {
    // (a) the state a killed placement leaves on a legacy pool: amy active, ben failed
    //     (left for staff), cal never created; billing has suspended the order
    const L = await mkLegacyPool("orders-legacyheld", 10);
    const dom = "orders-legacyheld-client.test";
    const O = await mkOrder(L, [{ domain: dom, users: ["amy", "ben", "cal"] }]);
    addUser(L.w, `amy@${dom}`, { isAdmin: true });
    await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
    await prisma.orderUser.update({ where: { id: O.ods[0]!.users[0].id }, data: { status: "active" } });
    await prisma.orderUser.update({ where: { id: O.ods[0]!.users[1].id }, data: { status: "failed", errorMessage: "earlier failure, left for staff" } });
    await prisma.order.update({ where: { id: O.order.id }, data: { status: "suspended", suspendedAt: new Date() } });
    const m = mark();
    await sweepPendingVerifications();
    const c = ordCallsOf(since(m), [L.op, dom]);
    check("(a) legacy pool: the sweep makes no Google call (no account created for the pending or the failed user)", c.length === 0, c);
    const ben = await userRow(O.ods[0]!.users[1].id);
    const cal = await userRow(O.ods[0]!.users[2].id);
    check("(a) ben stays failed for staff, cal stays pending", ben.status === "failed" && cal.status === "pending", [ben.status, cal.status]);
    check("(a) the billing-suspended order stays suspended", (await orderRow(O.order.id)).status === "suspended", (await orderRow(O.order.id)).status);
    await retire(O);

    // (b) legacy#4: the provisioning job and the sweep on the same freshly verified legacy domain
    const R = await mkLegacyPool("orders-legacyrace", 8);
    const rdom = "orders-legacyrace-client.test";
    const OR = await mkOrder(R, [{ domain: rdom, users: ["ann", "bo", "cy", "di"] }]);
    await prisma.orderDomain.update({ where: { id: OR.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
    const m2 = mark();
    await Promise.allSettled([executeOrderProvisioning(OR.order.id), sweepPendingVerifications()]);
    const inserts = since(m2).filter((x) => x.startsWith("users.insert ") && x.includes(`@${rdom}`));
    check("(b) legacy: each user is inserted once (the sweep does not race the job)", inserts.length === 4, inserts);
    check("(b) one domain_provisioned entry", (await events(R.id, "domain_provisioned")).length === 1, (await events(R.id, "domain_provisioned")).map((e: any) => e.detail));
    await retire(OR);

    // (c) a recycled pool whose placement stopped before the pool was reclaimed (idle
    //     markers still set, so sweepRecycledPools does not see it): the sweep finishes it
    const P = await mkRecycledPool("orders-f2", 4);
    const pdom = "orders-f2-client.test";
    const OP = await mkOrder(P, [{ domain: pdom, users: ["nia", "obi"] }]);
    await prisma.orderDomain.update({ where: { id: OP.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
    await sweepPendingVerifications();
    const p = await pool(P.id);
    check("(c) recycled pool interrupted before reclaim: placed and handed over by the sweep", p.impersonationEmail === `nia@${pdom}` && (await usersOf(OP.ods[0]!.od.id)).every((u: any) => u.status === "active"), { imp: p.impersonationEmail, users: (await usersOf(OP.ods[0]!.od.id)).map((u: any) => [u.email, u.status]) });
    await retire(OP);

    // (d) the same on a recycled pool, but the order is suspended (unpaid): nothing placed
    const S = await mkRecycledPool("orders-f2susp", 4);
    const sdom = "orders-f2susp-client.test";
    const OS = await mkOrder(S, [{ domain: sdom, users: ["pip", "quin"] }]);
    await prisma.orderDomain.update({ where: { id: OS.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
    await prisma.order.update({ where: { id: OS.order.id }, data: { status: "suspended", suspendedAt: new Date() } });
    const m3 = mark();
    await sweepPendingVerifications();
    const c3 = ordCallsOf(since(m3), [S.op, sdom]);
    check("(d) suspended order on a recycled pool: the sweep creates no account and the order stays suspended", !c3.some((x) => x.startsWith("users.insert ")) && (await orderRow(OS.order.id)).status === "suspended", { calls: c3, status: (await orderRow(OS.order.id)).status });
    await retire(OS);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // [re-check r1, behaviour#8 / I5: on LEGACY pools a whole-order cancel keeps the previous
  //  build's behaviour: the order is cancelled (and a billing delete deletes it) even when
  //  Google refuses a domain; the refused domain is reported (notCancelled). The blocking
  //  409 stays for recycled pools: ORD2r.]
  section("ORD2. deploy#3 / legacy#1 (I5, re-check r1): a legacy auto-delete that can't remove a domain still deletes the order once, as before, and reports the domain");
  {
    const before = ordConfig.STRIPE_SECRET_KEY;
    (ordConfig as any).STRIPE_SECRET_KEY = before || "sk_test_orders_dummy_never_called";
    check("setup: billing worker active (Stripe configured; nothing calls Stripe)", ordStripeConfigured() === true);
    try {
      const L = await mkLegacyPool("orders-bill", 6);
      const da = "orders-bill-a.test";
      const db = "orders-bill-b.test";
      const O = await mkOrder(L, [
        { domain: da, users: ["amy", "abe"] },
        { domain: db, users: ["bob"] },
      ]);
      await executeOrderProvisioning(O.order.id);
      ordBlockRemoval(L, db, "max@orders-bill.test"); // Google refuses to remove orders-bill-b.test ("in use")
      await prisma.stripePayment.create({ data: { orderId: O.order.id, status: "pending" } });
      const past = new Date(Date.now() - 3600_000);
      await prisma.order.update({
        where: { id: O.order.id },
        data: { paymentMethod: "stripe", manuallyPaid: false, status: "suspended", suspendedAt: past, scheduledSuspendAt: past, scheduledDeleteAt: past },
      });
      const ticks: any[] = [];
      for (let tick = 1; tick <= 3; tick++) {
        const m = mark();
        const s = await ordBilling.runDueSuspensions();
        const d = await ordBilling.runDueDeletions();
        const o = await orderRow(O.order.id);
        ticks.push({ tick, suspended: s.suspended, deleted: d.deleted, status: o.status, scheduledDeleteAt: o.scheduledDeleteAt, calls: ordCallsOf(since(m), [L.op, da, db]).length });
      }
      info("ORD2 ticks", ticks);
      const cancelledRows = await ordAudit(O.order.id, "order.cancelled");
      check("tick 1 (as before): the order is deleted at once; the domain Google refused stays 'cancelling' with its error", ticks[0].deleted === 1 && ticks[0].status === "deleted" && ticks[0].scheduledDeleteAt === null && (await domRow(O.ods[1]!.od.id)).status === "cancelling" && /remove domain/.test((await domRow(O.ods[1]!.od.id)).verifyLastError ?? ""), { tick: ticks[0], b: await domRow(O.ods[1]!.od.id) });
      check("the order.cancelled audit entry names the domain Google did not remove (notCancelled)", cancelledRows.length === 1 && /orders-bill-b\.test/.test(JSON.stringify((cancelledRows[0].payload as any)?.notCancelled ?? "")), cancelledRows.map((r: any) => r.payload));
      check("ticks 2-3: nothing runs again on its own (no suspension, no Google call), no lifecycle_delete_failed entry", ticks.slice(1).every((t) => t.suspended === 0 && t.calls === 0 && t.status === "deleted") && (await ordAudit(O.order.id, "order.lifecycle_delete_failed")).length === 0 && (await ordAudit(O.order.id, "order.suspended")).length === 0, ticks);
      // staff fixes it in Google, then cancels the domain again
      ordUnblockRemoval(L, "max@orders-bill.test");
      const rd: any = await ordTry(cancelOrderDomain(O.ods[1]!.od.id, actor));
      check("after the fix, cancelling the domain again removes it", !rd?.error && (await domRow(O.ods[1]!.od.id)).status === "cancelled" && !L.w.domains.has(db), { err: rd?.error?.message, st: (await domRow(O.ods[1]!.od.id)).status });
      await retire(O);
    } finally {
      (ordConfig as any).STRIPE_SECRET_KEY = before;
    }

    // a staff cancel of a suspended (manual) order that can't finish, and a single-user cancel
    const M = await mkLegacyPool("orders-susp", 6);
    const mc = "orders-susp-c.test";
    const md = "orders-susp-d.test";
    const OM = await mkOrder(M, [
      { domain: mc, users: ["cat", "cid"] },
      { domain: md, users: ["dot"] },
    ]);
    await executeOrderProvisioning(OM.order.id);
    await prisma.order.update({ where: { id: OM.order.id }, data: { status: "suspended", suspendedAt: new Date() } });
    const r1: any = await ordTry(cancelOrderUser(OM.ods[0]!.users[1].id, actor));
    check("a single-user cancel on a suspended order keeps it suspended", r1.ok === true && (await orderRow(OM.order.id)).status === "suspended", (await orderRow(OM.order.id)).status);
    ordBlockRemoval(M, md, "mo@orders-susp.test");
    const rs: any = await ordTry(cancelOrder(OM.order.id, actor));
    const st = (await orderRow(OM.order.id)).status;
    check("(as before) a legacy whole-order cancel that can't remove a domain still cancels the order, and names the domain (notCancelled)", rs?.ok === true && st === "cancelled" && rs.notCancelled?.length === 1 && rs.notCancelled[0].domain === md && /orders-susp-d\.test|in use/.test(rs.notCancelled[0].error), { rs: rs?.error?.message ?? rs, st });
    ordUnblockRemoval(M, "mo@orders-susp.test");
    await ordTry(cancelOrderDomain(OM.ods[1]!.od.id, actor));
    check("once fixed, cancelling that domain again removes it", (await domRow(OM.ods[1]!.od.id)).status === "cancelled" && !M.w.domains.has(md), (await domRow(OM.ods[1]!.od.id)).status);
    await retire(OM);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD3. legacy#3: a whole-order cancel with a lasting problem (pool gone, access lost)");
  {
    // (a) the failed domain's pool was hard-deleted: nothing to remove in Google
    const X = await mkLegacyPool("orders-gone", 1);
    const gdom = "orders-gone-client.test";
    const O = await mkOrder(X, [{ domain: gdom, users: ["gus", "gil"] }]);
    await executeOrderProvisioning(O.order.id); // the only seat is our operator's: both users fail
    const hd = await ordHardDelete(X.id);
    check("setup: the pool was hard-deleted, its failed domain has no pool", hd.ok === true && (await domRow(O.ods[0]!.od.id)).adminAccountId === null, hd);
    const e = await rejects(cancelOrder(O.order.id, actor));
    const d = await domRow(O.ods[0]!.od.id);
    const users = await usersOf(O.ods[0]!.od.id);
    const audit = await ordAudit(d.id, "order_domain.cancelled");
    check("(a) the order is cancelled, its pool-less domain marked cancelled, its never-created users closed", !e && (await orderRow(O.order.id)).status === "cancelled" && d.status === "cancelled" && users.every((u: any) => u.status === "deleted"), { err: e?.message, d: d.status, users: users.map((u: any) => u.status) });
    check("(a) the audit entry says nothing was removed in Google (no pool)", audit.length === 1 && /no admin pool/.test(JSON.stringify(audit[0].payload)), audit.map((a: any) => a.payload));

    // (b) the client revoked our API access (DWD) on its legacy pool
    const W = await mkLegacyPool("orders-dwd", 4);
    const wdom = "orders-dwd-client.test";
    const OW = await mkOrder(W, [{ domain: wdom, users: ["hal"] }]);
    await executeOrderProvisioning(OW.order.id);
    W.w.dwd = false;
    // (as before, I5) a legacy order is cancelled anyway; the domain is reported with what is wrong
    const rw: any = await ordTry(cancelOrder(OW.order.id, actor));
    const ew = String(rw?.notCancelled?.[0]?.error ?? rw?.error?.message ?? "");
    check("(b) lost DWD: the order is cancelled as before, and the domain's report says plainly what is wrong and what restores it", rw?.ok === true && (await orderRow(OW.order.id)).status === "cancelled" && /no longer grants our service account API access \(domain-wide delegation\)/.test(ew) && /Domain-wide delegation/.test(ew) && /Nothing was deleted/.test(ew), rw?.error?.message ?? rw);
    const ed: any = await rejects(cancelOrderDomain(OW.ods[0]!.od.id, actor));
    check("(b) the domain cancel answers 409 POOL_ACCESS (not a raw 502)", ed?.statusCode === 409 && ed?.code === "POOL_ACCESS", { status: ed?.statusCode, code: ed?.code, msg: ed?.message });
    W.w.dwd = true;
    await ordTry(cancelOrderDomain(OW.ods[0]!.od.id, actor));
    check("(b) access restored: cancelling the domain again removes it", (await domRow(OW.ods[0]!.od.id)).status === "cancelled", (await domRow(OW.ods[0]!.od.id)).status);
    await retire(OW);

    // (c) the legacy pool's admin no longer exists in Google
    const Y = await mkLegacyPool("orders-noop", 4);
    const ydom = "orders-noop-client.test";
    const OY = await mkOrder(Y, [{ domain: ydom, users: ["ida"] }]);
    await executeOrderProvisioning(OY.order.id);
    Y.w.users.delete(Y.op);
    const ry: any = await ordTry(cancelOrder(OY.order.id, actor));
    const ey = String(ry?.notCancelled?.[0]?.error ?? ry?.error?.message ?? "");
    check("(c) admin gone: the order is cancelled as before; the domain's report names the account and the fix (Impersonation email)", ry?.ok === true && /Google no longer has ops@orders-noop\.test/.test(ey) && /Impersonation email/.test(ey), ry?.error?.message ?? ry);
    await retire(OY);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD4. access#5 / seats#1: a 'failed' domain is live: project cancel includes it, a partial cancel does not idle the pool");
  {
    // (a) access#5: client-held recycled pool whose only domain is 'failed' (one user failed)
    const P = await mkRecycledPool("orders-pf", 6);
    const adom = "orders-pf-a.test";
    P.w.failNext.set(`users.insert:ava@${adom}`, 1);
    const O = await mkOrder(P, [{ domain: adom, users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(O.order.id);
    await prisma.adminAccount.update({ where: { id: P.id }, data: { projectName: "orders-proj-pf" } });
    check("setup: handed over to nora; the domain is 'failed'", (await pool(P.id)).impersonationEmail === `nora@${adom}` && (await domRow(O.ods[0]!.od.id)).status === "failed", (await domRow(O.ods[0]!.od.id)).status);
    const r: any = await ordTry(ordCancelProject("orders-proj-pf", actor));
    const d1 = await domRow(O.ods[0]!.od.id);
    check("(a) Cancel project queues the hand-back for the failed domain too", r?.ok === true && r?.migrationsQueued === 1 && d1.status === "cancelling", { r: r?.error?.message ?? r, status: d1.status });
    const t = await prisma.migrationTask.findFirst({ where: { orderDomainId: O.ods[0]!.od.id } });
    const res = t ? await runTaskUntilDone(t.id, 6) : null;
    const p1 = await pool(P.id);
    check("(a) the hand-back removes the client: nora gone, pool idle with only our operator", res?.task.status === "succeeded" && !P.w.users.has(`nora@${adom}`) && p1.isPlaceholder === true && gUsers(P.w).length === 1 && gUsers(P.w)[0] === p1.impersonationEmail, { st: res?.task.status, err: res?.task.errorMessage, g: gUsers(P.w) });
    await retire(O);

    // (b) seats#1: one order, domains A (amy) and B (bud active, bev failed); the client
    //     made joe on the sub-domain; staff cancel A only
    const Q = await mkRecycledPool("orders-vf1", 5);
    const qa = "orders-vf1-a.test";
    const qb = "orders-vf1-b.test";
    Q.w.failNext.set(`users.insert:bev@${qb}`, 1);
    const OQ = await mkOrder(Q, [
      { domain: qa, users: ["amy", "art"] },
      { domain: qb, users: ["bud", "bev"] },
    ]);
    await executeOrderProvisioning(OQ.order.id);
    await prisma.adminAccount.update({ where: { id: Q.id }, data: { projectName: "orders-proj-vf1" } });
    const joe = `joe@${Q.sub}`;
    addUser(Q.w, joe);
    check("setup: handed over to amy; B 'failed' with bud active and super admin", (await pool(Q.id)).impersonationEmail === `amy@${qa}` && (await domRow(OQ.ods[1]!.od.id)).status === "failed" && Q.w.users.get(`bud@${qb}`)?.isAdmin === true, { imp: (await pool(Q.id)).impersonationEmail, b: (await domRow(OQ.ods[1]!.od.id)).status });
    const ra: any = await ordTry(cancelOrderDomain(OQ.ods[0]!.od.id, actor));
    const ta = ra?.migrationTaskId ? await runTaskUntilDone(ra.migrationTaskId, 6) : null;
    const q1 = await pool(Q.id);
    check("(b) the hand-back of A finished", ta?.task.status === "succeeded", { st: ta?.task.status, err: ta?.task.errorMessage ?? ra?.error?.message });
    check("(b) the client still holds B: joe on the sub-domain is not deleted", Q.w.users.has(joe) && Q.w.users.has(`bud@${qb}`), gUsers(Q.w));
    check("(b) the pool is not marked idle and keeps its project", q1.isPlaceholder === false && q1.idleSince === null && q1.projectName === "orders-proj-vf1" && (await ordIsPoolEmpty(Q.id)) === false, { isPlaceholder: q1.isPlaceholder, idleSince: q1.idleSince, project: q1.projectName });
    check("(b) no pool_available entry while the client remains", (await events(Q.id, "pool_available")).length === 0, (await events(Q.id)).map((e: any) => e.eventType));
    const sq = await syncAdminLicense(Q.id);
    const licensedQ = [...Q.w.users.values()].filter((u) => u.licensed).length;
    check("(b) the seat count matches Google (our restored admin's seat counted)", sq.used === licensedQ, { sync: sq, google: licensedQ });
    const rp: any = await ordTry(ordCancelProject("orders-proj-vf1", actor));
    check("(b) Cancel project still finds the pool and removes the client's failed domain B", rp?.ok === true && rp.domainsCancelled + rp.migrationsQueued === 1, rp?.error?.message ?? rp);
    for (const tk of await prisma.migrationTask.findMany({ where: { adminAccountId: Q.id, status: { in: ["pending", "running", "waiting"] } } })) await runTaskUntilDone(tk.id, 6);
    const q2 = await pool(Q.id);
    check("(b) then the pool is idle with only our operator", q2.isPlaceholder === true && gUsers(Q.w).join() === q2.impersonationEmail && (await domRow(OQ.ods[1]!.od.id)).status === "cancelled", { g: gUsers(Q.w), b: (await domRow(OQ.ods[1]!.od.id)).status });
    await retire(OQ);

    // (c) a legacy pool keeps the previous build's rule (I5, re-check r1): a 'failed' domain
    //     does not keep it from being marked idle after a partial cancel
    const L = await mkLegacyPool("orders-vf4", 6);
    const la = "orders-vf4-a.test";
    const lb = "orders-vf4-b.test";
    L.w.failNext.set(`users.insert:bo@${lb}`, 1);
    const OL = await mkOrder(L, [
      { domain: la, users: ["ann"] },
      { domain: lb, users: ["bea", "bo"] },
    ]);
    await executeOrderProvisioning(OL.order.id);
    await prisma.adminAccount.update({ where: { id: L.id }, data: { projectName: "orders-proj-vf4" } });
    await ordTry(cancelOrderDomain(OL.ods[0]!.od.id, actor));
    const l1 = await pool(L.id);
    check("(c) legacy (as before): with only a 'failed' domain left the pool is marked idle and leaves its project", (await domRow(OL.ods[1]!.od.id)).status === "failed" && l1.idleSince !== null && l1.projectName === null, { b: (await domRow(OL.ods[1]!.od.id)).status, idleSince: l1.idleSince, project: l1.projectName });
    await retire(OL);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD5. deploy#5: a cancel meeting busy pools answers within one shared lock wait, naming the busy domains");
  {
    const A = await mkRecycledPool("orders-busya", 4);
    const B = await mkRecycledPool("orders-busyb", 4);
    const ad = "orders-busya-client.test";
    const bd = "orders-busyb-client.test";
    const O = await mkOrder(A, [{ domain: ad, users: ["kim"] }]);
    B.w.domains.set(bd, { domainName: bd, isPrimary: false, verified: true });
    const odB = await prisma.orderDomain.create({
      data: { orderId: O.order.id, domain: bd, adminAccountId: B.id, seatsRequested: 1, status: "pending_provision" },
    });
    await prisma.orderUser.create({
      data: { orderId: O.order.id, orderDomainId: odB.id, adminAccountId: B.id, emailPrefix: "lee", email: `lee@${bd}`, fullName: "Lee Test", givenName: "Lee", familyName: "Test", isWorkspaceAdmin: true, status: "pending" },
    });
    await prisma.adminAccount.updateMany({ where: { id: { in: [A.id, B.id] } }, data: { isPlaceholder: false, idleSince: null } });
    // a placement in the worker holds both pools' locks
    await redis.set(`pool-lock:${A.id}`, "orders-worker-placement", "PX", 120_000);
    await redis.set(`pool-lock:${B.id}`, "orders-worker-placement", "PX", 120_000);
    const budget = Math.min(ordLockWait, 8_000);
    const t0 = Date.now();
    const e = await rejects(cancelOrder(O.order.id, actor));
    const ms = Date.now() - t0;
    info("ORD5 whole-order cancel, 2 domains on 2 busy pools", { ms, budget, lockWait: ordLockWait, error: e?.message });
    check("the answer comes after one shared wait, well within the dashboard's 30 s", ms < budget + 2_000 && ms < 30_000, { ms, budget });
    check("it names both busy domains and says to try again shortly; the order is not cancelled", !!e && e.message.includes(ad) && e.message.includes(bd) && /Try again in a minute/.test(e.message) && (await orderRow(O.order.id)).status !== "cancelled", e?.message);
    await redis.del(`pool-lock:${A.id}`, `pool-lock:${B.id}`);
    const ok: any = await ordTry(cancelOrder(O.order.id, actor));
    check("once the pools are free, the cancel finishes", ok?.ok === true && (await orderRow(O.order.id)).status === "cancelled", ok?.error?.message ?? ok);
    await retire(O);

    // (b) staff press Cancel again while the first cancel still holds the pool: the second
    //     one waits, then finds the domain already queued and does nothing twice
    const C = await mkRecycledPool("orders-twice", 4);
    const cd = "orders-twice-client.test";
    const OC = await mkOrder(C, [{ domain: cd, users: ["max"] }]);
    await prisma.adminAccount.update({ where: { id: C.id }, data: { isPlaceholder: false, idleSince: null } });
    await redis.set(`pool-lock:${C.id}`, "orders-first-cancel", "PX", 60_000);
    const m = mark();
    const second = ordTry(cancelOrderDomain(OC.ods[0]!.od.id, actor));
    await ordSleep(300);
    // meanwhile the first cancel queued the domain's recycle and let go of the pool
    const first = await enqueueSoloMigration({ adminAccountId: C.id, orderDomainId: OC.ods[0]!.od.id, clientDomain: cd });
    await prisma.orderDomain.update({ where: { id: OC.ods[0]!.od.id }, data: { status: "cancelling" } });
    await redis.del(`pool-lock:${C.id}`);
    const r2: any = await second;
    const tasks = await prisma.migrationTask.count({ where: { orderDomainId: OC.ods[0]!.od.id } });
    const calls = ordCallsOf(since(m), [C.op, cd]);
    check("(b) the second cancel finds the domain queued: same task, no second one, no Google call", r2?.deferred === true && r2?.migrationTaskId === first.id && tasks === 1 && calls.length === 0, { r2: r2?.error?.message ?? r2, tasks, calls });
    await prisma.migrationTask.update({ where: { id: first.id }, data: { status: "succeeded", finishedAt: new Date() } });
    await retire(OC);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD6. resume#5: a provisioning job that read the pool before a hand-over re-reads it instead of failing the domain");
  {
    const P = await mkRecycledPool("orders-race", 5, { newTokenWait: 1 });
    const A = "orders-race-a.test";
    const B = "orders-race-b.test";
    const O1 = await mkOrder(P, [{ domain: A, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O1.order.id); // nora not usable yet: the hand-over waits
    check("setup: placement 1 waits for nora, our operator in charge", (await pool(P.id)).impersonationEmail === P.op);
    const O2 = await mkOrder(P, [{ domain: B, users: ["zed"], addToGoogle: false }]);
    // order 2's job reads the pool, then stalls before its first Google call
    const origAdmin = google.admin;
    let reached = false;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    google.admin = (opts: any) => {
      const api = origAdmin(opts);
      const subject = lc(opts?.auth?.subject);
      const get = api.domains.get;
      api.domains.get = async (p: any) => {
        if (!reached && lc(p?.domainName) === B && subject === P.op) {
          reached = true;
          await gate;
        }
        return get(p);
      };
      return api;
    };
    try {
      const job = executeOrderProvisioning(O2.order.id).then(() => "done", (e: any) => `threw: ${e?.message}`);
      for (let i = 0; i < 200 && !reached; i++) await ordSleep(25);
      check("setup: order 2's job is about to call Google as our operator", reached);
      // [re-check round 2, P3: on a recycled pool a job adds its domain under the pool's lock
      // (a cancel removes domains under it), so a hand-over can no longer run while the job
      // is in the middle of adding it: the sweep finds the pool busy and hands it over on
      // its next run]
      await sweepPendingVerifications(); // nora works now, but the job holds the pool while it adds B
      check("the sweep does not hand the pool over while the job adds its domain (the pool is busy)", (await pool(P.id)).impersonationEmail === P.op && P.w.users.has(P.op), (await pool(P.id)).impersonationEmail);
      open();
      const outcome = await job;
      const dB = await domRow(O2.ods[0]!.od.id);
      check("order 2's domain is not failed: added", outcome === "done" && dB.status !== "failed" && P.w.domains.has(B), { outcome, status: dB.status, err: dB.verifyLastError, inGoogle: P.w.domains.has(B) });
      await sweepPendingVerifications();
      check("the next sweep hands the pool over to nora and deletes our operator", (await pool(P.id)).impersonationEmail === `nora@${A}` && !P.w.users.has(P.op), (await pool(P.id)).impersonationEmail);
    } finally {
      google.admin = origAdmin;
    }
    await retire(O1);
    await retire(O2);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD7. google#2: a user Google refuses for lack of a license it has not released yet waits and is retried");
  {
    // (a) the hand-over deletes our operator; Google keeps its license a while
    const P = await mkRecycledPool("orders-lic", 3);
    const dom = "orders-lic-client.test";
    // created in this order: nora (the client's admin), liam, zoe
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "zoe"] }]);
    const origAdmin = google.admin;
    google.admin = (opts: any) => {
      const api = origAdmin(opts);
      const del = api.users.delete;
      api.users.delete = async (p: any) => {
        const r = await del(p);
        if (lc(p?.userKey) === P.op) P.w.seats -= 1; // its license is released later
        return r;
      };
      return api;
    };
    try {
      await ordTry(executeOrderProvisioning(O.order.id));
    } finally {
      google.admin = origAdmin;
    }
    const zoe = O.ods[0]!.users[2];
    const z1 = await userRow(zoe.id);
    check("setup: handed over to nora, our operator deleted, Google refused zoe", (await pool(P.id)).impersonationEmail === `nora@${dom}` && !P.w.users.has(P.op) && !P.w.users.has(`zoe@${dom}`), { imp: (await pool(P.id)).impersonationEmail, g: gUsers(P.w) });
    check("(a) zoe waits (pending), with a plain reason: Google is still releasing a seat, tried again every few minutes", z1.status === "pending" && /not yet released the seat/.test(z1.errorMessage ?? "") && /every few minutes/.test(z1.errorMessage ?? ""), [z1.status, z1.errorMessage]);
    check("(a) the domain keeps provisioning (not failed)", (await domRow(O.ods[0]!.od.id)).status === "provisioning", (await domRow(O.ods[0]!.od.id)).status);
    await sweepPendingVerifications();
    check("(a) a sweep before Google releases it: still waiting, not failed", (await userRow(zoe.id)).status === "pending", (await userRow(zoe.id)).status);
    P.w.seats = 3; // Google released the license
    await sweepPendingVerifications();
    const z2 = await userRow(zoe.id);
    check("(a) once released, the sweep creates zoe: user, domain and order active", z2.status === "active" && (await domRow(O.ods[0]!.od.id)).status === "active" && (await orderRow(O.order.id)).status === "active", [z2.status, z2.errorMessage]);
    await retire(O);

    // (b) a pool recycled a moment ago: Google still holds the previous client's licenses
    const R = await mkRecycledPool("orders-lic7", 3);
    R.w.seats = 1;
    await prisma.adminPoolEvent.create({ data: { adminAccountId: R.id, eventType: "pool_available", detail: "All clients cancelled — pool returned to the available pool." } });
    const rdom = "orders-lic7-client.test";
    const OR = await mkOrder(R, [{ domain: rdom, users: ["zed", "yan"] }]);
    await executeOrderProvisioning(OR.order.id);
    const us = await usersOf(OR.ods[0]!.od.id);
    check("(b) the client's admin and the rest wait for the seats (not 'failed', not 'admin not in Google')", us.every((u: any) => u.status === "pending" && /not yet released the seat/.test(u.errorMessage ?? "")) && (await pool(R.id)).impersonationEmail === R.op, us.map((u: any) => [u.email, u.status, u.errorMessage]));
    R.w.seats = 3;
    await sweepPendingVerifications();
    const us2 = await usersOf(OR.ods[0]!.od.id);
    check("(b) once released, the sweep creates them and hands the pool over", us2.every((u: any) => u.status === "active") && (await pool(R.id)).impersonationEmail === `zed@${rdom}`, us2.map((u: any) => [u.email, u.status, u.errorMessage]));
    await retire(OR);

    // (c) nothing was deleted lately: a refusal for lack of a license means the seat count is off
    const S = await mkRecycledPool("orders-licold", 4);
    const sa = "orders-licold-a.test";
    const sb = "orders-licold-b.test";
    const OS1 = await mkOrder(S, [{ domain: sa, users: ["kim"] }]);
    await executeOrderProvisioning(OS1.order.id);
    check("setup: handed over to kim", (await pool(S.id)).impersonationEmail === `kim@${sa}`);
    const old = new Date(Date.now() - 2 * 86400_000);
    await prisma.adminPoolEvent.updateMany({ where: { adminAccountId: S.id }, data: { createdAt: old } });
    S.w.seats = 2; // Google has 2 seats, the pool record says 4
    const OS2 = await mkOrder(S, [{ domain: sb, users: ["kai", "kit"] }]);
    await executeOrderProvisioning(OS2.order.id);
    const kit = (await usersOf(OS2.ods[0]!.od.id)).find((u: any) => u.email === `kit@${sb}`);
    check("(c) the refused user fails with what to check (the seat count), not Google's bare text", kit?.status === "failed" && /Check the subscription's seat count/.test(kit?.errorMessage ?? ""), [kit?.status, kit?.errorMessage]);
    await retire(OS1);
    await retire(OS2);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("ORD8. access#1: our operator, back beside the client's admin after a partial cancel, is deleted by the client; then the rest is cancelled");
  {
    const P = await mkRecycledPool("orders-a1b", 6);
    const A = "orders-a1b-a.test";
    const B = "orders-a1b-b.test";
    const O = await mkOrder(P, [
      { domain: A, users: ["nora", "liam"] },
      { domain: B, users: ["bob"] },
    ]);
    await executeOrderProvisioning(O.order.id);
    const rb: any = await ordTry(cancelOrderDomain(O.ods[1]!.od.id, actor));
    if (rb?.migrationTaskId) await runTaskUntilDone(rb.migrationTaskId, 6);
    const opNow = (await pool(P.id)).impersonationEmail;
    check("setup: partial cancel done, our operator in charge beside nora", opNow.endsWith(`@${P.sub}`) && P.w.users.get(`nora@${A}`)?.isAdmin === true, opNow);
    P.w.users.delete(opNow); // the client deletes our operator in the Admin console
    const r: any = await ordTry(cancelOrderDomain(O.ods[0]!.od.id, actor));
    const p1 = await pool(P.id);
    check("the cancel goes through the client's working admin: a hand-back is queued", r?.deferred === true && !!r?.migrationTaskId && p1.impersonationEmail === `nora@${A}` && (await domRow(O.ods[0]!.od.id)).status === "cancelling", { r: r?.error ? `${r.error.statusCode} ${r.error.message}` : r, imp: p1.impersonationEmail });
    const t = r?.migrationTaskId ? await runTaskUntilDone(r.migrationTaskId, 8) : null;
    const p2 = await pool(P.id);
    check("the hand-back brings a fresh operator of ours back, removes the client, pool idle", t?.task.status === "succeeded" && p2.isPlaceholder === true && p2.impersonationEmail.endsWith(`@${P.sub}`) && gUsers(P.w).join() === p2.impersonationEmail && P.w.users.get(p2.impersonationEmail)?.password === p2.password, { st: t?.task.status, err: t?.task.errorMessage, g: gUsers(P.w), imp: p2.impersonationEmail });
    await retire(O);

    // no admin of the client works either: a plain error, nothing deleted, nothing queued
    const Q = await mkRecycledPool("orders-a1c", 6);
    const QA = "orders-a1c-a.test";
    const QB = "orders-a1c-b.test";
    const OQ = await mkOrder(Q, [
      { domain: QA, users: ["nell", "lars"] },
      { domain: QB, users: ["bea"] },
    ]);
    await executeOrderProvisioning(OQ.order.id);
    const rq: any = await ordTry(cancelOrderDomain(OQ.ods[1]!.od.id, actor));
    if (rq?.migrationTaskId) await runTaskUntilDone(rq.migrationTaskId, 6);
    const opQ = (await pool(Q.id)).impersonationEmail;
    Q.w.users.delete(opQ);
    Q.w.users.get(`nell@${QA}`)!.isAdmin = false; // the client's admin lost its role too
    const m = mark();
    const e: any = await rejects(cancelOrderDomain(OQ.ods[0]!.od.id, actor));
    const writes = since(m).filter((x) => /^users\.(insert|delete|makeAdmin|update)|^domains\.delete/.test(x));
    check("no working admin at all: 409 in plain words naming the client admin tried; nothing deleted, nothing queued", e?.statusCode === 409 && /No admin of the client works either/.test(e?.message ?? "") && e.message.includes(`nell@${QA}`) && /Nothing was deleted/.test(e?.message ?? "") && writes.length === 0 && (await prisma.migrationTask.count({ where: { adminAccountId: Q.id, status: { in: ["pending", "running", "waiting"] } } })) === 0, { status: e?.statusCode, msg: e?.message, writes });
    await retire(OQ);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ── integrated sections of the handover fixer ──
// ═════════════════════════════════════════════════════════════════════════════
// "handover" fixer: the hand-over's state lives on the pool row (crash-safe removal of
// our operator), journal markers are not swallowed, a lost pool lock stops its holder,
// and the pool sweep hands a pool over again after a partial cancel.
// Items: resume#1, deploy#4, access#4, resume#2, resume#3, access#1 (part 1).
// Self-contained block: paste just before the final summary of the QA harness.
// ═════════════════════════════════════════════════════════════════════════════
{
  const ho = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
  const hoLock = await import(`${SRC}/lib/redisLock.ts`);
  const hoSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const hoEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  async function hoWaitFor(cond: () => boolean | Promise<boolean>, ms = 15000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await cond()) return true;
      await hoSleep(10);
    }
    return false;
  }
  // Fake-Google hooks (pass-through unless a hook matches "<call> <target> by <actor>"):
  //   hang      the call never returns: the process died there
  //   netfail   fails like a dropped connection (no HTTP status; callGoogleApi does not retry it)
  //   gate      waits for `gate` before the call (gateBefore) or after it (gateAfter)
  type HoMode = "hang" | "netfail" | "gateBefore" | "gateAfter";
  interface HoHook { re: RegExp; mode: HoMode; times: number; gate?: Promise<void> }
  const hoHooks: HoHook[] = [];
  const hoOrigAdmin = google.admin;
  google.admin = (opts: any) => {
    const real = hoOrigAdmin(opts);
    const subject = lc(opts?.auth?.subject);
    const wrap = (label: (p: any) => string, fn: (p: any) => Promise<any>) => async (p: any) => {
      const key = `${label(p)} by ${subject}`;
      const h = hoHooks.find((x) => x.times > 0 && x.re.test(key));
      if (!h) return fn(p);
      h.times -= 1;
      if (h.mode === "hang") {
        calls.push(`HO-HANG ${key}`);
        return new Promise(() => {});
      }
      if (h.mode === "netfail") {
        calls.push(`HO-NETFAIL ${key}`);
        throw Object.assign(new Error("request to https://admin.googleapis.com failed, reason: read ECONNRESET"), { code: "ECONNRESET" });
      }
      if (h.mode === "gateBefore") {
        calls.push(`HO-GATE ${key}`);
        await h.gate;
        return fn(p);
      }
      const r = await fn(p);
      calls.push(`HO-GATE(after) ${key}`);
      await h.gate;
      return r;
    };
    const u = real.users;
    return {
      ...real,
      users: {
        ...u,
        get: wrap((p) => `users.get ${lc(p.userKey)}`, u.get),
        delete: wrap((p) => `users.delete ${lc(p.userKey)}`, u.delete),
        makeAdmin: wrap((p) => `users.makeAdmin(${p.requestBody?.status === true}) ${lc(p.userKey)}`, u.makeAdmin),
      },
    };
  };
  const hoGate = () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    return { gate, open };
  };
  const hoUsers = async (odId: string) => (await usersOf(odId)).map((u: any) => [u.email, u.status, (u.errorMessage ?? "").slice(0, 140)]);
  const hoTypes = async (id: string) => (await events(id)).map((e: any) => e.eventType);
  const hoWrites = (c: string[]) => c.filter((x) => /^users\.(insert|delete|makeAdmin)/.test(x));
  /** Start a placement, wait until it hangs at the hooked call, then let its lock lapse (the dead holder's lease runs out). */
  async function hoKillAt(P: Pool, O: Made, re: RegExp): Promise<boolean> {
    hoHooks.push({ re, mode: "hang", times: 1 });
    const m = calls.length;
    void executeOrderProvisioning(O.order.id);
    const fired = await hoWaitFor(() => calls.slice(m).some((c) => c.startsWith("HO-HANG")));
    await redis.del(`pool-lock:${P.id}`);
    return fired;
  }

  // ───────────────────────────────────────────────────────────────────────────
  for (const variant of ["demote", "delete"] as const) {
    section(`HO1${variant === "demote" ? "a" : "b"}. resume#1/deploy#4/access#4: the hand-over dies at our operator's ${variant}, right after the switch; a user waits for its seat`);
    const P = await mkRecycledPool(`handover-kill${variant}`, 3);
    const dom = `handover-kill${variant}-client.test`;
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    const opId = P.w.users.get(P.op)!.id;
    const call = variant === "demote" ? `users\\.makeAdmin\\(false\\) ${hoEsc(P.op)}` : `users\\.delete ${hoEsc(P.op)}`;
    const fired = await hoKillAt(P, O, new RegExp(`^${call} by ${hoEsc(nora)}$`));
    const p0 = await pool(P.id);
    check("setup: the process died right after the switch (runs as nora; our operator still in Google)", fired && p0.impersonationEmail === nora && P.w.users.has(P.op), { fired, imp: p0.impersonationEmail, g: gUsers(P.w) });
    check("the switch wrote the pending removal and our operator's Google id in the same update", p0.operatorRemovalPending === true && p0.operatorGoogleId === opId, { pending: p0.operatorRemovalPending, id: p0.operatorGoogleId, opId });
    const sw: any[] = [];
    for (let i = 0; i < 3 && P.w.users.has(P.op); i++) sw.push(await sweepPendingVerifications());
    sw.push(await sweepPendingVerifications());
    const p1 = await pool(P.id);
    const us = await usersOf(O.ods[0]!.od.id);
    check(
      "the next sweep deletes our operator (same Google id), then creates the user that waited for its seat",
      !P.w.users.has(P.op) && us.every((u: any) => u.status === "active") && p1.impersonationEmail === nora && p1.operatorRemovalPending === false,
      { opInGoogle: P.w.users.has(P.op), users: await hoUsers(O.ods[0]!.od.id), sw: sw.map((s) => [s.operatorsRemoved, s.resumed]), pending: p1.operatorRemovalPending },
    );
    check("journal: operator_removed once; Google has exactly the 3 client users", (await events(P.id, "operator_removed")).length === 1 && gUsers(P.w).length === 3, { ev: await hoTypes(P.id), g: gUsers(P.w) });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO1c. resume#1 (VF1c): every user fits, the hand-over dies at our operator's demote: the sweep still removes it");
  {
    const P = await mkRecycledPool("handover-killfit", 4);
    const dom = "handover-killfit-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam"] }]);
    const fired = await hoKillAt(P, O, new RegExp(`^users\\.makeAdmin\\(false\\) ${hoEsc(P.op)} by ${hoEsc(nora)}$`));
    check("setup: killed after the switch; nothing pending", fired && (await pool(P.id)).impersonationEmail === nora && (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active"));
    const s1 = await sweepPendingVerifications();
    const gone = !P.w.users.has(P.op);
    const m = calls.length;
    const s2 = await sweepPendingVerifications();
    const p = await pool(P.id);
    check(
      "the sweep visits the pool (pending removal on the row) and deletes our operator; a later sweep has nothing to do there",
      gone && p.operatorRemovalPending === false && licensedCount(P.w) === 2 && (await events(P.id, "operator_removed")).length === 1 && hoWrites(since(m)).filter((x) => x.includes(dom) || x.includes(P.op)).length === 0,
      { s1, s2, g: gUsers(P.w), pending: p.operatorRemovalPending, ev: await hoTypes(P.id) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO1d. resume#1 (VF2), no crash: dropped connections on the demote and on a read of our operator during the hand-over");
  {
    const P = await mkRecycledPool("handover-blip", 3);
    const dom = "handover-blip-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    hoHooks.push({ re: new RegExp(`^users\\.makeAdmin\\(false\\) ${hoEsc(P.op)} by ${hoEsc(nora)}$`), mode: "netfail", times: 1 });
    hoHooks.push({ re: new RegExp(`^users\\.get ${hoEsc(P.op)} by ${hoEsc(nora)}$`), mode: "netfail", times: 1 });
    await executeOrderProvisioning(O.order.id);
    const sw: any[] = [];
    for (let i = 0; i < 4 && (P.w.users.has(P.op) || (await usersOf(O.ods[0]!.od.id)).some((u: any) => u.status !== "active")); i++) sw.push(await sweepPendingVerifications());
    const p = await pool(P.id);
    check(
      "within a few sweeps: handed over to nora, our operator deleted, every user active, nothing pending",
      p.impersonationEmail === nora && !P.w.users.has(P.op) && (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active") && p.operatorRemovalPending === false,
      { imp: p.impersonationEmail, opInGoogle: P.w.users.has(P.op), users: await hoUsers(O.ods[0]!.od.id), sw: sw.map((s) => [s.handedOver, s.operatorsRemoved, s.resumed]), ev: await hoTypes(P.id) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO2. resume#2 (D1): a second client admin wait on the same pool the same day is journaled and finished");
  {
    const P = await mkRecycledPool("handover-dedup", 4, { newTokenWait: 1 });
    const dom = "handover-dedup-client.test";
    const nora = `nora@${dom}`;
    const O1 = await mkOrder(P, [{ domain: dom, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O1.order.id);
    for (let i = 0; i < 3 && (await pool(P.id)).impersonationEmail === P.op; i++) await sweepPendingVerifications();
    const r: any = await cancelOrderDomain(O1.ods[0]!.od.id, actor);
    const t = await runTaskUntilDone(r.migrationTaskId, 8);
    check("cycle 1: waited, handed over by the sweep, cancelled and handed back; pool idle", t.task.status === "succeeded" && (await pool(P.id)).isPlaceholder === true && (await pool(P.id)).impersonationEmail === P.op, { st: t.task.status, err: t.task.errorMessage });
    await retire(O1);
    const O2 = await mkOrder(P, [{ domain: dom, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O2.order.id);
    const waits = await events(P.id, "client_admin_waiting");
    check("cycle 2: the identical wait is journaled again (not swallowed by cycle 1's entry)", waits.length === 2, waits.map((e: any) => e.detail));
    const sw: any[] = [];
    for (let i = 0; i < 4 && (await pool(P.id)).impersonationEmail === P.op; i++) sw.push(await sweepPendingVerifications());
    const p = await pool(P.id);
    check("cycle 2: once nora works, a sweep hands over and deletes our operator", p.impersonationEmail === nora && !P.w.users.has(P.op) && sw.length >= 1 && (await events(P.id, "operator_handed_over")).length === 2, { imp: p.impersonationEmail, sw: sw.map((s) => [s.handedOver, s.resumed]), g: gUsers(P.w) });
    await retire(O2);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO2b. resume#2 (D4): a second client whose hand-over fails the delete the same way: journaled, and the sweep finishes it");
  {
    const P = await mkRecycledPool("handover-dedup4", 4);
    const domA = "handover-dedup4-a.test";
    const domB = "handover-dedup4-b.test";
    const O1 = await mkOrder(P, [{ domain: domA, users: ["nora", "liam"] }]);
    P.w.failNext.set(`users.delete:${P.op}`, 2);
    await executeOrderProvisioning(O1.order.id);
    await sweepPendingVerifications();
    check("cycle 1: handed over; the leftover operator removed by the sweep", (await pool(P.id)).impersonationEmail === `nora@${domA}` && !P.w.users.has(P.op));
    const r: any = await cancelOrderDomain(O1.ods[0]!.od.id, actor);
    const t = await runTaskUntilDone(r.migrationTaskId, 8);
    check("cycle 1: handed back; our operator back at the same address", t.task.status === "succeeded" && (await pool(P.id)).impersonationEmail === P.op, { st: t.task.status, err: t.task.errorMessage });
    await retire(O1);
    const O2 = await mkOrder(P, [{ domain: domB, users: ["zoe", "max", "kim", "lee"] }]);
    P.w.failNext.set(`users.delete:${P.op}`, 2);
    await executeOrderProvisioning(O2.order.id);
    check("cycle 2: the same failure is journaled again", (await events(P.id, "operator_remove_failed")).length === 2, (await events(P.id, "operator_remove_failed")).map((e: any) => e.detail));
    const sw: any[] = [];
    for (let i = 0; i < 3 && (P.w.users.has(P.op) || (await usersOf(O2.ods[0]!.od.id)).some((u: any) => u.status !== "active")); i++) sw.push(await sweepPendingVerifications());
    check(
      "cycle 2: the sweep deletes the operator left behind, then creates the user that waited for its seat",
      !P.w.users.has(P.op) && (await usersOf(O2.ods[0]!.od.id)).every((u: any) => u.status === "active") && sw.length >= 1 && (await pool(P.id)).operatorRemovalPending === false,
      { opInGoogle: P.w.users.has(P.op), users: await hoUsers(O2.ods[0]!.od.id), sw: sw.map((s) => [s.operatorsRemoved, s.resumed]) },
    );
    await retire(O2);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO3a. resume#3: a holder that lost the pool lock is stopped by assertPoolLockHeld; the lease says it is lost");
  {
    const P = await mkRecycledPool("handover-lease", 3);
    const key = `pool-lock:${P.id}`;
    const hasApi = typeof (ho as any).assertPoolLockHeld === "function";
    check("assertPoolLockHeld exists", hasApi);
    if (hasApi) {
      const ok = await ho.withPoolLock(P.id, async () => {
        await (ho as any).assertPoolLockHeld(P.id);
        return "done";
      });
      let after = "not reached";
      const dropped = await ho.withPoolLock(P.id, async () => {
        await redis.del(key); // Redis lost the key
        await (ho as any).assertPoolLockHeld(P.id);
        after = "reached";
        return "done";
      });
      const taken = await ho.withPoolLock(P.id, async () => {
        await redis.set(key, "another-job", "PX", 60_000); // another job took it meanwhile
        await (ho as any).assertPoolLockHeld(P.id);
        return "done";
      });
      const othersKey = await redis.get(key);
      await redis.del(key);
      check(
        "held: goes on; lost or taken: stops before its next step and reports busy; never frees another job's lock",
        (ok as any).acquired === true && (ok as any).value === "done" && (dropped as any).acquired === false && after === "not reached" && (taken as any).acquired === false && othersKey === "another-job",
        { ok, dropped, after, taken, othersKey },
      );
      const lkey = `handover-lease-${Date.now()}`;
      let aborted = false;
      const r = await hoLock.withRedisLock(
        lkey,
        async (lease: any) => {
          await redis.set(lkey, "another-job", "PX", 60_000);
          await hoSleep(700);
          aborted = lease?.signal?.aborted === true;
          return lease?.stillHeld ? await lease.stillHeld() : true;
        },
        { leaseMs: 600 },
      );
      await redis.del(lkey);
      check("a renewal that finds another token aborts the lease's signal; stillHeld() is false", aborted && (r as any).value === false, { aborted, r });
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO3b. resume#3: the placement loses its lock between the probe and the switch (another job holds it now): no switch, nothing deleted");
  {
    const P = await mkRecycledPool("handover-leaselost", 3);
    const dom = "handover-leaselost-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    const odId = O.ods[0]!.od.id;
    await prisma.orderDomain.update({ where: { id: odId }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
    const g = hoGate();
    hoHooks.push({ re: new RegExp(`^users\\.get ${hoEsc(nora)} by ${hoEsc(nora)}$`), mode: "gateAfter", times: 1, gate: g.gate });
    const m = calls.length;
    const placing = provisionUsersForDomain(odId).then((r: any) => r, (e: any) => ({ threw: e?.message }));
    const gated = await hoWaitFor(() => calls.slice(m).some((c) => c === `HO-GATE(after) users.get ${nora} by ${nora}`));
    await redis.set(`pool-lock:${P.id}`, "another-job", "PX", 60_000);
    g.open();
    const res: any = await placing;
    await redis.del(`pool-lock:${P.id}`);
    const p = await pool(P.id);
    check(
      "the placement stops at the switch: the pool still runs through our operator, which is untouched; the result says another job holds the pool",
      gated && p.impersonationEmail === P.op && P.w.users.get(P.op)?.isAdmin === true && !any(since(m), new RegExp(`^users\\.(delete|makeAdmin\\(false\\)) ${hoEsc(P.op)}`)) && res?.busy === true && p.operatorRemovalPending === false,
      { gated, res, imp: p.impersonationEmail, writes: hoWrites(since(m)) },
    );
    const sw = await sweepPendingVerifications();
    check("the next sweep finishes the placement normally", (await pool(P.id)).impersonationEmail === nora && !P.w.users.has(P.op) && (await usersOf(odId)).every((u: any) => u.status === "active"), { sw, users: await hoUsers(odId) });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO3c. resume#3 (RV4/L1): the lock key is lost after the probe and staff cancel the domain inline; the placement resumes");
  {
    const P = await mkRecycledPool("handover-rv4", 3);
    const dom = "handover-rv4-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    const g = hoGate();
    hoHooks.push({ re: new RegExp(`^users\\.get ${hoEsc(nora)} by ${hoEsc(nora)}$`), mode: "gateAfter", times: 1, gate: g.gate });
    const m = calls.length;
    const placing = executeOrderProvisioning(O.order.id).then(() => "done", (e: any) => `threw: ${e?.message}`);
    await hoWaitFor(() => calls.slice(m).some((c) => c === `HO-GATE(after) users.get ${nora} by ${nora}`));
    await redis.del(`pool-lock:${P.id}`); // Redis lost the key
    const cancel: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((e: any) => ({ threw: e.message }));
    g.open();
    await placing;
    const p = await pool(P.id);
    check(
      "the pool runs through an account Google has (our operator) and is idle; our operator untouched",
      cancel?.ok === true && P.w.users.has(p.impersonationEmail) && p.impersonationEmail === P.op && p.isPlaceholder === true && P.w.users.get(P.op)?.isAdmin === true && p.operatorRemovalPending === false,
      { cancel, imp: p.impersonationEmail, isPlaceholder: p.isPlaceholder, g: gUsers(P.w) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO3d. resume#3: the switch is a compare-and-set: a caller holding a stale pool (idle meanwhile) changes nothing");
  {
    const P = await mkRecycledPool("handover-cas", 3, { newTokenWait: 5 });
    const dom = "handover-cas-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(O.order.id); // nora created, not usable yet
    P.w.users.get(nora)!.tokenWait = 0;
    const stale = await pool(P.id);
    await prisma.adminAccount.update({ where: { id: P.id }, data: { idleSince: new Date() } }); // as a cancel marks it
    const m = calls.length;
    const r = await ho.withPoolLock(P.id, () => ho.handOverPool(stale as any, nora));
    const p = await pool(P.id);
    check(
      "no switch and nothing deleted; handOverPool says it did not hand over",
      p.impersonationEmail === P.op && P.w.users.has(P.op) && !any(since(m), /^users\.(delete|makeAdmin\(false\)) /) && (r as any).value?.handedOver === false,
      { r, imp: p.impersonationEmail, writes: hoWrites(since(m)) },
    );
    await prisma.order.update({ where: { id: O.order.id }, data: { status: "cancelled" } }); // keep later sweeps off this pool
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO3e. resume#3 safety net: the client's admin is deleted right after the switch (a cancel that ran meanwhile): the pool goes back to our operator");
  {
    const P = await mkRecycledPool("handover-revert", 3);
    const dom = "handover-revert-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    const g = hoGate();
    hoHooks.push({ re: new RegExp(`^users\\.makeAdmin\\(false\\) ${hoEsc(P.op)} by ${hoEsc(nora)}$`), mode: "gateBefore", times: 1, gate: g.gate });
    const m = calls.length;
    const placing = executeOrderProvisioning(O.order.id).then(() => "done", (e: any) => `threw: ${e?.message}`);
    await hoWaitFor(() => calls.slice(m).some((c) => c.startsWith("HO-GATE users.makeAdmin(false)")));
    P.w.users.delete(nora);
    g.open();
    const res = await placing;
    const p = await pool(P.id);
    check(
      "the pool runs through our operator again (still a super admin), nothing deleted; journal handover_reverted",
      res === "done" && p.impersonationEmail === P.op && P.w.users.get(P.op)?.isAdmin === true && p.operatorRemovalPending === false && (await events(P.id, "handover_reverted")).length === 1,
      { res, imp: p.impersonationEmail, op: P.w.users.get(P.op), ev: await hoTypes(P.id) },
    );
    const a: any = await auditPool(P.id);
    check("the audit can act through the pool again", a.accessStatus === "ok", a);
    await prisma.order.update({ where: { id: O.order.id }, data: { status: "cancelled" } }); // keep later sweeps off this pool
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO4. access#1 part 1: after a partial cancel the sweep hands the pool to the client's admin again; the final cancel is a hand-back");
  {
    const P = await mkRecycledPool("handover-partial", 6);
    const domA = "handover-partial-a.test";
    const nora = `nora@${domA}`;
    const O = await mkOrder(P, [{ domain: domA, users: ["nora", "liam"] }, { domain: "handover-partial-b.test", users: ["bob"] }]);
    await executeOrderProvisioning(O.order.id);
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    const t = await runTaskUntilDone(r.migrationTaskId, 8);
    const p0 = await pool(P.id);
    check("setup: B handed back; our operator runs the pool beside nora", t.task.status === "succeeded" && p0.impersonationEmail.endsWith(`@${P.sub}`) && P.w.users.get(nora)?.isAdmin === true, { st: t.task.status, imp: p0.impersonationEmail });
    const op = p0.impersonationEmail;
    const s = await sweepPendingVerifications();
    const p1 = await pool(P.id);
    check(
      "the sweep hands the pool to nora again and deletes our operator (its seat is the client's again)",
      p1.impersonationEmail === nora && !P.w.users.has(op) && p1.operatorRemovalPending === false && p1.placeholderEmail === op && (await events(P.id, "operator_handed_over")).length === 2,
      { s, imp: p1.impersonationEmail, g: gUsers(P.w) },
    );
    const m2 = calls.length;
    await sweepPendingVerifications();
    check("a later sweep does nothing on this pool", hoWrites(since(m2)).filter((x) => x.includes("handover-partial-") || x.includes(P.sub)).length === 0, hoWrites(since(m2)));
    const r2: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((e: any) => ({ threw: e.message }));
    const m3 = calls.length;
    await sweepPendingVerifications();
    const quiet = hoWrites(since(m3)).filter((x) => x.includes("handover-partial-") || x.includes(P.sub)).length === 0;
    const t2 = r2?.migrationTaskId ? await runTaskUntilDone(r2.migrationTaskId, 8) : null;
    const p2 = await pool(P.id);
    check(
      "the final cancel is a hand-back (our operator re-created, the client removed); no sweep acts meanwhile; the pool ends idle",
      r2?.deferred === true && quiet && t2?.task.status === "succeeded" && p2.isPlaceholder === true && gUsers(P.w).join() === p2.impersonationEmail,
      { r2, quiet, st: t2?.task.status, err: t2?.task.errorMessage, g: gUsers(P.w) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO4b. access#1 part 1 (3b): after a partial cancel the client deletes our operator: the sweep hands the pool to nora, and the cancel works");
  {
    const P = await mkRecycledPool("handover-partial3b", 6);
    const domA = "handover-partial3b-a.test";
    const nora = `nora@${domA}`;
    const O = await mkOrder(P, [{ domain: domA, users: ["nora", "liam"] }, { domain: "handover-partial3b-b.test", users: ["bob"] }]);
    await executeOrderProvisioning(O.order.id);
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    await runTaskUntilDone(r.migrationTaskId, 8);
    const op = (await pool(P.id)).impersonationEmail;
    P.w.users.delete(op);
    await sweepPendingVerifications();
    const p1 = await pool(P.id);
    check("the sweep hands the pool to nora (our operator is gone, nothing to remove)", p1.impersonationEmail === nora && p1.operatorRemovalPending === false, { imp: p1.impersonationEmail });
    const r2: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((e: any) => ({ threw: e.message, statusCode: e.statusCode }));
    const t2 = r2?.migrationTaskId ? await runTaskUntilDone(r2.migrationTaskId, 8) : null;
    check("the cancel of A is a hand-back that finishes (no raw Google error)", r2.deferred === true && t2?.task.status === "succeeded" && (await pool(P.id)).isPlaceholder === true, { r2, st: t2?.task.status, err: t2?.task.errorMessage });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO5. I9: a placement the previous build left half done (our operator in charge, no record of its id) is left to staff; Retry finishes it");
  {
    const P = await mkRecycledPool("handover-oldflow", 3);
    const dom = "handover-oldflow-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam.park", "ava.reyes"] }]);
    addUser(P.w, nora, { isAdmin: true, licensed: true });
    addUser(P.w, `liam.park@${dom}`, { licensed: true });
    const [n, l, a] = O.ods[0]!.users;
    await prisma.orderUser.update({ where: { id: n.id }, data: { status: "active" } });
    await prisma.orderUser.update({ where: { id: l.id }, data: { status: "active" } });
    await prisma.orderUser.update({ where: { id: a.id }, data: { status: "failed", errorMessage: "Insufficient licenses for one or more products that are set to automatically assign licenses to new users" } });
    await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "failed", verificationStatus: "verified", verifiedAt: new Date() } });
    await prisma.order.update({ where: { id: O.order.id }, data: { status: "partially_active" } });
    await prisma.adminAccount.update({ where: { id: P.id }, data: { isPlaceholder: false, idleSince: null } });
    const m = calls.length;
    const s1 = await sweepPendingVerifications();
    const s2 = await sweepPendingVerifications();
    check(
      "sweeps leave it alone: no Google write, our operator still runs it",
      hoWrites(since(m)).filter((x) => x.includes(dom) || x.includes(P.op)).length === 0 && (await pool(P.id)).impersonationEmail === P.op && P.w.users.has(P.op),
      { writes: hoWrites(since(m)), s1, s2 },
    );
    await executeOrderProvisioning(O.order.id); // staff press Retry
    const p = await pool(P.id);
    check("staff Retry hands over to nora, deletes our operator, creates ava", p.impersonationEmail === nora && !P.w.users.has(P.op) && (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active"), { imp: p.impersonationEmail, users: await hoUsers(O.ods[0]!.od.id) });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO6. I2/I4: the pending removal deletes only the account the hand-over left (same Google id)");
  {
    const P = await mkRecycledPool("handover-notours", 4);
    const dom = "handover-notours-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam"] }]);
    const fired = await hoKillAt(P, O, new RegExp(`^users\\.makeAdmin\\(false\\) ${hoEsc(P.op)} by ${hoEsc(nora)}$`));
    const p0 = await pool(P.id);
    // the client deletes our operator and makes its own account at that address
    P.w.users.delete(P.op);
    const theirs = addUser(P.w, P.op, { isAdmin: false, licensed: true, password: "client-own" }).id;
    const s = await sweepPendingVerifications();
    const p = await pool(P.id);
    const removed = await events(P.id, "operator_removed");
    check(
      "the client's account at that address is kept; the pending removal is cleared and journaled",
      fired && p0.operatorRemovalPending === true && P.w.users.get(P.op)?.id === theirs && p.operatorRemovalPending === false && removed.length === 1 && /not ours/.test(removed[0]!.detail ?? ""),
      { fired, pending0: p0.operatorRemovalPending, pending: p.operatorRemovalPending, s, ev: removed.map((e: any) => e.detail) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO6b. access#4: the operator a crashed hand-over left behind was renamed by the client: still found by its Google id and deleted");
  {
    const P = await mkRecycledPool("handover-renamed", 4);
    const dom = "handover-renamed-client.test";
    const nora = `nora@${dom}`;
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam"] }]);
    const opId = P.w.users.get(P.op)!.id;
    const fired = await hoKillAt(P, O, new RegExp(`^users\\.makeAdmin\\(false\\) ${hoEsc(P.op)} by ${hoEsc(nora)}$`));
    // the client renames our operator onto its own domain
    const op = P.w.users.get(P.op)!;
    P.w.users.delete(P.op);
    op.aliases.push(op.email);
    op.email = `old-admin@${dom}`;
    P.w.users.set(op.email, op);
    await sweepPendingVerifications();
    const p = await pool(P.id);
    const stillThere = [...P.w.users.values()].some((u) => u.id === opId);
    const removed = await events(P.id, "operator_removed");
    check(
      "the sweep deletes the renamed account (same Google id), nothing else; the pending removal is cleared",
      fired && !stillThere && p.operatorRemovalPending === false && gUsers(P.w).join() === [`liam@${dom}`, nora].join() && removed.length === 1 && /renamed/.test(removed[0]!.detail ?? ""),
      { fired, stillThere, pending: p.operatorRemovalPending, g: gUsers(P.w), ev: removed.map((e: any) => e.detail) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("HO7. I7: a sweep and a staff Retry hand the same waiting pool over at once: one hand-over, one delete");
  {
    const P = await mkRecycledPool("handover-twin", 4, { newTokenWait: 1 });
    const dom = "handover-twin-client.test";
    const O = await mkOrder(P, [{ domain: dom, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: every user fits, waiting for nora", (await pool(P.id)).impersonationEmail === P.op && (await usersOf(O.ods[0]!.od.id)).every((u: any) => u.status === "active"));
    const m = calls.length;
    await Promise.all([sweepPendingVerifications(), executeOrderProvisioning(O.order.id)]);
    for (let i = 0; i < 2 && (await pool(P.id)).impersonationEmail === P.op; i++) await sweepPendingVerifications();
    check(
      "handed over once; our operator deleted once",
      (await pool(P.id)).impersonationEmail === `nora@${dom}` && (await events(P.id, "operator_handed_over")).length === 1 && count(since(m), new RegExp(`^users\\.delete ${hoEsc(P.op)} `)) === 1,
      { imp: (await pool(P.id)).impersonationEmail, ev: await hoTypes(P.id), deletes: since(m).filter((x) => x.startsWith("users.delete")) },
    );
    await retire(O);
  }

  google.admin = hoOrigAdmin;
}

// ═════════════════════════════════════════════════════════════════════════════
// ── integrated sections of the seatfree fixer ──
// ═════════════════════════════════════════════════════════════════════════════
// seatfree fixer: the hand-back's operator re-creation and seat freeing.
// Paste just before the final summary of the QA harness (qa-run.mts). Self-contained:
// pools and domains are named seatfree-*. For these sections only, the fake Google is
// extended with what real Google does and the stock fake leaves out:
//   - externalIds are kept and returned by users.get (the hand-back stamps a mark there)
//   - license release lag: a deleted licensed user's seat stays taken until released
//   - hooks that refuse, fail, or hang (= the process dies) single calls
// The stock behaviour is restored at the end.
// ═════════════════════════════════════════════════════════════════════════════
{
  const { restoreOperator: sfRestore } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
  const sfSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const sfHang = () => new Promise<never>(() => {});
  const sfExt = new Map<string, any[]>();
  const sfLagging = new Set<FWs>();
  const sfHeld = new Map<FWs, number>();
  type SfHook = (key: string, subject: string, p: any) => Promise<void> | void;
  const sfHooks: { insertAfter?: SfHook; get?: SfHook; delete?: SfHook; deleteAfter?: SfHook; update?: SfHook; makeAdmin?: SfHook } = {};
  const sfOrigAdmin = google.admin;
  google.admin = (opts: any) => {
    const a = sfOrigAdmin(opts);
    const subject = lc(opts?.auth?.subject);
    const u = a.users;
    const o = { insert: u.insert, get: u.get, delete: u.delete, update: u.update, makeAdmin: u.makeAdmin };
    u.insert = async (p: any) => {
      const r = await o.insert(p);
      const ext = p?.requestBody?.externalIds;
      if (Array.isArray(ext)) sfExt.set(r.data.id, ext);
      if (sfHooks.insertAfter) await sfHooks.insertAfter(lc(p?.requestBody?.primaryEmail), subject, p);
      return Array.isArray(ext) ? { data: { ...r.data, externalIds: ext } } : r;
    };
    u.get = async (p: any) => {
      if (sfHooks.get) await sfHooks.get(lc(p.userKey), subject, p);
      const r = await o.get(p);
      const ext = sfExt.get(r.data.id);
      return ext ? { data: { ...r.data, externalIds: ext } } : r;
    };
    u.delete = async (p: any) => {
      if (sfHooks.delete) await sfHooks.delete(lc(p.userKey), subject, p);
      const w = wsOf(subject);
      const victim = w ? findUser(w, p.userKey) : undefined;
      const r = await o.delete(p);
      if (w && victim?.licensed && sfLagging.has(w)) {
        // Google keeps the deleted user's license counted until it releases it
        w.seats -= 1;
        sfHeld.set(w, (sfHeld.get(w) ?? 0) + 1);
      }
      if (sfHooks.deleteAfter) await sfHooks.deleteAfter(lc(p.userKey), subject, p);
      return r;
    };
    u.update = async (p: any) => {
      if (sfHooks.update) await sfHooks.update(lc(p.userKey), subject, p);
      return o.update(p);
    };
    u.makeAdmin = async (p: any) => {
      if (sfHooks.makeAdmin) await sfHooks.makeAdmin(lc(p.userKey), subject, p);
      return o.makeAdmin(p);
    };
    return a;
  };
  /** Google releases the licenses of the users deleted while `w` lagged. */
  const sfRelease = (w: FWs) => {
    w.seats += sfHeld.get(w) ?? 0;
    sfHeld.delete(w);
    sfLagging.delete(w);
  };
  /** Start a run that a hook hangs (the process dies there); once it hangs, its pool lock lease runs out. */
  const sfCrash = async (poolId: string, run: () => Promise<unknown>, fired: () => boolean) => {
    void run().catch(() => {});
    for (let i = 0; i < 500 && !fired(); i++) await sfSleep(10);
    await redis.del(`pool-lock:${poolId}`);
    return fired();
  };
  const sfSub = (P: Pool) => gUsers(P.w).filter((e) => e.endsWith(`@${P.sub}`));
  /** users.delete calls made acting as `who` (the client's admin, before our admin is back). */
  const sfDeletesBy = (c: string[], who: string) => c.filter((x) => x.startsWith("users.delete ") && x.endsWith(` by ${who}`));
  const sfStepMsg = (t: any) => String((t.steps as any[])[0]?.message ?? "");
  const sfRateLimited = () =>
    Object.assign(new Error("User Rate Limit Exceeded"), {
      code: 403,
      status: 403,
      errors: [{ domain: "usageLimits", reason: "userRateLimitExceeded", message: "User Rate Limit Exceeded" }],
    });
  /** A recycled pool already handed to its client (the first domain's admin). */
  const sfHeldPool = async (name: string, seats: number, domains: Array<{ domain: string; users: string[] }>, o: Partial<FWs> = {}) => {
    const P = await mkRecycledPool(name, seats, o);
    const O = await mkOrder(P, domains);
    await executeOrderProvisioning(O.order.id);
    return { P, O, admin: (await pool(P.id)).impersonationEmail };
  };

  // ───────────────────────────────────────────────────────────────────────────
  section("SF1. seatfree google#1/resume#6/access#7: full workspace, Google slow to release a deleted user's seat: ONE user deleted, then the hand-back waits");
  {
    const dom = "seatfree-lag-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-lag", 3, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    check("setup: handed over to nora, the workspace is full", admin === `nora@${dom}` && P.w.users.size === 3 && licensedOf(P.w) === 3 && !P.w.users.has(P.op), gUsers(P.w));
    sfLagging.add(P.w);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const outs: string[] = [];
    for (let i = 0; i < 4; i++) outs.push(await executeTask(r.migrationTaskId));
    const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
    const del = sfDeletesBy(since(m), admin);
    const gone = del[0]?.split(" ")[1] ?? "?";
    check(
      "while Google keeps the seat: exactly ONE client user is deleted before our admin is back",
      del.length === 1 && /^users\.delete (liam|ava)@/.test(del[0] ?? "") && (await events(P.id, "seat_freed")).length === 1,
      { del, outs },
    );
    check(
      "the task goes on and says plainly that Google has not released that user's seat yet (nothing else deleted)",
      t.status !== "failed" && sfStepMsg(t).includes(`${gone} was deleted at`) && /has not released its license yet/.test(sfStepMsg(t)) && /Nothing else is deleted/.test(sfStepMsg(t)),
      { status: t.status, msg: sfStepMsg(t) },
    );
    check("waiting for Google's release uses no attempt [needs integration note N1]", t.attempts === 0, { attempts: t.attempts, outs });
    sfRelease(P.w);
    const res = await runTaskUntilDone(r.migrationTaskId, 6);
    const c = since(m);
    const p = await pool(P.id);
    check(
      "once Google releases it the hand-back finishes, and still only that one user was deleted by the client's admin",
      res.task.status === "succeeded" && p.impersonationEmail === P.op && sfDeletesBy(c, admin).length === 1 && (await events(P.id, "seat_freed")).length === 1 && gUsers(P.w).join() === P.op,
      { status: res.task.status, err: res.task.errorMessage, del: sfDeletesBy(c, admin), g: gUsers(P.w) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF1b. seatfree resume#6/google#1: the run dies right after Google deleted the user picked to free a seat; the resumed run deletes nobody else");
  {
    const dom = "seatfree-crashfree-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-crashfree", 3, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    sfLagging.add(P.w);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    let fired = false;
    sfHooks.deleteAfter = async (key, subject) => {
      if (!fired && subject === admin && key.endsWith(`@${dom}`)) {
        fired = true;
        await sfHang();
      }
    };
    const m = mark();
    const died = await sfCrash(P.id, () => sfRestore(P.id, { taskId: r.migrationTaskId, clientDomain: dom }), () => fired);
    sfHooks.deleteAfter = undefined;
    const first = sfDeletesBy(since(m), admin);
    check("setup: the run died right after Google deleted one user (its record not written)", died && first.length === 1 && (await events(P.id, "seat_freed")).length === 0, { died, first });
    const outs: string[] = [];
    for (let i = 0; i < 3; i++) outs.push(await executeTask(r.migrationTaskId));
    const del = sfDeletesBy(since(m), admin);
    const gone = first[0]?.split(" ")[1] ?? "?";
    const row = (await usersOf(O.ods[0]!.od.id)).find((u: any) => u.email === gone);
    check(
      "the resumed runs delete nobody else, and finish the deleted user's record (order user deleted, seat_freed)",
      del.length === 1 && row?.status === "deleted" && (await events(P.id, "seat_freed")).length === 1,
      { del, row: [row?.email, row?.status], outs },
    );
    sfRelease(P.w);
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    check("after Google releases the seat the hand-back finishes, with that one deletion only", res.task.status === "succeeded" && sfDeletesBy(since(m), admin).length === 1, { status: res.task.status, err: res.task.errorMessage });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF1c. seatfree google#1: a day after the seat-freeing deletion Google still has no seat: a plain failure, still nobody else deleted");
  {
    const dom = "seatfree-dayold-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-dayold", 3, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    sfLagging.add(P.w);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    await executeTask(r.migrationTaskId);
    // a day goes by (the hand-over was earlier still)
    await prisma.adminPoolEvent.updateMany({ where: { adminAccountId: P.id, eventType: "operator_handed_over" }, data: { createdAt: new Date(Date.now() - 48 * 3600_000) } });
    await prisma.adminPoolEvent.updateMany({
      where: { adminAccountId: P.id, eventType: { in: ["operator_creating", "seat_freeing", "seat_freed"] } },
      data: { createdAt: new Date(Date.now() - 25 * 3600_000) },
    });
    await prisma.migrationTask.update({ where: { id: r.migrationTaskId }, data: { nextAttemptAt: null } });
    await executeTask(r.migrationTaskId);
    const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
    const msg = sfStepMsg(t);
    check(
      "a plain failure: Google still has no seat although that user was deleted, the client may have used it, free or add a seat, Retry",
      /Google still has no free seat for our admin/.test(msg) && /the client may have used that seat/.test(msg) && /free or add a seat/.test(msg) && /press Retry/.test(msg) && t.attempts >= 1,
      { msg, attempts: t.attempts },
    );
    check("still only one client user deleted", sfDeletesBy(since(m), admin).length === 1, sfDeletesBy(since(m), admin));
    sfRelease(P.w);
    await retryMigrationTask(r.migrationTaskId);
    const res = await runTaskUntilDone(r.migrationTaskId, 6);
    check("once a seat is free, Retry finishes it without another deletion", res.task.status === "succeeded" && sfDeletesBy(since(m), admin).length === 1, { status: res.task.status, err: res.task.errorMessage });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF2. seatfree google#3/access#6: the seat-freeing deletion never picks an admin");
  {
    // (a) the cancelled domain has only the run-as admin and a super admin the client made
    const dom = "seatfree-admins-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-admins", 2, [{ domain: dom, users: ["nora", "ita"] }]);
    P.w.users.get(`ita@${dom}`)!.isAdmin = true; // the client made ita a super admin
    check("(a) setup: handed over to nora, full, ita a super admin", admin === `nora@${dom}` && licensedOf(P.w) === 2 && !P.w.users.has(P.op), gUsers(P.w));
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    const c = since(m);
    const err = res.task.errorMessage ?? "";
    check(
      "(a) no admin is deleted: the task fails saying every other user left is an admin, naming it, and what to do",
      res.task.status === "failed" && /no free seat for our admin/.test(err) && new RegExp(`every other user left there is an admin \\(ita@${dom.replace(/\./g, "\\.")}\\)`).test(err) && /Free or add a seat/.test(err) && !any(c, /^users\.(delete|makeAdmin\(false\)) /) && P.w.users.get(`ita@${dom}`)?.isAdmin === true,
      { err, c: c.filter((x) => /delete|makeAdmin/.test(x)) },
    );
    await retire(O);

    // (b) whole-order cancel: domain A has the run-as admin and a client-made super admin,
    //     domain B its designated admin (super admin) and a plain user: only the plain one goes
    const Q = await sfHeldPool("seatfree-twodom", 4, [
      { domain: "seatfree-twodom-a.test", users: ["nora", "ita"] },
      { domain: "seatfree-twodom-b.test", users: ["olivia", "bob"] },
    ]);
    Q.P.w.users.get("ita@seatfree-twodom-a.test")!.isAdmin = true;
    check("(b) setup: handed over to nora, full (4 of 4), olivia and ita super admins", Q.admin === "nora@seatfree-twodom-a.test" && licensedOf(Q.P.w) === 4 && Q.P.w.users.get("olivia@seatfree-twodom-b.test")?.isAdmin === true, gUsers(Q.P.w));
    const mb = mark();
    await cancelOrder(Q.O.order.id, actor);
    const tasks = await prisma.migrationTask.findMany({ where: { adminAccountId: Q.P.id }, orderBy: { createdAt: "asc" } });
    for (let round = 0; round < 8; round++) {
      const rs = await Promise.all(tasks.map((t: any) => executeTask(t.id)));
      if (rs.every((x) => x === "succeeded" || x === "failed")) break;
    }
    const after = await prisma.migrationTask.findMany({ where: { adminAccountId: Q.P.id } });
    const byNora = sfDeletesBy(since(mb), Q.admin);
    const freed = (await events(Q.P.id, "seat_freed")).map((e: any) => e.adminEmail);
    check(
      "(b) the plain user bob of the other cancelled domain frees the seat; neither super admin is deleted before our admin is back",
      byNora.join() === "users.delete bob@seatfree-twodom-b.test by nora@seatfree-twodom-a.test" && freed.join() === "bob@seatfree-twodom-b.test" && after.every((t: any) => t.status === "succeeded"),
      { byNora, freed, tasks: after.map((t: any) => [t.status, t.errorMessage]) },
    );
    await retire(Q.O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF3. seatfree google#6: Google refuses to delete the first pick (e.g. a legal hold): the next user is tried; refusals are named");
  {
    // (a) ava can't be deleted while the client's admin acts; liam can
    const dom = "seatfree-hold-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-hold", 4, [{ domain: dom, users: ["nora", "ava", "liam", "kim"] }]);
    // Google refuses deleting these users while the client's admin `by` acts (our admin later can)
    const hold = (who: string[], by: string) => (key: string, subject: string) => {
      if (who.includes(key) && subject === by) throw apiErr(412, "Could not delete user due to legal hold. Please contact your Vault administrator.", "conditionNotMet");
    };
    sfHooks.delete = hold([`ava@${dom}`], admin);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    sfHooks.delete = undefined;
    const freed = (await events(P.id, "seat_freed")).map((e: any) => e.adminEmail);
    check(
      "(a) ava refused, so the next user without admin rights frees the seat and the hand-back finishes",
      res.task.status === "succeeded" && freed.length === 1 && /^(liam|kim)@/.test(freed[0] ?? "") && (await pool(P.id)).impersonationEmail === P.op && res.outcomes[0] === "succeeded",
      { status: res.task.status, outcomes: res.outcomes, err: res.task.errorMessage, freed },
    );
    await retire(O);

    // (b) every user that could free a seat is refused: the message names them and Google's reason
    const dom2 = "seatfree-hold2-client.test";
    const B = await sfHeldPool("seatfree-hold2", 3, [{ domain: dom2, users: ["nora", "ava", "liam"] }]);
    sfHooks.delete = hold([`ava@${dom2}`, `liam@${dom2}`], B.admin);
    const rb: any = await cancelOrderDomain(B.O.ods[0]!.od.id, actor);
    const m = mark();
    await executeTask(rb.migrationTaskId);
    const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: rb.migrationTaskId } });
    const msg = sfStepMsg(t);
    check(
      "(b) the message names each refused user and Google's reason, and does not claim only the client's admin is left",
      new RegExp(`Google refused to delete ava@${dom2.replace(/\./g, "\\.")} .*legal hold.*liam@`).test(msg) && !/only the client's admin the system works through is left there/.test(msg) && /Free or add a seat/.test(msg),
      msg,
    );
    check("(b) nothing was deleted", sfDeletesBy(since(m), B.admin).length === 0 && B.P.w.users.size === 3, gUsers(B.P.w));
    sfHooks.delete = undefined;
    await retryMigrationTask(rb.migrationTaskId);
    const rb2 = await runTaskUntilDone(rb.migrationTaskId, 6);
    check("(b) once the hold is lifted, Retry finishes it with one deletion", rb2.task.status === "succeeded" && (await events(B.P.id, "seat_freed")).length === 1, { status: rb2.task.status, err: rb2.task.errorMessage });
    await retire(B.O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF4. seatfree google#4: Google creates our admin but answers 503: the account is recognised and used, no orphan (partial cancel)");
  {
    const { P, O } = await sfHeldPool("seatfree-503", 8, [
      { domain: "seatfree-503-a.test", users: ["nora", "liam"] },
      { domain: "seatfree-503-b.test", users: ["bo"] },
    ]);
    let createdId = "";
    sfHooks.insertAfter = (key) => {
      if (!createdId && key === P.op) {
        createdId = P.w.users.get(P.op)!.id;
        calls.push(`users.insert ${key} COMMITTED-THEN-503`);
        throw apiErr(503, "Backend Error", "backendError");
      }
    };
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    sfHooks.insertAfter = undefined;
    const c = since(m);
    const p = await pool(P.id);
    check(
      "the account Google created is our admin now; no second address; exactly one account of ours on the sub-domain",
      res.task.status === "succeeded" && p.impersonationEmail === P.op && P.w.users.get(P.op)?.id === createdId && sfSub(P).join() === P.op && count(c, /^users\.insert s-patel-/) === 0,
      { status: res.task.status, err: res.task.errorMessage, imp: p.impersonationEmail, sub: sfSub(P), inserts: c.filter((x) => /insert/.test(x)) },
    );
    check("its id is recorded as our operator's", p.operatorGoogleId === createdId, { recorded: p.operatorGoogleId, createdId });
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF5. seatfree resume#7/google#4: the run dies right after Google created our admin at a new address; the next run uses it (no orphan)");
  {
    const { P, O, admin } = await sfHeldPool(
      "seatfree-orphan",
      8,
      [
        { domain: "seatfree-orphan-a.test", users: ["nora", "liam"] },
        { domain: "seatfree-orphan-b.test", users: ["bo"] },
      ],
      { holdAttempts: 99 },
    );
    let created = "";
    sfHooks.insertAfter = async (key) => {
      if (!created && /^s-patel-\d{3}@seatfree-orphan\.dukori\.test$/.test(key)) {
        created = key;
        await sfHang();
      }
    };
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const died = await sfCrash(P.id, () => sfRestore(P.id, { taskId: r.migrationTaskId, clientDomain: "seatfree-orphan-a.test" }), () => !!created);
    sfHooks.insertAfter = undefined;
    check("setup: Google held s-patel@, created our admin at a new address, then the run died", died && P.w.users.has(created) && admin === "nora@seatfree-orphan-a.test", { created, sub: sfSub(P) });
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    const p = await pool(P.id);
    check(
      "the next run uses the account the dead run created: one account of ours on the sub-domain, no new address",
      res.task.status === "succeeded" && p.impersonationEmail === created && sfSub(P).join() === created && count(since(m), /^users\.insert s-patel-/) === 0,
      { status: res.task.status, err: res.task.errorMessage, imp: p.impersonationEmail, sub: sfSub(P) },
    );
    check("no journal entry claims an account at our address was not created by this cancel", !(await events(P.id, "operator_replaced")).some((e: any) => /did not create/.test(e.detail ?? "")), (await events(P.id, "operator_replaced")).map((e: any) => e.detail));
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF6. seatfree google#5: a read error in the identity check is not 'the account changed': same account, nothing deleted");
  for (const persistent of [false, true]) {
    const tag = persistent ? "seatfree-idcheck2" : "seatfree-idcheck";
    const { P, O, admin } = await sfHeldPool(tag, 6, [{ domain: `${tag}-client.test`, users: ["nora", "liam"] }]);
    let createdId = "";
    let selfGets = 0;
    sfHooks.insertAfter = (key) => {
      if (key === P.op && !createdId) createdId = P.w.users.get(P.op)!.id;
    };
    // the 1st self-read is the access probe, the 2nd the identity check (and its retries)
    sfHooks.get = (key, subject) => {
      if (key === P.op && subject === P.op) {
        selfGets++;
        if (selfGets === 2 || (persistent && selfGets >= 2 && selfGets <= 4)) throw sfRateLimited();
      }
    };
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    sfHooks.get = undefined;
    sfHooks.insertAfter = undefined;
    const c = since(m);
    const p = await pool(P.id);
    check(
      `${persistent ? "(persistent errors)" : "(one error)"} the hand-back finishes with the account it created: same Google id, never deleted, no 'operator_replaced'`,
      res.task.status === "succeeded" && p.impersonationEmail === P.op && P.w.users.get(P.op)?.id === createdId && !any(c, new RegExp(`^users\\.(delete|makeAdmin\\(false\\)) ${P.op.replace(/\./g, "\\.")} `)) && (await events(P.id, "operator_replaced")).length === 0,
      { status: res.task.status, outcomes: res.outcomes, err: res.task.errorMessage, createdId, now: P.w.users.get(P.op)?.id, c: c.filter((x) => x.includes(P.op) && /delete|makeAdmin/.test(x)), admin },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF7. seatfree google#7: Google refuses an admin changing its own password: the switch sets it acting as the client's admin");
  {
    const dom = "seatfree-selfpw-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-selfpw", 6, [{ domain: dom, users: ["nora", "liam"] }]);
    sfHooks.update = (key, subject, p) => {
      if (key === subject && p?.requestBody?.password !== undefined) throw apiErr(403, "Not Authorized to access this resource/api", "forbidden");
    };
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    sfHooks.update = undefined;
    const p = await pool(P.id);
    check(
      "the switch sets our admin's new password acting as the client's admin, and that is the one stored",
      at(since(m), `users.update ${P.op} by ${admin}`) >= 0 && p.password === P.w.users.get(P.op)?.password && p.impersonationEmail === P.op,
      { status: res.task.status, err: res.task.errorMessage, updates: since(m).filter((x) => x.startsWith("users.update")) },
    );
    // [re-check r1, google#7 / P7] before the emptied pool is offered again our admin tries
    // to change its own password; Google refusing that no longer keeps the pool off the
    // market: the password set at the switch acting as the client's admin, right before every
    // other super admin was made a regular user, is known only to the system
    const secured = await events(P.id, "operator_secured");
    check(
      "while Google refuses our admin's own password change, the hand-back still finishes and the pool is available; the journal says the switch's password stands",
      res.task.status === "succeeded" && p.isPlaceholder === true && !!p.idleSince && (await events(P.id, "operator_password_set")).length === 1 && secured.length === 1 && /refused/.test(secured[0]?.detail ?? ""),
      { status: res.task.status, err: res.task.errorMessage, ph: p.isPlaceholder, secured: secured.map((e: any) => e.detail) },
    );
    await retire(O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF8. seatfree access#3: an account at our old address is deleted only when it is provably ours (its id is operatorGoogleId)");
  {
    // (a) the client made its own mailbox at our old address; a partial cancel leaves it alone
    const { P, O, admin } = await sfHeldPool("seatfree-mailbox", 8, [
      { domain: "seatfree-mailbox-a.test", users: ["nora", "liam"] },
      { domain: "seatfree-mailbox-b.test", users: ["bo"] },
    ]);
    const box = addUser(P.w, P.op, { licensed: true, password: "client-mailbox" });
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    const c = since(m);
    const p = await pool(P.id);
    check(
      "(a) the client's mailbox at s-patel@ is never touched; our admin comes back at a new address on the sub-domain",
      res.task.status === "succeeded" && P.w.users.get(P.op)?.id === box.id && !any(c, new RegExp(`^users\\.(delete|makeAdmin\\(false\\)) ${P.op.replace(/\./g, "\\.")} `)) && /^s-patel-\d{3}@seatfree-mailbox\.dukori\.test$/.test(p.impersonationEmail) && p.operatorGoogleId === P.w.users.get(p.impersonationEmail)?.id,
      { status: res.task.status, err: res.task.errorMessage, imp: p.impersonationEmail, c: c.filter((x) => x.includes(P.op)) },
    );
    check("(a) no 'operator_replaced' entry", (await events(P.id, "operator_replaced")).length === 0, (await events(P.id, "operator_replaced")).map((e: any) => e.detail));
    await retire(O);

    // (b) our own earlier admin, left in the workspace (its id is operatorGoogleId): deleted, a fresh one made there
    const Q = await sfHeldPool("seatfree-ourleft", 6, [{ domain: "seatfree-ourleft-client.test", users: ["nora", "liam"] }]);
    const left = addUser(Q.P.w, Q.P.op, { licensed: true });
    await prisma.adminAccount.update({ where: { id: Q.P.id }, data: { operatorGoogleId: left.id } });
    const rq: any = await cancelOrderDomain(Q.O.ods[0]!.od.id, actor);
    const mq = mark();
    const kq = idCalls.length;
    const resq = await runTaskUntilDone(rq.migrationTaskId, 8);
    const cq = since(mq);
    // deleted by its Google id, never by address [re-check round 2: the fake logs an
    // id-keyed call under the account's address; idCalls keeps the id-keyed ones]
    const iDel = at(cq, `users.delete ${Q.P.op} by ${Q.admin}`);
    const iIns = at(cq, `users.insert ${Q.P.op} by ${Q.admin}`);
    const rep = await events(Q.P.id, "operator_replaced");
    check(
      "(b) our earlier admin is deleted (by its Google id), then a fresh one created at the same address; the journal says it was ours",
      resq.task.status === "succeeded" && iDel >= 0 && iIns > iDel && idCalls.slice(kq).includes(`users.delete ${Q.P.op} by ${Q.admin}`) && Q.P.w.users.get(Q.P.op)?.id !== left.id && rep.length === 1 && /Our earlier admin/.test(rep[0]?.detail ?? ""),
      { status: resq.task.status, err: resq.task.errorMessage, iDel, iIns, idCalls: idCalls.slice(kq), rep: rep.map((e: any) => e.detail) },
    );
    await retire(Q.O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  section("SF9. seatfree deploy#6: the way-in account staff made by hand is journaled when used and when deleted");
  {
    // (a) normal run: way_in_used, then way_in_removed with an audit row
    const dom = "seatfree-wayin-client.test";
    const { P, O } = await sfHeldPool("seatfree-wayin", 4, [{ domain: dom, users: ["max", "mia"] }]);
    P.w.users.delete(`max@${dom}`); // the client deleted its own admin
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const r1 = await runTaskUntilDone(r.migrationTaskId, 8);
    check("(a) setup: without a working client admin the task fails asking for a way in", r1.task.status === "failed" && /Fix it by hand/.test(r1.task.errorMessage ?? ""), r1.task.errorMessage);
    addUser(P.w, P.op, { isAdmin: true, licensed: false, password: "typed-by-staff" });
    await retryMigrationTask(r.migrationTaskId);
    const res = await runTaskUntilDone(r.migrationTaskId, 6);
    const used = await events(P.id, "way_in_used");
    const removed = await events(P.id, "way_in_removed");
    const audit = await prisma.auditLog.findMany({ where: { adminAccountId: P.id, eventType: "pool.way_in_deleted" } });
    check(
      "(a) the hand-back finishes; using and deleting the way-in account are journaled (way_in_used, way_in_removed + audit)",
      res.task.status === "succeeded" && !P.w.users.has(P.op) && used.length === 1 && used[0]?.adminEmail === P.op && removed.length === 1 && removed[0]?.adminEmail === P.op && audit.length === 1 && audit[0]?.targetLabel === P.op,
      { status: res.task.status, err: res.task.errorMessage, used: used.length, removed: removed.map((e: any) => e.detail), audit: audit.length },
    );
    await retire(O);

    // (b) the way-in account can't be deleted: way_in_remove_failed says what to do
    const dom2 = "seatfree-wayin2-client.test";
    const B = await sfHeldPool("seatfree-wayin2", 4, [{ domain: dom2, users: ["max", "mia"] }]);
    B.P.w.users.delete(`max@${dom2}`);
    const rb: any = await cancelOrderDomain(B.O.ods[0]!.od.id, actor);
    await runTaskUntilDone(rb.migrationTaskId, 8);
    addUser(B.P.w, B.P.op, { isAdmin: true, licensed: false, password: "typed-by-staff" });
    B.P.w.failNext.set(`users.makeAdmin(false):${B.P.op}`, 99);
    await retryMigrationTask(rb.migrationTaskId);
    const resb = await runTaskUntilDone(rb.migrationTaskId, 6);
    B.P.w.failNext.delete(`users.makeAdmin(false):${B.P.op}`);
    const failedEv = await events(B.P.id, "way_in_remove_failed");
    const pb = await pool(B.P.id);
    check(
      "(b) way_in_remove_failed names the account and what to do",
      failedEv.length === 1 && failedEv[0]?.adminEmail === B.P.op && /delete it in this workspace's Admin console/.test(failedEv[0]?.detail ?? ""),
      { status: resb.task.status, err: resb.task.errorMessage, ev: failedEv.map((e: any) => e.detail) },
    );
    // integration (handback access#2): the way-in account keeps super admin rights, so the
    // emptied pool is not offered again until it is gone; Retry then finishes it
    check(
      "(b) while the way-in account keeps super admin rights the emptied pool is not offered again, and the task names it",
      resb.task.status !== "succeeded" && pb.isPlaceholder === false && pb.idleSince === null && /not offered to new clients yet/.test(resb.task.errorMessage ?? "") && resb.task.errorMessage!.includes(B.P.op),
      { status: resb.task.status, err: resb.task.errorMessage },
    );
    await retryMigrationTask(rb.migrationTaskId);
    const resb2 = await runTaskUntilDone(rb.migrationTaskId, 4);
    const pb2 = await pool(B.P.id);
    check(
      "(b) once Google lets it go, Retry finishes: the way-in account is gone and the pool is available",
      resb2.task.status === "succeeded" && !B.P.w.users.has(B.P.op) && pb2.isPlaceholder === true && !!pb2.idleSince,
      { status: resb2.task.status, err: resb2.task.errorMessage, sub: sfSub(B.P) },
    );
    await retire(B.O);

    // (c) the run dies after the switch, before the way-in account is handled (partial cancel)
    // [re-check r1: B's admin bo would be used instead of a way-in while it works (RC3), so
    // here it no longer works either; on a partial cancel the way-in is made a regular user
    // and kept, never deleted]
    const C = await sfHeldPool("seatfree-wayin3", 6, [
      { domain: "seatfree-wayin3-a.test", users: ["max", "mia"] },
      { domain: "seatfree-wayin3-b.test", users: ["bo"] },
    ]);
    C.P.w.users.delete("max@seatfree-wayin3-a.test");
    C.P.w.users.get("bo@seatfree-wayin3-b.test")!.isAdmin = false;
    const rc: any = await cancelOrderDomain(C.O.ods[0]!.od.id, actor);
    await runTaskUntilDone(rc.migrationTaskId, 8);
    addUser(C.P.w, C.P.op, { isAdmin: true, licensed: false, password: "typed-by-staff" });
    await retryMigrationTask(rc.migrationTaskId);
    let hung = false;
    sfHooks.makeAdmin = async (key, subject, p) => {
      if (!hung && key === C.P.op && subject !== C.P.op && p?.requestBody?.status === false) {
        hung = true;
        await sfHang();
      }
    };
    const died = await sfCrash(C.P.id, () => sfRestore(C.P.id, { taskId: rc.migrationTaskId, clientDomain: "seatfree-wayin3-a.test" }), () => hung);
    sfHooks.makeAdmin = undefined;
    const switched = await pool(C.P.id);
    check("(c) setup: the run switched to our new admin, then died handling the way-in account", died && /^s-patel-\d{3}@/.test(switched.impersonationEmail) && C.P.w.users.has(C.P.op), { died, imp: switched.impersonationEmail });
    const resc = await runTaskUntilDone(rc.migrationTaskId, 6);
    check(
      "(c) the resumed run makes the way-in account a regular user and keeps it (the client keeps B), and says so (way_in_kept) [re-check r1 safety#3]",
      resc.task.status === "succeeded" && C.P.w.users.get(C.P.op)?.isAdmin === false && (await events(C.P.id, "way_in_kept")).length === 1 && (await events(C.P.id, "way_in_removed")).length === 0,
      { status: resc.task.status, err: resc.task.errorMessage, sub: sfSub(C.P), kept: (await events(C.P.id, "way_in_kept")).map((e: any) => e.detail) },
    );
    await retire(C.O);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Round-3 follow-ups (2026-12-03, after the quartzlark live test)
  section("SF10. S4: Google deletes the user picked to free a seat, but the answer is lost (no HTTP status): nobody else is deleted, and that user counts as the freed seat");
  {
    // (a) the delete's answer is lost; the lookup shows the user is gone
    const dom = "seatfree-lost-client.test";
    const { P, O, admin } = await sfHeldPool("seatfree-lost", 3, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    let lost = 0;
    sfHooks.deleteAfter = async (key, subject) => {
      if (lost === 0 && subject === admin && key.endsWith(`@${dom}`)) {
        lost += 1;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
    };
    const m = mark();
    const res = await runTaskUntilDone(r.migrationTaskId, 8);
    sfHooks.deleteAfter = undefined;
    const dels = sfDeletesBy(since(m), admin);
    check(
      "(a) exactly one user is deleted acting as the client's admin, it is recorded as the freed seat, and the hand-back finishes",
      lost === 1 && dels.length === 1 && (await events(P.id, "seat_freed")).length === 1 && res.task.status === "succeeded",
      { lost, dels, status: res.task.status, err: res.task.errorMessage, outcomes: res.outcomes },
    );
    await retire(O);

    // (b) the delete's answer is lost AND the lookup after it fails: the run stops there;
    //     the next run finds the user gone and goes on, still with one deletion only
    const dom2 = "seatfree-lost2-client.test";
    const B = await sfHeldPool("seatfree-lost2", 3, [{ domain: dom2, users: ["nora", "liam", "ava"] }]);
    const rb: any = await cancelOrderDomain(B.O.ods[0]!.od.id, actor);
    let victim = "";
    let lookupsFailed = 0;
    sfHooks.deleteAfter = async (key, subject) => {
      if (!victim && subject === B.admin && key.endsWith(`@${dom2}`)) {
        victim = key;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
    };
    sfHooks.get = async (key, subject) => {
      if (victim && key === victim && subject === B.admin && lookupsFailed === 0) {
        lookupsFailed += 1;
        throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
    };
    const mb = mark();
    const first = await executeTask(rb.migrationTaskId);
    const afterFirst = sfDeletesBy(since(mb), B.admin);
    check("(b) the first run stops after the unclear delete: one delete call, nobody else", !!victim && lookupsFailed === 1 && afterFirst.length === 1 && first !== "succeeded", { victim, lookupsFailed, afterFirst, first });
    const resb = await runTaskUntilDone(rb.migrationTaskId, 8);
    sfHooks.deleteAfter = undefined;
    sfHooks.get = undefined;
    const allDels = sfDeletesBy(since(mb), B.admin);
    check(
      "(b) the next runs find that user gone, record it as the freed seat, and finish with that one deletion",
      resb.task.status === "succeeded" && allDels.length === 1 && (await events(B.P.id, "seat_freed")).length === 1,
      { status: resb.task.status, err: resb.task.errorMessage, allDels },
    );
    await retire(B.O);
  }

  section("MR1. domain removal: Google refuses 'A user still exists in the domain to be deleted' just after the users went: the step waits without using an attempt, then removes the domain");
  {
    const dom = "removal-settle-client.test";
    const { P, O } = await sfHeldPool("removal-settle", 4, [{ domain: dom, users: ["nora", "liam"] }]);
    const mrPrev = google.admin;
    let refusals = 2;
    google.admin = (opts: any) => {
      const a = mrPrev(opts);
      const del0 = a.domains.delete;
      a.domains.delete = async (p: any) => {
        if (refusals > 0 && lc(p.domainName) === dom) {
          refusals -= 1;
          throw apiErr(400, "A user still exists in the domain to be deleted.", "invalid");
        }
        return del0(p);
      };
      return a;
    };
    try {
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const outs: string[] = [];
      let waitMsg = "";
      for (let i = 0; i < 10; i++) {
        const o = await executeTask(r.migrationTaskId);
        outs.push(o);
        const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
        const step = (t.steps as any[]).find((s) => s.key === "remove_client_domain");
        if (step?.status === "waiting" && /has not finished deleting the users/.test(step.message ?? "")) waitMsg = step.message;
        if (o === "succeeded" || o === "failed") break;
      }
      const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      const od = await prisma.orderDomain.findUniqueOrThrow({ where: { id: O.ods[0]!.od.id } });
      check(
        "both refusals were waits (no attempt used), the step said why, and the domain was then removed",
        refusals === 0 && t.status === "succeeded" && t.attempts === 0 && !!waitMsg && od.status === "cancelled" && !!od.removedAt && !P.w.domains.has(dom),
        { refusals, status: t.status, attempts: t.attempts, err: t.errorMessage, waitMsg, outs, od: [od.status, od.removedAt] },
      );
    } finally {
      google.admin = mrPrev;
    }
    await retire(O);
  }

  section("LV1. license view: refreshes asked for at the same time share one run (they used to queue in Postgres, each holding a connection)");
  {
    const db = await import(`${SRC}/lib/database.ts`);
    const orig = prisma.$executeRawUnsafe;
    let runs = 0;
    let live = 0;
    let maxLive = 0;
    (prisma as any).$executeRawUnsafe = async (q: string, ...rest: any[]) => {
      if (/REFRESH MATERIALIZED VIEW/i.test(q)) {
        runs += 1;
        live += 1;
        maxLive = Math.max(maxLive, live);
        await new Promise((res) => setTimeout(res, 40));
        live -= 1;
        return 0;
      }
      return orig.call(prisma, q, ...rest);
    };
    try {
      await Promise.all(Array.from({ length: 10 }, () => db.refreshLicenseStatusView()));
      check("10 requests at once run 2 refreshes, one after the other", runs === 2 && maxLive === 1, { runs, maxLive });
      runs = 0;
      await db.refreshLicenseStatusView();
      check("a later request runs its own refresh", runs === 1, { runs });
    } finally {
      (prisma as any).$executeRawUnsafe = orig;
    }
    await db.refreshLicenseStatusView();
    const view: any[] = await prisma.$queryRawUnsafe(`SELECT admin_account_id::text AS id, snapshot_time FROM current_license_status ORDER BY 1`);
    const old: any[] = await prisma.$queryRawUnsafe(
      `SELECT DISTINCT ON (admin_account_id) admin_account_id::text AS id, snapshot_time FROM license_snapshots ORDER BY admin_account_id, snapshot_time DESC`,
    );
    const key = (rows: any[]) => JSON.stringify(rows.map((x) => [x.id, new Date(x.snapshot_time).toISOString()]).sort());
    check("the new view definition gives the same rows as the old one", view.length > 0 && key(view) === key(old), { view: view.length, old: old.length });
  }

  google.admin = sfOrigAdmin;
}

// ═════════════════════════════════════════════════════════════════════════════
// ── integrated sections of the handback fixer ──
// ═════════════════════════════════════════════════════════════════════════════
// handback fixer: sections for the QA harness (handover-test/qa-run.mts). Paste just
// before the final summary line. Self-contained: one block, every pool and domain
// named handback-*, and the fake-Google extensions it installs are removed at its end.
//
//   HB1-HB4  access#2  the cancelled client loses admin rights as soon as our admin is
//                      back; the pool goes back to available only with credentials only
//                      we know and no other super admin
//   HB4-HB6b resume#8  the tail after a domain's removal is idempotent and re-run (HB6b:
//                      two tails of one pool at once secure our admin once)
//   HB7      resume#9  primary-swap tasks fail at once on a thrown error, as before
//   HB8      deploy#1  an older version finds nothing to run in a hand-back task
//   HB0, HB9, HB12  access#8  I3 checked from the call log (the checker itself; C7s,
//                      C7u, C7h, C8/N12 re-checked)
//   HB10-11  I5 guards: legacy cancels and primary swaps unchanged
//   HB-RA*   access#8  the reviewer's rv-access probes, ported. Checks tagged
//                      [needs <group> <item>] pass once that group's fix is merged.
// ═════════════════════════════════════════════════════════════════════════════
{
  // ── fake-Google extensions for this block ─────────────────────────────────
  // (a) recovery email / phone on users (read by users.get, written by users.update)
  // (b) optional seat-release lag: a deleted user's seat still counts for the next N
  //     insert calls in that workspace (hbLag), as the reviewer's RA5 modelled it
  // (c) the Google id each deletion or demotion hit, by its index in `calls` (an
  //     address can belong to the client's account first and to ours later)
  const hbOrigAdmin = google.admin;
  const hbRecovery = new Map<string, { recoveryEmail?: string; recoveryPhone?: string }>(); // Google user id ->
  const hbLag = new Map<string, number>(); // workspace name -> lag in insert calls
  const hbGhosts = new Map<string, number[]>(); // workspace name -> insert calls left per freed seat
  const hbTouchIds = new Map<number, string>(); // calls index -> Google id of the account deleted or demoted
  google.admin = (opts: any) => {
    const api = hbOrigAdmin(opts);
    const w = wsOf(lc(opts?.auth?.subject));
    const get0 = api.users.get;
    const update0 = api.users.update;
    const insert0 = api.users.insert;
    const delete0 = api.users.delete;
    const makeAdmin0 = api.users.makeAdmin;
    const noteTouch = (userKey: unknown) => {
      const u = w ? findUser(w, String(userKey ?? "")) : undefined;
      if (u) hbTouchIds.set(calls.length, u.id); // the fake logs the call at this index next
    };
    api.users.makeAdmin = async (p: any) => {
      if (p?.requestBody?.status !== true) noteTouch(p?.userKey);
      return makeAdmin0(p);
    };
    api.users.get = async (p: any) => {
      const r = await get0(p);
      const rec = hbRecovery.get(r.data.id);
      return rec ? { data: { ...r.data, ...rec } } : r;
    };
    api.users.update = async (p: any) => {
      const r = await update0(p);
      const b = p?.requestBody ?? {};
      if ("recoveryEmail" in b || "recoveryPhone" in b) {
        const cur = { ...(hbRecovery.get(r.data.id) ?? {}) };
        if ("recoveryEmail" in b) cur.recoveryEmail = b.recoveryEmail || undefined;
        if ("recoveryPhone" in b) cur.recoveryPhone = b.recoveryPhone || undefined;
        hbRecovery.set(r.data.id, cur);
      }
      return r;
    };
    api.users.insert = async (p: any) => {
      if (!w || !(hbLag.get(w.name) ?? 0)) return insert0(p);
      const ghosts = hbGhosts.get(w.name) ?? [];
      hbGhosts.set(w.name, ghosts.map((n) => n - 1).filter((n) => n > 0));
      w.seats -= ghosts.length;
      try {
        return await insert0(p);
      } finally {
        w.seats += ghosts.length;
      }
    };
    api.users.delete = async (p: any) => {
      const lag = w ? hbLag.get(w.name) ?? 0 : 0;
      const licensed = lag > 0 && !!(w && findUser(w, p.userKey)?.licensed);
      noteTouch(p?.userKey);
      const r = await delete0(p);
      if (licensed) hbGhosts.set(w!.name, [...(hbGhosts.get(w!.name) ?? []), lag]);
      return r;
    };
    return api;
  };

  // ── helpers ────────────────────────────────────────────────────────────────
  const hbAdmins = (P: Pool) => [...P.w.users.values()].filter((u) => u.isAdmin).map((u) => u.email).sort();
  /** Taken right before a cancel: the client's accounts (email -> admin flag, Google id) and whether every seat is used. */
  type HbSnap = { accounts: Map<string, { isAdmin: boolean; id?: string }>; full: boolean };
  const hbSnapshot = (P: Pool): HbSnap => ({
    accounts: new Map([...P.w.users.values()].map((u) => [u.email, { isAdmin: u.isAdmin, id: u.id }])),
    full: licensedCount(P.w) >= P.w.seats,
  });
  /** Place an order's domains one after the other (the first one's admin gets the pool). */
  async function hbPlaceInOrder(O: Made) {
    for (const d of O.ods) {
      await prisma.orderDomain.update({ where: { id: d.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
      await provisionUsersForDomain(d.od.id);
    }
  }
  const hbShow = (c: string[]) => c.filter((x) => /users\.(insert|delete|update|makeAdmin)|domains\.delete/.test(x));
  /**
   * I3 from the call log `c` of a cancel. Every deletion or demotion of an account the
   * client had when the cancel started (`snap`, matched by Google id when `idAt` gives
   * it, else by address), made acting as anyone but our restored admin (so before our
   * admin was back), must be the single seat-freeing deletion of a non-admin user of a
   * cancelled domain, and only when every seat was used. No domain is deleted before.
   * After the switch the system acts only as our admin, so this also covers "every
   * later client deletion is made by our admin".
   */
  function hbI3Eval(c: string[], snap: HbSnap, cancelled: string[], restored: string | null, freed: string[], idAt?: (k: number) => string | undefined) {
    const byId = new Map([...snap.accounts].filter(([, a]) => a.id).map(([e, a]) => [a.id!, e]));
    const touches: string[] = [];
    const targets = new Set<string>();
    c.forEach((x, k) => {
      const m = /^users\.(?:delete|makeAdmin\(false\)) (\S+) by (\S+)$/.exec(x);
      if (!m || m[2] === restored) return;
      const who = idAt ? byId.get(idAt(k) ?? "") : snap.accounts.has(m[1]!) ? m[1]! : undefined;
      if (!who) return; // not an account the client had (ours, made by this cancel), or already gone
      touches.push(x);
      targets.add(who);
    });
    const t = [...targets][0];
    const usersOk =
      targets.size === 0 ||
      (snap.full && targets.size === 1 && freed.includes(t!) && snap.accounts.get(t!)?.isAdmin === false && cancelled.some((d) => t!.endsWith(`@${d}`)));
    const early = c.filter((x) => {
      const m = /^domains\.delete (\S+) by (\S+)$/.exec(x);
      return !!m && m[2] !== restored;
    });
    return { usersOk, domainsOk: early.length === 0, targets: [...targets], touches, early };
  }
  async function hbCheckI3(label: string, P: Pool, m: number, snap: HbSnap, cancelled: string[]) {
    const c = since(m);
    const p = await pool(P.id);
    const restored = p.impersonationEmail.endsWith(`@${P.sub}`) ? p.impersonationEmail : null;
    const freed = (await events(P.id, "seat_freed")).map((e: any) => lc(e.adminEmail));
    const r = hbI3Eval(c, snap, cancelled, restored, freed, (k) => hbTouchIds.get(m + k));
    check(`${label}: (I3) every client account deleted or demoted before our admin was back is the one seat-freeing deletion of a non-admin user of a cancelled domain (only on a full workspace)`, r.usersOk, { targets: r.targets, touches: r.touches, freed, restored, full: snap.full });
    check(`${label}: (I3) no domain deleted before our admin was back`, r.domainsOk, r.early);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB0. access#8: the I3 check reads the order of the fake's call log (the C7s check passed whatever was deleted first)");
  {
    const snap: HbSnap = {
      accounts: new Map([["nora@c.test", { isAdmin: true }], ["liam@c.test", { isAdmin: false }], ["ava@c.test", { isAdmin: false }], ["own@sub.test", { isAdmin: false }]]),
      full: true,
    };
    const op = "s-patel@sub.test";
    const legit = ["users.insert s-patel@sub.test by nora@c.test", "users.makeAdmin(false) liam@c.test by nora@c.test", "users.delete liam@c.test by nora@c.test", "users.insert s-patel@sub.test by nora@c.test", `users.update ${op} by ${op}`, `users.makeAdmin(false) nora@c.test by ${op}`, `users.delete nora@c.test by ${op}`, `users.delete ava@c.test by ${op}`, `domains.delete c.test by ${op}`];
    const ok = hbI3Eval(legit, snap, ["c.test"], op, ["liam@c.test"]);
    check("a hand-back that frees one seat (a non-admin of the cancelled domain), then deletes the rest as our admin: accepted", ok.usersOk && ok.domainsOk, ok);
    const freeSeat = hbI3Eval(legit, { ...snap, full: false }, ["c.test"], op, ["liam@c.test"]);
    check("the same deletion while a seat was free: caught", !freeSeat.usersOk, freeSeat);
    const two = hbI3Eval([...legit.slice(0, 3), "users.delete ava@c.test by nora@c.test", ...legit.slice(3)], snap, ["c.test"], op, ["liam@c.test", "ava@c.test"]);
    check("two client users deleted before our admin is back: caught (RA5)", !two.usersOk, two);
    const admin = hbI3Eval(["users.makeAdmin(false) nora@c.test by nora@c.test"].concat(legit.slice(3)), snap, ["c.test"], op, ["nora@c.test"]);
    check("a super admin picked to free the seat: caught (RA4)", !admin.usersOk, admin);
    const other = hbI3Eval(["users.makeAdmin(false) own@sub.test by nora@c.test", "users.delete own@sub.test by nora@c.test", ...legit.slice(3)], snap, ["c.test"], op, []);
    check("an account outside the cancelled domain deleted before our admin is back: caught (RA3)", !other.usersOk, other);
    const dom = hbI3Eval(["domains.delete c.test by nora@c.test", ...legit.slice(4)], snap, ["c.test"], op, []);
    check("a domain deleted before our admin is back: caught", !dom.domainsOk, dom);
    const late = hbI3Eval([...legit, "users.delete ava@c.test by nora@c.test"], snap, ["c.test"], op, ["liam@c.test"]);
    check("a client user deleted acting as the client's admin after our admin is back: caught", !late.usersOk, late);
    const none = hbI3Eval(["users.delete liam@c.test by nora@c.test"], snap, ["c.test"], null, ["liam@c.test"]);
    check("our admin never came back: the one seat-freeing deletion is still the only one allowed", none.usersOk && !hbI3Eval(["users.delete liam@c.test by nora@c.test", "users.delete ava@c.test by nora@c.test"], snap, ["c.test"], null, ["liam@c.test"]).usersOk);
  }
  const hbMig: any = await import(`${SRC}/modules/migrations/migration.service.ts`);
  const hbOc: any = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB1. access#2 (RA2 extended): a full cancel whose deletions wait for staff; the cancelled client's super admins lose their rights at once, and the idle pool's admin has credentials only we know");
  {
    const P = await mkRecycledPool("handback-hb1", 8);
    const D = "handback-hb1-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: handed over to nora, our admin deleted", (await pool(P.id)).impersonationEmail === `nora@${D}` && !P.w.users.has(P.op), gUsers(P.w));
    // while it holds the pool the client adds super admins of its own: on its domain, on
    // our sub-domain (the primary) and on a domain it added by hand; then it makes its
    // own domain the workspace primary
    P.w.domains.set("handback-hb1-own.test", { domainName: "handback-hb1-own.test", isPrimary: false, verified: true });
    addUser(P.w, `boss@${D}`, { isAdmin: true });
    addUser(P.w, `it@${P.sub}`, { isAdmin: true });
    addUser(P.w, "extra@handback-hb1-own.test", { isAdmin: true });
    P.w.domains.get(D)!.isPrimary = true;
    P.w.domains.get(P.sub)!.isPrimary = false;
    const before = hbSnapshot(P);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const out1 = await executeTask(r.migrationTaskId);
    const c1 = since(m);
    const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
    const op = (await pool(P.id)).impersonationEmail;
    info("HB1 first run", { out1, steps: stepsOf(t1), err: t1.errorMessage, imp: op, admins: hbAdmins(P), writes: hbShow(c1) });
    check(
      "first run: our admin back in charge; deleting waits for staff (the client's domain is the primary); nothing deleted",
      op.endsWith(`@${P.sub}`) && /primary domain again/.test(t1.errorMessage ?? "") && /Nothing was deleted yet/.test(t1.errorMessage ?? "") && !any(c1, /^users\.delete /),
      { imp: op, err: t1.errorMessage },
    );
    check("EXPECTED (access#2): while the task waits, no account but our admin is a super admin (the client's admins on its domain, our sub-domain and its own domain were made regular users)", hbAdmins(P).join() === op, hbAdmins(P));
    const iOurs = c1.findIndex((x) => x.startsWith(`users.makeAdmin(true) ${op} `));
    const demotes = c1.filter((x) => /^users\.makeAdmin\(false\) /.test(x));
    check(
      "EXPECTED (access#2): the four demotions were made acting as our restored admin",
      iOurs >= 0 && demotes.length === 4 && demotes.every((x) => x.endsWith(` by ${op}`) && c1.indexOf(x) > iOurs),
      { iOurs, demotes },
    );
    check("the task's message says the client's super admins were made regular users", /made regular users/.test(t1.errorMessage ?? ""), t1.errorMessage);
    check("a client_admins_demoted event names them", ((await events(P.id, "client_admins_demoted"))[0]?.detail ?? "").includes(`nora@${D}`), (await events(P.id, "client_admins_demoted")).map((e: any) => e.detail));
    await hbCheckI3("HB1 first run", P, m, before, [D]);
    // before it lost its rights, the client had set its own password and recovery
    // details on our restored admin (real Google: any super admin can)
    const g0 = P.w.users.get(op)!;
    g0.password = "client-knows-this";
    hbRecovery.set(g0.id, { recoveryEmail: "me@client-home.test", recoveryPhone: "+15550001111" });
    // staff make the sub-domain primary again and press Retry
    P.w.domains.get(D)!.isPrimary = false;
    P.w.domains.get(P.sub)!.isPrimary = true;
    await retryMigrationTask(r.migrationTaskId);
    const m2 = mark();
    const t2 = await runTaskUntilDone(r.migrationTaskId, 6);
    const c2 = since(m2);
    const p2 = await pool(P.id);
    const g = P.w.users.get(op);
    info("HB1 after Retry", { status: t2.task.status, err: t2.task.errorMessage, users: gUsers(P.w), admins: hbAdmins(P), writes: hbShow(c2) });
    check("after Retry: task succeeded, pool idle, our admin in charge", t2.task.status === "succeeded" && p2.isPlaceholder === true && !!p2.idleSince && p2.impersonationEmail === op, { status: t2.task.status, err: t2.task.errorMessage });
    check("EXPECTED (access#2): the idle pool's super admin has a password only we know (Google = DB, not the client's)", !!g && g.password === p2.password && g.password !== "client-knows-this", { google: g?.password, db: p2.password });
    check("EXPECTED (access#2): its recovery email and phone are cleared", !!g && !hbRecovery.get(g.id)?.recoveryEmail && !hbRecovery.get(g.id)?.recoveryPhone, g && hbRecovery.get(g.id));
    check("EXPECTED (access#2): no account but our admin keeps super admin rights", hbAdmins(P).join() === op, hbAdmins(P));
    check("an operator_secured event", (await events(P.id, "operator_secured")).length === 1, (await events(P.id, "operator_secured")).map((e: any) => e.detail));
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB2. access#2: a partial cancel takes rights only from the cancelled domain's super admins; the staying client keeps its own");
  {
    const P = await mkRecycledPool("handback-hb2", 8);
    const A = "handback-hb2-a.test";
    const B = "handback-hb2-b.test";
    const O = await mkOrder(P, [
      { domain: A, users: ["nora", "liam"] },
      { domain: B, users: ["boss", "bob"] },
    ]);
    await hbPlaceInOrder(O); // domain A first, so the pool is handed to A's admin
    addUser(P.w, `it@${P.sub}`, { isAdmin: true });
    check("setup: handed over to nora; boss (B's designated admin) is a super admin", (await pool(P.id)).impersonationEmail === `nora@${A}` && P.w.users.get(`boss@${B}`)?.isAdmin === true, hbAdmins(P));
    const before = hbSnapshot(P);
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    const m = mark();
    const t = await runTaskUntilDone(r.migrationTaskId, 6);
    const c = since(m);
    const p = await pool(P.id);
    const op = p.impersonationEmail;
    info("HB2 writes", hbShow(c));
    check("the partial cancel finished; B's users are gone", t.task.status === "succeeded" && !P.w.users.has(`boss@${B}`) && !P.w.users.has(`bob@${B}`), { status: t.task.status, err: t.task.errorMessage, g: gUsers(P.w) });
    check("the client keeps its super admins on A and on our sub-domain", P.w.users.get(`nora@${A}`)?.isAdmin === true && P.w.users.get(`it@${P.sub}`)?.isAdmin === true, hbAdmins(P));
    const iDemote = c.findIndex((x) => x.startsWith(`users.makeAdmin(false) boss@${B} `));
    const iFirstDelete = c.findIndex((x) => x.startsWith("users.delete ") && !x.endsWith(`by nora@${A}`));
    check("boss was made a regular user acting as our admin, before anything was deleted", iDemote >= 0 && c[iDemote]!.endsWith(` by ${op}`) && iDemote < iFirstDelete, { iDemote, iFirstDelete });
    check("the pool is not marked available, and nothing secures our admin yet (the client stays)", p.isPlaceholder === false && (await events(P.id, "operator_secured")).length === 0);
    await hbCheckI3("HB2", P, m, before, [B]);
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB3. access#2: an inline cancel on a recycled pool our admin still runs (placement waiting) leaves it with credentials only we know");
  {
    const P = await mkRecycledPool("handback-hb3", 4, { newTokenWait: 1000 }); // the client's admin never gets usable
    const D = "handback-hb3-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: placement waiting; our admin in charge with nora a super admin beside it", (await pool(P.id)).impersonationEmail === P.op && P.w.users.get(`nora@${D}`)?.isAdmin === true, hbAdmins(P));
    // nora sets its own password and a recovery email on our admin
    P.w.users.get(P.op)!.password = "client-knows-this";
    hbRecovery.set(P.w.users.get(P.op)!.id, { recoveryEmail: "nora@home.test" });
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const p = await pool(P.id);
    const g = P.w.users.get(P.op);
    check("the cancel ran inline; pool idle with only our admin", !r.deferred && p.isPlaceholder === true && gUsers(P.w).join() === P.op, { r, g: gUsers(P.w) });
    check("EXPECTED (access#2): our admin's password is one only we know, its recovery email cleared", !!g && g.password === p.password && g.password !== "client-knows-this" && !hbRecovery.get(g.id)?.recoveryEmail, { google: g?.password, db: p.password, rec: g && hbRecovery.get(g.id) });
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB4. access#2/resume#8: securing our admin fails once: the pool is not offered yet and the task says why; the retry finishes it");
  {
    const P = await mkRecycledPool("handback-hb4", 4);
    const D = "handback-hb4-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O.order.id);
    // the client made its domain primary: the hand-back stops once our admin is back
    P.w.domains.get(D)!.isPrimary = true;
    P.w.domains.get(P.sub)!.isPrimary = false;
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    await executeTask(r.migrationTaskId);
    const op = (await pool(P.id)).impersonationEmail;
    P.w.domains.get(D)!.isPrimary = false;
    P.w.domains.get(P.sub)!.isPrimary = true;
    // a transient Google error (504) on our admin's new password, once [re-check r1: a 4xx refusal
    // is accepted when the password set at the switch is known only to us, see RC7]
    P.w.failNext.set(`users.update:${op}`, 1);
    (P.w.failCode ??= new Map()).set(`users.update:${op}`, 504);
    await retryMigrationTask(r.migrationTaskId);
    const o1 = await executeTask(r.migrationTaskId);
    const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
    const p1 = await pool(P.id);
    const d1 = await domRow(O.ods[0]!.od.id);
    check(
      "EXPECTED (access#2): the domain is removed, but the pool is not offered to new clients yet, and the task says why and what to do",
      o1 === "waiting" && d1.removedAt !== null && p1.isPlaceholder === false && p1.idleSince === null && /not offered to new clients yet/.test(t1.errorMessage ?? "") && /press Retry/.test(t1.errorMessage ?? ""),
      { o1, removedAt: d1.removedAt, isPlaceholder: p1.isPlaceholder, err: t1.errorMessage },
    );
    check("an operator_secure_failed event", (await events(P.id, "operator_secure_failed")).length === 1);
    const t2 = await runTaskUntilDone(r.migrationTaskId, 4);
    const p2 = await pool(P.id);
    check(
      "EXPECTED (resume#8): the retry finishes the tail: pool idle, password only we know, order cancelled, pool_available once",
      t2.task.status === "succeeded" && p2.isPlaceholder === true && !!p2.idleSince && P.w.users.get(op)?.password === p2.password && (await orderRow(O.order.id)).status === "cancelled" && (await events(P.id, "pool_available")).length === 1,
      { status: t2.task.status, err: t2.task.errorMessage, ph: p2.isPlaceholder },
    );
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB5. resume#8: a hand-back that stopped right after the domain's removal was recorded still clears the sub-domain and marks the pool available");
  {
    const P = await mkRecycledPool("handback-hb5", 5);
    const D = "handback-hb5-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O.order.id);
    addUser(P.w, `bob@${P.sub}`); // a user the client made on our sub-domain
    await prisma.adminAccount.update({ where: { id: P.id }, data: { projectName: "handback-hb5-proj" } });
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    P.w.failNext.set(`domains.delete:${D}`, 1); // the run stops in the domain step ...
    const o1 = await executeTask(r.migrationTaskId);
    // ... as if Google had removed the domain and the process died right after the removal was recorded
    P.w.domains.delete(D);
    await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "cancelled", removedAt: new Date(), verifyLastError: null } });
    const p0 = await pool(P.id);
    check("setup: our admin back, the client's users gone, the removal recorded, the pool not yet available", o1 === "waiting" && p0.impersonationEmail.endsWith(`@${P.sub}`) && p0.isPlaceholder === false && !P.w.users.has(`nora@${D}`) && P.w.users.has(`bob@${P.sub}`), { o1, imp: p0.impersonationEmail, g: gUsers(P.w) });
    const t = await runTaskUntilDone(r.migrationTaskId, 4);
    const p = await pool(P.id);
    check(
      "EXPECTED (resume#8): the retried step finishes the tail: pool idle and detached, sub-domain cleared, order cancelled, pool_available journaled once",
      t.task.status === "succeeded" && p.isPlaceholder === true && !!p.idleSince && p.projectName === null && !P.w.users.has(`bob@${P.sub}`) && (await orderRow(O.order.id)).status === "cancelled" && (await events(P.id, "pool_available")).length === 1,
      { status: t.task.status, ph: p.isPlaceholder, idle: p.idleSince, project: p.projectName, g: gUsers(P.w), order: (await orderRow(O.order.id)).status },
    );
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB6. resume#8: settleRemovedDomain() finishes an inline cancel that stopped after the removal was recorded (orders' cancelOrderDomain calls it for such a domain)");
  {
    const P = await mkRecycledPool("handback-hb6", 4, { newTokenWait: 1000 });
    const D = "handback-hb6-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora"] }]);
    await executeOrderProvisioning(O.order.id);
    // what an inline cancel leaves when it stops right after recording the removal
    for (const e of [...P.w.users.keys()]) if (e !== P.op) P.w.users.delete(e);
    P.w.domains.delete(D);
    await prisma.orderUser.updateMany({ where: { orderId: O.order.id }, data: { status: "deleted", deletedAt: new Date() } });
    await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "cancelled", removedAt: new Date() } });
    check("setup: domain removed, pool not available", (await pool(P.id)).isPlaceholder === false && !(await pool(P.id)).idleSince);
    const has = typeof hbOc.settleRemovedDomain === "function";
    const res = has ? await hbOc.settleRemovedDomain(O.ods[0]!.od.id) : null;
    const p = await pool(P.id);
    check("EXPECTED (resume#8): settleRemovedDomain marks the pool available and the order cancelled", has && p.isPlaceholder === true && !!p.idleSince && (await orderRow(O.order.id)).status === "cancelled", { has, res, ph: p.isPlaceholder, idle: p.idleSince });
    if (has) await hbOc.settleRemovedDomain(O.ods[0]!.od.id);
    check("running it again changes nothing (one pool_available, one operator_secured)", (await events(P.id, "pool_available")).length === 1 && (await events(P.id, "operator_secured")).length === 1);
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB6b. access#2/resume#8 (I7): two hand-backs of one pool finishing at once secure our admin once, under the pool's lock");
  {
    const P = await mkRecycledPool("handback-hb6b", 4, { newTokenWait: 1000 });
    const O = await mkOrder(P, [
      { domain: "handback-hb6b-a.test", users: ["nora"] },
      { domain: "handback-hb6b-b.test", users: ["bob"] },
    ]);
    await executeOrderProvisioning(O.order.id);
    // both domains' removals are recorded, as two hand-back tasks leave them right before their tails run
    for (const e of [...P.w.users.keys()]) if (e !== P.op) P.w.users.delete(e);
    for (const d of O.ods) {
      P.w.domains.delete(d.od.domain);
      await prisma.orderDomain.update({ where: { id: d.od.id }, data: { status: "cancelled", removedAt: new Date() } });
    }
    await prisma.orderUser.updateMany({ where: { orderId: O.order.id }, data: { status: "deleted", deletedAt: new Date() } });
    const has = typeof hbOc.settleRemovedDomain === "function";
    const rs = has ? await Promise.all(O.ods.map((d) => hbOc.settleRemovedDomain(d.od.id, { lockPool: true }))) : [];
    if (has) for (const d of O.ods) await hbOc.settleRemovedDomain(d.od.id, { lockPool: true }); // the retries
    const p = await pool(P.id);
    check(
      "EXPECTED: one operator_secured and one pool_available; Google's password is the one saved",
      has && (await events(P.id, "operator_secured")).length === 1 && (await events(P.id, "pool_available")).length === 1 && P.w.users.get(P.op)?.password === p.password && p.isPlaceholder === true,
      { has, rs, secured: (await events(P.id, "operator_secured")).length, available: (await events(P.id, "pool_available")).length },
    );
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB7. resume#9: a primary swap whose step throws fails at once, exactly as before (a hand-back retries: N8)");
  {
    const L = await mkLegacyPool("handback-hb7", 3);
    const D = "handback-hb7-c.test";
    const O = await mkOrder(L, [{ domain: D, users: ["owner"], addToGoogle: false }]);
    await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "cancelling", verificationStatus: "verified" } });
    await prisma.orderUser.updateMany({ where: { orderDomainId: O.ods[0]!.od.id }, data: { status: "deleted", deletedAt: new Date() } });
    const t0 = await enqueueSoloMigration({ adminAccountId: L.id, orderDomainId: O.ods[0]!.od.id, clientDomain: D });
    await prisma.migrationTask.update({ where: { id: t0.id }, data: { targetSubdomain: "avail-handback-hb7.sys.test" } });
    // 'prepare' reaches Google's verification token, which throws (no Cloudflare call is made before it)
    const cfKeys = ["cloudflare_api_email", "cloudflare_api_key"];
    const kept = await prisma.setting.findMany({ where: { key: { in: cfKeys } } });
    const origSV = google.siteVerification;
    let out = "";
    let t: any = null;
    try {
      for (const key of cfKeys) await prisma.setting.upsert({ where: { key }, create: { key, value: "qa-not-real" }, update: { value: "qa-not-real" } });
      google.siteVerification = (opts: any) =>
        lc(opts?.auth?.subject) === L.op
          ? {
              webResource: {
                getToken: async () => {
                  calls.push(`siteVerification.getToken FAIL by ${L.op}`);
                  throw apiErr(400, "TEST: verification token refused");
                },
                insert: async () => ({ data: {} }),
              },
            }
          : origSV(opts);
      out = await executeTask(t0.id);
      t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: t0.id } });
    } finally {
      google.siteVerification = origSV;
      await prisma.setting.deleteMany({ where: { key: { in: cfKeys } } });
      for (const s of kept) await prisma.setting.create({ data: s });
    }
    check(
      "EXPECTED (resume#9): the primary swap fails at once: 1 run, attempts 0, the raw message, its step left 'running' (as at d43b921)",
      out === "failed" && t?.status === "failed" && t?.attempts === 0 && t?.errorMessage === "TEST: verification token refused" && stepsOf(t)[0] === "prepare:running",
      { out, status: t?.status, attempts: t?.attempts, err: t?.errorMessage, steps: t && stepsOf(t) },
    );
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB8. deploy#1: an older version finds nothing to run in a hand-back task; after rolling forward the task is failed again for Retry");
  {
    const P = await mkRecycledPool("handback-hb8", 4);
    const D = "handback-hb8-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora", "liam"] }]);
    await executeOrderProvisioning(O.order.id);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const t0 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
    // d43b921's executeTask: for each of ITS four step keys, the first stored step with that
    // key runs unless it is done; a key it can't find is made up and runs
    const OLD_KEYS = ["prepare", "verify_swap", "migrate_admin", "remove_domain"];
    const wouldRun = OLD_KEYS.filter((k) => ((t0.steps as any[]).find((s) => s?.key === k)?.status ?? "pending") !== "done");
    check("EXPECTED (deploy#1): an older version's runner would run none of its steps on a hand-back task", wouldRun.length === 0, { wouldRun, steps: stepsOf(t0) });
    const run = await hbMig.getMigrationRun(t0.migrationRunId);
    const shown = ((run?.tasks?.[0]?.steps ?? []) as any[]).map((s) => s.key).join();
    check("staff see only the hand-back's own steps", shown === "restore_operator,remove_users,remove_client_domain", shown);
    // the older version marks it succeeded without touching Google (what d43b921 does when
    // every step it knows is done), then this version runs again
    await prisma.migrationTask.update({ where: { id: t0.id }, data: { status: "succeeded", finishedAt: new Date(), errorMessage: null, currentStep: null } });
    const revive = hbMig.reviveHandbacksSkippedByOlderVersion;
    const revived = typeof revive === "function" ? await revive() : null;
    const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: t0.id } });
    check(
      "EXPECTED (deploy#1): after rolling forward the task shows as failed with a plain message, so staff can press Retry",
      Array.isArray(revived) && revived.includes(t0.id) && t1.status === "failed" && /older version/.test(t1.errorMessage ?? "") && /Press Retry/.test(t1.errorMessage ?? ""),
      { revived, status: t1.status, err: t1.errorMessage },
    );
    await retryMigrationTask(t0.id);
    const t2 = await runTaskUntilDone(t0.id, 6);
    const p = await pool(P.id);
    check("Retry finishes the cancel", t2.task.status === "succeeded" && p.isPlaceholder === true && gUsers(P.w).join() === p.impersonationEmail, { status: t2.task.status, err: t2.task.errorMessage, g: gUsers(P.w) });
    const again = typeof revive === "function" ? await revive() : null;
    check("a task this version finished is never revived", Array.isArray(again) && !again.includes(t0.id) && (await prisma.migrationTask.findUniqueOrThrow({ where: { id: t0.id } })).status === "succeeded", again);
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB9. access#8: I3 from the call log on a full-workspace cancel (C7s re-checked)");
  {
    const P = await mkRecycledPool("handback-hb9", 3);
    const D = "handback-hb9-a.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(O.order.id);
    await sweepPendingVerifications();
    check("setup: handed over to nora; 3 client users on 3 seats", (await pool(P.id)).impersonationEmail === `nora@${D}` && gUsers(P.w).length === 3 && licensedCount(P.w) === 3, gUsers(P.w));
    const before = hbSnapshot(P);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const t = await runTaskUntilDone(r.migrationTaskId, 8);
    const c = since(m);
    const op = (await pool(P.id)).impersonationEmail;
    info("HB9 writes", hbShow(c));
    check("the hand-back succeeds", t.task.status === "succeeded" && op.endsWith(`@${P.sub}`), t.task.errorMessage);
    await hbCheckI3("HB9", P, m, before, [D]);
    const noraTouches = c.filter((x) => /^users\.(delete|makeAdmin\(false\)) nora@/.test(x));
    check("nora, the account the pool ran through, was demoted and deleted only by our admin", noraTouches.length > 0 && noraTouches.every((x) => x.endsWith(` by ${op}`)), noraTouches);
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB12. access#8: I3 from the call log in the other hand-back flavours (C7u, C7h, C8, N12 re-checked)");
  {
    // (a) C7u: Google model 'insert with no free seat creates the user unlicensed'
    const U = await mkRecycledPool("handback-hb12u", 3, { fullMode: "unlicensed" });
    const OU = await mkOrder(U, [{ domain: "handback-hb12u-a.test", users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(OU.order.id);
    await sweepPendingVerifications();
    const su = hbSnapshot(U);
    const ru: any = await cancelOrderDomain(OU.ods[0]!.od.id, actor);
    const mu = mark();
    const tu = await runTaskUntilDone(ru.migrationTaskId, 8);
    check("(a) 'unlicensed' model: the hand-back succeeds", tu.task.status === "succeeded", tu.task.errorMessage);
    await hbCheckI3("(a) 'unlicensed' model", U, mu, su, ["handback-hb12u-a.test"]);
    await retire(OU);
    // (b) C7h: Google still holds our admin's old address (a new address is used)
    const H = await mkRecycledPool("handback-hb12h", 4, { holdAttempts: 5 });
    const OH = await mkOrder(H, [{ domain: "handback-hb12h-a.test", users: ["nora", "liam"] }]);
    await executeOrderProvisioning(OH.order.id);
    const sh = hbSnapshot(H);
    const rh: any = await cancelOrderDomain(OH.ods[0]!.od.id, actor);
    const mh = mark();
    const th = await runTaskUntilDone(rh.migrationTaskId, 8);
    check("(b) held address: the hand-back succeeds on another address", th.task.status === "succeeded" && (await pool(H.id)).impersonationEmail !== H.op, { status: th.task.status, err: th.task.errorMessage, imp: (await pool(H.id)).impersonationEmail });
    await hbCheckI3("(b) held address", H, mh, sh, ["handback-hb12h-a.test"]);
    await retire(OH);
    // (c) C8/N12: a whole-order cancel of two domains on one pool (two hand-backs, run interleaved)
    const T = await mkRecycledPool("handback-hb12t", 6);
    const OT = await mkOrder(T, [
      { domain: "handback-hb12t-a.test", users: ["nora", "liam"] },
      { domain: "handback-hb12t-b.test", users: ["bob"] },
    ]);
    await hbPlaceInOrder(OT);
    const st = hbSnapshot(T);
    const mt = mark();
    await cancelOrder(OT.order.id, actor);
    const tasks = await prisma.migrationTask.findMany({ where: { adminAccountId: T.id }, orderBy: { createdAt: "asc" } });
    for (let round = 0; round < 8; round++) {
      const outs = await Promise.all(tasks.map((x: any) => executeTask(x.id)));
      if (outs.every((x) => x === "succeeded" || x === "failed")) break;
    }
    const done = await prisma.migrationTask.findMany({ where: { adminAccountId: T.id } });
    const pt = await pool(T.id);
    check("(c) whole-order cancel: both hand-backs succeed, the pool is idle with only our admin, credentials only we know", done.length === 2 && done.every((x: any) => x.status === "succeeded") && pt.isPlaceholder === true && gUsers(T.w).join() === pt.impersonationEmail && T.w.users.get(pt.impersonationEmail)?.password === pt.password, { tasks: done.map((x: any) => [x.status, x.errorMessage]), g: gUsers(T.w) });
    await hbCheckI3("(c) whole-order cancel", T, mt, st, ["handback-hb12t-a.test", "handback-hb12t-b.test"]);
    check("(c) our admin was secured once, when the pool emptied", (await events(T.id, "operator_secured")).length === 1, (await events(T.id, "operator_secured")).length);
    await retire(OT);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB10. I5: a legacy domain cancel is unchanged (no demotion step, no new password, no new events)");
  {
    const L = await mkLegacyPool("handback-hb10", 4);
    const D = "handback-hb10-c.test";
    const O = await mkOrder(L, [{ domain: D, users: ["kim", "lee"] }]);
    await executeOrderProvisioning(O.order.id);
    const m = mark();
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const c = since(m);
    const p = await pool(L.id);
    check(
      "inline cancel; our operator untouched (no users.update, same password), no client_admins_demoted / operator_secured",
      !r.deferred && !any(c, /^users\.update /) && p.password === "legacy-pass" && L.w.users.get(L.op)?.password === "pw" &&
        (await events(L.id, "client_admins_demoted")).length === 0 && (await events(L.id, "operator_secured")).length === 0,
      { r, writes: hbShow(c), password: p.password },
    );
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  section("HB11. I5: a primary swap's last step (pool now on its sub-domain) does not secure the operator, as before");
  {
    const L = await mkLegacyPool("handback-hb11", 3);
    const D = "handback-hb11-c.test";
    const sub = `avail-handback-hb11.sys.test`;
    const O = await mkOrder(L, [{ domain: D, users: ["owner"] }]);
    await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "cancelling", verificationStatus: "verified" } });
    await prisma.orderUser.updateMany({ where: { orderDomainId: O.ods[0]!.od.id }, data: { status: "deleted", deletedAt: new Date() } });
    // the swap is done in Google: the sub-domain is the verified primary
    L.w.domains.set(sub, { domainName: sub, isPrimary: true, verified: true });
    L.w.domains.get(`handback-hb11.test`)!.isPrimary = false;
    const t0 = await enqueueSoloMigration({ adminAccountId: L.id, orderDomainId: O.ods[0]!.od.id, clientDomain: D });
    const steps = (t0.steps as any[]).map((s) => (s.key === "prepare" || s.key === "verify_swap" ? { ...s, status: "done" } : s));
    await prisma.migrationTask.update({ where: { id: t0.id }, data: { targetSubdomain: sub, steps } });
    const res = await runTaskUntilDone(t0.id, 4);
    const p = await pool(L.id);
    const g = L.w.users.get(p.impersonationEmail);
    check(
      "the swap finishes: operator moved to the sub-domain, pool idle, password unchanged, no operator_secured",
      res.task.status === "succeeded" && p.impersonationEmail === `ops@${sub}` && p.isPlaceholder === true && p.password === "legacy-pass" && g?.password === "pw" && (await events(L.id, "operator_secured")).length === 0,
      { status: res.task.status, err: res.task.errorMessage, imp: p.impersonationEmail, password: p.password, g: g?.password },
    );
    await retire(O);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // The reviewer's rv-access probes (RA1-RA8, RA1B), ported. RA2 is HB1.
  // ═══════════════════════════════════════════════════════════════════════════
  section("HB-RA1. access#1/access#2: partial cancel, the client sets its own password on our admin, then the final cancel (inline or as a task)");
  {
    const P = await mkRecycledPool("handback-ra1", 6);
    const A = "handback-ra1-a.test";
    const B = "handback-ra1-b.test";
    const O = await mkOrder(P, [
      { domain: A, users: ["nora", "liam"] },
      { domain: B, users: ["bob"] },
    ]);
    await hbPlaceInOrder(O); // domain A first, so the pool is handed to A's admin
    check("setup: handed over to nora, our admin deleted", (await pool(P.id)).impersonationEmail === `nora@${A}` && !P.w.users.has(P.op), gUsers(P.w));
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    const t = await runTaskUntilDone(r.migrationTaskId, 6);
    check("partial cancel of B succeeded; the client keeps A", t.task.status === "succeeded" && P.w.users.has(`nora@${A}`), { status: t.task.status, err: t.task.errorMessage });
    await sweepPendingVerifications();
    await sweepPendingVerifications();
    // the client (still a super admin) sets its own password and recovery email on every account of ours
    for (const u of [...P.w.users.values()].filter((x) => x.email.endsWith(`@${P.sub}`))) {
      u.password = "client-knows-this";
      hbRecovery.set(u.id, { recoveryEmail: "me@client-home.test" });
    }
    const r2: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    if (r2?.deferred) await runTaskUntilDone(r2.migrationTaskId, 8);
    const p = await pool(P.id);
    const g = P.w.users.get(p.impersonationEmail);
    check("the final cancel ends with the pool available and only our admin in Google", p.isPlaceholder === true && gUsers(P.w).join() === p.impersonationEmail, { ph: p.isPlaceholder, g: gUsers(P.w) });
    check(
      "EXPECTED (access#1/access#2): the idle pool's super admin has a password only we know and no recovery email",
      !!g && g.password === p.password && g.password !== "client-knows-this" && !hbRecovery.get(g.id)?.recoveryEmail,
      { google: g?.password, db: p.password },
    );
    check("EXPECTED: no account but our admin keeps super admin rights", hbAdmins(P).join() === p.impersonationEmail, hbAdmins(P));
    await retire(O);
  }

  section("HB-RA1B. [needs orders/handover access#1] after a partial cancel the client deletes our admin; then staff cancel the rest");
  {
    const P = await mkRecycledPool("handback-ra1b", 6);
    const A = "handback-ra1b-a.test";
    const O = await mkOrder(P, [
      { domain: A, users: ["nora", "liam"] },
      { domain: "handback-ra1b-b.test", users: ["bob"] },
    ]);
    await hbPlaceInOrder(O); // domain A first, so the pool is handed to A's admin
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    await runTaskUntilDone(r.migrationTaskId, 6);
    await sweepPendingVerifications();
    const opNow = (await pool(P.id)).impersonationEmail;
    if (opNow.endsWith(`@${P.sub}`)) P.w.users.delete(opNow); // nora deletes our admin in the Admin console
    const e = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
    const open = await prisma.migrationTask.count({ where: { adminAccountId: P.id, status: { in: ["pending", "running", "waiting"] } } });
    check(
      "EXPECTED [needs orders/handover access#1]: the cancel gets back in through the client's working admin (a hand-back is queued) or tells staff plainly what to do",
      open > 0 || /client's admin|by hand|Retry/i.test(e?.message ?? ""),
      { error: e?.message, open },
    );
    await retire(O);
  }

  section("HB-RA3. [needs seatfree access#3] partial cancel: the client's own account at our admin's old address is not deleted before our admin is back");
  {
    const P = await mkRecycledPool("handback-ra3", 6);
    const A = "handback-ra3-a.test";
    const B = "handback-ra3-b.test";
    const O = await mkOrder(P, [
      { domain: A, users: ["nora", "liam"] },
      { domain: B, users: ["bob"] },
    ]);
    await hbPlaceInOrder(O); // domain A first, so the pool is handed to A's admin
    check("setup: handed over to nora, our admin deleted", (await pool(P.id)).impersonationEmail === `nora@${A}` && !P.w.users.has(P.op), gUsers(P.w));
    const own = addUser(P.w, P.op, { isAdmin: false, password: "employee-own-password", given: "Sam", family: "Patel" });
    const before = hbSnapshot(P);
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    const m = mark();
    const t = await runTaskUntilDone(r.migrationTaskId, 6);
    const c = since(m);
    info("HB-RA3 writes", hbShow(c));
    check("partial cancel: task succeeded, client still holds A", t.task.status === "succeeded" && P.w.users.has(`nora@${A}`), { status: t.task.status, err: t.task.errorMessage });
    check("EXPECTED [needs seatfree access#3]: the client's own account at s-patel@sub is still there", [...P.w.users.values()].some((u) => u.id === own.id), gUsers(P.w));
    await hbCheckI3("HB-RA3 [needs seatfree access#3]", P, m, before, [B]);
    await retire(O);
  }

  section("HB-RA4. [needs seatfree access#6/google#3] full workspace: the seat-freeing deletion never picks a super admin");
  {
    const P = await mkRecycledPool("handback-ra4", 2);
    const A = "handback-ra4-a.test";
    const O = await mkOrder(P, [{ domain: A, users: ["nora"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: handed over to nora (1 of 2 seats)", (await pool(P.id)).impersonationEmail === `nora@${A}` && gUsers(P.w).join() === `nora@${A}`, gUsers(P.w));
    addUser(P.w, `boss@${A}`, { isAdmin: true }); // the client's second super admin: 2 of 2 seats
    const before = hbSnapshot(P);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    const t = await runTaskUntilDone(r.migrationTaskId, 6);
    const c = since(m);
    info("HB-RA4 writes", hbShow(c));
    check("EXPECTED [needs seatfree access#6/google#3]: boss (a super admin) is not demoted by the client's admin to free a seat", at(c, `users.makeAdmin(false) boss@${A} by nora@${A}`) < 0, hbShow(c));
    const said = `${t.task.errorMessage ?? ""} ${JSON.stringify(t.task.steps)}`;
    check("EXPECTED [needs seatfree access#6/google#3]: no seat can be freed without a super admin: nothing deleted, and the task says to free or add a seat", P.w.users.has(`boss@${A}`) && P.w.users.has(`nora@${A}`) && /free or add a seat/i.test(said), { status: t.task.status, err: t.task.errorMessage, g: gUsers(P.w) });
    await hbCheckI3("HB-RA4 [needs seatfree access#6/google#3]", P, m, before, [A]);
    await retire(O);
  }

  section("HB-RA5. [needs seatfree access#7/resume#6/google#1] full workspace, Google frees a deleted user's seat a little late: at most one client user deleted before our admin is back");
  {
    const P = await mkRecycledPool("handback-ra5", 4);
    const A = "handback-ra5-a.test";
    const O = await mkOrder(P, [{ domain: A, users: ["nora", "liam", "ava", "zed"] }]);
    await executeOrderProvisioning(O.order.id);
    await sweepPendingVerifications();
    check("setup: handed over to nora, 4 client users on 4 seats", (await pool(P.id)).impersonationEmail === `nora@${A}` && gUsers(P.w).length === 4, gUsers(P.w));
    const before = hbSnapshot(P);
    hbLag.set(P.w.name, 2);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const m = mark();
    let p = await pool(P.id);
    const outcomes: string[] = [];
    for (let i = 0; i < 6 && !p.impersonationEmail.endsWith(`@${P.sub}`); i++) {
      outcomes.push(await executeTask(r.migrationTaskId));
      p = await pool(P.id);
    }
    const c = since(m);
    info("HB-RA5", { outcomes, writes: hbShow(c) });
    await hbCheckI3("HB-RA5 [needs seatfree access#7/resume#6/google#1]", P, m, before, [A]);
    hbLag.set(P.w.name, 0);
    await runTaskUntilDone(r.migrationTaskId, 6);
    await retire(O);
  }

  section("HB-RA6. [needs handover access#4/resume#1/deploy#4] crash after the hand-over's switch was written, before our admin was deleted");
  {
    const P = await mkRecycledPool("handback-ra6", 3, { newTokenWait: 1, newAdminWait: 1 });
    const A = "handback-ra6-a.test";
    const O = await mkOrder(P, [{ domain: A, users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: run 1 waits for nora; a user pending; our admin in charge", (await pool(P.id)).impersonationEmail === P.op && (await usersOf(O.ods[0]!.od.id)).some((u: any) => u.status === "pending"));
    P.w.users.get(`nora@${A}`)!.tokenWait = 0;
    P.w.users.get(`nora@${A}`)!.adminWait = 0;
    // the hand-over's database write (the shared state: operatorRemovalPending and our
    // admin's Google id in the same write), then the process dies before the delete
    await prisma.adminAccount.update({
      where: { id: P.id },
      data: {
        impersonationEmail: `nora@${A}`,
        placeholderEmail: P.op,
        isPlaceholder: false,
        idleSince: null,
        consoleEmail: null,
        password: null,
        consolePassword: null,
        operatorRemovalPending: true,
        operatorGoogleId: P.w.users.get(P.op)!.id,
      },
    });
    await sweepPendingVerifications();
    await sweepPendingVerifications();
    await executeOrderProvisioning(O.order.id); // staff press Retry
    const left = (await usersOf(O.ods[0]!.od.id)).filter((u: any) => u.status !== "active");
    check(
      "EXPECTED [needs handover access#4/resume#1/deploy#4]: a later sweep or Retry finishes the hand-over (our admin deleted, every user created)",
      !P.w.users.has(P.op) && left.length === 0,
      { operatorStillInGoogle: P.w.users.has(P.op), left: left.map((u: any) => [u.email, u.status, u.errorMessage]) },
    );
    await retire(O);
  }

  section("HB-RA7. [needs orders access#5] project cancel on a client-held pool whose only domain is 'failed'");
  {
    const { cancelProjectByName } = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);
    const P = await mkRecycledPool("handback-ra7", 6);
    const A = "handback-ra7-a.test";
    P.w.failNext.set(`users.insert:ava@${A}`, 1);
    const O = await mkOrder(P, [{ domain: A, users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(O.order.id);
    await prisma.adminAccount.update({ where: { id: P.id }, data: { projectName: "handback-ra7-proj" } });
    check("setup: handed over to nora; the domain is 'failed'", (await pool(P.id)).impersonationEmail === `nora@${A}` && (await domRow(O.ods[0]!.od.id)).status === "failed", (await domRow(O.ods[0]!.od.id)).status);
    const e = await rejects(cancelProjectByName("handback-ra7-proj", actor));
    const d = await domRow(O.ods[0]!.od.id);
    check("EXPECTED [needs orders access#5]: the project cancel cancels the failed domain too, or tells staff it did not", d.status === "cancelling" || d.status === "cancelled" || !!e, { error: e?.message ?? null, domain: d.status });
    await retire(O);
  }

  section("HB-RA8. [needs handover access#4/resume#2] a second hand-over on the same day that leaves our admin behind is still finished by the sweep");
  {
    const P = await mkRecycledPool("handback-ra8", 8);
    const O = await mkOrder(P, [
      { domain: "handback-ra8-a.test", users: ["nora", "liam"] },
      { domain: "handback-ra8-b.test", users: ["bob"] },
    ]);
    P.w.failNext.set(`users.delete:${P.op}`, 2);
    await hbPlaceInOrder(O); // domain A first, so the pool is handed to A's admin
    await sweepPendingVerifications();
    check("hand-over #1: our admin removed after two refused deletes", !P.w.users.has(P.op), gUsers(P.w));
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    await runTaskUntilDone(r.migrationTaskId, 6);
    const opNow = (await pool(P.id)).impersonationEmail;
    check("partial cancel: our admin back in charge", opNow.endsWith(`@${P.sub}`), opNow);
    P.w.failNext.set(`users.delete:${opNow}`, 2);
    const O2 = await mkOrder(P, [{ domain: "handback-ra8-c.test", users: ["carl"] }]);
    await executeOrderProvisioning(O2.order.id);
    await sweepPendingVerifications();
    await sweepPendingVerifications();
    check("EXPECTED [needs handover access#4/resume#2]: the sweep removes the admin hand-over #2 left behind", !P.w.users.has(opNow), { stillThere: P.w.users.has(opNow), imp: (await pool(P.id)).impersonationEmail });
    await retire(O);
    await retire(O2);
  }

  google.admin = hbOrigAdmin;
}

// ═════════════════════════════════════════════════════════════════════════════
// ── integrated sections of the frontend fixer ──
// ═════════════════════════════════════════════════════════════════════════════
// frontend group. The console (FRONTEND_DIR, default: the frontend next to BACKEND) is
// built with vite and opened in Chrome against this backend's real API (createApp, with
// a staff token) and the fake Google above. The browser can reach nothing but 127.0.0.1:
// every other host fails DNS and every other request is aborted. Pools, domains and
// orders are named frontend-*. Paste just before the final summary.
//   FE1 seats#5    seat line hovers: where our admin's seat is, idle and 1-seat recycled pools
//   FE2 legacy#6   "Reset to available": hidden on recycled pools, its refusal shown
//   FE3 legacy#2   billing "Delete now": the backend's refusal shown, the list reloaded
//   FE4 legacy#7   cancel calls: long timeout, bulk one at a time with each reason,
//                  the order and project reloaded after a 409, "Cancelling" status
//   FE5            Verify now: the held users' note
//   FE6            closed orders offer no cancel or retry
//   FE7            life journey labels for every pool event type the backend records
//   FE8            the console's reading of a pool record matches the backend's rules
// ═════════════════════════════════════════════════════════════════════════════
section("FE0. frontend: build the console and open it in Chrome against this backend");
{
  const fs = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const FE_DIR = process.env.FRONTEND_DIR ?? path.resolve(BACKEND, "../frontend");
  const DIST = path.join(HERE, `.fe-dist-${process.pid}`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const feCleanups: Array<() => Promise<void> | void> = [];
  const fePools: string[] = [];
  const feOrders: Made[] = [];
  const feTrack = async (p: Promise<Pool>) => {
    const x = await p;
    fePools.push(x.id);
    return x;
  };
  const feOrder = async (P: Pool, ds: Array<{ domain: string; users: string[] }>) => {
    const m = await mkOrder(P, ds);
    feOrders.push(m);
    return m;
  };
  /** poll until fn() is truthy (or time runs out); returns the last value */
  const until = async <T,>(fn: () => Promise<T>, ms = 15000): Promise<T> => {
    const end = Date.now() + ms;
    let v = await fn();
    while (!v && Date.now() < end) {
      await sleep(200);
      v = await fn();
    }
    return v;
  };
  info("frontend dir", FE_DIR);
  try {
    // ── build ───────────────────────────────────────────────────────────────
    const vite = path.join(FE_DIR, "node_modules/.bin/vite");
    const b = spawnSync(vite, ["build", "--configLoader", "runner", "--logLevel", "error", "--outDir", DIST, "--emptyOutDir"], {
      cwd: FE_DIR,
      encoding: "utf8",
      env: { ...process.env, BROWSERSLIST_IGNORE_OLD_DATA: "1" },
    });
    feCleanups.push(() => fs.rmSync(DIST, { recursive: true, force: true }));
    check("FE0 the console builds", b.status === 0 && fs.existsSync(path.join(DIST, "index.html")), (b.stderr || b.stdout || "").slice(-1200));

    // ── the API and the built pages on one local port ───────────────────────
    const { createApp } = await import(`${SRC}/app.ts`);
    const { signToken } = await import(`${SRC}/modules/auth/auth.service.ts`);
    const { POOL_LOCK_WAIT_MS } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
    const app = createApp();
    const apiLog: Array<{ method: string; path: string; start: number; end: number; status: number }> = [];
    let ipSeq = 0;
    const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    const server = http.createServer((rq, rs) => {
      const u = new URL(rq.url ?? "/", "http://127.0.0.1");
      if (u.pathname.startsWith("/api/") || u.pathname === "/auth/me") {
        const entry = { method: rq.method ?? "", path: u.pathname, start: Date.now(), end: 0, status: 0 };
        apiLog.push(entry);
        rs.on("finish", () => {
          entry.end = Date.now();
          entry.status = rs.statusCode;
        });
        // a fresh client address per request: the app's rate limits count per address
        ipSeq++;
        rq.headers["x-forwarded-for"] = `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
        (app as any)(rq, rs);
        return;
      }
      let f = path.join(DIST, decodeURIComponent(u.pathname));
      if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, "index.html");
      rs.writeHead(200, { "content-type": TYPES[path.extname(f)] ?? "application/octet-stream" });
      fs.createReadStream(f).pipe(rs);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    feCleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const BASE = `http://127.0.0.1:${(server.address() as any).port}`;
    const posts = (re: RegExp) => apiLog.filter((e) => e.method === "POST" && re.test(e.path));

    // ── Chrome ──────────────────────────────────────────────────────────────
    const { chromium } = createRequire(`${BACKEND}/package.json`)("playwright");
    const ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"];
    let browser: any;
    try {
      browser = await chromium.launch({ channel: "chrome", headless: true, args: ARGS });
    } catch {
      browser = await chromium.launch({ headless: true, args: ARGS });
    }
    feCleanups.push(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    let offHost = 0;
    await ctx.route("**/*", (route: any) => {
      if (new URL(route.request().url()).hostname === "127.0.0.1") return route.continue();
      offHost++;
      return route.abort();
    });
    const token = signToken({ sub: "00000000-0000-0000-0000-0000000000fe", email: "frontend-qa@local", role: "super_admin" });
    await ctx.addInitScript((t: string) => localStorage.setItem("alms_token", t), token);
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e: Error) => pageErrors.push(e.message));
    page.on("dialog", (d: any) => d.accept());
    const open = async (p: string, ready: string | RegExp) => {
      await page.goto(BASE + p);
      await page.getByText(ready).first().waitFor({ timeout: 20000 });
      await page.waitForLoadState("networkidle");
    };
    // the page's text as laid out (innerText puts a break between flex items)
    const bodyText = async () => ((await page.evaluate(() => document.body.innerText)) ?? "").replace(/\s+/g, " ");
    /** "N client users[ + our admin]" spans of the seat lines, with their hovers */
    const seatSpans = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("span")]
          .map((s) => ({ s, text: (s.textContent ?? "").replace(/\s+/g, " ").trim() }))
          .filter(({ text }) => /^\d[\d,]* client users?( \+ our admin)?$/.test(text))
          .map(({ s, text }) => ({
            text,
            title: s.getAttribute("title"),
            live: !!s.closest("div")?.textContent?.includes("Live from Google"),
          })),
      );
    const resetButtons = () => page.getByRole("button", { name: /Reset to available|Resetting/ }).count();
    const domainArticle = (domain: string) => page.locator("article", { has: page.locator("h3", { hasText: domain }) });
    /** FE_SHOTS=<dir>: save a screenshot at the main steps, for a look at the pages */
    const shot = async (name: string) => {
      if (process.env.FE_SHOTS) await page.screenshot({ path: path.join(process.env.FE_SHOTS, `${name}.png`) });
    };
    /** the open dialog's text, or "" */
    const dialogText = async () => ((await page.getByRole("dialog").innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
    check("FE0 the console opens in Chrome", true);

    // ── FE1 seats#5: the seat line says where our admin's seat is ────────────
    section("FE1. frontend seats#5: seat line hovers on recycled pools (idle, 1 seat, placing, client-held) and legacy");
    const A = await feTrack(mkRecycledPool("frontend-idle", 3));
    await syncAdminLicense(A.id);
    const B1 = await feTrack(mkRecycledPool("frontend-oneseat", 1));
    await syncAdminLicense(B1.id);
    const C = await feTrack(mkRecycledPool("frontend-placing", 3, { newTokenWait: 100000 }));
    const OC = await feOrder(C, [{ domain: "frontend-placing-c.test", users: ["nora", "liam", "ava"] }]);
    await executeOrderProvisioning(OC.order.id);
    await syncAdminLicense(C.id);
    const D = await feTrack(mkRecycledPool("frontend-held", 4));
    const OD = await feOrder(D, [{ domain: "frontend-held-c.test", users: ["hana", "hugo"] }]);
    await executeOrderProvisioning(OD.order.id);
    await syncAdminLicense(D.id);
    const E = await feTrack(mkLegacyPool("frontend-legacy", 3));
    const OE = await feOrder(E, [{ domain: "frontend-legacy-c.test", users: ["lia"] }]);
    await executeOrderProvisioning(OE.order.id);
    await syncAdminLicense(E.id);
    info("FE1 states", {
      idle: [(await pool(A.id)).isPlaceholder, A.w.users.size],
      placing: [(await pool(C.id)).impersonationEmail, [...C.w.users.keys()]],
      held: [(await pool(D.id)).impersonationEmail, [...D.w.users.keys()]],
    });
    const seatCase = async (
      label: string,
      P: Pool,
      want: { line: RegExp; hover: RegExp | null; live: RegExp | null },
    ) => {
      await open(`/admin-pools/${P.id}`, /seats? used|Seats not counted/);
      const head = (await seatSpans()).find((x) => !x.live);
      const line = (await bodyText()).match(/\d+ of \d+ seats? used[^·]*·[^·]*·[^·]*free/)?.[0] ?? null;
      check(`FE1 ${label}: header reads ${want.line}`, !!line && want.line.test(line), line);
      check(
        `FE1 ${label}: header hover ${want.hover ?? "none"}`,
        want.hover ? !!head?.title && want.hover.test(head.title) : !head?.title,
        head,
      );
      await page.getByRole("tab", { name: /Workspace users \(live\)/ }).click();
      await page.getByText("Live from Google, not saved").waitFor({ timeout: 20000 });
      const live = (await seatSpans()).find((x) => x.live);
      check(
        `FE1 ${label}: live tab hover ${want.live ?? "none"}`,
        want.live ? !!live?.title && want.live.test(live.title) : !live?.title,
        live,
      );
      const all = [head?.title, live?.title].filter(Boolean).join(" ");
      check(`FE1 ${label}: no hover says our admin holds no seat`, !/holds none of the purchased seats/.test(all), all);
    };
    const FOR_SALE = /still holds one of these seats in Google.*counted as free.*removed when the next client is handed this pool/;
    const ONLY_SEAT = /only seat in Google.*no client can be placed here/;
    const HOLDS = /holds one of these seats while it is in the workspace/;
    await seatCase("idle recycled pool (3 seats)", A, { line: /^0 of 3 seats used · 0 client users · 3 free/, hover: FOR_SALE, live: FOR_SALE });
    // a 1-seat pool's seat can never be handed over; the backend may count it either way
    await seatCase("idle recycled pool (1 seat)", B1, { line: /of 1 seat used/, hover: ONLY_SEAT, live: ONLY_SEAT });
    await seatCase("recycled pool, client being placed", C, { line: /^3 of 3 seats used · 2 client users \+ our admin · 0 free/, hover: HOLDS, live: HOLDS });
    await seatCase("recycled pool the client holds", D, { line: /^2 of 4 seats used · 2 client users · 2 free/, hover: /every used seat is the client's/, live: /every used seat is the client's/ });
    // [rule 9, 2026-12-03] a client pool's stored admin is one of the client's users: no "+ our admin"
    {
      await open(`/admin-pools/${E.id}`, /seats? used|Seats not counted/);
      const line = (await bodyText()).match(/\d+ of \d+ seats? used[^·]*·[^·]*·[^·]*free/)?.[0] ?? null;
      check("FE1 legacy pool: header reads 2 of 3 seats used · 2 client users · 1 free (rule 9)", !!line && /^2 of 3 seats used · 2 client users · 1 free/.test(line), line);
      const head = (await seatSpans()).find((x) => !x.live);
      check("FE1 legacy pool: no hover says our admin holds a seat", !head?.title || !/our admin (still )?holds/.test(head.title), head);
    }

    // ── FE2 legacy#6: Reset to available ────────────────────────────────────
    // [review 2026-12-03] the reset is refused on every pool now (old-style pools stay as they are,
    // and only pools of ours take new clients), so no pool offers it
    section("FE2. frontend legacy#6: 'Reset to available' is offered on no pool; the backend refuses it, an old-style pool's too");
    for (const [label, P] of [["idle recycled", A], ["placing recycled", C], ["client-held recycled", D], ["legacy", E]] as const) {
      await open(`/admin-pools/${P.id}`, /seats? used/);
      check(`FE2 no 'Reset to available' on the ${label} pool (the backend refuses it there)`, (await resetButtons()) === 0);
    }
    const F = await feTrack(mkLegacyPool("frontend-reset", 3));
    const mReset = mark();
    const eReset = await rejects(rotatePoolToPlaceholder(F.id));
    check("FE2 the backend refuses to reset an old-style pool, saying why; nothing changed in Google or on the pool", !!eReset && /old-style pool/.test(eReset.message) && /Nothing was changed/.test(eReset.message) && gWrites(since(mReset)).length === 0 && (await pool(F.id)).isPlaceholder === false, eReset?.message);
    await open(`/admin-pools/${F.id}`, /seats? used|Seats not counted/);
    F.w.dwd = false; // Google refuses every call now
    // the same for Sync now (400 { ok: false, error })
    const syncResp = page.waitForResponse((r: any) => /verify-and-sync$/.test(r.url()), { timeout: 60000 });
    await page.getByRole("button", { name: /Sync now|Syncing/ }).click();
    const sr = await syncResp;
    const syncBody = await sr.json().catch(() => ({}));
    const syncShown = await until(async () => /Sync did not finish/.test(await bodyText()) && (await bodyText()).includes(String(syncBody.error ?? "@@none")), 5000);
    check("FE2 a failed Sync now shows why", sr.status() === 400 && syncShown, { status: sr.status(), body: syncBody });
    F.w.dwd = true;

    // ── FE3 legacy#2: billing Delete now ────────────────────────────────────
    section("FE3. frontend legacy#2: billing 'Delete now' shows the backend's refusal and reloads the list");
    // [re-check r1, I5: a legacy order's delete goes through, as before; the refusal comes from
    // a recycled pool our admin still runs]
    const G = await feTrack(mkRecycledPool("frontend-bill", 5, { newTokenWait: 100000 }));
    const OG = await feOrder(G, [
      { domain: "frontend-bill-a.test", users: ["ann"] },
      { domain: "frontend-bill-b.test", users: ["bob"] },
    ]);
    await executeOrderProvisioning(OG.order.id);
    await prisma.order.update({
      where: { id: OG.order.id },
      data: { status: "suspended", paymentMethod: "manual", suspendedAt: new Date() },
    });
    G.w.failNext.set("domains.delete:frontend-bill-b.test", 50);
    await open("/billing/suspended", OG.order.orderNumber);
    const delResp = page.waitForResponse((r: any) => r.url().endsWith(`/lifecycle-delete`), { timeout: 120000 });
    await page.locator("tr", { hasText: OG.order.orderNumber }).getByRole("button", { name: /Delete now/ }).click();
    const dr = await delResp;
    const delBody = await dr.json().catch(() => ({}));
    const tDel = Date.now();
    // the Suspended table lists no domains, so the domain's name on the page is the message
    const alertText = await until(async () => {
      const t = await bodyText();
      return t.includes("frontend-bill-b.test") && t.includes("could not be cancelled") ? t : "";
    }, 5000);
    check("FE3 the refusal (409) is shown, naming the order and the domain that could not be cancelled",
      dr.status() === 409 && new RegExp(`${OG.order.orderNumber}[^.]*not deleted`).test(alertText) && alertText.includes("frontend-bill-b.test"),
      { status: dr.status(), body: delBody, alerts: await page.getByRole("alert").allTextContents() });
    await shot("fe3-billing-delete-refused");
    const reloaded = await until(async () => apiLog.some((e) => e.method === "GET" && e.path === "/api/billing/dashboard/suspended" && e.start >= tDel - 50), 5000);
    check("FE3 the Suspended list is reloaded at once after the refusal", reloaded);
    const stillSuspended = ["suspended", "pending_delete"].includes((await orderRow(OG.order.id)).status);
    const rowShown = (await page.locator("tr", { hasText: OG.order.orderNumber }).count()) > 0;
    check("FE3 the row matches the order's real state after the refusal", rowShown === stillSuspended, { status: (await orderRow(OG.order.id)).status, rowShown });

    // ── FE4 legacy#7: cancels ───────────────────────────────────────────────
    section("FE4. frontend legacy#7: cancel timeouts, bulk cancel one at a time with each reason, reload after a 409");
    {
      // (a) the cancel calls' own timeout, read from the console's API module
      // the console's API module reads its token from localStorage: lend it an empty one
      const g = globalThis as any;
      const storage = Object.getOwnPropertyDescriptor(g, "localStorage");
      Object.defineProperty(g, "localStorage", {
        value: { getItem: () => null, setItem() {}, removeItem() {} },
        configurable: true,
        writable: true,
      });
      const feClient = await import(`${FE_DIR}/src/api/client.ts`);
      const feEp = await import(`${FE_DIR}/src/api/endpoints.ts`);
      const seen: Array<{ url: string; timeout: number | undefined }> = [];
      const prev = feClient.api.defaults.adapter;
      feClient.api.defaults.adapter = async (config: any) => {
        seen.push({ url: config.url, timeout: config.timeout });
        return { data: { ok: true }, status: 200, statusText: "OK", headers: {}, config };
      };
      try {
        await feEp.orders.cancelOrder("o");
        await feEp.orders.cancelDomain("d");
        await feEp.orders.cancelUser("u");
        await feEp.projects.cancel("p");
        await feEp.billing.lifecycleDelete("o");
      } finally {
        feClient.api.defaults.adapter = prev;
        if (storage) Object.defineProperty(g, "localStorage", storage);
        else delete g.localStorage;
      }
      // [re-check round 2, P9: the backend waits 8 s in all for busy pools per request, and
      // production answers through Cloudflare, whose edge gives up after 100 s (nginx waits
      // 120 s): the console gives up at 95 s, saying the cancel may still be running]
      check("FE4a every cancel call waits well past the default 30 s and gives up before Cloudflare's 100 s edge limit",
        seen.length === 5 && seen.every((s) => (s.timeout ?? 0) >= 90_000 && (s.timeout ?? 0) < 100_000), seen);
    }

    // (b1) two domains of one recycled pool our operator runs. Cancelling domain a holds the
    // pool's lock longer than the backend's lock wait; the browser holds domain b's cancel
    // back 400 ms, so when both are sent together a gets the lock first and b is refused as
    // busy. Sent one after the other, both are cancelled.
    const H = await feTrack(mkRecycledPool("frontend-bulk", 6, { newTokenWait: 100000 }));
    const OH = await feOrder(H, [
      { domain: "frontend-bulk-a.test", users: ["ada", "abe"] },
      { domain: "frontend-bulk-b.test", users: ["bea", "bo"] },
    ]);
    await executeOrderProvisioning(OH.order.id);
    info("FE4b pool H", { imp: (await pool(H.id)).impersonationEmail, google: [...H.w.users.keys()], lockWaitMs: POOL_LOCK_WAIT_MS });
    const slowMs = Math.ceil((Number(POOL_LOCK_WAIT_MS) + 2500) / 3);
    const origAdmin = google.admin;
    google.admin = (opts: any) => {
      const a = origAdmin(opts);
      if (lc(opts?.auth?.subject) !== H.op) return a;
      const del = a.users.delete;
      a.users.delete = async (p: any) => {
        if (lc(p.userKey).endsWith("@frontend-bulk-a.test")) await sleep(slowMs);
        return del(p);
      };
      const ddel = a.domains.delete;
      a.domains.delete = async (p: any) => {
        if (lc(p.domainName) === "frontend-bulk-a.test") await sleep(slowMs);
        return ddel(p);
      };
      return a;
    };
    feCleanups.push(() => {
      google.admin = origAdmin;
    });
    await open(`/orders/${OH.order.id}`, "frontend-bulk-a.test");
    const bId = OH.ods[1]!.od.id;
    const holdB = async (route: any) => {
      await sleep(400);
      await route.continue();
    };
    await page.route(`**/api/orders/domains/${bId}/cancel`, holdB);
    await page.getByLabel("Select frontend-bulk-a.test").check();
    await page.getByLabel("Select frontend-bulk-b.test").check();
    await page.getByRole("button", { name: "Cancel selected domains" }).first().click();
    const dlg = page.getByRole("dialog");
    await dlg.getByRole("button", { name: "Cancel selected domains" }).click();
    const settled = await until(async () => {
      const busy = await dlg.getByRole("button", { name: "Working…" }).count().catch(() => 0);
      const open1 = await dlg.count();
      return busy === 0 && (open1 === 0 || /could not be cancelled|failed to cancel/.test(await dialogText()));
    }, 120000);
    google.admin = origAdmin;
    await page.unroute(`**/api/orders/domains/${bId}/cancel`, holdB);
    const bulkPosts = posts(/^\/api\/orders\/domains\/[^/]+\/cancel$/).slice(-2);
    const dA = await domRow(OH.ods[0]!.od.id);
    const dB = await domRow(OH.ods[1]!.od.id);
    check("FE4b both domains of one recycled pool are cancelled by one bulk cancel", settled && dA.status === "cancelled" && dB.status === "cancelled",
      { a: dA.status, b: dB.status, dialog: await dlg.allTextContents().catch(() => []) });
    check("FE4b the bulk cancel sends one domain at a time", bulkPosts.length === 2 && bulkPosts[0]!.end <= bulkPosts[1]!.start,
      bulkPosts.map((e) => ({ start: e.start, end: e.end, status: e.status })));

    // (b2) one domain refused: the dialog names it with the backend's reason
    const I2 = await feTrack(mkLegacyPool("frontend-bulkfail", 5));
    const OI = await feOrder(I2, [
      { domain: "frontend-bulkfail-a.test", users: ["cal"] },
      { domain: "frontend-bulkfail-b.test", users: ["cy"] },
    ]);
    await executeOrderProvisioning(OI.order.id);
    I2.w.failNext.set("domains.delete:frontend-bulkfail-b.test", 50);
    await open(`/orders/${OI.order.id}`, "frontend-bulkfail-a.test");
    await page.getByLabel("Select frontend-bulkfail-a.test").check();
    await page.getByLabel("Select frontend-bulkfail-b.test").check();
    await page.getByRole("button", { name: "Cancel selected domains" }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel selected domains" }).click();
    const bulkAlert = await until(async () => {
      const t = await dialogText();
      return /could not be cancelled|failed to cancel/.test(t) ? t : "";
    }, 60000);
    await shot("fe4b-bulk-refused");
    check("FE4b a refused domain is listed with the backend's own reason",
      /frontend-bulkfail-b\.test: The users on frontend-bulkfail-b\.test were removed, but Google did not remove the domain/.test(bulkAlert) && !/frontend-bulkfail-a\.test:/.test(bulkAlert),
      bulkAlert);
    const aCancelled = await until(async () => /Cancelled/.test((await domainArticle("frontend-bulkfail-a.test").textContent()) ?? ""), 5000);
    check("FE4b the order is reloaded: the cancelled domain shows Cancelled without a page reload", aCancelled);
    check("FE4b only the refused domain stays selected", (await page.getByLabel("Select frontend-bulkfail-b.test").isChecked()) && (await page.getByLabel("Select frontend-bulkfail-a.test").count()) === 0);
    // Google lets go of the domain and someone cancels it meanwhile; confirming again in the
    // still-open dialog retries only it, and "Domain already cancelled" counts as done
    I2.w.failNext.delete("domains.delete:frontend-bulkfail-b.test");
    await cancelOrderDomain(OI.ods[1]!.od.id, actor);
    const retryResp = page.waitForResponse((r: any) => r.url().endsWith(`/api/orders/domains/${OI.ods[1]!.od.id}/cancel`), { timeout: 60000 });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel selected domains" }).click();
    const rr2 = await retryResp;
    const closed2 = await until(async () => (await page.getByRole("dialog").count()) === 0, 5000);
    check("FE4b confirming again retries only the refused domain, and 'already cancelled' counts as done",
      rr2.status() === 409 && closed2 && posts(/^\/api\/orders\/domains\/[^/]+\/cancel$/).filter((e) => e.path.includes(OI.ods[0]!.od.id)).length === 1,
      { status: rr2.status(), dialog: await dialogText() });

    // (c) whole-order cancel refused (409): the message names the domain, the page reloads
    // [re-check r1, I5: on a recycled pool our admin runs; a legacy order is cancelled anyway: FE4e]
    const J = await feTrack(mkRecycledPool("frontend-ordercancel", 5, { newTokenWait: 100000 }));
    const OJ = await feOrder(J, [
      { domain: "frontend-ordercancel-a.test", users: ["dan"] },
      { domain: "frontend-ordercancel-b.test", users: ["dot"] },
    ]);
    await executeOrderProvisioning(OJ.order.id);
    J.w.failNext.set("domains.delete:frontend-ordercancel-b.test", 50);
    await open(`/orders/${OJ.order.id}`, "frontend-ordercancel-a.test");
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill(OJ.order.orderNumber);
    const ocResp = page.waitForResponse((r: any) => r.url().endsWith(`/api/orders/${OJ.order.id}/cancel`), { timeout: 120000 });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel entire order" }).click();
    const ocr = await ocResp;
    const ocAlert = await until(async () => ((await dialogText()).includes("could not be cancelled") ? dialogText() : ""), 5000);
    await shot("fe4c-order-cancel-409");
    check("FE4c the order cancel's 409 is shown, naming the domain that could not be cancelled",
      ocr.status() === 409 && /frontend-ordercancel-b\.test/.test(ocAlert), { status: ocr.status(), ocAlert });
    const ocA = await until(async () => /Cancelled/.test((await domainArticle("frontend-ordercancel-a.test").textContent()) ?? ""), 5000);
    check("FE4c after the 409 the order is reloaded: the domain that was cancelled shows Cancelled", ocA);

    // (c) the same for a project cancel
    const K = await feTrack(mkRecycledPool("frontend-proj", 5, { newTokenWait: 100000 }));
    await prisma.adminAccount.update({ where: { id: K.id }, data: { projectName: "frontend-proj-x" } });
    const OK2 = await feOrder(K, [
      { domain: "frontend-proj-a.test", users: ["eve"] },
      { domain: "frontend-proj-b.test", users: ["eli"] },
    ]);
    await executeOrderProvisioning(OK2.order.id);
    K.w.failNext.set("domains.delete:frontend-proj-b.test", 50);
    await open(`/projects/${encodeURIComponent("frontend-proj-x")}`, "frontend-proj-a.test");
    await page.getByRole("button", { name: "Cancel project" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("frontend-proj-x");
    const pcResp = page.waitForResponse((r: any) => r.url().endsWith("/api/projects/cancel"), { timeout: 120000 });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel entire project" }).click();
    const pcr = await pcResp;
    const pcAlert = await until(async () => ((await dialogText()).includes("could not be cancelled") ? dialogText() : ""), 5000);
    check("FE4c the project cancel's 409 is shown, naming the domain that could not be cancelled",
      pcr.status() === 409 && /frontend-proj-b\.test/.test(pcAlert), { status: pcr.status(), pcAlert });
    const projRow = async (d: string) => ((await page.locator("tr", { hasText: d }).textContent()) ?? "");
    const pcA = await until(async () => /Cancelled/.test(await projRow("frontend-proj-a.test")), 5000);
    check("FE4c after the 409 the project is reloaded: the domain that was cancelled shows Cancelled", pcA, await projRow("frontend-proj-a.test"));

    // (e) [re-check r1, P8/P10] a legacy order whose domain Google won't remove is cancelled, as
    // before; the page says which domain Google did not remove and why
    const JL = await feTrack(mkLegacyPool("frontend-legacycancel", 5));
    const OJL = await feOrder(JL, [
      { domain: "frontend-legacycancel-a.test", users: ["lia"] },
      { domain: "frontend-legacycancel-b.test", users: ["lou"] },
    ]);
    await executeOrderProvisioning(OJL.order.id);
    JL.w.failNext.set("domains.delete:frontend-legacycancel-b.test", 50);
    await open(`/orders/${OJL.order.id}`, "frontend-legacycancel-a.test");
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill(OJL.order.orderNumber);
    const olResp = page.waitForResponse((r: any) => r.url().endsWith(`/api/orders/${OJL.order.id}/cancel`), { timeout: 120000 });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel entire order" }).click();
    const olr = await olResp;
    const olNotice = await until(async () => {
      const t = (await page.getByRole("status").allTextContents()).join(" ");
      return /Google did not remove one domain/.test(t) && /frontend-legacycancel-b\.test/.test(t) ? t : "";
    }, 8000);
    await shot("fe4e-legacy-order-cancel");
    check("FE4e a legacy order with a domain Google refused is cancelled (200), and the page names that domain and why",
      olr.status() === 200 && !!olNotice && (await orderRow(OJL.order.id)).status === "cancelled",
      { status: olr.status(), notice: olNotice, st: (await orderRow(OJL.order.id)).status });
    JL.w.failNext.delete("domains.delete:frontend-legacycancel-b.test");

    // (d) a domain on a pool the client holds is queued (hand-back): shown as "Cancelling"
    await open(`/orders/${OD.order.id}`, "frontend-held-c.test");
    await domainArticle("frontend-held-c.test").getByRole("button", { name: "Cancel domain" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("frontend-held-c.test");
    const cdResp = page.waitForResponse((r: any) => /\/api\/orders\/domains\/[^/]+\/cancel$/.test(r.url()), { timeout: 120000 });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel domain" }).click();
    const cdr = await cdResp;
    const cancellingShown = await until(async () => /Cancelling/.test((await domainArticle("frontend-held-c.test").textContent()) ?? ""), 5000);
    check("FE4d a queued hand-back's domain shows 'Cancelling' in sentence case",
      cdr.status() === 200 && (await domRow(OD.ods[0]!.od.id)).status === "cancelling" && cancellingShown,
      { status: cdr.status(), text: await domainArticle("frontend-held-c.test").textContent() });

    // ── FE5 Verify now: users held for the hand-over, with the reason ────────
    section("FE5. frontend: Verify now shows why users are still waiting");
    // 3 seats, our admin on one: 2 of the 3 users fit, the third waits for the hand-over,
    // which waits for the client's admin (not usable yet)
    const V = await feTrack(mkRecycledPool("frontend-verify", 3, { newTokenWait: 100000 }));
    const OV = await feOrder(V, [{ domain: "frontend-verify-c.test", users: ["vic", "val", "vera"] }]);
    await prisma.orderDomain.update({
      where: { id: OV.ods[0]!.od.id },
      data: { verificationStatus: "pending_dns", verificationToken: "google-site-verification=frontend-fake" },
    });
    await open(`/orders/${OV.order.id}`, "frontend-verify-c.test");
    const vResp = page.waitForResponse((r: any) => /\/api\/orders\/domains\/[^/]+\/verify$/.test(r.url()), { timeout: 120000 });
    await page.getByRole("button", { name: /Verify now/ }).first().click();
    const vr = await vResp;
    const vBody = await vr.json().catch(() => ({}));
    const noteShown = await until(async () => {
      const t = (await page.getByRole("status").allTextContents()).join(" ");
      return !!vBody.note && t.includes(vBody.note) && /waiting/.test(t);
    }, 5000);
    await shot("fe5-verify-held");
    check("FE5 the backend held users (usersHeld > 0, with a note)", vBody.ok === true && (vBody.usersHeld ?? 0) > 0 && !!vBody.note, vBody);
    check("FE5 the page shows how many users wait and the note", noteShown, { body: vBody, status: await page.getByRole("status").allTextContents() });

    // ── FE6 closed orders ───────────────────────────────────────────────────
    section("FE6. frontend: a cancelled or deleted order offers no cancel and no retry");
    for (const st of ["cancelled", "deleted"] as const) {
      const P = await feTrack(mkLegacyPool(`frontend-closed-${st}`, 2));
      const O = await feOrder(P, [{ domain: `frontend-closed-${st}.test`, users: ["zed"] }]);
      await prisma.orderDomain.updateMany({ where: { orderId: O.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      await prisma.order.update({ where: { id: O.order.id }, data: { status: st } });
      await open(`/orders/${O.order.id}`, `frontend-closed-${st}.test`);
      const cancelBtn = await page.getByRole("button", { name: "Cancel order" }).count();
      const retryBtn = await page.getByRole("button", { name: /Retry failed users/ }).count();
      check(`FE6 a ${st} order shows no 'Cancel order' and no 'Retry failed users'`, cancelBtn === 0 && retryBtn === 0, { cancelBtn, retryBtn });
    }

    // ── FE7 life journey labels ─────────────────────────────────────────────
    section("FE7. frontend: the life journey labels every pool event type the backend records");
    const srcFiles: string[] = [];
    const walk = (d: string) => {
      for (const n of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, n.name);
        if (n.isDirectory()) walk(f);
        else if (f.endsWith(".ts")) srcFiles.push(f);
      }
    };
    walk(SRC);
    const types = new Set<string>();
    for (const f of srcFiles) {
      const t = fs.readFileSync(f, "utf8");
      for (const m of t.matchAll(/recordPoolEvent(?:Once)?\(\{[\s\S]{0,400}?eventType:\s*([^\n]+)/g)) {
        for (const lit of m[1]!.matchAll(/"([a-z0-9_.]+)"/g)) types.add(lit[1]!);
      }
    }
    for (const t of ["operator_removal_pending", "client_admins_demoted", "way_in_removed", "operator_stone_rotated"]) types.add(t);
    info("FE7 event types", [...types].sort());
    const L = await feTrack(mkLegacyPool("frontend-events", 2));
    let k = 0;
    for (const t of types) {
      await prisma.adminPoolEvent.create({
        data: { adminAccountId: L.id, eventType: t, detail: `frontend-type:${t}`, createdAt: new Date(Date.now() - 1000 * ++k) },
      });
    }
    await open(`/admin-pools/${L.id}`, "Life journey");
    await page.locator("#journey-title").scrollIntoViewIfNeeded();
    await shot("fe7-life-journey");
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('section[aria-labelledby="journey-title"] ol li')].map((li) => ({
        label: (li.querySelector("span.font-medium")?.textContent ?? "").trim(),
        detail: [...li.querySelectorAll("div")].map((d) => d.textContent ?? "").find((x) => x.startsWith("frontend-type:")) ?? "",
      })),
    );
    const labelOf = new Map(rows.map((r: any) => [r.detail.replace("frontend-type:", ""), r.label]));
    const WANT: Record<string, string> = {
      operator_handed_over: "Handed over to the client's admin",
      operator_removed: "Our admin removed",
      operator_remove_failed: "Our admin not removed yet",
      operator_restored: "Our admin restored",
      operator_restore_failed: "Our admin not brought back",
      operator_replaced: "Our admin's account replaced",
      seat_freed: "Seat freed for our admin",
      client_admin_waiting: "Waiting for the client's admin",
      placeholder_remove_failed: "Placeholder admin not deleted",
      migration_enqueued: "Cancel queued",
      operator_removal_pending: "Our admin's removal pending",
      client_admins_demoted: "Client's admins demoted",
      way_in_removed: "Way-in account removed",
      operator_stone_rotated: "Our admin stone rotated",
    };
    const bad: string[] = [];
    for (const t of types) {
      const l = labelOf.get(t) ?? "";
      const words = l.split(" ").slice(1);
      const sentenceCase = /^[A-Z]/.test(l) && words.every((w) => !/^[A-Z][a-z]/.test(w) || /^(Google|API|DNS)$/.test(w));
      if (!l || /[_.]/.test(l) || /\boperator\b/i.test(l) || !sentenceCase || (WANT[t] && WANT[t] !== l)) bad.push(`${t} -> ${l || "(missing)"}`);
    }
    check(`FE7 all ${types.size} event types have plain sentence-case labels (our admin, not operator)`, bad.length === 0, bad);

    // ── FE8 the pool record, read as the backend reads it ───────────────────
    section("FE8. frontend: lib/poolIdentity.ts reads a pool record by the backend's rules (poolOperator.ts)");
    try {
      const be = await import(`${SRC}/modules/admins/poolOperator.ts`);
      const fe = await import(`${FE_DIR}/src/lib/poolIdentity.ts`);
      const sub = "frontend-ident.dukori.test";
      const ids: any[] = [
        { impersonationEmail: "ops@legacy.test" },
        { impersonationEmail: "ops@legacy.test", consoleEmail: "console@legacy.test" },
        // legacy "Reset to available": placeholder on a system sub-domain, or on the pool's own domain
        { impersonationEmail: "ops@legacy.test", isPlaceholder: true, placeholderEmail: "avail-1@avail-1.sys.test", placeholderDomain: "avail-1.sys.test" },
        { impersonationEmail: "ops@legacy.test", isPlaceholder: true, placeholderEmail: "avail-1@legacy.test", placeholderDomain: "legacy.test" },
        // recycled: idle, placing, client-held, client-held with an upper-case address
        { impersonationEmail: `s-patel@${sub}`, isPlaceholder: true, placeholderEmail: `s-patel@${sub}`, placeholderDomain: sub },
        { impersonationEmail: `s-patel@${sub}`, isPlaceholder: false, placeholderEmail: `s-patel@${sub}`, placeholderDomain: sub },
        { impersonationEmail: "nora@client.test", isPlaceholder: false, placeholderEmail: `s-patel@${sub}`, placeholderDomain: sub },
        { impersonationEmail: "Nora@Client.test", isPlaceholder: true, placeholderEmail: `S-Patel@${sub.toUpperCase()}`, placeholderDomain: sub },
        { impersonationEmail: `s-patel@${sub}`, consoleEmail: "staff@client.test", isPlaceholder: true, placeholderEmail: `s-patel@${sub}`, placeholderDomain: sub },
        // a stored sub-domain nobody of ours lives on
        { impersonationEmail: "nora@client.test", isPlaceholder: false, placeholderEmail: null, placeholderDomain: sub },
        { impersonationEmail: "nora@client.test", isPlaceholder: true, placeholderEmail: "nora@client.test", placeholderDomain: sub },
      ];
      const diffs: unknown[] = [];
      for (const p of ids) {
        for (const fn of ["recycledSubdomain", "isRecycledPool", "operatorOnSubdomain"]) {
          if (be[fn](p) !== fe[fn](p)) diffs.push({ fn, p, backend: be[fn](p), console: fe[fn](p) });
        }
        if (be.runsAsClientAdmin(p) !== (fe.isRecycledPool(p) && !fe.operatorOnSubdomain(p))) diffs.push({ fn: "runsAsClientAdmin", p });
        if (fe.operatorSeatForSale(p) !== (be.operatorOnSubdomain(p) && p.isPlaceholder === true)) diffs.push({ fn: "operatorSeatForSale", p });
      }
      check(`FE8 the console and the backend agree on ${ids.length} pool identities`, diffs.length === 0, diffs);
    } catch (e) {
      check("FE8 the console and the backend agree on pool identities", false, String((e as Error)?.message ?? e).slice(0, 400));
    }

    // ── FE10 re-check P4/P9: why a recycled pool is not offered ─────────────
    section("FE10. frontend re-check P4/P9: the pool page and the pools list say a recycled pool is not offered (1 seat; its last cancel not finished)");
    {
      const one = await feTrack(mkRecycledPool("frontend-rc-oneseat", 1));
      const two = await feTrack(mkRecycledPool("frontend-rc-twoseat", 2));
      const unf = await feTrack(mkRecycledPool("frontend-rc-unfinished", 3));
      // unf: its last client's cancel removed the domain but did not secure our admin
      const OU = await feOrder(unf, [{ domain: "frontend-rc-unfinished-c.test", users: ["uma"] }]);
      unf.w.domains.delete("frontend-rc-unfinished-c.test");
      await prisma.orderUser.updateMany({ where: { orderId: OU.order.id }, data: { status: "deleted", deletedAt: new Date() } });
      await prisma.orderDomain.updateMany({ where: { orderId: OU.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      await prisma.order.update({ where: { id: OU.order.id }, data: { status: "cancelled" } });
      await prisma.adminAccount.update({ where: { id: unf.id }, data: { isPlaceholder: false, idleSince: null } });
      for (const p of [one, two, unf]) await auditPool(p.id);

      await open(`/admin-pools/${one.id}`, "Google Workspace audit");
      const oneNote = await until(async () => /Not offered to new clients: it has only 1 seat/.test(await bodyText()), 10000);
      await shot("fe10-one-seat");
      check("FE10 a 1-seat recycled pool's page says it is not offered (only 1 seat), not 'Empty and working'",
        oneNote && !/Empty and working, so a new client can be placed here/.test(await bodyText()),
        (await bodyText()).match(/(Not offered[^.]*\.|Empty and working[^.]*)/)?.[0]);
      await open(`/admin-pools/${unf.id}`, "Google Workspace audit");
      const unfNote = await until(async () => /Not offered to new clients: its last client's cancel has not finished/.test(await bodyText()), 10000);
      check("FE10 a pool whose last cancel did not finish says so on its page, with what to do (Finish cancel)", unfNote && /Finish cancel/.test(await bodyText()), (await bodyText()).match(/Not offered[^.]*\./)?.[0]);
      await open(`/admin-pools/${two.id}`, "Google Workspace audit");
      const twoNote = await until(async () => /Empty and working, so a new client can be placed here/.test(await bodyText()), 10000);
      check("FE10 an idle 2-seat recycled pool is still 'Empty and working'", twoNote);

      // the pools list: the Empty dot only for the pool the backend offers
      await open("/admin-pools", "Every Google Workspace admin pool");
      const rowText = async (name: string) => {
        await page.getByLabel("Search pools").fill(name);
        await until(async () => (await page.locator("tr", { hasText: `${name}.dukori.test` }).count()) > 0, 10000);
        await page.waitForLoadState("networkidle");
        return ((await page.locator("tr", { hasText: `${name}.dukori.test` }).first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      };
      const r1 = await rowText("frontend-rc-oneseat");
      const r2 = await rowText("frontend-rc-twoseat");
      const r3 = await rowText("frontend-rc-unfinished");
      check("FE10 the pools list shows 'Empty' only for the 2-seat idle pool (not the 1-seat one, nor the unfinished one)",
        !/\bEmpty\b/.test(r1) && /\bEmpty\b/.test(r2) && !/\bEmpty\b/.test(r3),
        { r1, r2, r3 });
    }

    // ── FE11 re-check P1/P10: Finish cancel and a cancel's note ─────────────
    section("FE11. frontend re-check P1/P10: Finish cancel on a cancel that did not finish; the note of a pool-less domain's cancel");
    {
      const F = await feTrack(mkRecycledPool("frontend-rc-finish", 3));
      const OF = await feOrder(F, [{ domain: "frontend-rc-finish-c.test", users: ["fin"] }]);
      F.w.domains.delete("frontend-rc-finish-c.test");
      await prisma.orderUser.updateMany({ where: { orderId: OF.order.id }, data: { status: "deleted", deletedAt: new Date() } });
      await prisma.orderDomain.updateMany({ where: { orderId: OF.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      await prisma.order.update({ where: { id: OF.order.id }, data: { status: "cancelled" } });
      await prisma.adminAccount.update({ where: { id: F.id }, data: { isPlaceholder: false, idleSince: null } });
      await open(`/orders/${OF.order.id}`, "frontend-rc-finish-c.test");
      const btn = domainArticle("frontend-rc-finish-c.test").getByRole("button", { name: "Finish cancel" });
      const shown = (await btn.count()) === 1 && /This cancel did not finish/.test((await domainArticle("frontend-rc-finish-c.test").innerText()) ?? "");
      await shot("fe11-finish-cancel");
      check("FE11 a cancelled domain whose cancel did not finish shows Finish cancel and says why", shown, (await domainArticle("frontend-rc-finish-c.test").innerText().catch(() => "")).slice(0, 400));
      if (shown) {
        const resp = page.waitForResponse((r: any) => /\/api\/orders\/domains\/[^/]+\/cancel$/.test(r.url()), { timeout: 60000 });
        await btn.click();
        const rr = await resp;
        const done = await until(async () => /Cancel finished/.test((await domainArticle("frontend-rc-finish-c.test").innerText()) ?? ""), 10000);
        const gone = await until(async () => (await domainArticle("frontend-rc-finish-c.test").getByRole("button", { name: "Finish cancel" }).count()) === 0, 10000);
        check("FE11 Finish cancel finishes it: 'Cancel finished' with the backend's note; the button goes; the pool is available",
          rr.status() === 200 && done && gone && (await pool(F.id)).isPlaceholder === true,
          { status: rr.status(), text: (await domainArticle("frontend-rc-finish-c.test").innerText().catch(() => "")).slice(0, 400) });
      }

      const N = await feTrack(mkLegacyPool("frontend-rc-nopool", 3));
      const ON = await feOrder(N, [{ domain: "frontend-rc-nopool-c.test", users: ["nia"] }]);
      await executeOrderProvisioning(ON.order.id);
      await prisma.orderDomain.updateMany({ where: { orderId: ON.order.id }, data: { adminAccountId: null } });
      await open(`/orders/${ON.order.id}`, "frontend-rc-nopool-c.test");
      const resp2 = page.waitForResponse((r: any) => /\/api\/orders\/domains\/[^/]+\/cancel$/.test(r.url()), { timeout: 60000 });
      await domainArticle("frontend-rc-nopool-c.test").getByRole("button", { name: "Cancel domain" }).click();
      await page.getByRole("dialog").getByRole("textbox").fill("frontend-rc-nopool-c.test");
      await page.getByRole("dialog").getByRole("button", { name: "Cancel domain" }).click();
      const r2 = await resp2;
      const body2 = await r2.json().catch(() => ({}));
      const noted = await until(async () => /no admin pool any more/.test((await domainArticle("frontend-rc-nopool-c.test").innerText()) ?? ""), 10000);
      await shot("fe11-no-pool-note");
      check("FE11 EXPECTED (P10): a pool-less domain's cancel shows the backend's note (nothing removed in Google, users left as they are)",
        r2.status() === 200 && /no admin pool any more/.test(body2.note ?? "") && noted,
        { status: r2.status(), body: body2, text: (await domainArticle("frontend-rc-nopool-c.test").innerText().catch(() => "")).slice(0, 400) });
    }

    // ── FE12-FE14 re-check round 2 (P2, P4, P9, P10, P13) ───────────────────
    section("FE12. frontend re-check-2 P4/P10: billing 'Delete now' says what Google kept; a stopped automatic deletion says so on its row");
    {
      const L = await feTrack(mkLegacyPool("frontend-r2-bill", 8));
      const OL = await feOrder(L, [
        { domain: "frontend-r2-billok.test", users: ["amy"] },
        { domain: "frontend-r2-billstuck.test", users: ["bob"] },
      ]);
      await executeOrderProvisioning(OL.order.id);
      // a user the client made there, which Google refuses to delete: the domain stays
      addUser(L.w, "held@frontend-r2-billstuck.test");
      L.w.failNext.set("users.delete:held@frontend-r2-billstuck.test", 50);
      await prisma.order.update({ where: { id: OL.order.id }, data: { status: "suspended", paymentMethod: "manual", suspendedAt: new Date() } });
      await open("/billing/suspended", OL.order.orderNumber);
      const delResp = page.waitForResponse((r: any) => r.url().endsWith(`/lifecycle-delete`), { timeout: 120000 });
      await page.locator("tr", { hasText: OL.order.orderNumber }).getByRole("button", { name: /Delete now/ }).click();
      const dr = await delResp;
      const delBody = await dr.json().catch(() => ({}));
      const said = await until(async () => {
        const t = await bodyText();
        return new RegExp(`Order ${OL.order.orderNumber} was deleted, but Google did not remove one domain`).test(t) && /frontend-r2-billstuck\.test: The users on frontend-r2-billstuck\.test were removed, but Google did not remove the domain/.test(t) ? t : "";
      }, 10000);
      await shot("fe12-delete-now-kept-domain");
      check("FE12 EXPECTED (P4): Delete now on a legacy order whose domain Google kept: the page says the order was deleted but Google did not remove that domain, and why",
        dr.status() === 200 && delBody.notCancelled?.length === 1 && !!said,
        { status: dr.status(), body: delBody, text: (await bodyText()).slice(0, 700) });
      L.w.failNext.delete("users.delete:held@frontend-r2-billstuck.test");

      // a Stripe order whose automatic deletion stopped (nothing retries it)
      const G = await feTrack(mkLegacyPool("frontend-r2-stop", 4));
      const OG = await feOrder(G, [{ domain: "frontend-r2-stop-c.test", users: ["sam"] }]);
      await prisma.order.update({ where: { id: OG.order.id }, data: { status: "pending_delete", paymentMethod: "stripe", scheduledDeleteAt: null, suspendedAt: new Date() } });
      await prisma.auditLog.create({
        data: {
          eventType: "order.lifecycle_delete_failed",
          actorType: "system",
          targetType: "order",
          targetId: OG.order.id,
          targetLabel: OG.order.orderNumber,
          severity: "critical",
          payload: { error: "frontend-r2-stop-c.test: Another job is working on this pool right now (fe12). Try again in a minute.", next: "Press Delete now" },
        },
      });
      await open("/billing/suspended", OG.order.orderNumber);
      const rowText = ((await page.locator("tr", { hasText: OG.order.orderNumber }).innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      await shot("fe12-deletion-stopped");
      check("FE12 EXPECTED (P10): a stopped automatic deletion says so on its row: 'Deletion stopped', the reason, then press Delete now",
        /Deletion stopped/.test(rowText) && /Another job is working on this pool right now \(fe12\)/.test(rowText) && /press Delete now/.test(rowText), rowText);
    }

    section("FE13. frontend re-check-2 P13: the Migrations pages name a cancel on a client-held pool for what it is");
    {
      const H = await feTrack(mkRecycledPool("frontend-r2-hb", 4));
      const OH = await feOrder(H, [{ domain: "frontend-r2-hb-c.test", users: ["hal", "hap"] }]);
      await executeOrderProvisioning(OH.order.id);
      const r: any = await cancelOrderDomain(OH.ods[0]!.od.id, actor);
      const task = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      await open("/migrations", "Migrations");
      const list = await bodyText();
      // [pool recycle, 2026-12-03] the subtitle names both kinds of cancel (frontend wording may change)
      check("FE13 EXPECTED (P13): the Migrations page says it lists cancels on recycled pools too, not only primary-domain recycles",
        /Primary-domain recycles, and cancels on recycled pools a client holds/.test(list) || (/recycl/i.test(list) && /(a client holds|brought back)/i.test(list)), list.slice(0, 300));
      await open(`/migrations/${task.migrationRunId}`, "frontend-r2-hb-c.test");
      const detail = await bodyText();
      await shot("fe13-handback-task");
      const sub = H.sub.replace(/\./g, "\\.");
      check("FE13 EXPECTED (P13): a hand-back task reads 'Cancel <domain>: our admin back on <sub-domain>', not as a move of the client's domain",
        new RegExp(`Cancel frontend-r2-hb-c\\.test: our admin back on ${sub}`).test(detail) && !/arrow_forward/.test(detail), detail.slice(0, 500));
      await runTaskUntilDone(r.migrationTaskId, 8);
    }

    section("FE14. frontend re-check-2 P9/P2: a bulk cancel stops after a domain's cancel gets no answer in time; Retry is offered while our admin still runs a client's pool");
    {
      const B = await feTrack(mkLegacyPool("frontend-r2-bulk", 6));
      const OB = await feOrder(B, [
        { domain: "frontend-r2-bulk-a.test", users: ["ada"] },
        { domain: "frontend-r2-bulk-b.test", users: ["bea"] },
      ]);
      await executeOrderProvisioning(OB.order.id);
      await open(`/orders/${OB.order.id}`, "frontend-r2-bulk-a.test");
      const aId = OB.ods[0]!.od.id;
      // the proxy in front of the backend gave up on domain a's cancel (a gateway timeout)
      const gw = (route: any) => route.fulfill({ status: 504, contentType: "text/html", body: "<html>504 Gateway Time-out</html>" });
      await page.route(`**/api/orders/domains/${aId}/cancel`, gw);
      const before = posts(/^\/api\/orders\/domains\/[^/]+\/cancel$/).length;
      await page.getByLabel("Select frontend-r2-bulk-a.test").check();
      await page.getByLabel("Select frontend-r2-bulk-b.test").check();
      await page.getByRole("button", { name: "Cancel selected domains" }).first().click();
      const dlg = page.getByRole("dialog");
      await dlg.getByRole("button", { name: "Cancel selected domains" }).click();
      const text = await until(async () => {
        const t = await dialogText();
        return /Not sent: the cancel of frontend-r2-bulk-a\.test got no answer in time/.test(t) ? t : "";
      }, 20000);
      await page.unroute(`**/api/orders/domains/${aId}/cancel`, gw);
      await shot("fe14-bulk-timeout");
      const sent = posts(/^\/api\/orders\/domains\/[^/]+\/cancel$/).length - before;
      check("FE14 EXPECTED (P9): after domain a's cancel got no answer in time, domain b is not sent; the dialog says the cancel may still be running and b was not sent",
        !!text && /may still be running/.test(text) && sent === 0 && (await domRow(OB.ods[1]!.od.id)).status !== "cancelled",
        { sent, text: text || (await dialogText()).slice(0, 600) });
      await page.keyboard.press("Escape").catch(() => {});

      // an imported client (records only) on a recycled pool our admin still runs: the order is active
      const I = await feTrack(mkRecycledPool("frontend-r2-import", 4));
      const OI = await feOrder(I, [{ domain: "frontend-r2-import-c.test", users: ["ida", "ike"] }]);
      for (const u of OI.ods[0]!.users) addUser(I.w, u.email, { isAdmin: u.isWorkspaceAdmin, licensed: true });
      await prisma.orderUser.updateMany({ where: { orderId: OI.order.id }, data: { status: "active", provisionedAt: new Date() } });
      await prisma.orderDomain.updateMany({ where: { orderId: OI.order.id }, data: { status: "active", verificationStatus: "verified", verifiedAt: new Date() } });
      await prisma.order.update({ where: { id: OI.order.id }, data: { status: "active" } });
      await prisma.adminAccount.update({ where: { id: I.id }, data: { isPlaceholder: false, idleSince: null } });
      await open(`/orders/${OI.order.id}`, "frontend-r2-import-c.test");
      const retryBtn = page.getByRole("button", { name: /^Retry$/ });
      const offered = (await retryBtn.count()) === 1 && /hands the pool to the client's admin/.test((await retryBtn.getAttribute("title")) ?? "");
      check("FE14 EXPECTED (P2): an active order on a recycled pool our admin still runs offers Retry, saying it hands the pool to the client's admin", offered, { count: await retryBtn.count(), title: await retryBtn.getAttribute("title").catch(() => null) });
      if (offered) {
        // the console's signed-in staff member (its token's id) initiates the job it queues
        await prisma.staffUser.upsert({
          where: { id: "00000000-0000-0000-0000-0000000000fe" },
          create: { id: "00000000-0000-0000-0000-0000000000fe", email: "frontend-qa@local", role: "super_admin" },
          update: {},
        });
        const rr = page.waitForResponse((r: any) => /\/api\/orders\/[^/]+\/retry$/.test(r.url()), { timeout: 60000 });
        await retryBtn.click();
        const rrr = await rr;
        check("FE14 Retry is sent (a provisioning job is queued)", rrr.status() < 300, { status: rrr.status(), body: await rrr.text().catch(() => "") });
      }
    }

    // ── FE15-FE20 pool types and rule 9 (2026-12-03): fePoolTypeSections, at the end of this file
    await fePoolTypeSections({ page, open, bodyText, until, shot, track: (id) => fePools.push(id), trackOrder: (m) => feOrders.push(m) });

    // ── FE21-FE23 the order page's Progress card (2026-12-04): feProgressSections, at the end of this file
    await feProgressSections({ page, open, bodyText, until, shot, track: (id) => fePools.push(id), trackOrder: (m) => feOrders.push(m) });

    check("FE9 no script errors in the pages", pageErrors.length === 0, pageErrors);
    info("FE requests the browser tried off 127.0.0.1 (aborted)", offHost);
  } catch (e) {
    check("FE the browser run finished", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    for (const f of feCleanups.reverse()) await Promise.resolve(f()).catch(() => {});
    // keep later sections' sweeps and pool pickers away from these pools and orders
    if (fePools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: fePools } }, data: { status: "decommissioned" } });
    for (const m of feOrders) await retire(m);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// integrator: checks for the code that joins the groups' fixes (pools named integrate-*).
//   INT1  orders access#1 + handover HandOverResult: a refused hand-over never queues a hand-back
//   INT2  handback note 1-2: an inline cancel whose securing fails answers 409; cancelling again finishes it
//   INT3  the same in a whole-order cancel: "Order … is cancelled." with the pool's reason
//   INT4  I5: an already-cancelled legacy domain only answers, with no Google call
//   INT5  handover resume#3 in orders' inline cancel: a lost pool lock stops it before the next deletion
//   INT6  orders note (b): the recycled-pool sweep creates no account for a suspended (unpaid) order
// ═════════════════════════════════════════════════════════════════════════════
{
  const { sweepRecycledPools: intSweep } = await import(`${SRC}/modules/orders/orderProvisioningEngine.ts`);
  const intOpen = (poolId: string) =>
    prisma.migrationTask.count({ where: { adminAccountId: poolId, status: { in: ["pending", "running", "waiting"] } } });
  const intWrites = (c: string[]) => c.filter((x) => /^(users\.(insert|delete|makeAdmin|update)|domains\.delete)/.test(x));

  section("INT1. integration (orders access#1 + handover): a hand-over that is refused never queues a hand-back");
  {
    const P = await mkRecycledPool("integrate-refused", 6);
    const A = "integrate-refused-a.test";
    const B = "integrate-refused-b.test";
    const O = await mkOrder(P, [
      { domain: A, users: ["nora", "liam"] },
      { domain: B, users: ["bob"] },
    ]);
    await executeOrderProvisioning(O.order.id);
    const rb: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    if (rb?.migrationTaskId) await runTaskUntilDone(rb.migrationTaskId, 6);
    const opNow = (await pool(P.id)).impersonationEmail;
    check("setup: partial cancel done, our operator in charge beside nora", opNow.endsWith(`@${P.sub}`) && P.w.users.get(`nora@${A}`)?.isAdmin === true, opNow);
    P.w.users.delete(opNow); // the client deletes our operator
    P.w.failNext.set(`users.get:${opNow}`, 99); // and Google does not answer for that account through nora
    const m = mark();
    const e: any = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
    const p1 = await pool(P.id);
    check(
      "the hand-over is refused: 409 POOL_ACCESS saying so; nothing changed in Google, nothing queued, the domain untouched",
      e?.statusCode === 409 && e?.code === "POOL_ACCESS" && /could not be handed to the client's admin either/.test(e?.message ?? "") && /Try the cancel again in a minute/.test(e?.message ?? "") && intWrites(since(m)).length === 0 && p1.impersonationEmail === opNow && (await intOpen(P.id)) === 0 && (await domRow(O.ods[0]!.od.id)).status !== "cancelling",
      { status: e?.statusCode, code: e?.code, msg: e?.message, writes: intWrites(since(m)), imp: p1.impersonationEmail },
    );
    P.w.failNext.delete(`users.get:${opNow}`);
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const p2 = await pool(P.id);
    check("once Google answers, the cancel goes through nora: a hand-back is queued", r?.deferred === true && !!r?.migrationTaskId && p2.impersonationEmail === `nora@${A}`, { r, imp: p2.impersonationEmail });
    const t = r?.migrationTaskId ? await runTaskUntilDone(r.migrationTaskId, 8) : null;
    const p3 = await pool(P.id);
    check("the hand-back finishes: our admin back, the client gone, the pool available", t?.task.status === "succeeded" && p3.isPlaceholder === true && gUsers(P.w).join() === p3.impersonationEmail, { st: t?.task.status, err: t?.task.errorMessage, g: gUsers(P.w) });
    await retire(O);
  }

  section("INT2. integration (handback notes 1-2): an inline cancel whose securing fails answers 409 plainly; cancelling again finishes it");
  {
    const P = await mkRecycledPool("integrate-secure", 3, { newTokenWait: 5 });
    const D = "integrate-secure-client.test";
    const O = await mkOrder(P, [{ domain: D, users: ["wes", "wil"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: placement waiting, our operator in charge", (await pool(P.id)).impersonationEmail === P.op && P.w.users.has(`wes@${D}`));
    P.w.failNext.set(`users.update:${P.op}`, 1); // Google refuses our admin's new password once
    const e: any = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
    const p1 = await pool(P.id);
    const d1 = await domRow(O.ods[0]!.od.id);
    check(
      "the domain is removed, but the pool is not offered yet: a 409 that says why and what to do",
      e?.statusCode === 409 && /not offered to new clients yet/.test(e?.message ?? "") && /press Finish cancel/.test(e?.message ?? "") && d1.status === "cancelled" && d1.removedAt !== null && !P.w.domains.has(D) && p1.isPlaceholder === false && p1.idleSince === null,
      { status: e?.statusCode, msg: e?.message, dom: [d1.status, d1.removedAt], pool: [p1.isPlaceholder, p1.idleSince] },
    );
    check("operator_secure_failed is journaled once", (await events(P.id, "operator_secure_failed")).length === 1);
    const r2: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((x: any) => ({ error: x?.message }));
    const p2 = await pool(P.id);
    check(
      "cancelling again (Finish cancel) finishes it: answered 'finished', the pool available, a password only we know, the order cancelled",
      r2?.ok === true && r2?.finished === true && /is finished/.test(r2?.note ?? "") && p2.isPlaceholder === true && !!p2.idleSince && P.w.users.get(P.op)?.password === p2.password && (await events(P.id, "pool_available")).length === 1 && (await orderRow(O.order.id)).status === "cancelled",
      { r2, pool: [p2.isPlaceholder, p2.idleSince] },
    );
    const m = mark();
    const e3: any = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
    check(
      "pressing it once more changes nothing",
      e3?.message === "Domain already cancelled" && (await events(P.id, "pool_available")).length === 1 && (await events(P.id, "operator_secured")).length === 1 && intWrites(since(m)).length === 0,
      since(m),
    );
    await retire(O);
  }

  section("INT3. integration: a whole-order cancel that empties a pool it can't secure yet cancels the order and says why the pool is not offered");
  {
    const P = await mkRecycledPool("integrate-orderpool", 3, { newTokenWait: 5 });
    const D = "integrate-orderpool-client.test";
    const O = await mkOrder(P, [{ domain: D, users: ["ora"] }]);
    await executeOrderProvisioning(O.order.id);
    P.w.failNext.set(`users.update:${P.op}`, 1);
    const r: any = await cancelOrder(O.order.id, actor).catch((e: any) => ({ error: e?.message }));
    const o = await orderRow(O.order.id);
    check(
      "the order is cancelled and audited as such; the answer names the pool kept off the market and what to do",
      r?.ok === true && Array.isArray(r.poolsNotAvailable) && r.poolsNotAvailable.length === 1 && /not offered to new clients yet/.test(r.poolsNotAvailable[0]) && /press Finish cancel/.test(r.poolsNotAvailable[0]) && o.status === "cancelled" && (await prisma.auditLog.count({ where: { eventType: "order.cancelled", targetId: O.order.id } })) === 1 && (await pool(P.id)).isPlaceholder === false,
      { r, order: o.status },
    );
    const fin: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((x: any) => ({ error: x?.message }));
    check("cancelling the domain again (Finish cancel) makes the pool available", fin?.finished === true && (await pool(P.id)).isPlaceholder === true, fin);
    await retire(O);
  }

  section("INT4. integration (I5): cancelling an already-cancelled legacy domain again only answers, with no Google call");
  {
    const L = await mkLegacyPool("integrate-legacy", 3);
    const O = await mkOrder(L, [{ domain: "integrate-legacy-client.test", users: ["lou"] }]);
    await executeOrderProvisioning(O.order.id);
    await cancelOrderDomain(O.ods[0]!.od.id, actor);
    check("setup: cancelled inline", (await domRow(O.ods[0]!.od.id)).status === "cancelled");
    const m = mark();
    const e: any = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
    check("'Domain already cancelled' and no Google call", e?.message === "Domain already cancelled" && since(m).length === 0, since(m));
    await retire(O);
  }

  section("INT5. integration (handover resume#3 in orders' inline cancel): a cancel that loses the pool's lock stops before its next deletion");
  {
    const P = await mkRecycledPool("integrate-lease", 4, { newTokenWait: 5 });
    const D = "integrate-lease-client.test";
    const O = await mkOrder(P, [{ domain: D, users: ["ian", "ivy", "ida"] }]);
    await executeOrderProvisioning(O.order.id);
    check("setup: placement waiting, three client accounts", (await pool(P.id)).impersonationEmail === P.op && gUsers(P.w).filter((x) => x.endsWith(`@${D}`)).length === 3, gUsers(P.w));
    const intOrig = google.admin;
    let fired = false;
    google.admin = (opts: any) => {
      const a = intOrig(opts);
      const del = a.users.delete;
      a.users.delete = async (p: any) => {
        const r = await del(p);
        if (!fired) {
          fired = true;
          await redis.del(`pool-lock:${P.id}`); // the lock's key is gone (Redis restarted without it)
        }
        return r;
      };
      return a;
    };
    let e: any;
    try {
      e = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
    } finally {
      google.admin = intOrig;
    }
    const left = gUsers(P.w).filter((x) => x.endsWith(`@${D}`));
    check(
      "the cancel stops right after the deletion during which the lock was lost: answered as busy, the other users kept, the domain still there and marked cancelling",
      fired && e?.statusCode === 409 && /Try again in a minute/.test(e?.message ?? "") && left.length === 2 && P.w.domains.has(D) && (await domRow(O.ods[0]!.od.id)).status === "cancelling",
      { fired, status: e?.statusCode, msg: e?.message, left },
    );
    const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
    const p = await pool(P.id);
    check("cancelling again finishes it", !r?.deferred && !P.w.domains.has(D) && p.isPlaceholder === true && gUsers(P.w).join() === P.op, { r, g: gUsers(P.w) });
    await retire(O);
  }

  section("INT6. integration (orders note b): the recycled-pool sweep creates no account for a suspended (unpaid) order");
  {
    const P = await mkRecycledPool("integrate-unpaid", 2, { newTokenWait: 5 });
    const D = "integrate-unpaid-client.test";
    const O = await mkOrder(P, [{ domain: D, users: ["una", "uri"] }]);
    await executeOrderProvisioning(O.order.id);
    const uri = (await usersOf(O.ods[0]!.od.id)).find((u: any) => u.emailPrefix === "uri");
    check("setup: the admin created, uri waits (pending) for the hand-over", uri?.status === "pending" && !P.w.users.has(`uri@${D}`), uri && [uri.status, uri.errorMessage]);
    await prisma.order.update({ where: { id: O.order.id }, data: { status: "suspended" } });
    // the client's admin works now and a seat is free: only billing holds uri back
    for (const u of P.w.users.values()) u.tokenWait = 0;
    P.w.seats = 3;
    await prisma.adminAccount.update({ where: { id: P.id }, data: { totalLicenses: 3 } });
    const m = mark();
    const s = await intSweep();
    check(
      "no account is created for the suspended order, and it stays suspended",
      !any(since(m), /^users\.insert /) && !P.w.users.has(`uri@${D}`) && !s.resumed.includes(O.ods[0]!.od.id) && (await orderRow(O.order.id)).status === "suspended",
      { s, inserts: since(m).filter((x) => x.startsWith("users.insert")) },
    );
    await prisma.order.update({ where: { id: O.order.id }, data: { status: "partially_active" } });
    await intSweep();
    check("once paid, the sweep creates uri", P.w.users.has(`uri@${D}`), gUsers(P.w));
    await retire(O);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
if (!process.env.QA_ONLY) await rcSections();
if (!process.env.QA_ONLY) await rc2Sections();
if (!process.env.QA_ONLY) await recycleSections();
if (!process.env.QA_ONLY) await progressSections();

// ═════════════════════════════════════════════════════════════════════════════
console.log(`\nfetches blocked: ${blockedFetches}`);
console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
for (const f of failed) console.log(`  FAILED: ${f}`);
await prisma.$disconnect();
for (const q of Object.values(queues) as any[]) if (q && typeof q.close === "function") await q.close().catch(() => {});
await redis.quit().catch(() => {});
process.exit(failures === 0 ? 0 : 1);

// ═════════════════════════════════════════════════════════════════════════════
// Re-check round 1 fixer (pools, domains and projects named rc-*). One section per
// problem of the re-check (RC1..RC11). Every pool a section makes is decommissioned at its
// end, so later sweeps and pool pickers leave it alone.
//   RC1   P1/P4  a recycled pool whose cancel did not secure our admin is not offered
//                 (picker, createOrder, pools list "empty", audit summary); Finish cancel,
//                 a Retry, or the sweep finishes it
//   RC2   P2     a whole-order cancel that stops after the removal: the answer matches the
//                 order's state; cancelling the order (or the project) again finishes it
//   RC3   P3     a hand-back never takes the client's own account as a way-in, nor looks
//                 for one on a failed call; another admin of the client is used first
//   RC5   P5     users held behind a failed recycle or hand-back say it stopped (press Retry)
//   RC6   P6     Google's list still shows the operator the hand-over just deleted
//   RC7   P7     Google refuses our admin changing its own password
//   RC8   P8     legacy whole-order and project cancels keep the previous behaviour
//   RC9   P9     a 1-seat recycled pool is not "empty" on the pools list or the summary
//   RC10  P10    a pool-less domain's cancel returns its note (and the order cancel too)
//   RC11  P11    the rollback runbook's Q6 finds orders the old billing worker would cancel
// The frontend side of P1/P4/P9/P10 is checked in FE10-FE11.
// ═════════════════════════════════════════════════════════════════════════════
async function rcSections(): Promise<void> {
  const { listPoolCandidates } = await import(`${SRC}/modules/admins/poolEligibility.ts`);
  const { createOrder, getOrder } = await import(`${SRC}/modules/orders/order.service.ts`);
  const { listAdmins, updateAdmin } = await import(`${SRC}/modules/admins/admin.service.ts`);
  const { updateAdminController } = await import(`${SRC}/modules/admins/admin.controller.ts`);
  const { getAuditSummary } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
  const { cancelProjectByName, finishUnfinishedCancels } = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);
  const { sweepRecycledPools } = await import(`${SRC}/modules/orders/orderProvisioningEngine.ts`);
  const { migrationInFlightTask } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
  const { createMigrationRun, enqueueMigrationTask } = await import(`${SRC}/modules/migrations/migration.service.ts`);
  const { RECYCLED_POOL_SQL } = await import(`${SRC}/modules/admins/poolSql.ts`);
  const po = await import(`${SRC}/modules/admins/poolOperator.ts`);
  const ordBilling = await import(`${SRC}/modules/billing/billing-lifecycle.service.ts`);
  const { config: rcConfig } = await import(`${SRC}/lib/config.ts`);
  const fs = await import("node:fs");

  const rcPools: string[] = [];
  const rcOrders: Made[] = [];
  const mkR = async (name: string, seats: number, o: Partial<FWs> = {}) => {
    const p = await mkRecycledPool(name, seats, o);
    rcPools.push(p.id);
    return p;
  };
  const mkL = async (name: string, seats: number, o: Partial<FWs> = {}) => {
    const p = await mkLegacyPool(name, seats, o);
    rcPools.push(p.id);
    return p;
  };
  const mkO = async (P: Pool, ds: Array<{ domain: string; users: string[]; addToGoogle?: boolean }>) => {
    const m = await mkOrder(P, ds);
    rcOrders.push(m);
    return m;
  };
  const candidateOf = async (id: string, clientId: string | null = null) =>
    (await listPoolCandidates({ clientId })).find((c: any) => c.id === id) ?? null;
  const newClientOrder = (poolId: string, domain: string) =>
    createOrder({
      newClient: { fullName: `Next ${domain}`, email: `owner@${domain}` },
      subscriptionType: "Google Workspace Business Starter",
      domains: [{ domain, adminAccountId: poolId, users: [{ emailPrefix: "neo", fullName: "Neo Next" }] }],
    } as any).then(
      (o: any) => ({ id: o?.order?.id ?? o?.id }),
      (e: any) => ({ error: String(e?.message ?? e) }),
    );
  const emptyIds = async () => new Set((await listAdmins({ access: "empty", limit: 2000 })).items.map((a: any) => a.id));
  const listRow = async (id: string, search: string) => (await listAdmins({ search, limit: 50 })).items.find((a: any) => a.id === id);
  const writes = (c: string[]) => c.filter((x) => /^(users\.(insert|delete|makeAdmin|update)|domains\.(insert|delete)|license\.)/.test(x));

  // recovery email/phone, as Google keeps them (the stock fake has none): users.get
  // returns them, users.update sets or clears them
  const rcRecovery = new Map<string, { recoveryEmail?: string; recoveryPhone?: string }>();
  const rcOrigAdmin = google.admin;
  google.admin = (opts: any) => {
    const a = rcOrigAdmin(opts);
    const get = a.users.get;
    const update = a.users.update;
    a.users.get = async (p: any) => {
      const r = await get(p);
      const rec = rcRecovery.get(r.data.id);
      return rec ? { data: { ...r.data, ...rec } } : r;
    };
    a.users.update = async (p: any) => {
      const r = await update(p);
      const b = p.requestBody ?? {};
      if ("recoveryEmail" in b || "recoveryPhone" in b) {
        const rec = { ...(rcRecovery.get(r.data.id) ?? {}) };
        if ("recoveryEmail" in b) rec.recoveryEmail = b.recoveryEmail || undefined;
        if ("recoveryPhone" in b) rec.recoveryPhone = b.recoveryPhone || undefined;
        rcRecovery.set(r.data.id, rec);
      }
      return r;
    };
    return a;
  };
  const recoveryOf = (P: Pool, email: string) => {
    const u = P.w.users.get(lc(email));
    const rec = u ? rcRecovery.get(u.id) : undefined;
    return rec?.recoveryEmail || rec?.recoveryPhone || null;
  };

  try {
    // ═══════════════════════════════════════════════════════════════════════════
    section("RC1. P1/P4: an inline cancel whose securing fails keeps the pool off the market everywhere; Finish cancel finishes it");
    {
      const P = await mkR("rc-inline", 3, { newTokenWait: 50 }); // the client's admin never gets usable: our operator keeps the pool
      const D = "rc-inline-client.test";
      const O = await mkO(P, [{ domain: D, users: ["wes", "wil"] }]);
      await executeOrderProvisioning(O.order.id);
      check("setup: placement waiting for wes; our operator in charge; wes a super admin beside it", (await pool(P.id)).impersonationEmail === P.op && P.w.users.get(`wes@${D}`)?.isAdmin === true);
      // meanwhile the client's super admin set our operator's password and recovery email
      P.w.users.get(P.op)!.password = "client-knows-this";
      rcRecovery.set(P.w.users.get(P.op)!.id, { recoveryEmail: "attacker@client-mail.test" });
      // one transient Google error (504) while our admin is secured
      P.w.failNext.set(`users.update:${P.op}`, 1);
      (P.w.failCode ??= new Map()).set(`users.update:${P.op}`, 504);
      const e: any = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
      check("the cancel answers 409: removed, the pool not offered yet, the system tries again by itself",
        e?.statusCode === 409 && /not offered to new clients yet/.test(e?.message ?? "") && /tries again by itself/.test(e?.message ?? "") && /Finish cancel/.test(e?.message ?? ""),
        e?.message);
      const sync = await syncAdminLicense(P.id); // the license sync writes workspace_user_count 0
      const c = await candidateOf(P.id);
      check("EXPECTED (P1/P4): the pool picker does not offer it, and says why and what to do",
        c?.eligible === false && /last client's cancel has not finished/.test(c?.reason ?? "") && /Finish cancel/.test(c?.reason ?? "") && c?.freeLicenses === 0,
        { sync, c });
      const o2: any = await newClientOrder(P.id, "rc-inline-next.test");
      check("EXPECTED (P1): staff can't place a new client's order on it", !!o2.error && !o2.id, o2);
      check("EXPECTED (P4): the pools list's 'empty' filter leaves it out, and its row is not ready for a new client",
        !(await emptyIds()).has(P.id) && (await listRow(P.id, "rc-inline"))?.ready_for_new_client === false,
        await listRow(P.id, "rc-inline"));
      const sum = await getAuditSummary();
      check("the audit summary counts empty pools as the 'empty' filter does", sum.emptyPools === (await listAdmins({ access: "empty", limit: 1 })).total, { summary: sum.emptyPools });
      const ord: any = await getOrder(O.order.id);
      check("EXPECTED (P1): the order page marks the cancelled domain for Finish cancel", ord.domains[0]?.cancelUnfinished === true, ord.domains.map((d: any) => [d.status, d.cancelUnfinished]));
      const fin: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((x: any) => ({ error: x?.message }));
      const p = await pool(P.id);
      check("Finish cancel: secured (a password only we know, recovery cleared) and available",
        fin?.finished === true && /available to new clients again/.test(fin?.note ?? "") && p.isPlaceholder === true && !!p.idleSince && P.w.users.get(P.op)?.password === p.password && p.password !== "client-knows-this" && !recoveryOf(P, P.op),
        { fin, ph: p.isPlaceholder, pw: P.w.users.get(P.op)?.password === p.password, rec: recoveryOf(P, P.op) });
      await syncAdminLicense(P.id);
      check("then the picker offers it again, and the order page no longer offers Finish cancel",
        (await candidateOf(P.id))?.eligible === true && (await getOrder(O.order.id) as any).domains[0]?.cancelUnfinished === false,
        await candidateOf(P.id));
      const again: any = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
      check("pressing it once more: 'Domain already cancelled'", again?.message === "Domain already cancelled", again?.message);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC1b. P2 (sweep): an inline cancel that stops right after the removal heals by itself in the domain-verify sweep; idle and legacy pools are left alone");
    {
      const P = await mkR("rc-heal", 3, { newTokenWait: 50 });
      const D = "rc-heal-client.test";
      const O = await mkO(P, [{ domain: D, users: ["hal", "hug"] }]);
      await executeOrderProvisioning(O.order.id);
      const idle = await mkR("rc-heal-idle", 3);
      const leg = await mkL("rc-heal-legacy", 3);
      const inner = google.admin;
      let fired = false;
      google.admin = (opts: any) => {
        const a = inner(opts);
        const del = a.domains.delete;
        a.domains.delete = async (p: any) => {
          const r = await del(p);
          if (!fired && lc(p.domainName) === D) {
            fired = true;
            await redis.del(`pool-lock:${P.id}`); // Redis lost the key (or the process died here)
          }
          return r;
        };
        return a;
      };
      let e: any;
      try {
        e = await rejects(cancelOrderDomain(O.ods[0]!.od.id, actor));
      } finally {
        google.admin = inner;
      }
      const d = await domRow(O.ods[0]!.od.id);
      check("setup: the domain is removed, the run stopped before the pool was secured (answered busy)", fired && d.status === "cancelled" && !!d.removedAt && (await pool(P.id)).isPlaceholder === false && e?.statusCode === 409, { fired, msg: e?.message, d: [d.status, !!d.removedAt] });
      await syncAdminLicense(P.id);
      check("not offered meanwhile", (await candidateOf(P.id))?.eligible === false);
      const m = mark();
      const s: any = await sweepPendingVerifications();
      const c = since(m);
      const p = await pool(P.id);
      check("EXPECTED (P2): the sweep finishes it: secured and available", s.cancelsFinished >= 1 && p.isPlaceholder === true && !!p.idleSince && (await events(P.id, "operator_secured")).length === 1, { s, ph: p.isPlaceholder });
      check("I9: the sweep makes no change on an idle recycled pool or a legacy pool", writes(c).filter((x) => x.endsWith(` by ${idle.op}`) || x.endsWith(` by ${leg.op}`)).length === 0, writes(c));
      const m2 = mark();
      const s2: any = await sweepPendingVerifications();
      check("a second sweep finds nothing left to finish (no change in Google on this pool)", s2.cancelsFinished === 0 && writes(since(m2)).filter((x) => x.endsWith(` by ${P.op}`)).length === 0, { s2, w: writes(since(m2)) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC1c. P1/P4: a hand-back whose securing keeps failing (transient) leaves the pool off the market; Retry finishes it");
    {
      const P = await mkR("rc-task", 4);
      const D = "rc-task-client.test";
      const O = await mkO(P, [{ domain: D, users: ["ann", "abe"] }]);
      await executeOrderProvisioning(O.order.id);
      check("setup: handed over to ann", (await pool(P.id)).impersonationEmail === `ann@${D}`);
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      // Google answers 504 whenever our restored admin's password is set by itself
      const inner = google.admin;
      google.admin = (opts: any) => {
        const a = inner(opts);
        const subject = lc(opts?.auth?.subject);
        const upd = a.users.update;
        a.users.update = async (p: any) => {
          if (p.requestBody?.password !== undefined && lc(p.userKey) === subject && subject.endsWith(`@${P.sub}`)) {
            calls.push(`users.update(504) ${subject}`);
            throw Object.assign(new Error("Backend Error"), { code: 504, status: 504 });
          }
          return upd(p);
        };
        return a;
      };
      let res: any;
      try {
        res = await runTaskUntilDone(r.migrationTaskId, 10);
      } finally {
        google.admin = inner;
      }
      check("setup: the task failed on securing ('not offered to new clients yet', press Retry)", res.task.status === "failed" && /not offered to new clients yet/.test(res.task.errorMessage ?? "") && /press Retry/.test(res.task.errorMessage ?? ""), res.task.errorMessage);
      await syncAdminLicense(P.id);
      const c = await candidateOf(P.id);
      check("EXPECTED (P1): after the license sync the pool is still not offered", c?.eligible === false && /cancel has not finished/.test(c?.reason ?? ""), c);
      check("EXPECTED (P1): staff can't place a new client's order on it", !!(await newClientOrder(P.id, "rc-task-next.test") as any).error);
      await retryMigrationTask(r.migrationTaskId);
      const res2 = await runTaskUntilDone(r.migrationTaskId, 4);
      const p = await pool(P.id);
      check("Retry finishes it: secured and available", res2.task.status === "succeeded" && p.isPlaceholder === true && P.w.users.get(p.impersonationEmail)?.password === p.password, { st: res2.task.status, err: res2.task.errorMessage });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC1d. P1/P4 + I5: a pool a primary swap converted, whose removal's end never ran: not offered; the sweep leaves a primary swap's own removal to its task; Finish cancel marks it available without securing");
    {
      const P = await mkR("rc-swapend", 3);
      // what a primary swap leaves when it stopped right after its removal: our operator on
      // the sub-domain with isPlaceholder (set by migrate_admin), no idleSince, the task failed
      const O = await mkO(P, [{ domain: "rc-swapend-old.test", users: ["pam"], addToGoogle: false }]);
      await prisma.orderUser.updateMany({ where: { orderId: O.order.id }, data: { status: "deleted", deletedAt: new Date() } });
      await prisma.orderDomain.updateMany({ where: { orderId: O.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      const run = await createMigrationRun({ label: "Recycle rc-swapend-old.test" });
      const task = await enqueueMigrationTask({ migrationRunId: run.id, adminAccountId: P.id, orderDomainId: O.ods[0]!.od.id, clientDomain: "rc-swapend-old.test", targetSubdomain: P.sub });
      await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "failed", attempts: 1, errorMessage: "remove_domain: the run stopped", finishedAt: new Date() } });
      await prisma.adminAccount.update({ where: { id: P.id }, data: { isPlaceholder: true, idleSince: null } });
      await syncAdminLicense(P.id);
      const c = await candidateOf(P.id);
      check("EXPECTED: not offered while the removal's end never ran (isPlaceholder alone is not enough)", c?.eligible === false && /cancel has not finished/.test(c?.reason ?? "") && !(await emptyIds()).has(P.id), c);
      const pw0 = (await pool(P.id)).password;
      const m = mark();
      await sweepPendingVerifications();
      check("I5: the sweep leaves a primary swap's own removal to its task (no Google change, still not available)", writes(since(m)).filter((x) => x.endsWith(` by ${P.op}`)).length === 0 && (await pool(P.id)).idleSince === null, writes(since(m)));
      const fin: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((x: any) => ({ error: x?.message }));
      const p = await pool(P.id);
      check("Finish cancel marks it available as the swap would have, without securing (I5: no new password, no operator_secured)",
        fin?.finished === true && p.isPlaceholder === true && !!p.idleSince && p.password === pw0 && (await events(P.id, "operator_secured")).length === 0,
        { fin, ph: p.isPlaceholder, idle: p.idleSince, samePw: p.password === pw0 });
      await syncAdminLicense(P.id);
      check("then it is offered again", (await candidateOf(P.id))?.eligible === true, await candidateOf(P.id));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC2. P2: a whole-order cancel that loses the pool lock right after the removal: the answer matches the order, and cancelling the order (or the project) again finishes the pool");
    for (const via of ["order", "project"] as const) {
      const P = await mkR(`rc-order-${via}`, 3, { newTokenWait: 50 });
      const D = `rc-order-${via}-client.test`;
      const O = await mkO(P, [{ domain: D, users: ["kim", "kai"] }]);
      await executeOrderProvisioning(O.order.id);
      await prisma.adminAccount.update({ where: { id: P.id }, data: { projectName: `rc-proj-${via}` } });
      P.w.users.get(P.op)!.password = "client-knows-this";
      const inner = google.admin;
      let fired = false;
      google.admin = (opts: any) => {
        const a = inner(opts);
        const del = a.domains.delete;
        a.domains.delete = async (p: any) => {
          const r = await del(p);
          if (!fired && lc(p.domainName) === D) {
            fired = true;
            await redis.del(`pool-lock:${P.id}`);
          }
          return r;
        };
        return a;
      };
      let r1: any;
      try {
        r1 = await (via === "order" ? cancelOrder(O.order.id, actor) : cancelProjectByName(`rc-proj-${via}`, actor)).catch((x: any) => ({ error: x?.message }));
      } finally {
        google.admin = inner;
      }
      const o1 = await orderRow(O.order.id);
      check(`${via}: EXPECTED (P2): the answer matches the state: ok, the domain counted cancelled, the pool named with what to do`,
        fired && r1?.ok === true && o1.status === "cancelled" && Array.isArray(r1.poolsNotAvailable) && /did not finish/.test(r1.poolsNotAvailable[0] ?? "") && /Finish cancel/.test(r1.poolsNotAvailable[0] ?? ""),
        { fired, r1, order: o1.status });
      await syncAdminLicense(P.id);
      check(`${via}: not offered meanwhile`, (await candidateOf(P.id))?.eligible === false);
      const r2: any = await (via === "order" ? cancelOrder(O.order.id, actor) : cancelProjectByName(`rc-proj-${via}`, actor)).catch((x: any) => ({ error: x?.message }));
      const p2 = await pool(P.id);
      check(`${via}: EXPECTED (P2): cancelling the ${via} again finishes the pool: secured and available`,
        !r2?.error && p2.isPlaceholder === true && !!p2.idleSince && P.w.users.get(P.op)?.password === p2.password && (await events(P.id, "operator_secured")).length === 1,
        { r2, ph: p2.isPlaceholder, gpw: P.w.users.get(P.op)?.password });
      if (via === "order") {
        const r3: any = await rejects(cancelOrder(O.order.id, actor));
        check("order: a third press: 'Order already cancelled'", r3?.message === "Order already cancelled", r3?.message);
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC3. P3: a partial cancel never takes the staying client's own account at our old address as a way in, nor deletes it");
    for (const variant of ["nora deleted by the client", "one transient failure of nora's probe"] as const) {
      const tag = variant.startsWith("one") ? "b" : "a";
      const P = await mkR(`rc-stone${tag}`, 6);
      const A = `rc-stone${tag}-a.test`;
      const B = `rc-stone${tag}-b.test`;
      const O = await mkO(P, [
        { domain: A, users: ["nora", "liam"] },
        { domain: B, users: ["bob", "bea"] },
      ]);
      await executeOrderProvisioning(O.order.id);
      const nora = `nora@${A}`;
      check(`${tag}: setup: handed over to nora, our operator deleted, bob a super admin`, (await pool(P.id)).impersonationEmail === nora && !P.w.users.has(P.op) && P.w.users.get(`bob@${B}`)?.isAdmin === true);
      // during its tenure (a day ago) the client made its own super admin at the address our operator had
      const own = addUser(P.w, P.op, { isAdmin: true, password: "client-own", created: new Date(Date.now() - 86400_000).toISOString() });
      if (tag === "a") P.w.users.delete(nora);
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor); // cancel A; the client keeps B
      if (tag === "b") P.w.failNext.set("users.list:", 1); // nora's probe fails once (not an access problem)
      const m = mark();
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      const c = since(m);
      P.w.failNext.delete("users.list:");
      const p = await pool(P.id);
      const byClientsOwn = c.filter((x) => x.endsWith(` by ${P.op}`) && !x.startsWith("token "));
      check(`${tag}: the partial cancel finished; our admin back at a new address`, res.task.status === "succeeded" && p.impersonationEmail !== P.op && p.impersonationEmail.endsWith(`@${P.sub}`), { st: res.task.status, err: res.task.errorMessage, imp: p.impersonationEmail });
      check(`${tag}: EXPECTED (P3): the client's own account at our old address is untouched (not used, not demoted, not deleted)`,
        P.w.users.get(P.op)?.id === own.id && P.w.users.get(P.op)?.isAdmin === true && byClientsOwn.length === 0 && (await events(P.id, "way_in_used")).length === 0,
        { still: P.w.users.get(P.op)?.id === own.id, admin: P.w.users.get(P.op)?.isAdmin, calls: byClientsOwn, way: (await events(P.id, "way_in_used")).map((e: any) => e.detail) });
      check(`${tag}: B's users untouched`, P.w.users.has(`bob@${B}`) && P.w.users.has(`bea@${B}`) && P.w.users.get(`bob@${B}`)?.isAdmin === true, gUsers(P.w));
      if (tag === "a") {
        check("a: EXPECTED (P3): the client's other admin on record (bob) is used to bring our admin back", any(c, new RegExp(`^users\\.insert s-patel-\\d{3}@${P.sub.replace(/\./g, "\\.")} by bob@`)), c.filter((x) => x.startsWith("users.insert")));
      } else {
        check("b: EXPECTED (P3): a failed call is only tried again: the hand-back goes through nora", any(c, new RegExp(`^users\\.insert s-patel-\\d{3}@${P.sub.replace(/\./g, "\\.")} by ${nora}`)) && res.task.attempts <= 1, { attempts: res.task.attempts, ins: c.filter((x) => x.startsWith("users.insert")) });
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC3c. P3: no admin of the client works: an account made before the system asked for a way in is not used; a way-in made after is used, and on a partial cancel only made a regular user");
    {
      const P = await mkR("rc-wayin", 6);
      const A = "rc-wayin-a.test";
      const B = "rc-wayin-b.test";
      const O = await mkO(P, [
        { domain: A, users: ["nora", "liam"] },
        { domain: B, users: ["bob", "bea"] },
      ]);
      await executeOrderProvisioning(O.order.id);
      const own = addUser(P.w, P.op, { isAdmin: true, password: "client-own", created: new Date(Date.now() - 86400_000).toISOString() }); // the client's, made during its tenure
      P.w.users.delete(`nora@${A}`);
      P.w.users.get(`bob@${B}`)!.isAdmin = false; // the client took bob's role away
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      check("EXPECTED (P3): the client's own account is not used: the task fails asking for a way in (admin@<sub> named when our address is taken)",
        res.task.status === "failed" && /Fix it by hand/.test(res.task.errorMessage ?? "") && res.task.errorMessage!.includes(`admin@${P.sub}`) && P.w.users.get(P.op)?.id === own.id && (await events(P.id, "way_in_used")).length === 0,
        res.task.errorMessage);
      // staff create the way-in at admin@<sub> after the message, then press Retry
      const wayIn = `admin@${P.sub}`;
      await new Promise((r) => setTimeout(r, 5));
      addUser(P.w, wayIn, { isAdmin: true, password: "typed-by-staff" });
      await retryMigrationTask(r.migrationTaskId);
      const res2 = await runTaskUntilDone(r.migrationTaskId, 6);
      const p = await pool(P.id);
      check("Retry: the hand-back goes through the way-in staff made, and finishes", res2.task.status === "succeeded" && p.impersonationEmail.endsWith(`@${P.sub}`) && p.impersonationEmail !== wayIn && (await events(P.id, "way_in_used"))[0]?.adminEmail === wayIn, { st: res2.task.status, err: res2.task.errorMessage, imp: p.impersonationEmail });
      check("EXPECTED (P3): on a partial cancel the way-in is made a regular user and kept, and staff are told (way_in_kept); the client's own account untouched",
        P.w.users.get(wayIn)?.isAdmin === false && (await events(P.id, "way_in_kept")).length === 1 && (await events(P.id, "way_in_removed")).length === 0 && P.w.users.get(P.op)?.id === own.id && P.w.users.get(P.op)?.isAdmin === true,
        { wayIn: P.w.users.get(wayIn), kept: (await events(P.id, "way_in_kept")).map((e: any) => e.detail) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC5. P5: users held behind a FAILED recycle or hand-back say it stopped and what to do; an open one still says it is running");
    {
      // (a) a primary swap that moved our operator to the sub-domain, then failed for good
      const P = await mkR("rc-swapfail", 6);
      await prisma.adminAccount.update({ where: { id: P.id }, data: { isPlaceholder: false, idleSince: null } });
      const O = await mkO(P, [
        { domain: "rc-swapfail-old.test", users: ["pat"] },
        { domain: "rc-swapfail-second.test", users: ["sam", "sue"] },
      ]);
      const [Pd, Sd] = O.ods;
      await prisma.orderDomain.update({ where: { id: Pd!.od.id }, data: { status: "cancelling" } });
      await prisma.orderUser.update({ where: { id: Pd!.users[0].id }, data: { status: "deleted", deletedAt: new Date() } });
      await prisma.orderDomain.update({ where: { id: Sd!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
      const run = await createMigrationRun({ label: "Recycle rc-swapfail-old.test" });
      const task = await enqueueMigrationTask({ migrationRunId: run.id, adminAccountId: P.id, orderDomainId: Pd!.od.id, clientDomain: "rc-swapfail-old.test", targetSubdomain: P.sub });
      await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "failed", attempts: 6, errorMessage: "verify_swap: browser sign-in failed", finishedAt: new Date() } });
      const inFlight: any = await migrationInFlightTask(P.id);
      await provisionUsersForDomain(Sd!.od.id);
      const rows = await usersOf(Sd!.od.id);
      check("(a) EXPECTED (P5): held users say the recycle stopped (failed), name the task, and say to press Retry on the Migrations page; not 'still running'",
        inFlight?.status === "failed" && rows.every((u: any) => u.status === "pending" && /stopped \(migration task [0-9a-f]{8}, failed\)/.test(u.errorMessage ?? "") && /press Retry there/.test(u.errorMessage ?? "") && !/still running|right now/.test(u.errorMessage ?? "")),
        { inFlight, rows: rows.map((u: any) => [u.status, u.errorMessage]) });
      // (c) the same task open again (staff pressed Retry): still running
      await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "waiting" } });
      await provisionUsersForDomain(Sd!.od.id);
      check("(c) while the task runs again the users are told it is still running", (await usersOf(Sd!.od.id)).every((u: any) => /still running/.test(u.errorMessage ?? "")), (await usersOf(Sd!.od.id)).map((u: any) => u.errorMessage));
      await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "failed" } });

      // (b) a hand-back that failed for good (the client made its domain primary), our admin back
      const R = await mkR("rc-hbfail", 6);
      const O1 = await mkO(R, [{ domain: "rc-hbfail-one.test", users: ["amy", "ann"] }]);
      await executeOrderProvisioning(O1.order.id);
      for (const d of R.w.domains.values()) d.isPrimary = d.domainName === "rc-hbfail-one.test";
      const hr: any = await cancelOrderDomain(O1.ods[0]!.od.id, actor);
      const ht = await runTaskUntilDone(hr.migrationTaskId, 10);
      check("(b) setup: the hand-back failed for good (client's domain primary), our admin back", ht.task.status === "failed" && po.operatorOnSubdomain(await pool(R.id)), ht.task.errorMessage);
      const O2 = await mkO(R, [{ domain: "rc-hbfail-two.test", users: ["bob", "bea"] }]);
      await prisma.order.update({ where: { id: O2.order.id }, data: { clientId: O1.order.clientId } });
      await prisma.orderDomain.update({ where: { id: O2.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
      await provisionUsersForDomain(O2.ods[0]!.od.id);
      const rows2 = await usersOf(O2.ods[0]!.od.id);
      check("(b) EXPECTED (P5): the same client's add-on users say the cancel of rc-hbfail-one.test stopped and to press Retry; not 'right now'",
        rows2.every((u: any) => u.status === "pending" && /The cancel of rc-hbfail-one\.test on this pool stopped/.test(u.errorMessage ?? "") && /press Retry there/.test(u.errorMessage ?? "") && !/right now/.test(u.errorMessage ?? "")),
        rows2.map((u: any) => [u.status, u.errorMessage]));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC6. P6: Google's users.list still shows the operator the hand-over just deleted (eventual consistency)");
    {
      // (a) ORD-2026-0001's state: nora active super admin, liam active, ava failed; staff press Retry
      const P = await mkR("rc-lag1", 3, { listLag: 1 });
      const D = "rc-lag1-client.test";
      const O = await mkO(P, [{ domain: D, users: ["nora", "liam.park", "ava.reyes"] }]);
      const [nora, liam, ava] = O.ods[0]!.users;
      addUser(P.w, nora.email, { isAdmin: true, licensed: true });
      addUser(P.w, liam.email, { licensed: true });
      await prisma.orderUser.update({ where: { id: nora.id }, data: { status: "active", provisionedAt: new Date() } });
      await prisma.orderUser.update({ where: { id: liam.id }, data: { status: "active", provisionedAt: new Date() } });
      await prisma.orderUser.update({ where: { id: ava.id }, data: { status: "failed", errorMessage: INSUFFICIENT } });
      await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "failed", verificationStatus: "verified", verifiedAt: new Date() } });
      await prisma.order.update({ where: { id: O.order.id }, data: { status: "partially_active" } });
      await prisma.adminAccount.update({ where: { id: P.id }, data: { isPlaceholder: false, idleSince: null } });
      const m = mark();
      await executeOrderProvisioning(O.order.id);
      const a = await userRow(ava.id);
      check("(a) setup: handed over to nora, our operator deleted; Google's next list still showed it", (await pool(P.id)).impersonationEmail === nora.email && !P.w.users.has(P.op) && any(since(m), /^\(ghost listed /), since(m).filter((x) => x.startsWith("(ghost")));
      check("(a) EXPECTED (P6): ava is created, not failed with 'No free seat'", a.status === "active" && P.w.users.has(ava.email), { status: a.status, err: a.errorMessage });
      // (b) a 2-seat idle pool, a 2-user order, the client's admin usable at once
      const Q = await mkR("rc-lag2", 2, { listLag: 1 });
      const OQ = await mkO(Q, [{ domain: "rc-lag2-client.test", users: ["adm", "bob"] }]);
      await executeOrderProvisioning(OQ.order.id);
      const us = await usersOf(OQ.ods[0]!.od.id);
      check("(b) EXPECTED (P6): handed over and both users created (no seat refused for the seat the system just freed)", (await pool(Q.id)).impersonationEmail === "adm@rc-lag2-client.test" && us.every((u: any) => u.status === "active"), us.map((u: any) => [u.email, u.status, u.errorMessage]));
      // (c) a real shortage still fails plainly
      const S = await mkR("rc-lag3", 2, { listLag: 1 });
      const OS = await mkO(S, [{ domain: "rc-lag3-client.test", users: ["adm", "bob", "cid"] }]);
      await executeOrderProvisioning(OS.order.id);
      const us3 = await usersOf(OS.ods[0]!.od.id);
      check("(c) a real shortage (3 users, 2 seats) still fails the extra user with 'No free seat'", us3.filter((u: any) => u.status === "active").length === 2 && us3.some((u: any) => u.status === "failed" && /No free seat in Google/.test(u.errorMessage ?? "")), us3.map((u: any) => [u.email, u.status, u.errorMessage]));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC7. P7: Google refuses our admin changing its own password");
    {
      // (a) hand-back: the switch set the password acting as the client's admin, every other
      //     super admin was demoted right after: the pool goes back to available
      const P = await mkR("rc-self", 3, { refuseSelfPassword: true });
      const D = "rc-self-client.test";
      const O = await mkO(P, [{ domain: D, users: ["nora", "liam"] }]);
      await executeOrderProvisioning(O.order.id);
      check("(a) setup: handed over to nora", (await pool(P.id)).impersonationEmail === `nora@${D}`);
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const m = mark();
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      const p = await pool(P.id);
      const secured = await events(P.id, "operator_secured");
      check("(a) EXPECTED (P7): the task finishes and the pool is available", res.task.status === "succeeded" && p.isPlaceholder === true && !!p.idleSince, { st: res.task.status, err: res.task.errorMessage });
      check("(a) the password was set acting as the client's admin, Google = DB; journaled (operator_password_set, then operator_secured naming the refusal)",
        any(since(m), new RegExp(`^users\\.update ${p.impersonationEmail.replace(/\./g, "\\.")} by nora@`)) && P.w.users.get(p.impersonationEmail)?.password === p.password && (await events(P.id, "operator_password_set")).length === 1 && secured.length === 1 && /refused/.test(secured[0]?.detail ?? ""),
        { secured: secured.map((e: any) => e.detail), set: (await events(P.id, "operator_password_set")).length });

      // (b) the client set a recovery email on our fresh admin during its DWD wait: the switch
      //     clears it acting as the client's admin
      const Q = await mkR("rc-selfrec", 4, { refuseSelfPassword: true });
      const DQ = "rc-selfrec-client.test";
      const OQ = await mkO(Q, [{ domain: DQ, users: ["ann", "abe"] }]);
      await executeOrderProvisioning(OQ.order.id);
      Q.w.newTokenWait = 1; // our fresh admin needs one more run before the system can act through it
      const rq: any = await cancelOrderDomain(OQ.ods[0]!.od.id, actor);
      await executeTask(rq.migrationTaskId);
      const fresh = (await pool(Q.id)).placeholderEmail!;
      rcRecovery.set(Q.w.users.get(fresh)!.id, { recoveryEmail: "attacker@client-mail.test" });
      const resq = await runTaskUntilDone(rq.migrationTaskId, 8);
      const pq = await pool(Q.id);
      check("(b) EXPECTED (P7): the recovery email the client set is cleared (acting as the client's admin) and the pool is available",
        resq.task.status === "succeeded" && pq.impersonationEmail === fresh && !recoveryOf(Q, fresh) && pq.isPlaceholder === true,
        { st: resq.task.status, err: resq.task.errorMessage, rec: recoveryOf(Q, fresh) });

      // (c) inline cancel (our operator ran the pool beside the client's admin all along):
      //     the password can't be vouched for: not offered, and the remedy works
      const R = await mkR("rc-selfinline", 3, { refuseSelfPassword: true, newTokenWait: 50 });
      const DR = "rc-selfinline-client.test";
      const OR = await mkO(R, [{ domain: DR, users: ["wes", "wil"] }]);
      await executeOrderProvisioning(OR.order.id);
      const e: any = await rejects(cancelOrderDomain(OR.ods[0]!.od.id, actor));
      check("(c) EXPECTED (P7): a 409 that names the refusal and a remedy that works (sign in, change it, save it in Edit pool, Finish cancel)",
        e?.statusCode === 409 && /refused/.test(e?.message ?? "") && /Edit pool/.test(e?.message ?? "") && /myaccount\.google\.com/.test(e?.message ?? "") && /Finish cancel/.test(e?.message ?? ""),
        e?.message);
      const again: any = await rejects(cancelOrderDomain(OR.ods[0]!.od.id, actor));
      check("(c) Finish cancel alone does not pretend: still not offered", again?.statusCode === 409 && (await pool(R.id)).isPlaceholder === false, again?.message);
      // staff follow it: a new password set in Google, saved in Edit pool
      R.w.users.get(R.op)!.password = "staff-new-pass";
      const res3: any = {};
      await updateAdminController(
        { params: { id: R.id }, body: { password: "staff-new-pass" }, user: { sub: actor.actorId, email: "staff@local" }, ip: "127.0.0.1" } as any,
        { json: (x: any) => Object.assign(res3, x), status: () => ({ json: () => {} }) } as any,
      );
      const fin: any = await cancelOrderDomain(OR.ods[0]!.od.id, actor).catch((x: any) => ({ error: x?.message }));
      const pr = await pool(R.id);
      check("(c) after the Edit pool save, Finish cancel finishes: available, the staff's password stands",
        fin?.finished === true && pr.isPlaceholder === true && pr.password === "staff-new-pass" && (await events(R.id, "operator_password_set")).length === 1,
        { fin, ph: pr.isPlaceholder });

      // (d) after a partial cancel our admin ran the pool beside the staying client's admin:
      //     its password is not vouched for when the rest is cancelled inline
      const T = await mkR("rc-selfpartial", 6, { refuseSelfPassword: true });
      const TA = "rc-selfpartial-a.test";
      const TB = "rc-selfpartial-b.test";
      const OT = await mkO(T, [
        { domain: TA, users: ["nora"] },
        { domain: TB, users: ["bob"] },
      ]);
      await executeOrderProvisioning(OT.order.id);
      const ta: any = await cancelOrderDomain(OT.ods[0]!.od.id, actor);
      const tres = await runTaskUntilDone(ta.migrationTaskId, 8);
      check("(d) setup: A cancelled, our admin back beside bob (B kept)", tres.task.status === "succeeded" && po.operatorOnSubdomain(await pool(T.id)) && T.w.users.get(`bob@${TB}`)?.isAdmin === true, tres.task.errorMessage);
      const eb: any = await rejects(cancelOrderDomain(OT.ods[1]!.od.id, actor)); // inline: our admin runs the pool
      check("(d) EXPECTED (P7): not vouched for (bob had super admin rights beside our admin): not offered, with the remedy", eb?.statusCode === 409 && /can't vouch/.test(eb?.message ?? "") && (await pool(T.id)).isPlaceholder === false, eb?.message);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC8. P8 (I5): legacy whole-order and project cancels keep the previous build's behaviour; recycled pools still block");
    {
      // (a) legacy order: one domain Google won't remove -> the order is cancelled, the domain reported
      const L = await mkL("rc-legacy", 10);
      const O = await mkO(L, [
        { domain: "rc-legacy-one.test", users: ["ann"] },
        { domain: "rc-legacy-two.test", users: ["bob"] },
      ]);
      await executeOrderProvisioning(O.order.id);
      L.w.failNext.set("users.delete:bob@rc-legacy-two.test", 10);
      const r: any = await cancelOrder(O.order.id, actor).catch((x: any) => ({ error: x?.message }));
      L.w.failNext.delete("users.delete:bob@rc-legacy-two.test");
      const audit = await prisma.auditLog.findMany({ where: { targetId: O.order.id, eventType: "order.cancelled" } });
      check("(a) EXPECTED (P8): the legacy order is cancelled as before; the domain Google did not remove is reported (answer and audit)",
        r?.ok === true && (await orderRow(O.order.id)).status === "cancelled" && r.notCancelled?.length === 1 && r.notCancelled[0].domain === "rc-legacy-two.test" && /notCancelled/.test(JSON.stringify(audit[0]?.payload ?? {})),
        { r, status: (await orderRow(O.order.id)).status });
      // (b) legacy project: a 'failed' domain is skipped, a refused domain does not fail the request
      const M = await mkL("rc-legacyproj", 10);
      const OM = await mkO(M, [
        { domain: "rc-legacyproj-a.test", users: ["amy"] },
        { domain: "rc-legacyproj-b.test", users: ["bud"] },
        { domain: "rc-legacyproj-f.test", users: ["fay"] },
      ]);
      await executeOrderProvisioning(OM.order.id);
      await prisma.orderDomain.update({ where: { id: OM.ods[2]!.od.id }, data: { status: "failed" } });
      await prisma.adminAccount.update({ where: { id: M.id }, data: { projectName: "rc-legacy-project" } });
      M.w.failNext.set("users.delete:bud@rc-legacyproj-b.test", 10);
      const rp: any = await cancelProjectByName("rc-legacy-project", actor).catch((x: any) => ({ error: x?.message }));
      M.w.failNext.delete("users.delete:bud@rc-legacyproj-b.test");
      check("(b) EXPECTED (P8): the legacy project cancel answers ok as before, skips the 'failed' domain and reports the refused one",
        rp?.ok === true && (await domRow(OM.ods[2]!.od.id)).status === "failed" && M.w.users.has("fay@rc-legacyproj-f.test") && rp.notCancelled?.[0]?.domain === "rc-legacyproj-b.test",
        { rp, f: (await domRow(OM.ods[2]!.od.id)).status });
      // (c) recycled pool: a domain that can't be cancelled still blocks the order's cancel
      const P = await mkR("rc-recblock", 6, { newTokenWait: 50 });
      const OP = await mkO(P, [{ domain: "rc-recblock-a.test", users: ["ivy", "ida"] }]);
      await executeOrderProvisioning(OP.order.id);
      addUser(P.w, "max@rc-recblock-holder.test", { aliases: ["alias@rc-recblock-a.test"] }); // Google: "domain is in use"
      const rr: any = await rejects(cancelOrder(OP.order.id, actor));
      check("(c) on a recycled pool a refused domain still blocks: 409, the order not marked cancelled", rr?.statusCode === 409 && /not marked cancelled/.test(rr?.message ?? "") && (await orderRow(OP.order.id)).status !== "cancelled", rr?.message);
      P.w.users.delete("max@rc-recblock-holder.test");
      // (d) billing auto-delete of a legacy order with a refused domain: deleted at once, as before
      const before = rcConfig.STRIPE_SECRET_KEY;
      (rcConfig as any).STRIPE_SECRET_KEY = before || "sk_test_rc_dummy_never_called";
      try {
        const B = await mkL("rc-legacybill", 6);
        const OB = await mkO(B, [
          { domain: "rc-legacybill-a.test", users: ["al"] },
          { domain: "rc-legacybill-b.test", users: ["bo"] },
        ]);
        await executeOrderProvisioning(OB.order.id);
        B.w.failNext.set("users.delete:bo@rc-legacybill-b.test", 10);
        await prisma.stripePayment.create({ data: { orderId: OB.order.id, status: "pending" } });
        const past = new Date(Date.now() - 3600_000);
        await prisma.order.update({ where: { id: OB.order.id }, data: { paymentMethod: "stripe", manuallyPaid: false, status: "suspended", suspendedAt: past, scheduledSuspendAt: past, scheduledDeleteAt: past } });
        const dd = await ordBilling.runDueDeletions();
        B.w.failNext.delete("users.delete:bo@rc-legacybill-b.test");
        check("(d) EXPECTED (P8): the billing delete of a legacy order deletes it at once, as before", (dd as any).deleted >= 1 && (await orderRow(OB.order.id)).status === "deleted", { dd, st: (await orderRow(OB.order.id)).status });
      } finally {
        (rcConfig as any).STRIPE_SECRET_KEY = before;
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC9. P9: a 1-seat recycled pool is not 'Empty, ready for a new client' on the pools list or in the summary; the picker's answer for one pool");
    {
      const P = await mkR("rc-oneseat", 1);
      await syncAdminLicense(P.id);
      const row = await listRow(P.id, "rc-oneseat");
      const c = (await listPoolCandidates({ clientId: null, poolId: P.id })) as any[];
      check("EXPECTED (P9): left out of the 'empty' filter, its row not ready, counted 'in use' instead", !(await emptyIds()).has(P.id) && row?.ready_for_new_client === false && (await listAdmins({ access: "in_use", limit: 2000 })).items.some((a: any) => a.id === P.id), row);
      check("the picker's answer for this one pool (poolId) says why", c.length === 1 && c[0].id === P.id && c[0].eligible === false && /only 1 seat/.test(c[0].reason ?? ""), c);
      const Q = await mkR("rc-twoseat", 2);
      await syncAdminLicense(Q.id);
      check("an idle 2-seat recycled pool is still 'empty'", (await emptyIds()).has(Q.id) && (await listRow(Q.id, "rc-twoseat"))?.ready_for_new_client === true);
      const sum = await getAuditSummary();
      check("the audit summary counts the same empty pools as the filter", sum.emptyPools === (await listAdmins({ access: "empty", limit: 1 })).total, sum.emptyPools);
      // the SQL form of "recycled" agrees with poolOperator.ts on every pool in this database
      const rows = await prisma.$queryRaw<any[]>`SELECT a.id, a.impersonation_email, a.console_email, a.is_placeholder, a.placeholder_email, a.placeholder_domain, ${RECYCLED_POOL_SQL} AS recycled FROM admin_accounts a`;
      const diff = rows.filter((x) => x.recycled !== po.isRecycledPool({ impersonationEmail: x.impersonation_email, consoleEmail: x.console_email, isPlaceholder: x.is_placeholder, placeholderEmail: x.placeholder_email, placeholderDomain: x.placeholder_domain }));
      check(`RECYCLED_POOL_SQL matches isRecycledPool on all ${rows.length} pools`, rows.length > 10 && diff.length === 0, diff.slice(0, 5));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC10. P10: a pool-less domain's cancel answers with its note; a whole-order cancel passes the notes on");
    {
      const L = await mkL("rc-nopool", 4);
      const O = await mkO(L, [{ domain: "rc-nopool-a.test", users: ["gus"] }, { domain: "rc-nopool-b.test", users: ["gil"] }]);
      await executeOrderProvisioning(O.order.id);
      await prisma.orderDomain.updateMany({ where: { orderId: O.order.id }, data: { adminAccountId: null } });
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      check("the domain cancel answers ok with the note (nothing removed in Google, active users left)", r?.ok === true && /no admin pool any more/.test(r?.note ?? "") && /gus@rc-nopool-a\.test/.test(r?.note ?? ""), r);
      const ro: any = await cancelOrder(O.order.id, actor);
      check("EXPECTED (P10): the whole-order cancel passes the other domain's note on (notes)", ro?.ok === true && ro.notes?.length === 1 && /rc-nopool-b\.test has no admin pool any more/.test(ro.notes[0]), ro);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("RC11. P11: the rollback runbook's Q6 lists the orders on client-held pools the previous build's billing worker would cancel on its own");
    {
      const doc = fs.readFileSync(path.resolve(BACKEND, "../docs/runbooks/client-handover-rollback.md"), "utf8");
      const q6 = /\*\*Q6\.[\s\S]*?```sql\n([\s\S]*?)```/.exec(doc)?.[1] ?? "";
      check("the runbook has Q6, and says to clear the timers or keep the billing worker from running", !!q6 && /STRIPE_SECRET_KEY/.test(doc) && /billing worker/.test(doc) && /While the previous build runs[\s\S]*Q6/.test(doc), q6.slice(0, 200));
      // a Stripe order on a pool its client holds, with a delete timer, and one on a legacy pool
      const P = await mkR("rc-q6", 4);
      const O = await mkO(P, [{ domain: "rc-q6-client.test", users: ["qa1", "qa2"] }]);
      await executeOrderProvisioning(O.order.id);
      const L = await mkL("rc-q6-legacy", 4);
      const OL = await mkO(L, [{ domain: "rc-q6-legacy-client.test", users: ["ql1"] }]);
      await executeOrderProvisioning(OL.order.id);
      const soon = new Date(Date.now() + 86400_000);
      for (const o of [O, OL]) {
        await prisma.order.update({ where: { id: o.order.id }, data: { paymentMethod: "stripe", manuallyPaid: false, status: "suspended", scheduledDeleteAt: soon } });
      }
      const rows = q6 ? await prisma.$queryRawUnsafe<any[]>(q6.replace(/;\s*$/, "")) : [];
      const ids = new Set(rows.map((x) => x.id));
      check("EXPECTED (P11): Q6 runs and lists the order on the client-held pool, not the legacy one", ids.has(O.order.id) && !ids.has(OL.order.id), rows);
      for (const o of [O, OL]) await prisma.order.update({ where: { id: o.order.id }, data: { scheduledDeleteAt: null, status: "active" } });
      // Q5 lists a pool whose last cancel did not finish (it is not offered to new clients)
      const q5 = /\*\*Q5\.[\s\S]*?```sql\n([\s\S]*?)```/.exec(doc)?.[1] ?? "";
      const U = await mkR("rc-q5", 3);
      const OU = await mkO(U, [{ domain: "rc-q5-client.test", users: ["qu"] }]);
      U.w.domains.delete("rc-q5-client.test");
      await prisma.orderUser.updateMany({ where: { orderId: OU.order.id }, data: { status: "deleted", deletedAt: new Date() } });
      await prisma.orderDomain.updateMany({ where: { orderId: OU.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      await prisma.adminAccount.update({ where: { id: U.id }, data: { isPlaceholder: false, idleSince: null } });
      const q5rows = q5 ? await prisma.$queryRawUnsafe<any[]>(q5.replace(/;\s*$/, "")) : [];
      check("the runbook's Q5 runs and lists a pool whose last cancel did not finish (not a pool a client holds)", q5rows.some((x) => x.id === U.id) && !q5rows.some((x) => x.id === P.id), q5rows);
    }
  } catch (e) {
    check("RC the re-check sections ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    google.admin = rcOrigAdmin;
    if (rcPools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: rcPools } }, data: { status: "decommissioned" } });
    for (const m of rcOrders) await retire(m);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// QA_ONLY=rollback (re-check round 2, suite#2): the REAL rollback check. Hand-back tasks made
// by this build are run by the previous build's own worker sweep (d43b921, a git archive in
// $ALMS_REGRESSION_BUILDS/fixers/handback/old-build), as its cron does, then this build runs again
// (rolled forward). RB6 runs every SQL block of the rollback runbook
// (docs/runbooks/client-handover-rollback.md): Q1-Q6, the documented UPDATE of Q6's timers,
// the after-rolling-forward query and the 2 pre-deploy checks.
// ═════════════════════════════════════════════════════════════════════════════
async function rollbackSections(): Promise<void> {
  const fs = await import("node:fs");
  const OLD = path.resolve(BUILDS, "fixers/handback/old-build/backend/src");
  if (!fs.existsSync(`${OLD}/modules/migrations/migration.service.ts`)) {
    check("RB the previous build (d43b921) is at fixers/handback/old-build", false, OLD);
    return;
  }
  const oldMig: any = await import(`${OLD}/modules/migrations/migration.service.ts`);
  const newMig: any = await import(`${SRC}/modules/migrations/migration.service.ts`);
  const writes = (c: string[]) => c.filter((x) => /^(users\.(insert|delete|update|makeAdmin|aliases)|domains\.(insert|delete)|siteVerification)/.test(x));
  const open = ["pending", "running", "waiting"];
  const rbPools: string[] = [];
  const rbOrders: Made[] = [];
  const mkRB = async (name: string, seats: number, o: Partial<FWs> = {}) => {
    const p = await mkRecycledPool(name, seats, o);
    rbPools.push(p.id);
    return p;
  };
  const mkLB = async (name: string, seats: number) => {
    const p = await mkLegacyPool(name, seats);
    rbPools.push(p.id);
    return p;
  };
  const mkOB = async (P: Pool, ds: Array<{ domain: string; users: string[] }>) => {
    const m = await mkOrder(P, ds);
    rbOrders.push(m);
    return m;
  };
  async function oldWorker(taskId: string, maxSweeps = 6) {
    // keep everything else out of the previous build's sweep
    await prisma.migrationTask.updateMany({ where: { id: { not: taskId }, status: { in: open as any } }, data: { status: "failed", errorMessage: "isolated by the test" } });
    const trail: string[] = [];
    for (let i = 0; i < maxSweeps; i++) {
      await prisma.migrationTask.updateMany({ where: { id: taskId, status: { in: ["pending", "waiting"] } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      const s = await oldMig.sweepMigrations();
      for (let k = 0; k < 400; k++) {
        const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: taskId } });
        if (t.status !== "running") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: taskId } });
      trail.push(`sweep claimed ${s.claimed} -> ${t.status}`);
      if (t.status === "succeeded" || t.status === "failed") break;
    }
    return trail;
  }
  async function handedOver(name: string, seats = 5) {
    const P = await mkRB(name, seats);
    const D = `${name}-client.test`;
    const O = await mkOB(P, [{ domain: D, users: ["pia", "quin"] }]);
    await executeOrderProvisioning(O.order.id);
    check(`setup (this build): ${name} handed to pia, our operator deleted`, (await pool(P.id)).impersonationEmail === `pia@${D}` && !P.w.users.has(P.op), gUsers(P.w));
    P.w.users.get(`pia@${D}`)!.password = "client-knows-this";
    return { P, O, D };
  }
  async function rollForward(P: Pool, taskId: string, label: string) {
    const revived = await newMig.reviveHandbacksSkippedByOlderVersion();
    const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: taskId } });
    check(`${label}: rolled forward, the task shows as failed with the plain message (Retry)`, revived.includes(taskId) && t1.status === "failed" && /older version/.test(t1.errorMessage ?? ""), { revived, status: t1.status, err: t1.errorMessage });
    await newMig.retryMigrationTask(taskId);
    const t2 = await runTaskUntilDone(taskId, 8);
    const p = await pool(P.id);
    const g = P.w.users.get(p.impersonationEmail);
    check(`${label}: Retry finishes the cancel: our admin in charge, the only account, password only we know, pool idle`, t2.task.status === "succeeded" && p.impersonationEmail.endsWith(`@${P.sub}`) && gUsers(P.w).join() === p.impersonationEmail && g?.password === p.password && p.isPlaceholder === true, { status: t2.task.status, err: t2.task.errorMessage, g: gUsers(P.w), imp: p.impersonationEmail });
  }

  try {
    section("RB1. a queued (pending) hand-back, then a rollback: the previous build's worker changes nothing in Google");
    {
      const { P, O, D } = await handedOver("handback-rb1");
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const m = mark();
      const trail = await oldWorker(r.migrationTaskId);
      const c = since(m);
      const p = await pool(P.id);
      info("RB1 previous build", { trail, calls: c });
      check("RB1: the previous build marks it succeeded with no Google call at all", /succeeded/.test(trail.at(-1) ?? "") && c.length === 0, { trail, calls: c });
      check("RB1: the pool and the client's accounts are untouched (still run through pia; nothing renamed or deleted)", p.impersonationEmail === `pia@${D}` && p.isPlaceholder === false && P.w.users.has(`pia@${D}`) && P.w.users.has(`quin@${D}`) && !P.w.users.has(`pia@${P.sub}`), { imp: p.impersonationEmail, ph: p.isPlaceholder, g: gUsers(P.w) });
      await rollForward(P, r.migrationTaskId, "RB1");
    }

    section("RB2. a hand-back waiting for Google (our fresh admin created, not usable yet), then a rollback");
    {
      const { P, O, D } = await handedOver("handback-rb2");
      P.w.newTokenWait = 2; // the fresh admin is not usable on the first try
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const o1 = await executeTask(r.migrationTaskId);
      const fresh = (await pool(P.id)).placeholderEmail!;
      check("RB2 setup: restore waits, our fresh admin exists as super admin, the pool still runs through pia", o1 === "waiting" && P.w.users.get(fresh)?.isAdmin === true && (await pool(P.id)).impersonationEmail === `pia@${D}`, { o1, fresh, g: gUsers(P.w) });
      const m = mark();
      const trail = await oldWorker(r.migrationTaskId);
      const c = since(m);
      check("RB2: the previous build marks it succeeded with no Google call; our fresh admin is not deleted", /succeeded/.test(trail.at(-1) ?? "") && c.length === 0 && P.w.users.has(fresh), { trail, calls: c });
      await rollForward(P, r.migrationTaskId, "RB2");
    }

    section("RB3. a hand-back left 'running' by the redeploy is taken back by the previous build after 15 minutes");
    {
      const { P, O } = await handedOver("handback-rb3");
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      await prisma.migrationTask.update({ where: { id: r.migrationTaskId }, data: { status: "running", startedAt: new Date(Date.now() - 16 * 60_000) } });
      const m = mark();
      const trail = await oldWorker(r.migrationTaskId);
      check("RB3: taken back, marked succeeded, no Google call", /succeeded/.test(trail.at(-1) ?? "") && since(m).length === 0, { trail, calls: since(m) });
      await rollForward(P, r.migrationTaskId, "RB3");
    }

    section("RB4. a failed hand-back: staff press Retry under the previous build");
    {
      const { P, O, D } = await handedOver("handback-rb4");
      P.w.users.delete(`pia@${D}`); // the client deleted its own admin: the hand-back fails
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const f = await runTaskUntilDone(r.migrationTaskId, 8);
      check("RB4 setup: this build failed the task (lost access)", f.task.status === "failed", f.task.errorMessage);
      await oldMig.retryMigrationTask(r.migrationTaskId);
      const m = mark();
      const trail = await oldWorker(r.migrationTaskId);
      check("RB4: the previous build's Retry runs nothing in Google and marks it succeeded", /succeeded/.test(trail.at(-1) ?? "") && writes(since(m)).length === 0, { trail, writes: writes(since(m)) });
    }

    section("RB6. every SQL block of the rollback runbook runs and finds what it says it finds");
    {
      const md = fs.readFileSync(path.resolve(BACKEND, "../docs/runbooks/client-handover-rollback.md"), "utf8");
      const sql = [...md.matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]!.trim().replace(/;$/, ""));
      // Q1-Q6, the documented UPDATE of Q6's timers, the after-rolling-forward query, 2 pre-deploy checks
      const upd = sql.findIndex((q) => /^UPDATE /.test(q));
      check(
        "the runbook has 10 SQL blocks: 9 read-only SELECTs and, right after Q6, the one documented UPDATE (Q6's timers)",
        sql.length === 10 && upd === 6 && sql.every((q, i) => (i === upd ? /^UPDATE orders SET scheduled_suspend_at = NULL, scheduled_delete_at = NULL\b/.test(q) : /^SELECT /.test(q) && !/\b(UPDATE|DELETE|INSERT|ALTER|DROP)\b/i.test(q))),
        sql.map((q) => q.slice(0, 40)),
      );
      const [q1, q2, q3, q4, q5, q6, qUpd, qAfter, qSeats, qIdle] = sql;
      const run = async (q: string) => (await prisma.$queryRawUnsafe(q)) as any[];
      const ids = (rows: any[]) => rows.map((r) => r.id);
      // a client-held pool with an open (guarded) hand-back, an idle recycled pool, a legacy
      // pool, a legacy "Reset to available" pool, a placement in progress, a pending operator removal
      const held = await handedOver("handback-rb6h");
      const rh: any = await cancelOrderDomain(held.O.ods[0]!.od.id, actor);
      const idle = await mkRB("handback-rb6i", 3);
      const legacy = await mkLB("handback-rb6l", 3);
      const reset = await mkLB("handback-rb6r", 3);
      await prisma.adminAccount.update({ where: { id: reset.id }, data: { isPlaceholder: true, placeholderEmail: "avail-x@avail-x.sys-legacy.test", placeholderDomain: "avail-x.sys-legacy.test" } });
      const placing = await mkRB("handback-rb6p", 4, { newTokenWait: 1000 });
      const OP = await mkOB(placing, [{ domain: "handback-rb6p-c.test", users: ["zoe"] }]);
      await executeOrderProvisioning(OP.order.id);
      const removal = await handedOver("handback-rb6x");
      await prisma.adminAccount.update({ where: { id: removal.P.id }, data: { operatorRemovalPending: true } });
      // an unguarded hand-back (the shape a build from before this fix stored)
      const unguarded = await prisma.migrationTask.create({
        data: {
          migrationRunId: (await prisma.migrationTask.findUniqueOrThrow({ where: { id: rh.migrationTaskId } })).migrationRunId,
          adminAccountId: held.P.id,
          clientDomain: "handback-rb6-old.test",
          steps: [
            { key: "restore_operator", label: "x", status: "pending" },
            { key: "remove_users", label: "x", status: "pending" },
            { key: "remove_domain", label: "x", status: "pending" },
          ],
        },
      });
      const r1 = ids(await run(q1!));
      check("Q1 lists the client-held pools only (not idle recycled, legacy, or legacy 'Reset to available' pools)", r1.includes(held.P.id) && r1.includes(removal.P.id) && ![idle.id, legacy.id, reset.id, placing.id].some((x) => r1.includes(x)), r1);
      const r2 = ids(await run(q2!));
      check("Q2 lists only unguarded hand-backs", r2.includes(unguarded.id) && !r2.includes(rh.migrationTaskId), r2);
      const r3 = ids(await run(q3!));
      check("Q3 lists the open hand-backs", r3.includes(rh.migrationTaskId), r3);
      const r4 = ids(await run(q4!));
      check("Q4 lists the pool still being placed and the pool with a pending removal, not the others", r4.includes(placing.id) && r4.includes(removal.P.id) && ![idle.id, legacy.id, reset.id, held.P.id].some((x) => r4.includes(x)), r4);
      // Q5: a pool whose last cancel removed the client's domain but did not finish (not idle,
      // our operator in charge, nothing of a client left), and one whose cancel finished
      const unf = await mkRB("handback-rb6u", 3);
      const OU = await mkOB(unf, [{ domain: "handback-rb6u-client.test", users: ["uma"] }]);
      unf.w.domains.delete("handback-rb6u-client.test");
      await prisma.orderUser.updateMany({ where: { orderId: OU.order.id }, data: { status: "deleted", deletedAt: new Date() } });
      await prisma.orderDomain.updateMany({ where: { orderId: OU.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      await prisma.adminAccount.update({ where: { id: unf.id }, data: { isPlaceholder: false, idleSince: null } });
      const done = await mkRB("handback-rb6d", 3);
      const OD = await mkOB(done, [{ domain: "handback-rb6d-client.test", users: ["dan"] }]);
      await prisma.orderDomain.updateMany({ where: { orderId: OD.order.id }, data: { status: "cancelled", removedAt: new Date() } });
      const r5 = ids(await run(q5!));
      check("Q5 lists the pool whose last cancel did not finish, not one whose cancel finished (idle), a client-held pool, or the others", r5.includes(unf.id) && ![done.id, idle.id, legacy.id, reset.id, held.P.id, placing.id].some((x) => r5.includes(x)), r5);
      // Q6 and its UPDATE: a Stripe order with a delete timer on the client-held pool, one on a legacy pool
      const L6 = await mkLB("handback-rb6s", 4);
      const OL6 = await mkOB(L6, [{ domain: "handback-rb6s-client.test", users: ["sal"] }]);
      await executeOrderProvisioning(OL6.order.id);
      const soon = new Date(Date.now() + 86400_000);
      for (const o of [removal.O, OL6]) {
        await prisma.order.update({ where: { id: o.order.id }, data: { paymentMethod: "stripe", manuallyPaid: false, status: "suspended", scheduledDeleteAt: soon } });
      }
      const r6 = ids(await run(q6!));
      check("Q6 lists the order on the client-held pool, not the legacy one", r6.includes(removal.O.order.id) && !r6.includes(OL6.order.id), r6);
      const upd6 = qUpd!.replace(/\/\*[^*]*\*\//, r6.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(", ") || "NULL");
      await prisma.$executeRawUnsafe(upd6);
      const t6 = await prisma.order.findMany({ where: { id: { in: [removal.O.order.id, OL6.order.id] } }, select: { id: true, scheduledDeleteAt: true } });
      check("the documented UPDATE, given Q6's ids, clears those orders' timers only", t6.find((o: any) => o.id === removal.O.order.id)?.scheduledDeleteAt === null && t6.find((o: any) => o.id === OL6.order.id)?.scheduledDeleteAt !== null && ids(await run(q6!)).length === 0, t6);
      for (const o of [removal.O, OL6]) await prisma.order.update({ where: { id: o.order.id }, data: { scheduledDeleteAt: null, status: "active" } });
      // the after-rolling-forward query
      await prisma.migrationTask.update({ where: { id: unguarded.id }, data: { status: "failed" } });
      await prisma.migrationTask.update({ where: { id: rh.migrationTaskId }, data: { status: "succeeded", finishedAt: new Date() } });
      await newMig.reviveHandbacksSkippedByOlderVersion();
      const rA = ids(await run(qAfter!));
      check("the after-rolling-forward query lists the revived hand-back", rA.includes(rh.migrationTaskId), rA);
      const rSeats = await run(qSeats!);
      const rIdle = await run(qIdle!);
      check("the two pre-deploy queries run", Array.isArray(rSeats) && Array.isArray(rIdle), { seats: rSeats.length, idle: rIdle.length });
    }

    section("RB5. control: a primary swap made by this build still runs under the previous build");
    {
      const L = await mkLB("handback-rb5", 3);
      const D = "handback-rb5-c.test";
      const sub = "avail-handback-rb5.sys.test";
      const O = await mkOB(L, [{ domain: D, users: ["owner"] }]);
      await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { status: "cancelling", verificationStatus: "verified" } });
      await prisma.orderUser.updateMany({ where: { orderDomainId: O.ods[0]!.od.id }, data: { status: "deleted", deletedAt: new Date() } });
      L.w.domains.set(sub, { domainName: sub, isPrimary: true, verified: true });
      L.w.domains.get("handback-rb5.test")!.isPrimary = false;
      const t0 = await enqueueSoloMigration({ adminAccountId: L.id, orderDomainId: O.ods[0]!.od.id, clientDomain: D });
      const steps = (t0.steps as any[]).map((s) => (s.key === "prepare" || s.key === "verify_swap" ? { ...s, status: "done" } : s));
      await prisma.migrationTask.update({ where: { id: t0.id }, data: { targetSubdomain: sub, steps } });
      const m = mark();
      const trail = await oldWorker(t0.id);
      const p = await pool(L.id);
      check("RB5: the previous build moves the operator and removes the domain, as before", /succeeded/.test(trail.at(-1) ?? "") && p.impersonationEmail === `ops@${sub}` && !L.w.domains.has(D) && any(since(m), /^users\.update ops@handback-rb5\.test by ops@handback-rb5\.test$/), { trail, imp: p.impersonationEmail, calls: writes(since(m)) });
    }

    // ── pool_recycle under the build production runs now (701e310) and under d43b921 ──
    const HEAD_SRC = path.resolve(BUILDS, "fixers/recycle/head-build/backend/src");
    if (!fs.existsSync(`${HEAD_SRC}/modules/migrations/migration.service.ts`)) {
      check("RB the build production runs (701e310) is at fixers/recycle/head-build", false, HEAD_SRC);
      return;
    }
    const headMig: any = await import(`${HEAD_SRC}/modules/migrations/migration.service.ts`);
    async function headWorker(taskId: string, maxSweeps = 8) {
      await prisma.migrationTask.updateMany({ where: { id: { not: taskId }, status: { in: open as any } }, data: { status: "failed", errorMessage: "isolated by the test" } });
      const trail: string[] = [];
      for (let i = 0; i < maxSweeps; i++) {
        await prisma.migrationTask.updateMany({ where: { id: taskId, status: { in: ["pending", "waiting"] } }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
        const sw = await headMig.sweepMigrations();
        for (let k = 0; k < 400; k++) {
          const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: taskId } });
          if (t.status !== "running") break;
          await new Promise((r) => setTimeout(r, 25));
        }
        const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: taskId } });
        trail.push(`sweep claimed ${sw.claimed} -> ${t.status}`);
        if (t.status === "succeeded" || t.status === "failed") break;
      }
      return trail;
    }
    const fx = await recycleFixtures();
    const rolledForward = async (P: ClientPool, taskId: string, label: string) => {
      await newMig.retryMigrationTask(taskId);
      const t2 = await runTaskUntilDone(taskId, 10);
      const p = await pool(P.id);
      check(`${label}: rolled forward, Retry finishes the recycle: only our admin, our sub-domain the only and primary domain, pool idle`, t2.task.status === "succeeded" && gUsers(P.w).join() === p.impersonationEmail && p.impersonationEmail.endsWith(`@${t2.task.targetSubdomain}`) && P.w.domains.size === 1 && P.w.domains.get(t2.task.targetSubdomain)?.isPrimary === true && p.isPlaceholder === true && !!p.idleSince, { status: t2.task.status, err: t2.task.errorMessage, g: gUsers(P.w), imp: p.impersonationEmail });
    };
    try {
      section("RB7. a queued pool_recycle, then a rollback to 701e310: its runner adds our sub-domain at most, then stops at a step it does not know; nothing renamed or deleted");
      {
        const P = await mkClientPool("rb7-recycle", { users: ["admin", "amy"], seats: 4 });
        const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor);
        const m = mark();
        const trail = await headWorker(r.migrationTaskId, 8);
        const c = since(m);
        const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
        const p = await pool(P.id);
        info("RB7 701e310", { trail, writes: gWrites(c), err: t.errorMessage });
        check("RB7: 701e310 fails the task at make_primary, a step it does not know; at most its own 'prepare' ran (our sub-domain added)", t.status === "failed" && /^make_primary: unknown step make_primary/.test(t.errorMessage ?? "") && gWrites(c).every((x) => /^(domains\.insert|siteVerification\.insert) /.test(x)), { status: t.status, err: t.errorMessage, writes: gWrites(c) });
        check("RB7: nothing renamed, demoted or deleted: the pool still runs through the client's admin, its accounts and primary domain untouched", destructive(c).length === 0 && !any(c, /^users\./) && p.impersonationEmail === P.admin && p.placeholderDomain === null && P.w.users.has(P.admin) && P.w.users.has(`amy@${P.domain}`) && P.w.domains.get(P.domain)?.isPrimary === true, { writes: destructive(c), imp: p.impersonationEmail });
        await rolledForward(P, r.migrationTaskId, "RB7");
      }

      section("RB8. a pool_recycle waiting for our new admin (created, DWD not ready yet), then a rollback to 701e310: our new admin is kept, nothing renamed or deleted");
      {
        const P = await mkClientPool("rb8-recycle", { users: ["admin", "amy"], seats: 4, o: { newTokenWait: 1000 } });
        const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor);
        const o1 = await executeTask(r.migrationTaskId);
        const fresh = (await pool(P.id)).placeholderEmail!;
        check("RB8 setup: this build waits at bring_operator; our new admin exists as super admin; the pool still runs through the client's admin", o1 === "waiting" && P.w.users.get(fresh)?.isAdmin === true && (await pool(P.id)).impersonationEmail === P.admin, { o1, fresh, g: gUsers(P.w) });
        const m = mark();
        const trail = await headWorker(r.migrationTaskId, 8);
        const c = since(m);
        const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
        check("RB8: 701e310 fails it at bring_operator with no Google write at all; our new admin is not deleted", t.status === "failed" && /^bring_operator: unknown step/.test(t.errorMessage ?? "") && gWrites(c).length === 0 && P.w.users.has(fresh) && P.w.users.has(P.admin), { trail, err: t.errorMessage, writes: gWrites(c) });
        for (const u of P.w.users.values()) u.tokenWait = 0;
        P.w.newTokenWait = 0;
        await rolledForward(P, r.migrationTaskId, "RB8");
      }

      section("RB9. a pool_recycle after the switch, before the client's users are deleted, then a rollback to 701e310: nothing is deleted");
      {
        const P = await mkClientPool("rb9-recycle", { users: ["admin", "amy"], seats: 4 });
        const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor);
        P.w.failNext.set(`users.makeAdmin(false):${P.admin}`, 1);
        const o1 = await executeTask(r.migrationTaskId);
        const ours = (await pool(P.id)).impersonationEmail;
        check("RB9 setup: our admin runs the pool; clear_client stopped before any delete", o1 === "waiting" && ours !== P.admin && P.w.users.has(P.admin) && P.w.users.has(`amy@${P.domain}`), { o1, ours, g: gUsers(P.w) });
        const m = mark();
        const trail = await headWorker(r.migrationTaskId, 8);
        const c = since(m);
        const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
        check("RB9: 701e310 fails it at clear_client with no Google write; the client's accounts and domain are still there; the pool runs through our admin", t.status === "failed" && /^clear_client: unknown step/.test(t.errorMessage ?? "") && gWrites(c).length === 0 && P.w.users.has(P.admin) && P.w.domains.has(P.domain) && (await pool(P.id)).impersonationEmail === ours, { trail, err: t.errorMessage, writes: gWrites(c) });
        await rolledForward(P, r.migrationTaskId, "RB9");
      }

      section("RB10. a queued pool_recycle under d43b921 (two builds back): its guard entries come first, so it changes nothing at all; rolled forward it shows as failed (Retry)");
      {
        const P = await mkClientPool("rb10-recycle", { users: ["admin", "amy"], seats: 4 });
        const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor);
        const m = mark();
        const trail = await oldWorker(r.migrationTaskId);
        const c = since(m);
        check("RB10: d43b921 marks it succeeded without a single Google call", /succeeded/.test(trail.at(-1) ?? "") && c.length === 0, { trail, calls: c });
        const revived = await newMig.reviveHandbacksSkippedByOlderVersion();
        const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
        check("RB10: this build shows it as failed again, with the plain message (Retry)", revived.includes(r.migrationTaskId) && t1.status === "failed" && /older version/.test(t1.errorMessage ?? ""), { revived, status: t1.status, err: t1.errorMessage });
        await rolledForward(P, r.migrationTaskId, "RB10");
      }
    } finally {
      await fx.off();
    }
  } catch (e) {
    check("RB the rollback sections ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    if (rbPools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: rbPools } }, data: { status: "decommissioned" } });
    for (const m of rbOrders) await retire(m);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Re-check round 2 fixer (pools named r2-*). One section per problem of the re-check:
//   R2-1   P1  a hand-over deletes only our operator, found and deleted by its Google id: never
//              a client's account at our operator's old address (sweep, inline cancel), nor the
//              account the pool runs through when that address is an alias of it (I2, I3)
//   R2-2   P2  an import never makes the sweep hand a pool over; Retry on the order does
//   R2-3   P3  a provisioning job or the verify sweep never adds a cancelled domain back;
//              cancelling a domain an older build added back removes it again
//   R2-4   P4  billing Delete now answers with what Google kept (notCancelled)
//   R2-5   P5  Google's list lagging a create never fails the waiting users; one sweep places a
//              newly verified domain once
//   R2-8   P8  a legacy order keeps its status rule (I5); a recycled one is closed, audited
//   R2-9   P9  nginx waits longer than the console for /api/; the console's cancel timeouts
//   R2-10  P10 a busy pool defers an automatic deletion once; a stop is shown on its row
//   R2-11  P11 "Empty, ready for a new client" agrees with the pool picker
//   R2-12  P12 a client's account at our deleted operator's address is the client's
//   R2-13  P13 a hand-back task says what it is (kind)
//   R2-14  P14 Google's list still showing a cancel's deleted users fails no new user
//   R2-15  P15 a license sync right after a hand-over does not count our deleted operator
// The frontend side of P2/P4/P9/P10/P13 is checked in FE12-FE14. P6/P7 are run-all.sh's.
// ═════════════════════════════════════════════════════════════════════════════
async function rc2Sections(): Promise<void> {
  const fs = await import("node:fs");
  const { saveLiveToRecords } = await import(`${SRC}/modules/poolAudit/reconcile.service.ts`);
  const { getOrder } = await import(`${SRC}/modules/orders/order.service.ts`);
  const { listPoolCandidates } = await import(`${SRC}/modules/admins/poolEligibility.ts`);
  const { listAdmins } = await import(`${SRC}/modules/admins/admin.service.ts`);
  const { getAuditSummary } = await import(`${SRC}/modules/poolAudit/poolAudit.service.ts`);
  const { advanceDomainVerification } = await import(`${SRC}/modules/orders/domainAutoVerify.service.ts`);
  const billingLc = await import(`${SRC}/modules/billing/billing-lifecycle.service.ts`);
  const { listSuspendedAccountsController } = await import(`${SRC}/modules/billing/billing.controller.ts`);
  const { getMigrationRun } = await import(`${SRC}/modules/migrations/migration.service.ts`);
  const { probeAdminAccess } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);

  const r2Pools: string[] = [];
  const r2Orders: Made[] = [];
  const mkR = async (name: string, seats: number, o: Partial<FWs> = {}) => {
    const p = await mkRecycledPool(name, seats, o);
    r2Pools.push(p.id);
    return p;
  };
  const mkL = async (name: string, seats: number, o: Partial<FWs> = {}) => {
    const p = await mkLegacyPool(name, seats, o);
    r2Pools.push(p.id);
    return p;
  };
  const mkO = async (P: Pool, ds: Array<{ domain: string; users: string[]; addToGoogle?: boolean }>) => {
    const m = await mkOrder(P, ds);
    r2Orders.push(m);
    return m;
  };
  const gWrites = (c: string[]) => c.filter((x) => /^(users\.(insert|delete|makeAdmin\(false\)|makeAdmin\(true\)|update)|domains\.(insert|delete))/.test(x));
  const showUsers = async (odId: string) => (await usersOf(odId)).map((u: any) => [u.email, u.status, (u.errorMessage ?? "").slice(0, 140)]);
  const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  /** Domains A (nora, liam) and B (bob) placed and handed to nora; B cancelled: our operator back beside nora. */
  async function partial(name: string) {
    const P = await mkR(name, 6);
    const domA = `${name}-a.test`;
    const nora = `nora@${domA}`;
    const O = await mkO(P, [{ domain: domA, users: ["nora", "liam"] }, { domain: `${name}-b.test`, users: ["bob"] }]);
    await executeOrderProvisioning(O.order.id);
    const r: any = await cancelOrderDomain(O.ods[1]!.od.id, actor);
    const t = await runTaskUntilDone(r.migrationTaskId, 8);
    const p0 = await pool(P.id);
    return { P, O, domA, nora, t, p0, op: p0.impersonationEmail as string };
  }

  try {
    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-1a. P1 (sweep): after a partial cancel the client deletes our operator and makes its own mailbox at that address; the hand-over leaves it alone");
    {
      const { P, nora, t, p0, op } = await partial("r2-replace");
      check("setup: B handed back; our operator runs the pool beside nora; its Google id recorded", t.task.status === "succeeded" && op.endsWith(`@${P.sub}`) && P.w.users.get(nora)?.isAdmin === true && p0.operatorGoogleId === P.w.users.get(op)?.id, { st: t.task.status, op, gid: p0.operatorGoogleId });
      P.w.users.delete(op);
      const mine = addUser(P.w, op, { isAdmin: false, password: "client-mailbox" });
      const m = mark();
      const s = await sweepPendingVerifications();
      const c = gWrites(since(m));
      const p1 = await pool(P.id);
      info("R2-1a sweep", { s, writes: c, imp: p1.impersonationEmail, gid: p1.operatorGoogleId, mailbox: mine.id });
      check("EXPECTED (P1): the client's mailbox at our operator's old address (another Google id) is neither demoted nor deleted", P.w.users.get(op)?.id === mine.id && !c.some((x) => x.includes(` ${op} by `)), c);
      check("EXPECTED (P1): its id is never recorded as our operator's", p1.operatorGoogleId !== mine.id && p1.operatorGoogleId === p0.operatorGoogleId, { gid: p1.operatorGoogleId, mailbox: mine.id });
      const ev = (await events(P.id, "operator_handed_over")).at(-1);
      check("the pool is handed to nora with nothing to remove, and the journal says the account at our old address is not ours", p1.impersonationEmail === nora && p1.operatorRemovalPending === false && /is not ours \(another Google id\)/.test(ev?.detail ?? ""), { imp: p1.impersonationEmail, pending: p1.operatorRemovalPending, detail: ev?.detail });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-1b. P1 (inline cancel): same state, staff cancel the client's last domain: the mailbox is only removed after our admin is back (I3)");
    {
      const { P, O, nora, t, op } = await partial("r2-replace2");
      check("setup: our operator runs the pool beside nora", t.task.status === "succeeded" && op.endsWith(`@${P.sub}`) && P.w.users.get(nora)?.isAdmin === true);
      P.w.users.delete(op);
      const mine = addUser(P.w, op, { isAdmin: false, password: "client-mailbox" });
      const m = mark();
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((e: any) => ({ threw: e?.message }));
      const c = gWrites(since(m));
      info("R2-1b cancel", { r, writes: c });
      check("EXPECTED (P1): the cancel's hand-over touches nothing at our old address; the cancel becomes a hand-back", !!r?.migrationTaskId && P.w.users.get(op)?.id === mine.id && !c.some((x) => x.includes(` ${op} by `)), { r, c });
      const m2 = mark();
      const done = await runTaskUntilDone(r.migrationTaskId, 8);
      const c2 = since(m2);
      const p = await pool(P.id);
      const back = c2.findIndex((x) => x.startsWith(`users.update ${p.impersonationEmail} by `));
      const del = c2.findIndex((x) => x.startsWith(`users.delete ${op} by `));
      check("the hand-back brings our admin back at another address, then (the pool empty) removes the mailbox acting as our admin, never before", done.task.status === "succeeded" && p.impersonationEmail !== op && p.impersonationEmail.endsWith(`@${P.sub}`) && back >= 0 && del > back && c2[del] === `users.delete ${op} by ${p.impersonationEmail}`, { st: done.task.status, err: done.task.errorMessage, imp: p.impersonationEmail, c: c2.filter((x) => /s-patel/.test(x)) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-1c. P1 (I2): the client deletes our operator and keeps its address as an alias of nora (liam is a super admin too): nora is never demoted");
    {
      const { P, nora, domA, t, op } = await partial("r2-alias");
      check("setup: our operator runs the pool beside nora", t.task.status === "succeeded" && op.endsWith(`@${P.sub}`));
      P.w.users.get(`liam@${domA}`)!.isAdmin = true;
      P.w.users.delete(op);
      P.w.users.get(nora)!.aliases.push(op);
      const m = mark();
      await sweepPendingVerifications();
      const c = gWrites(since(m));
      const p1 = await pool(P.id);
      const probe = await probeAdminAccess(p1.impersonationEmail, p1.customerId);
      info("R2-1c sweep", { writes: c, imp: p1.impersonationEmail, gid: p1.operatorGoogleId, pending: p1.operatorRemovalPending });
      check("EXPECTED (P1, I2): the account the pool runs through (nora) is never demoted or deleted; the system can still act through it", p1.impersonationEmail === nora && P.w.users.get(nora)?.isAdmin === true && !c.some((x) => /^users\.(makeAdmin\(false\)|delete) /.test(x)) && probe.ok, { writes: c, imp: p1.impersonationEmail, probe });
      check("EXPECTED (P1): nora's id is never recorded as our operator's, and no removal is pending", p1.operatorGoogleId !== P.w.users.get(nora)?.id && p1.operatorRemovalPending === false, { gid: p1.operatorGoogleId, nora: P.w.users.get(nora)?.id });
      const ev = (await events(P.id, "operator_handed_over")).at(-1);
      check("the journal says our old address is now an alias of the client's account", new RegExp(`${rx(op)} is now an alias of ${rx(nora)}`).test(ev?.detail ?? ""), ev?.detail);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-1d. P1: a hand-over deletes our operator by its Google id (never by its address), acting as the client's admin");
    {
      const P = await mkR("r2-byid", 3);
      const O = await mkO(P, [{ domain: "r2-byid-client.test", users: ["nora", "liam"] }]);
      const k = idCalls.length;
      await executeOrderProvisioning(O.order.id);
      const byId = idCalls.slice(k);
      check("EXPECTED (P1): demoted and deleted by its Google id, acting as nora; our operator is gone", byId.includes(`users.makeAdmin(false) ${P.op} by nora@r2-byid-client.test`) && byId.includes(`users.delete ${P.op} by nora@r2-byid-client.test`) && !P.w.users.has(P.op) && (await pool(P.id)).impersonationEmail === "nora@r2-byid-client.test", byId);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-1e. P1: Google misses our operator when looked up by its id, but has it at its address with that id: it is ours, and is deleted");
    {
      const P = await mkR("r2-idmiss", 3);
      const nora = "nora@r2-idmiss-client.test";
      const O = await mkO(P, [{ domain: "r2-idmiss-client.test", users: ["nora", "liam"] }]);
      const orig = google.admin;
      let missed = 0;
      google.admin = (opts: any) => {
        const a = orig(opts);
        const get = a.users.get;
        a.users.get = async (p: any) => {
          // the hand-over's first lookup of our operator (by its id) finds nothing
          if (missed === 0 && lc(opts?.auth?.subject) === nora && lc(p?.userKey) === P.op) {
            missed++;
            throw apiErr(404, "Resource Not Found: userKey", "notFound");
          }
          return get(p);
        };
        return a;
      };
      try {
        await executeOrderProvisioning(O.order.id);
      } finally {
        google.admin = orig;
      }
      const p = await pool(P.id);
      check("handed to nora; our operator, found at its address with its recorded id, is deleted; nothing left pending", missed === 1 && p.impersonationEmail === nora && !P.w.users.has(P.op) && p.operatorRemovalPending === false, { missed, imp: p.impersonationEmail, g: gUsers(P.w), pending: p.operatorRemovalPending });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-2. P2: an import (Save live data) on a recycled pool a client of this build had: nothing hands it over on its own; Retry on the order does");
    {
      const Q = await mkR("r2-import", 4);
      const O1 = await mkO(Q, [{ domain: "r2-import-old.test", users: ["old"] }]);
      await executeOrderProvisioning(O1.order.id);
      const r1: any = await cancelOrderDomain(O1.ods[0]!.od.id, actor);
      if (r1?.migrationTaskId) await runTaskUntilDone(r1.migrationTaskId, 8);
      await retire(O1);
      const q0 = await pool(Q.id);
      check("setup: idle again, our operator in charge, its Google id recorded", q0.isPlaceholder === true && !!q0.idleSince && q0.impersonationEmail.endsWith(`@${Q.sub}`) && !!q0.operatorGoogleId, { imp: q0.impersonationEmail, gid: q0.operatorGoogleId });
      const ourOp = q0.impersonationEmail;
      // a client set up in Google outside the system, then imported with Save live data
      Q.w.domains.set("r2-import-client.test", { domainName: "r2-import-client.test", isPrimary: false, verified: true });
      addUser(Q.w, "ida@r2-import-client.test", { isAdmin: true });
      addUser(Q.w, "ike@r2-import-client.test");
      await syncAdminLicense(Q.id);
      await auditPool(Q.id);
      const imp: any = await saveLiveToRecords(Q.id, { dryRun: false, refresh: false, actor });
      const q1 = await pool(Q.id);
      check("setup: imported (records only), idle markers cleared, our operator still in charge", imp.mode === "import" && q1.isPlaceholder === false && q1.idleSince === null && q1.impersonationEmail === ourOp, { mode: imp.mode, msg: imp.message });
      check("the import's message says our admin still runs the pool and Retry on the order hands it over", /still runs this pool/.test(imp.message) && /press Retry on the imported order/.test(imp.message), imp.message);
      const m = mark();
      await sweepPendingVerifications();
      await sweepPendingVerifications();
      const c = gWrites(since(m));
      check("EXPECTED (P2): two sweeps after the import write nothing in Google; our operator is kept", c.length === 0 && (await pool(Q.id)).impersonationEmail === ourOp && Q.w.users.has(ourOp), c);
      const ord = await prisma.order.findFirstOrThrow({ where: { domains: { some: { adminAccountId: Q.id, domain: "r2-import-client.test" } } } });
      const g: any = await getOrder(ord.id);
      check("the imported order offers Retry to hand the pool over (handOverWaiting)", g.handOverWaiting === true, { status: g.status, handOverWaiting: g.handOverWaiting });
      await executeOrderProvisioning(ord.id); // staff press Retry
      const q2 = await pool(Q.id);
      check("Retry hands the pool to the imported client's admin and removes our operator", q2.impersonationEmail === "ida@r2-import-client.test" && !Q.w.users.has(ourOp) && q2.operatorRemovalPending === false, { imp: q2.impersonationEmail, g: gUsers(Q.w) });
      check("then the order no longer offers it", ((await getOrder(ord.id)) as any).handOverWaiting === false);
      await prisma.orderDomain.updateMany({ where: { orderId: ord.id }, data: { createdAt: new Date(Date.now() - 10 * 86400_000) } });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-3a. P3: a provisioning job that read the order before a cancel finished never adds the cancelled domain back");
    {
      const P = await mkR("r2-readd", 6, { newTokenWait: 5 });
      const d1 = "r2-readd-a.test";
      const d2 = "r2-readd-b.test";
      const O = await mkO(P, [{ domain: d1, users: ["nora", "liam"] }, { domain: d2, users: ["bob"] }]);
      const origSV = google.siteVerification;
      let fired = false;
      let cancelRes: any;
      google.siteVerification = (opts: any) => {
        const sv = origSV(opts);
        const get = sv.webResource.getToken;
        sv.webResource.getToken = async (p: any) => {
          const r = await get(p);
          if (!fired && lc(p?.requestBody?.site?.identifier) === d1) {
            fired = true;
            // staff cancel domain B while the job is still adding domain A (the job read both before)
            cancelRes = await cancelOrderDomain(O.ods[1]!.od.id, actor).catch((e: any) => ({ threw: e?.message }));
          }
          return r;
        };
        return sv;
      };
      const m = mark();
      try {
        await executeOrderProvisioning(O.order.id);
      } finally {
        google.siteVerification = origSV;
      }
      const row = await domRow(O.ods[1]!.od.id);
      const c = since(m).filter((x) => x.includes(d2) && /^(domains\.(insert|delete)|users\.delete)/.test(x));
      check("setup: B's cancel finished (removed from Google) while the job was adding A", fired && cancelRes?.ok === true && row.removedAt !== null && c.includes(`domains.delete ${d2} by ${P.op}`), { cancelRes, c });
      check("EXPECTED (P3): B is not added to Google again, and its record stays cancelled", !P.w.domains.has(d2) && row.status === "cancelled" && !c.some((x) => x.startsWith("domains.insert")), { inGoogle: P.w.domains.has(d2), status: row.status, c });
      check("A was set up as usual", (await domRow(O.ods[0]!.od.id)).status !== "cancelled" && P.w.users.has(`nora@${d1}`), { a: (await domRow(O.ods[0]!.od.id)).status, g: gUsers(P.w) });
      const ra: any = await cancelOrderDomain(O.ods[0]!.od.id, actor).catch((e: any) => ({ threw: e?.message }));
      if (ra?.migrationTaskId) await runTaskUntilDone(ra.migrationTaskId, 8);
      const pz = await pool(P.id);
      check("the client's last domain cancelled: the pool is available with only its sub-domain in Google", pz.isPlaceholder === true && !!pz.idleSince && [...P.w.domains.keys()].join() === P.sub, { ra, domains: [...P.w.domains.keys()], ph: pz.isPlaceholder });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-3b. P3: a cancelled domain an older build's job added back (removed, then touched again): cancelling it again removes it from Google");
    {
      const P = await mkR("r2-readd2", 6);
      const O = await mkO(P, [{ domain: "r2-readd2-a.test", users: ["nora"] }, { domain: "r2-readd2-b.test", users: ["bob"] }]);
      // what that job left: B removed once (removedAt), back in Google, its record pending_provision
      await prisma.orderDomain.update({ where: { id: O.ods[1]!.od.id }, data: { status: "pending_provision", removedAt: new Date(), verificationStatus: "pending_dns" } });
      await prisma.orderUser.updateMany({ where: { orderDomainId: O.ods[1]!.od.id }, data: { status: "deleted", deletedAt: new Date() } });
      const m = mark();
      const again: any = await cancelOrderDomain(O.ods[1]!.od.id, actor).catch((e: any) => ({ threw: e?.message }));
      const row = await domRow(O.ods[1]!.od.id);
      check("EXPECTED (P3): cancelling it again removes it from Google and records it cancelled", !P.w.domains.has("r2-readd2-b.test") && row.status === "cancelled" && !!row.removedAt && any(since(m), /^domains\.delete r2-readd2-b\.test by /), { again, row: [row.status, row.removedAt], domains: [...P.w.domains.keys()] });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-3c. P3: the domain-verify sweep's step never adds a domain cancelled after the sweep listed it");
    {
      const P = await mkR("r2-advance", 4);
      const O = await mkO(P, [{ domain: "r2-advance-a.test", users: ["amy"], addToGoogle: false }]);
      const od = O.ods[0]!.od.id;
      await prisma.orderDomain.update({ where: { id: od }, data: { status: "cancelled", removedAt: new Date(), verificationStatus: "pending_dns" } });
      const m = mark();
      const r = await advanceDomainVerification(od);
      check("EXPECTED (P3): nothing is added (closed)", r === "closed" && !any(since(m), /^domains\.insert /) && !P.w.domains.has("r2-advance-a.test"), { r, c: since(m) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-4. P4: billing Delete now on a legacy order whose domain Google keeps: the answer says so (notCancelled), as Cancel order does");
    {
      const L = await mkL("r2-b2", 8);
      const O = await mkO(L, [{ domain: "r2-b2ok.test", users: ["amy"] }, { domain: "r2-b2stuck.test", users: ["bob"] }]);
      await executeOrderProvisioning(O.order.id);
      addUser(L.w, "held@r2-b2stuck.test");
      L.w.failNext.set("users.delete:held@r2-b2stuck.test", 50);
      await prisma.order.update({ where: { id: O.order.id }, data: { status: "suspended", paymentMethod: "stripe" } });
      const res: any = await billingLc.lifecycleDeleteOrder(O.order.id, { actorEmail: "staff@local" }).catch((e: any) => ({ threw: e?.message }));
      check("EXPECTED (P4): the answer names the domain Google did not remove, with why and what to do", res?.notCancelled?.length === 1 && res.notCancelled[0].domain === "r2-b2stuck.test" && /cancel the domain again/.test(res.notCancelled[0].error), res);
      check("I5: the legacy order is deleted as before", (await orderRow(O.order.id)).status === "deleted");
      L.w.failNext.delete("users.delete:held@r2-b2stuck.test");
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-5a. P5: Google's list does not show the client's admin created a moment ago; the next run holds the waiting user instead of failing it");
    {
      const P = await mkR("r2-g1lag", 3, { newAdminWait: 1 });
      const dom = "r2-g1lag-client.test";
      const O = await mkO(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
      const od = O.ods[0]!.od.id;
      await prisma.orderDomain.update({ where: { id: od }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
      await provisionUsersForDomain(od);
      const u1 = await showUsers(od);
      check("setup: run 1 created nora and ava; liam waits for nora", u1.find((u) => u[0] === `liam@${dom}`)?.[1] === "pending" && P.w.users.has(`nora@${dom}`), u1);
      P.w.listHide = new Set([`nora@${dom}`]); // Google's list has not caught up with nora yet
      await provisionUsersForDomain(od);
      const u2 = await showUsers(od);
      info("R2-5a run 2 (the list lags nora)", u2);
      check("EXPECTED (P5): liam is not failed with 'not in Google' (nora is confirmed with users.get)", u2.every((u) => u[1] !== "failed"), u2);
      P.w.listHide = undefined;
      await sweepPendingVerifications();
      check("every user is created, the pool handed to nora, with no staff Retry", (await showUsers(od)).every((u) => u[1] === "active") && (await pool(P.id)).impersonationEmail === `nora@${dom}`, { u: await showUsers(od), imp: (await pool(P.id)).impersonationEmail });
      await retire(O);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-5b. P5: one domain-verify sweep verifies a domain and places its users once (the pool sweep skips it); Google's list shows a new account only from its 2nd call");
    {
      await prisma.setting.upsert({ where: { key: "cloudflare_api_email" }, create: { key: "cloudflare_api_email", value: "cf@local" }, update: { value: "cf@local" } });
      await prisma.setting.upsert({ where: { key: "cloudflare_api_key" }, create: { key: "cloudflare_api_key", value: "k" }, update: { value: "k" } });
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (u.hostname === "api.cloudflare.com") {
          const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
          if (u.pathname.endsWith("/zones")) return json({ success: true, result: [{ id: "z1", name: u.searchParams.get("name"), status: "active" }] });
          if (u.pathname.endsWith("/dns_records") && (init?.method ?? "GET") === "GET") return json({ success: true, result: [] });
          return json({ success: true, result: { id: "r1" } });
        }
        return realFetch(input, init);
      }) as typeof fetch;
      try {
        const P = await mkR("r2-g4sweep", 3, { newAdminWait: 1, newListLag: 1 });
        const dom = "r2-g4sweep-client.test";
        const O = await mkO(P, [{ domain: dom, users: ["nora", "liam", "ava"] }]);
        const od = O.ods[0]!.od.id;
        await prisma.orderDomain.update({ where: { id: od }, data: { verificationStatus: "verifying", verificationToken: "google-site-verification=fake-token", status: "pending_provision" } });
        const m = mark();
        const s = await sweepPendingVerifications();
        const lists = since(m).filter((x) => x === `users.list by ${P.op}`).length;
        const liam = (await usersOf(od)).find((u: any) => u.email === `liam@${dom}`)!;
        info("R2-5b sweep", { s, operatorLists: lists, users: await showUsers(od) });
        check("EXPECTED (P5): the newly verified domain is placed once in the sweep (our operator lists the workspace once)", s.provisioned === 1 && lists === 1 && !s.resumed, { s, lists });
        check("EXPECTED (P5): the user waiting for the hand-over is still pending (not failed)", liam.status === "pending", [liam.status, liam.errorMessage]);
        await sweepPendingVerifications();
        check("the next sweep hands the pool over and creates liam", (await showUsers(od)).every((u) => u[1] === "active") && (await pool(P.id)).impersonationEmail === `nora@${dom}`, await showUsers(od));
        await retire(O);
      } finally {
        globalThis.fetch = realFetch;
        await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-8. P8 (I5): Cancel domain on a legacy order's last domain keeps the previous build's order status; on a recycled pool the order is closed, audited with who cancelled");
    {
      const L = await mkL("r2-b1", 5);
      const O = await mkO(L, [{ domain: "r2-b1client.test", users: ["amy", "ben"] }]);
      await executeOrderProvisioning(O.order.id);
      const before = (await orderRow(O.order.id)).status;
      await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const after = (await orderRow(O.order.id)).status;
      const audits = await prisma.auditLog.count({ where: { targetId: O.order.id, eventType: "order.cancelled" } });
      check("EXPECTED (P8, I5): the legacy order is partially_active, as the previous build left it (not cancelled), and no order.cancelled is written", before === "active" && after === "partially_active" && audits === 0, { before, after, audits });
      const P = await mkR("r2-b1r", 4);
      const OP = await mkO(P, [{ domain: "r2-b1r-client.test", users: ["amy", "ben"] }]);
      await executeOrderProvisioning(OP.order.id);
      const r: any = await cancelOrderDomain(OP.ods[0]!.od.id, actor);
      await runTaskUntilDone(r.migrationTaskId, 8);
      const st = (await orderRow(OP.order.id)).status;
      const au = await prisma.auditLog.findFirst({ where: { targetId: OP.order.id, eventType: "order.cancelled" } });
      check("on a recycled pool, its last domain's hand-back closes the order, with an order.cancelled entry naming the staff member", st === "cancelled" && au?.actorEmail === actor.actorEmail && /every domain/.test(JSON.stringify(au?.payload ?? "")), { st, au });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-9. P9: nginx in front of the backend waits longer than the console for /api/; the console waits 95 s");
    {
      const nginx = fs.readFileSync(path.resolve(BACKEND, "../frontend/nginx.conf"), "utf8");
      const api = /location \/api\/ \{([\s\S]*?)\}/.exec(nginx)?.[1] ?? "";
      const rt = Number(/proxy_read_timeout\s+(\d+)s;/.exec(api)?.[1] ?? 0);
      const st = Number(/proxy_send_timeout\s+(\d+)s;/.exec(api)?.[1] ?? 0);
      check("EXPECTED (P9): frontend/nginx.conf's /api/ waits at least 100 s (nginx's 60 s default no more)", rt >= 100 && st >= 100, api.trim());
      const ep = fs.readFileSync(path.resolve(BACKEND, "../frontend/src/api/endpoints.ts"), "utf8");
      const cancelMs = Number((/const CANCEL_TIMEOUT_MS = ([\d_]+);/.exec(ep)?.[1] ?? "0").replace(/_/g, ""));
      const verifyMs = Number((/const VERIFY_TIMEOUT_MS = ([\d_]+);/.exec(ep)?.[1] ?? "0").replace(/_/g, ""));
      check("EXPECTED (P9): the console gives up before Cloudflare's 100 s edge limit and nginx (cancel, Verify now)", cancelMs >= 90_000 && cancelMs < 100_000 && verifyMs >= 90_000 && verifyMs < 100_000 && cancelMs < rt * 1000, { cancelMs, verifyMs, rt });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-10. P10: an automatic deletion that meets a busy pool is tried once more; the second time it stops, and the Suspended list says why");
    {
      const P = await mkR("r2-busydel", 4, { newTokenWait: 100000 });
      const O = await mkO(P, [{ domain: "r2-busydel-client.test", users: ["amy", "ben"] }]);
      await executeOrderProvisioning(O.order.id);
      await prisma.order.update({ where: { id: O.order.id }, data: { status: "suspended", paymentMethod: "stripe", suspendedAt: new Date(), scheduledDeleteAt: new Date(Date.now() - 60_000) } });
      const lockKey = `pool-lock:${P.id}`;
      await redis.set(lockKey, "r2-test-holder", "PX", 120_000); // another job holds the pool
      try {
        const e1: any = await billingLc.lifecycleDeleteOrder(O.order.id).then(() => null, (e: any) => e);
        const o1 = await orderRow(O.order.id);
        const deferred = await prisma.auditLog.count({ where: { targetId: O.order.id, eventType: "order.lifecycle_delete_deferred" } });
        check("EXPECTED (P10): the first busy refusal keeps the order and its deletion, a few minutes on", !!e1 && o1.status === "suspended" && !!o1.scheduledDeleteAt && o1.scheduledDeleteAt.getTime() > Date.now() && deferred === 1, { err: e1?.message, st: o1.status, at: o1.scheduledDeleteAt, deferred });
        await prisma.order.update({ where: { id: O.order.id }, data: { scheduledDeleteAt: new Date(Date.now() - 1000) } });
        const e2: any = await billingLc.lifecycleDeleteOrder(O.order.id).then(() => null, (e: any) => e);
        const o2 = await orderRow(O.order.id);
        check("a second busy refusal stops it: pending_delete, no deletion scheduled", !!e2 && o2.status === "pending_delete" && o2.scheduledDeleteAt === null, { st: o2.status, at: o2.scheduledDeleteAt });
        let body: any = null;
        await listSuspendedAccountsController({} as any, { json: (b: any) => (body = b) } as any);
        const row = body?.items?.find((x: any) => x.id === O.order.id);
        check("EXPECTED (P10): its row in Suspended accounts says the deletion stopped, and why", !!row?.deleteStopped && /Another job is working on this pool/.test(row.deleteStopped.reason), row?.deleteStopped);
      } finally {
        await redis.del(lockKey);
      }
      const done: any = await billingLc.lifecycleDeleteOrder(O.order.id, { actorEmail: "staff@local" }).catch((e: any) => ({ threw: e?.message }));
      check("staff press Delete now once the pool is free: deleted", !done?.threw && (await orderRow(O.order.id)).status === "deleted", done);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-11. P11: 'Empty, ready for a new client' (pools list, filter, summary) agrees with the pool picker");
    {
      const emptyIds = async () => new Set((await listAdmins({ access: "empty", limit: 2000 })).items.map((a: any) => a.id));
      const candidate = async (id: string) => (await listPoolCandidates({ clientId: null, poolId: id }))[0];
      // a legacy pool whose only order domain still waits for DNS
      const L = await mkL("r2-b3", 5);
      const O = await mkO(L, [{ domain: "r2-b3client.test", users: ["amy"] }]);
      await prisma.orderDomain.update({ where: { id: O.ods[0]!.od.id }, data: { verificationStatus: "pending_dns", status: "pending_provision" } });
      // an idle recycled pool with a recycle (migration task) open on it
      const T = await mkR("r2-b3task", 3);
      await enqueueSoloMigration({ adminAccountId: T.id, clientDomain: "r2-b3task-x.test" });
      // a legacy pool whose audit found a domain a previous client left in Google
      const D = await mkL("r2-b3dom", 5);
      await prisma.adminAccount.update({ where: { id: D.id }, data: { workspaceDomains: [{ domain: "r2-b3dom.test", isPrimary: true, verified: true }, { domain: "left-behind.test", isPrimary: false, verified: true }] } });
      // control: an idle 2-seat recycled pool
      const E = await mkR("r2-b3ok", 2);
      const empty = await emptyIds();
      const verdicts: Record<string, unknown> = {};
      let agree = true;
      for (const [label, id] of [["pending DNS", L.id], ["recycle running", T.id], ["leftover domain", D.id], ["control", E.id]] as const) {
        const c = await candidate(id);
        verdicts[label] = { eligible: c?.eligible, reason: c?.reason, empty: empty.has(id) };
        if (!!c?.eligible !== empty.has(id)) agree = false;
      }
      check("EXPECTED (P11): the pools list's 'empty' and the picker agree on each pool", agree && !empty.has(L.id) && !empty.has(T.id) && !empty.has(D.id) && empty.has(E.id), verdicts);
      const sum = await getAuditSummary();
      check("the audit summary counts the same empty pools as the filter", sum.emptyPools === (await listAdmins({ access: "empty", limit: 1 })).total, sum.emptyPools);
      await prisma.migrationTask.updateMany({ where: { adminAccountId: T.id }, data: { status: "failed" } });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-12. P12: on a pool the client holds, a client account at our deleted operator's address is the client's");
    {
      const P = await mkR("r2-b5", 5);
      const O = await mkO(P, [{ domain: "r2-b5client.test", users: ["amy", "ben"] }]);
      await executeOrderProvisioning(O.order.id);
      const p0 = await pool(P.id);
      check("setup: handed to amy, our operator deleted, nothing pending", p0.impersonationEmail === "amy@r2-b5client.test" && !P.w.users.has(P.op) && p0.operatorRemovalPending === false);
      addUser(P.w, P.op, { isAdmin: false, password: "client-knows-this" });
      await syncAdminLicense(P.id);
      const [usage] = await getAdminUsage([P.id]);
      const live = await listWorkspaceUsers(P.id);
      const audit = await auditPool(P.id);
      check("EXPECTED (P12): 3 client users, our admin's seat 0 (usage, sync)", usage.google.clientUsers === 3 && usage.google.ourAdminSeat === 0 && usage.google.usedLicenses === 3, usage.google);
      check("EXPECTED (P12): the live tab marks nobody as our admin; the audit counts it as a client user", live.users.every((u: any) => !u.isOurAdmin) && live.used === 3 && audit.userCount === 3, { ours: live.users.filter((u: any) => u.isOurAdmin).map((u: any) => u.primaryEmail), used: live.used, auditUsers: audit.userCount });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-13. P13: a run's tasks say what they are: a cancel on a client-held pool (client_handback) or a primary-domain recycle");
    {
      const P = await mkR("r2-kind", 4);
      const O = await mkO(P, [{ domain: "r2-kind-client.test", users: ["kim", "kai"] }]);
      await executeOrderProvisioning(O.order.id);
      const r: any = await cancelOrderDomain(O.ods[0]!.od.id, actor);
      const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      const run: any = await getMigrationRun(t.migrationRunId);
      const L = await mkL("r2-kind-swap", 3);
      const sw = await enqueueSoloMigration({ adminAccountId: L.id, clientDomain: "r2-kind-swap-x.test" });
      const run2: any = await getMigrationRun(sw.migrationRunId);
      check("EXPECTED (P13): the hand-back task is client_handback, the primary swap primary_swap", run?.tasks?.[0]?.kind === "client_handback" && run2?.tasks?.[0]?.kind === "primary_swap", { a: run?.tasks?.[0]?.kind, b: run2?.tasks?.[0]?.kind });
      await prisma.migrationTask.updateMany({ where: { id: sw.id }, data: { status: "failed" } });
      await runTaskUntilDone(r.migrationTaskId, 8);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-14. P14: Google's list still shows the previous client's deleted users when the next client is placed right after the cancel");
    {
      const P = await mkR("r2-g2ghost", 3);
      const domA = "r2-g2ghost-a.test";
      const OA = await mkO(P, [{ domain: domA, users: ["amy", "abe"] }]);
      await prisma.orderDomain.update({ where: { id: OA.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
      await provisionUsersForDomain(OA.ods[0]!.od.id);
      P.w.listLag = 40;
      const r: any = await cancelOrderDomain(OA.ods[0]!.od.id, actor);
      const res = await runTaskUntilDone(r.migrationTaskId, 10);
      check("setup: client A cancelled, the pool idle; Google's list still shows A's users", res.task.status === "succeeded" && (await pool(P.id)).isPlaceholder === true && (P.w.ghosts?.size ?? 0) >= 2, { st: res.task.status, ghosts: [...(P.w.ghosts ?? new Map()).keys()] });
      const domB = "r2-g2ghost-b.test";
      const OB = await mkO(P, [{ domain: domB, users: ["bob", "bea"] }]);
      await prisma.orderDomain.update({ where: { id: OB.ods[0]!.od.id }, data: { verificationStatus: "verified", verifiedAt: new Date(), status: "provisioning" } });
      await provisionUsersForDomain(OB.ods[0]!.od.id);
      const ub = await showUsers(OB.ods[0]!.od.id);
      check("EXPECTED (P14): client B's users are not failed 'No free seat' from Google's stale list", ub.every((u) => u[1] !== "failed") && P.w.users.has(`bob@${domB}`), ub);
      P.w.listLag = 0;
      P.w.ghosts?.clear();
      await retire(OA);
      await retire(OB);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("R2-15. P15: a license sync right after a hand-over, while Google's list still shows our deleted operator");
    {
      const P = await mkR("r2-synclag", 4, { listLag: 2 });
      const O = await mkO(P, [{ domain: "r2-synclag-client.test", users: ["nora", "liam", "ava"] }]);
      await executeOrderProvisioning(O.order.id);
      check("setup: handed to nora, our operator deleted", (await pool(P.id)).impersonationEmail === "nora@r2-synclag-client.test" && !P.w.users.has(P.op));
      const m = mark();
      const s = await syncAdminLicense(P.id);
      const ghostSeen = any(since(m), new RegExp(`^\\(ghost listed ${rx(P.op)}\\)$`));
      const [usage] = await getAdminUsage([P.id]);
      check("EXPECTED (P15): the sync counts the client's 3 users only (our deleted operator is not 'our admin's seat')", ghostSeen && s.used === 3 && usage.google.clientUsers === 3 && usage.google.ourAdminSeat === 0, { ghostSeen, s, google: usage.google });
      P.w.ghosts?.clear();
    }
  } catch (e) {
    check("R2 the re-check round 2 sections ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    if (r2Pools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: r2Pools } }, data: { status: "decommissioned" } });
    for (const m of r2Orders) await retire(m);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Pool recycle (2026-12-03): the cancel of a client's own workspace ("Client A": the
// client's domain is the workspace primary, the stored admin is the client's). Shared
// fixtures for recycleSections() (default run, QA_ONLY=recycle) and the pool_recycle
// rollback sections (QA_ONLY=rollback):
//   - a fake Cloudflare (api.cloudflare.com) with the zones given, and its settings
//   - the fake browser (fake-primary-automation.mts calls globalThis.__qaPrimarySwap):
//     signs in with the pool's stored console credentials, flips the primary domain
//   - a System Domain dukori.test (active), the recycle's sub-domains are made from it
//   - mkClientPool: a client's workspace added as a client pool (createAdmin detects
//     "client"), then what the import after add does (audit + import)
// ═════════════════════════════════════════════════════════════════════════════
interface ClientPool extends Pool {
  admin: string;
  domain: string;
}
/** State the recycle fixtures share (a function, so the early QA_ONLY branches can use it). */
function recycleState(): { pools: string[]; orders: Made[]; swapMode: "ok" | "blocked"; swapLog: string[] } {
  return ((globalThis as any).__qaRecycleState ??= { pools: [], orders: [], swapMode: "ok", swapLog: [] });
}

async function recycleFixtures(): Promise<{ off: () => Promise<void> }> {
  await prisma.setting.upsert({ where: { key: "cloudflare_api_email" }, create: { key: "cloudflare_api_email", value: "cf@local" }, update: { value: "cf@local" } });
  await prisma.setting.upsert({ where: { key: "cloudflare_api_key" }, create: { key: "cloudflare_api_key", value: "k" }, update: { value: "k" } });
  await prisma.systemDomain.upsert({ where: { domain: "dukori.test" }, create: { domain: "dukori.test", active: true }, update: { active: true } });
  const zones = new Set(["dukori.test"]);
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (u.hostname === "api.cloudflare.com") {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (u.pathname.endsWith("/zones")) {
        const name = u.searchParams.get("name") ?? "";
        return json({ success: true, result: zones.has(name) ? [{ id: `z-${name}`, name, status: "active" }] : [] });
      }
      if (u.pathname.endsWith("/dns_records") && (init?.method ?? "GET") === "GET") return json({ success: true, result: [] });
      if (u.pathname.endsWith("/dns_records")) calls.push(`cloudflare.txt ${JSON.parse(init?.body ?? "{}").name}`);
      return json({ success: true, result: { id: "r1" } });
    }
    return before(input, init);
  }) as typeof fetch;
  (globalThis as any).__qaPrimarySwap = async (adminAccountId: string, subdomain: string) => {
    const p = await prisma.adminAccount.findUnique({ where: { id: adminAccountId } });
    const login = lc(p?.consoleEmail || p?.impersonationEmail);
    const password = p?.consolePassword || p?.password;
    recycleState().swapLog.push(`${lc(subdomain)} as ${login}`);
    const w = wsOf(login);
    const u = w?.users.get(login);
    if (recycleState().swapMode === "blocked" || !w || !u || !password || u.password !== password) {
      return { status: "blocked", message: `Sign-in blocked (TEST: ${login})`, shots: [] };
    }
    const d = w.domains.get(lc(subdomain));
    if (!u.isAdmin) return { status: "error", message: `TEST: ${login} is not a super admin`, shots: [] };
    if (!d || !d.verified) return { status: "waiting_verification", message: "Sub-domain not yet verified/selectable in the console", shots: [] };
    for (const x of w.domains.values()) x.isPrimary = false;
    d.isPrimary = true;
    calls.push(`browser.makePrimary ${lc(subdomain)} as ${login}`);
    return { status: "swapped", message: `Primary changed to ${subdomain}`, shots: [] };
  };
  return {
    off: async () => {
      globalThis.fetch = before;
      delete (globalThis as any).__qaPrimarySwap;
      recycleState().swapMode = "ok";
      await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
      await prisma.systemDomain.deleteMany({ where: { domain: "dukori.test" } });
      if (recycleState().pools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: recycleState().pools } }, data: { status: "decommissioned" } });
      for (const m of recycleState().orders) await retire(m);
    },
  };
}

/**
 * A client's own workspace on `name`.test (the primary), added through createAdmin (its
 * type detected: client), then imported as the import after add does it (audit, import).
 * users[0] is the client's admin (super admin, the stored admin, password known to us);
 * `more` puts users on other domains of the client.
 */
async function mkClientPool(
  name: string,
  opts: { users: string[]; seats: number; more?: Array<{ domain: string; users: string[] }>; o?: Partial<FWs>; project?: string },
): Promise<ClientPool & { order: any; ods: Map<string, any> }> {
  const { createAdmin } = await import(`${SRC}/modules/admins/admin.service.ts`);
  const { adoptPools } = await import(`${SRC}/modules/poolAudit/adopt.service.ts`);
  const domain = `${name}.test`;
  const admin = `${opts.users[0]}@${domain}`;
  const w = mkWorkspace(name, opts.seats, { verifyOnInsert: true, ...opts.o });
  w.domains.set(domain, { domainName: domain, isPrimary: true, verified: true });
  addUser(w, admin, { isAdmin: true, licensed: true, password: "client-admin-pass" });
  for (const u of opts.users.slice(1)) addUser(w, `${u}@${domain}`);
  for (const d of opts.more ?? []) {
    w.domains.set(d.domain, { domainName: d.domain, isPrimary: false, verified: true });
    for (const u of d.users) addUser(w, `${u}@${d.domain}`);
  }
  const created = await createAdmin({
    displayName: `Client A — ${domain}`,
    primaryEmail: admin,
    impersonationEmail: admin,
    password: "client-admin-pass",
    recoveryEmail: "rescue@elsewhere.test",
    totalLicenses: opts.seats,
    customerId: w.customerId,
    ...(opts.project ? { projectName: opts.project } : {}),
  });
  recycleState().pools.push(created.id);
  await prisma.adminAccount.update({ where: { id: created.id }, data: { accessStatus: "ok" } });
  await auditPool(created.id);
  await adoptPools({ adminIds: [created.id], dryRun: false, actor: { actorEmail: "system: import after add" } });
  const ods = await prisma.orderDomain.findMany({ where: { adminAccountId: created.id }, include: { users: true } });
  const order = ods[0] ? await prisma.order.findUniqueOrThrow({ where: { id: ods[0].orderId } }) : null;
  if (order) recycleState().orders.push({ order, ods: ods.map((od: any) => ({ od, users: od.users })) });
  return { id: created.id, w, op: admin, sub: "", admin, domain, order, ods: new Map(ods.map((od: any) => [od.domain, od])) };
}

/** `s` as a literal inside a RegExp. */
function rx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Google writes in a call log (what an older runner must never do: renames, deletes, demotions). */
function gWrites(c: string[]): string[] {
  return c.filter((x) => /^(users\.(insert|delete|update|makeAdmin|aliases)|domains\.(insert|delete)|siteVerification\.insert|browser\.)/.test(x));
}
function destructive(c: string[]): string[] {
  return c.filter((x) => /^(users\.(delete|update|makeAdmin\(false\)|aliases)|domains\.delete|browser\.)/.test(x));
}

async function recycleSections(): Promise<void> {
  const { createOrder } = await import(`${SRC}/modules/orders/order.service.ts`);
  const { listPoolCandidates } = await import(`${SRC}/modules/admins/poolEligibility.ts`);
  const { sweepMigrations, getMigrationRun } = await import(`${SRC}/modules/migrations/migration.service.ts`);
  const fx = await recycleFixtures();
  const recycled: Record<string, ClientPool> = {};
  try {
    // ═══════════════════════════════════════════════════════════════════════════
    section("PR1. order-based cancel of client A: sub-domain added and made primary (browser), our admin created, DWD delay waited out, then the client's users and domain removed");
    {
      const P = await mkClientPool("acme-pr1", { users: ["admin", "amy", "bob"], seats: 4, o: { newTokenWait: 2 } });
      const recs = await prisma.orderUser.findMany({ where: { adminAccountId: P.id }, orderBy: { email: "asc" } });
      check("setup: added as a client pool; the import recorded the client's 3 users, its admin too (rule 9)", (await pool(P.id)).addedAs === "client" && recs.map((u: any) => u.email).join() === `admin@${P.domain},amy@${P.domain},bob@${P.domain}` && recs.find((u: any) => u.email === P.admin)?.isWorkspaceAdmin === true, recs.map((u: any) => [u.email, u.isWorkspaceAdmin]));
      const od = P.ods.get(P.domain)!;
      const m0 = mark();
      const r: any = await cancelOrderDomain(od.id, actor);
      const t0 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      const sub = t0.targetSubdomain as string;
      const keys = (t0.steps as any[]).map((s) => `${s.key}${s.guard ? "*" : ""}`).join();
      check("the cancel queues a pool_recycle task (deferred), nothing changed in Google yet", r.deferred === true && taskKindOf(t0.steps) === "pool_recycle" && gWrites(since(m0)).length === 0 && (await domRow(od.id)).status === "cancelling", { r, writes: gWrites(since(m0)) });
      check("its steps: the 4 guard entries first, then prepare, make_primary, bring_operator, clear_client, remove_client_domains", keys === "prepare*,verify_swap*,migrate_admin*,remove_domain*,prepare,make_primary,bring_operator,clear_client,remove_client_domains", keys);
      check("its sub-domain is a new one of ours (avail-<pool>.dukori.test)", sub === `avail-${P.id.slice(0, 8)}.dukori.test`, sub);
      const run = await getMigrationRun(t0.migrationRunId);
      check("the Migrations page shows the 5 steps and the kind", run?.tasks[0]?.kind === "pool_recycle" && (run?.tasks[0]?.steps as any[]).length === 5, run?.tasks[0]);
      const m1 = mark();
      const res = await runTaskUntilDone(r.migrationTaskId, 10);
      const c = since(m1);
      const p = await pool(P.id);
      const fresh = `admin@${sub}`;
      info("PR1 run", { outcomes: res.outcomes, steps: stepsOf(res.task), err: res.task.errorMessage });
      check("the task succeeded; it waited (no attempt used) while Google did not let the system act through our new admin", res.task.status === "succeeded" && res.outcomes.filter((o) => o === "waiting").length >= 1 && res.task.attempts === 0, { outcomes: res.outcomes, attempts: res.task.attempts });
      check("our sub-domain was added and its TXT published, then verified", any(c, new RegExp(`^domains\\.insert ${rx(sub)} by ${rx(P.admin)}$`)) && any(c, new RegExp(`^cloudflare\\.txt ${rx(sub)}$`)) && any(c, new RegExp(`^siteVerification\\.insert ${rx(sub)}`)), c.filter((x) => /domains\.insert|cloudflare|siteVerification/.test(x)));
      check("the browser made it primary, signed in as the client's admin with its stored password", any(c, new RegExp(`^browser\\.makePrimary ${rx(sub)} as ${rx(P.admin)}$`)), recycleState().swapLog.slice(-3));
      check("our admin was created at <the client admin's name>@<sub> acting as the client's admin, and made super admin", any(c, new RegExp(`^users\\.insert ${rx(fresh)} by ${rx(P.admin)}$`)) && at(c, `users.makeAdmin(true) ${fresh} by ${P.admin}`) >= 0, c.filter((x) => /insert|makeAdmin\(true\)/.test(x)));
      const firstDelete = c.findIndex((x) => /^users\.delete /.test(x));
      const firstOursToken = at(c, `token ${fresh} ok`);
      check("nothing was deleted before the system could act through our admin, and every delete was made acting as our admin", firstDelete > firstOursToken && firstOursToken >= 0 && c.filter((x) => /^users\.delete /.test(x)).every((x) => x.endsWith(`by ${fresh}`)), c.filter((x) => /^users\.delete |token admin@avail/.test(x)));
      check("the client's admin was demoted, then deleted (by its Google id), and its users too", any(c, new RegExp(`^users\\.makeAdmin\\(false\\) ${rx(P.admin)} by ${rx(fresh)}$`)) && [P.admin, `amy@${P.domain}`, `bob@${P.domain}`].every((e) => any(c, new RegExp(`^users\\.delete ${rx(e)} by ${rx(fresh)}$`))) && idCalls.some((x) => x === `users.delete ${P.admin} by ${fresh}`), c.filter((x) => /makeAdmin\(false\)|users\.delete/.test(x)));
      check("Google: exactly one account (our admin, super admin), our sub-domain the only and primary domain", gUsers(P.w).join() === fresh && P.w.users.get(fresh)?.isAdmin === true && [...P.w.domains.values()].map((d) => `${d.domainName}:${d.isPrimary}`).join() === `${sub}:true`, { users: gUsers(P.w), domains: [...P.w.domains.values()] });
      check("the pool is ours now: runs as our admin on the sub-domain, Google id recorded, idle and available", p.impersonationEmail === fresh && p.placeholderDomain === sub && p.placeholderEmail === fresh && p.operatorGoogleId === P.w.users.get(fresh)?.id && p.isPlaceholder === true && !!p.idleSince && p.consoleEmail === fresh && p.recoveryEmail === null, { imp: p.impersonationEmail, sub: p.placeholderDomain, gid: p.operatorGoogleId, ph: p.isPlaceholder, idle: p.idleSince });
      check("review: the pool no longer carries the client's identity: its domain is our sub-domain, its primary email our admin", p.domain === sub && p.primaryEmail === fresh, { domain: p.domain, primaryEmail: p.primaryEmail });
      {
        const { createAdmin } = await import(`${SRC}/modules/admins/admin.service.ts`);
        const again: any = await createAdmin({ displayName: "Client A, new workspace", primaryEmail: P.admin, impersonationEmail: P.admin, totalLicenses: 2 }).catch((e: Error) => e);
        if (!(again instanceof Error)) {
          recycleState().pools.push(again.id);
          await prisma.adminAccount.update({ where: { id: again.id }, data: { status: "decommissioned" } });
        }
        check("  so the client's domain and admin can be added again as a new pool (a new workspace of the client)", !(again instanceof Error) && again.domain === P.domain && again.poolType === "client", again instanceof Error ? again.message : [again.domain, again.poolType]);
      }
      check("our admin's password is one only the system knows (secured), saved on the pool", !!p.password && p.password !== "client-admin-pass" && P.w.users.get(fresh)?.password === p.password, { stored: !!p.password });
      const us = await prisma.orderUser.findMany({ where: { adminAccountId: P.id } });
      const d1 = await domRow(od.id);
      check("records: every order user deleted, the client's admin's record too; the domain cancelled and removed; the order cancelled", us.length === 3 && us.every((u: any) => u.status === "deleted") && d1.status === "cancelled" && !!d1.removedAt && (await orderRow(P.order.id)).status === "cancelled", { users: us.map((u: any) => [u.email, u.status]), d: [d1.status, d1.removedAt], order: (await orderRow(P.order.id)).status });
      const ev = (await events(P.id)).map((e: any) => e.eventType);
      check("the journal: migration_enqueued, operator_created, client_users_deleted, domain_cancelled, operator_secured, pool_available", ["migration_enqueued", "operator_created", "client_users_deleted", "domain_cancelled", "operator_secured", "pool_available"].every((t) => ev.includes(t)), ev);
      const s = await syncAdminLicense(P.id);
      const [u] = (await getAdminUsage([P.id])) as any[];
      const cand = (await listPoolCandidates({ clientId: null, poolId: P.id }))[0];
      check("seat facts of the idle recycled pool: 0 used, 0 client users, every seat free for a new client, offered", s.used === 0 && s.free === 4 && u.google.clientUsers === 0 && u.google.ourAdminSeat === 0 && u.google.poolType === "ours" && cand?.eligible === true && cand?.freeLicenses === 4, { s, g: u.google, cand });
      recycled.pr1 = { ...P, sub, op: fresh };
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR2. the same with no free seat: ONE user of the client (not an admin) is deleted first to free a seat for our admin");
    {
      const P = await mkClientPool("acme-pr2", { users: ["boss", "amy", "bob"], seats: 3 });
      check("setup: every seat used (3 of 3)", licensedCount(P.w) === 3 && P.w.users.size === 3);
      const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor);
      const m = mark();
      const res = await runTaskUntilDone(r.migrationTaskId, 10);
      const c = since(m);
      const sub = res.task.targetSubdomain as string;
      const fresh = `boss@${sub}`;
      const insertRefused = c.findIndex((x) => x === `users.insert ${fresh} by ${P.admin}`);
      const deletes = c.filter((x) => /^users\.delete /.test(x));
      info("PR2 run", { outcomes: res.outcomes, deletes });
      check("the task succeeded", res.task.status === "succeeded", { outcomes: res.outcomes, err: res.task.errorMessage });
      check("before our admin existed, exactly one user was deleted: a regular user of the client, acting as the client's admin", deletes.length >= 1 && /^users\.delete (amy|bob)@acme-pr2\.test by boss@acme-pr2\.test$/.test(deletes[0]!) && deletes.filter((x) => x.endsWith(`by ${P.admin}`)).length === 1 && insertRefused >= 0, deletes);
      const freed = (await events(P.id, "seat_freed"))[0];
      check("seat_freed journaled; that user's order record marked deleted at once", !!freed && (await prisma.orderUser.findFirst({ where: { email: freed.adminEmail! } }))?.status === "deleted", freed);
      check("the client's admin was never deleted before the switch; everything else went acting as our admin", !deletes.some((x) => x === `users.delete ${P.admin} by ${P.admin}`) && deletes.slice(1).every((x) => x.endsWith(`by ${fresh}`)), deletes);
      const p = await pool(P.id);
      check("pool idle with only our admin, the sub-domain primary", gUsers(P.w).join() === fresh && p.impersonationEmail === fresh && p.isPlaceholder === true && !!p.idleSince && P.w.domains.get(sub)?.isPrimary === true && P.w.domains.size === 1, { g: gUsers(P.w), imp: p.impersonationEmail });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR3. a crash right after the switch (its result never saved): the task resumes and never deletes the account the pool runs through");
    {
      const P = await mkClientPool("acme-pr3", { users: ["admin", "amy"], seats: 4, o: { newTokenWait: 1 } });
      const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor);
      // the run right after the switch stops before anything is deleted: Google refuses once
      // to take the client's admin's rights (a 400; a 5xx would be retried at once)
      P.w.failNext.set(`users.makeAdmin(false):${P.admin}`, 1);
      const o1 = await executeTask(r.migrationTaskId);
      const o2 = await executeTask(r.migrationTaskId);
      const sub = (await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } })).targetSubdomain as string;
      const fresh = `admin@${sub}`;
      const switched = await pool(P.id);
      check("setup: the first run waits for our new admin (DWD); the second switches, then stops before any delete", o1 === "waiting" && o2 === "waiting" && switched.impersonationEmail === fresh && P.w.users.has(P.admin) && P.w.users.has(`amy@${P.domain}`), { o1, o2, imp: switched.impersonationEmail, g: gUsers(P.w) });
      // the crash: the switch's write was saved, the step's result was not; the run was left 'running'
      const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      const steps = (t1.steps as any[]).map((st) =>
        st.guard ? st : st.key === "bring_operator" ? { ...st, status: "running", message: undefined } : ["clear_client", "remove_client_domains"].includes(st.key) ? { key: st.key, label: st.label, status: "pending" } : st,
      );
      await prisma.migrationTask.update({ where: { id: r.migrationTaskId }, data: { steps, status: "running", startedAt: new Date(Date.now() - 16 * 60_000), nextAttemptAt: null } });
      // only this task is the sweep's to take (earlier sections may have left tasks waiting)
      await prisma.migrationTask.updateMany({ where: { id: { not: r.migrationTaskId }, status: { in: ["pending", "running", "waiting"] } }, data: { status: "failed", errorMessage: "isolated by the test" } });
      const m = mark();
      await sweepMigrations(); // the worker restarts: takes the stale task back and runs it
      for (let k = 0; k < 400 && (await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } })).status === "running"; k++) {
        await new Promise((x) => setTimeout(x, 25));
      }
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      const c = since(m);
      info("PR3 resumed", { outcomes: res.outcomes, steps: stepsOf(res.task) });
      const bring = (res.task.steps as any[]).find((st) => st.key === "bring_operator" && !st.guard);
      check("resumed: bring_operator finds our admin already in charge (no second admin created)", res.task.status === "succeeded" && /already in charge/.test(bring?.message ?? "") && !any(c, new RegExp(`^users\\.insert [^ ]+@${rx(sub)} `)), { status: res.task.status, err: res.task.errorMessage, msg: bring?.message, inserts: c.filter((x) => /insert/.test(x)) });
      check("the account the pool runs through (our admin) was never demoted or deleted; the client's admin and users were", !any(c, new RegExp(`^users\\.(delete|makeAdmin\\(false\\)) ${rx(fresh)} `)) && any(c, new RegExp(`^users\\.delete ${rx(P.admin)} by ${rx(fresh)}$`)) && gUsers(P.w).join() === fresh, { writes: destructive(c), g: gUsers(P.w) });
      check("pool idle with only our admin", (await pool(P.id)).isPlaceholder === true && !!(await pool(P.id)).idleSince, await pool(P.id));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR4. refusals: the client keeps other live domains in the pool; a cancel of its primary domain alone changes nothing");
    {
      const P = await mkClientPool("acme-pr4", { users: ["admin", "amy"], seats: 5, more: [{ domain: "acme-pr4-b.test", users: ["ben"] }] });
      const odA = P.ods.get(P.domain)!;
      const odB = P.ods.get("acme-pr4-b.test")!;
      check("setup: one imported order with both domains", !!odA && !!odB && odA.orderId === odB.orderId, [...P.ods.keys()]);
      const m = mark();
      const e = await rejects(cancelOrderDomain(odA.id, actor));
      check("the primary domain alone is refused, naming the other live domain and what to do", !!e && /acme-pr4-b\.test/.test(e.message) && /cancel the whole order/.test(e.message) && /Nothing was deleted/.test(e.message), e?.message);
      check("nothing changed: no Google write, no task, the domain still active", gWrites(since(m)).length === 0 && (await prisma.migrationTask.count({ where: { adminAccountId: P.id } })) === 0 && (await domRow(odA.id)).status === "active", { writes: gWrites(since(m)), st: (await domRow(odA.id)).status });
      // the secondary domain alone goes at once, through the client's admin; then the primary recycles the pool
      const m2 = mark();
      const rb: any = await cancelOrderDomain(odB.id, actor);
      check("the secondary domain alone is removed at once, acting as the client's admin", !rb.deferred && (await domRow(odB.id)).status === "cancelled" && !P.w.domains.has("acme-pr4-b.test") && since(m2).filter((x) => /^users\.delete /.test(x)).every((x) => x.endsWith(`by ${P.admin}`)), { rb, c: destructive(since(m2)) });
      const ra: any = await cancelOrderDomain(odA.id, actor);
      check("then the primary domain (the client's last) recycles the pool", ra.deferred === true && taskKindOf((await prisma.migrationTask.findUniqueOrThrow({ where: { id: ra.migrationTaskId } })).steps) === "pool_recycle", ra);
      const res = await runTaskUntilDone(ra.migrationTaskId, 8);
      check("  and the recycle finishes", res.task.status === "succeeded" && (await pool(P.id)).isPlaceholder === true, { st: res.task.status, err: res.task.errorMessage });
      // a pool without a usable sub-domain is refused up front
      const Q = await mkClientPool("acme-pr4z", { users: ["admin", "zed"], seats: 3 });
      await prisma.systemDomain.update({ where: { domain: "dukori.test" }, data: { active: false } });
      const m3 = mark();
      const ez = await rejects(cancelOrderDomain(Q.ods.get(Q.domain)!.id, actor));
      await prisma.systemDomain.update({ where: { domain: "dukori.test" }, data: { active: true } });
      check("no active System Domain: refused up front, nothing deleted", !!ez && /no active System Domain/.test(ez.message) && gWrites(since(m3)).length === 0 && (await domRow(Q.ods.get(Q.domain)!.id)).status === "active", ez?.message);
      await prisma.adminAccount.update({ where: { id: Q.id }, data: { password: null } });
      const ep = await rejects(cancelOrderDomain(Q.ods.get(Q.domain)!.id, actor));
      check("no password saved for the client's admin: refused up front (the browser signs in as it)", !!ep && /no password is saved/.test(ep.message) && (await prisma.migrationTask.count({ where: { adminAccountId: Q.id } })) === 0, ep?.message);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR5. a whole-order cancel that includes the primary domain: one recycle removes every domain of the client");
    {
      const P = await mkClientPool("acme-pr5", { users: ["admin", "amy"], seats: 5, more: [{ domain: "acme-pr5-b.test", users: ["ben", "bea"] }] });
      const m = mark();
      const r: any = await cancelOrder(P.order.id, actor);
      const tasks = await prisma.migrationTask.findMany({ where: { adminAccountId: P.id } });
      check("the order cancel queues one pool_recycle for both domains; nothing deleted yet", r.ok === true && r.queued === 2 && tasks.length === 1 && taskKindOf(tasks[0]!.steps) === "pool_recycle" && destructive(since(m)).length === 0 && [...P.ods.values()].every(() => true), { r, tasks: tasks.length, writes: destructive(since(m)) });
      check("  both domains are being cancelled; the order shows as cancelled", (await domRow(P.ods.get(P.domain)!.id)).status === "cancelling" && (await domRow(P.ods.get("acme-pr5-b.test")!.id)).status === "cancelling" && (await orderRow(P.order.id)).status === "cancelled", [(await domRow(P.ods.get(P.domain)!.id)).status, (await orderRow(P.order.id)).status]);
      const again: any = await cancelOrderDomain(P.ods.get("acme-pr5-b.test")!.id, actor).catch((e: Error) => ({ error: e.message }));
      check("cancelling a domain again joins the same recycle (or says it is running)", (again.deferred === true && again.migrationTaskId === tasks[0]!.id) || /already running/.test(again.error ?? ""), again);
      const res = await runTaskUntilDone(tasks[0]!.id, 8);
      const sub = res.task.targetSubdomain as string;
      check("the recycle removed both domains and every user; the pool is ours and available", res.task.status === "succeeded" && [...P.w.domains.keys()].join() === sub && gUsers(P.w).join() === `admin@${sub}` && (await pool(P.id)).isPlaceholder === true, { st: res.task.status, err: res.task.errorMessage, domains: [...P.w.domains.keys()], g: gUsers(P.w) });
      const ds = await prisma.orderDomain.findMany({ where: { adminAccountId: P.id } });
      check("  both order domains cancelled and removed; every order user deleted", ds.every((d: any) => d.status === "cancelled" && !!d.removedAt) && (await prisma.orderUser.count({ where: { adminAccountId: P.id, status: { not: "deleted" } } })) === 0, ds.map((d: any) => [d.domain, d.status]));
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR6. after the recycle: client B is placed in the same pool and cancelled again (one full cycle)");
    {
      const P = recycled.pr1!;
      P.w.newTokenWait = 0;
      const domB = "client-b-pr6.test";
      P.w.domains.set(domB, { domainName: domB, isPrimary: false, verified: true });
      const order = await createOrder({
        newClient: { fullName: "Client B", email: "owner@client-b-pr6.test" },
        subscriptionType: "Google Workspace Business Starter",
        domains: [{ domain: domB, users: [{ emailPrefix: "nina", fullName: "Nina B" }, { emailPrefix: "otto", fullName: "Otto B" }], adminAccountId: P.id }],
      });
      const odB = await prisma.orderDomain.findFirstOrThrow({ where: { orderId: order.id } });
      await prisma.orderDomain.update({ where: { id: odB.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
      recycleState().orders.push({ order, ods: [{ od: odB, users: [] }] });
      await executeOrderProvisioning(order.id);
      const held = await pool(P.id);
      check("client B placed on the recycled pool: its domain secondary, its admin super admin, the pool handed to it, our admin removed", held.impersonationEmail === `nina@${domB}` && !P.w.users.has(P.op) && P.w.domains.get(domB)?.isPrimary === false && P.w.domains.get(P.sub)?.isPrimary === true, { imp: held.impersonationEmail, g: gUsers(P.w) });
      const r: any = await cancelOrderDomain(odB.id, actor);
      // as on production (ORD-2026-0003, 2026-12-03): a scheduled sync ran while the cancel
      // was deleting users and stored 2 client users; nothing read the pool again after it
      await prisma.adminAccount.update({ where: { id: P.id }, data: { workspaceUserCount: 2, accessCheckedAt: new Date() } });
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      const back = await pool(P.id);
      check("client B cancelled: a hand-back brings our admin back; client B's users and domain removed; pool idle, our sub-domain still primary", taskKindOf(res.task.steps) === "client_handback" && res.task.status === "succeeded" && back.impersonationEmail.endsWith(`@${P.sub}`) && gUsers(P.w).join() === back.impersonationEmail && !P.w.domains.has(domB) && P.w.domains.get(P.sub)?.isPrimary === true && back.isPlaceholder === true && !!back.idleSince, { st: res.task.status, err: res.task.errorMessage, g: gUsers(P.w) });
      const freed = (await listPoolCandidates({ clientId: null, poolId: P.id }))[0];
      check("  the hand-back's end read the pool from Google: 0 client users stored, offered to a new client with no Sync now", back.workspaceUserCount === 0 && freed?.eligible === true, { wuc: back.workspaceUserCount, reason: freed?.reason });
      const s = await syncAdminLicense(P.id);
      await auditPool(P.id);
      const [u] = (await getAdminUsage([P.id])) as any[];
      const cand = (await listPoolCandidates({ clientId: null, poolId: P.id }))[0];
      check("seat facts after the cycle: 0 client users, every seat free, offered to a new client", s.used === 0 && s.free === 4 && u.google.clientUsers === 0 && u.google.ourAdminSeat === 0 && cand?.eligible === true, { s, g: u.google, reason: cand?.reason });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR8. users added later to the client's domain (an add-on order of the same domain): cancelling the domain recycles the pool and closes both records");
    {
      const P = await mkClientPool("acme-pr8", { users: ["admin", "amy"], seats: 5 });
      const add = await createOrder({ clientId: P.order.clientId, subscriptionType: "Google Workspace Business Starter", domains: [{ domain: P.domain, users: [{ emailPrefix: "cara", fullName: "Cara Late" }] }] });
      const addOd = await prisma.orderDomain.findFirstOrThrow({ where: { orderId: add.id } });
      recycleState().orders.push({ order: add, ods: [{ od: addOd, users: [] }] });
      // as if it was provisioned
      addUser(P.w, `cara@${P.domain}`);
      await prisma.orderDomain.update({ where: { id: addOd.id }, data: { status: "active", verificationStatus: "verified" } });
      await prisma.orderUser.updateMany({ where: { orderId: add.id }, data: { status: "active" } });
      check("setup: the add-on order's record of the domain sits in the same pool, its user no new admin", addOd.adminAccountId === P.id && (await prisma.orderUser.findFirstOrThrow({ where: { orderId: add.id } })).isWorkspaceAdmin === false);
      const r: any = await cancelOrderDomain(P.ods.get(P.domain)!.id, actor).catch((e: Error) => ({ error: e.message }));
      check("cancelling the domain is not refused for the add-on's record of it: one recycle, both records being cancelled", r.deferred === true && (await domRow(addOd.id)).status === "cancelling", r);
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      const both = await prisma.orderDomain.findMany({ where: { id: { in: [addOd.id, P.ods.get(P.domain)!.id] } } });
      check("the recycle closes both records and both orders; every user gone, the late one too", res.task.status === "succeeded" && both.every((d: any) => d.status === "cancelled" && !!d.removedAt) && (await orderRow(add.id)).status === "cancelled" && (await orderRow(P.order.id)).status === "cancelled" && !P.w.users.has(`cara@${P.domain}`) && (await prisma.orderUser.count({ where: { adminAccountId: P.id, status: { not: "deleted" } } })) === 0, { st: res.task.status, err: res.task.errorMessage, both: both.map((d: any) => [d.status, !!d.removedAt]) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR9. review (high): a failed recycle whose pool went on without it (made available, client B placed) never acts on the pool again: Retry is refused, a run of it changes nothing, B gets the pool");
    {
      const { finishUnfinishedCancels } = await import(`${SRC}/modules/orders/orderCancellation.service.ts`);
      const { migrationInFlightTask } = await import(`${SRC}/modules/admins/poolHandover.service.ts`);
      const P = await mkClientPool("acme-pr9", { users: ["admin", "amy"], seats: 4 });
      const odA = P.ods.get(P.domain)!;
      const r: any = await cancelOrderDomain(odA.id, actor);
      const t0 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      check("the recycle lists what it removes: the client's live order domains (orderDomainIds)", (t0.orderDomainIds as string[]).join() === odA.id, t0.orderDomainIds);
      // the first run stops in clear_client (Google refuses once to take the client's admin's rights) ...
      P.w.failNext.set(`users.makeAdmin(false):${P.admin}`, 1);
      const o1 = await executeTask(r.migrationTaskId);
      const fresh = (await pool(P.id)).impersonationEmail;
      check("setup: the first run switched to our admin, then stopped before deleting anything", o1 === "waiting" && fresh !== P.admin && fresh.endsWith(`@${t0.targetSubdomain}`) && P.w.users.has(P.admin) && P.w.users.has(`amy@${P.domain}`), { o1, fresh, g: gUsers(P.w) });
      // ... then securing our admin fails on every attempt (Google answers 504 to its new password)
      P.w.failNext.set(`users.update:${fresh}`, 1000);
      (P.w.failCode ??= new Map()).set(`users.update:${fresh}`, 504);
      const res = await runTaskUntilDone(r.migrationTaskId, 10);
      const dA = await domRow(odA.id);
      const p1 = await pool(P.id);
      check("setup: the recycle fails after its last attempt: the client's domain removed, the pool not available (our admin not secured)", res.task.status === "failed" && /^remove_client_domains/.test(res.task.errorMessage ?? "") && dA.status === "cancelled" && !!dA.removedAt && !(p1.isPlaceholder && p1.idleSince), { st: res.task.status, err: res.task.errorMessage, d: [dA.status, dA.removedAt], p: [p1.isPlaceholder, p1.idleSince] });
      check("  the failed recycle no longer holds the pool: every domain it set out to remove is gone", (await migrationInFlightTask(P.id)) === null, await migrationInFlightTask(P.id));
      P.w.failNext.delete(`users.update:${fresh}`);
      const fin = await finishUnfinishedCancels();
      await syncAdminLicense(P.id);
      await auditPool(P.id);
      const p2 = await pool(P.id);
      const c2 = (await listPoolCandidates({ clientId: null, poolId: P.id }))[0];
      check("the sweep finishes the cancel: our admin secured, the pool available and offered", fin >= 1 && p2.isPlaceholder === true && !!p2.idleSince && c2?.eligible === true, { fin, p: [p2.isPlaceholder, p2.idleSince], reason: c2?.reason });
      // client B is placed; its admin can't be used yet, so our admin still runs the pool
      P.w.newTokenWait = 100000;
      const domB = "client-b-pr9.test";
      P.w.domains.set(domB, { domainName: domB, isPrimary: false, verified: true });
      const orderB = await createOrder({
        newClient: { fullName: "Client B9", email: "owner@client-b-pr9.test" },
        subscriptionType: "Google Workspace Business Starter",
        domains: [{ domain: domB, users: [{ emailPrefix: "nina", fullName: "Nina B" }, { emailPrefix: "otto", fullName: "Otto B" }], adminAccountId: P.id }],
      });
      const odB = await prisma.orderDomain.findFirstOrThrow({ where: { orderId: orderB.id } });
      await prisma.orderDomain.update({ where: { id: odB.id }, data: { verificationStatus: "verified", verifiedAt: new Date() } });
      recycleState().orders.push({ order: orderB, ods: [{ od: odB, users: [] }] });
      await executeOrderProvisioning(orderB.id);
      const placed = await pool(P.id);
      check("setup: client B placed (its users in Google), its hand-over waiting, our admin still runs the pool", P.w.users.has(`nina@${domB}`) && P.w.users.has(`otto@${domB}`) && placed.impersonationEmail === fresh, { g: gUsers(P.w), imp: placed.impersonationEmail });
      // staff press Retry on the failed recycle
      const m = mark();
      const eRetry = await rejects(retryMigrationTask(r.migrationTaskId));
      const tR = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      check("Retry of the failed recycle is refused, saying it has nothing left to do; the task stays failed", !!eRetry && /Nothing to retry/.test(eRetry.message) && /another client's domain is on the pool now/.test(eRetry.message) && tR.status === "failed", { e: eRetry?.message, st: tR.status });
      // a run of it anyway (as if queued by other means) changes nothing
      await prisma.migrationTask.update({ where: { id: r.migrationTaskId }, data: { status: "pending", attempts: 0 } });
      const o2 = await executeTask(r.migrationTaskId);
      const t2 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      const last = (t2.steps as any[]).find((st) => st.key === "remove_client_domains" && !st.guard);
      const bNow = await domRow(odB.id);
      check("a run of it anyway ends at once without a Google write: nothing left to do", o2 === "succeeded" && gWrites(since(m)).length === 0 && /Nothing left to do/.test(last?.message ?? ""), { o2, writes: gWrites(since(m)), msg: last?.message });
      check("client B is untouched: its domain live (not cancelling), its users in Google, its order not cancelled", !["cancelling", "cancelled"].includes(bNow.status) && !bNow.removedAt && P.w.domains.has(domB) && P.w.users.has(`nina@${domB}`) && P.w.users.has(`otto@${domB}`) && (await orderRow(orderB.id)).status !== "cancelled", { st: bNow.status, g: gUsers(P.w), order: (await orderRow(orderB.id)).status });
      // B's admin becomes usable: the hand-over goes ahead (nothing of the old recycle holds the pool)
      for (const u of P.w.users.values()) u.tokenWait = 0;
      P.w.newTokenWait = 0;
      await executeOrderProvisioning(orderB.id);
      const held = await pool(P.id);
      check("then B's hand-over goes ahead: the pool runs as B's admin, our admin removed", held.impersonationEmail === `nina@${domB}` && !P.w.users.has(fresh), { imp: held.impersonationEmail, g: gUsers(P.w) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR10. review (high): a live domain of the pool the recycle did not set out to remove stops its deleting steps; cancelling it joins it to the recycle, which then removes it too");
    {
      const P = await mkClientPool("acme-pr10", { users: ["admin", "amy"], seats: 5 });
      const odA = P.ods.get(P.domain)!;
      const r: any = await cancelOrderDomain(odA.id, actor);
      // a record of another domain of the pool made after the recycle was queued (an import, Save live data)
      const late = "acme-pr10-late.test";
      const L = await mkOrder(P, [{ domain: late, users: ["lou"] }]);
      recycleState().orders.push(L);
      addUser(P.w, `lou@${late}`);
      await prisma.orderDomain.update({ where: { id: L.ods[0]!.od.id }, data: { status: "active" } });
      await prisma.orderUser.updateMany({ where: { orderId: L.order.id }, data: { status: "active" } });
      const m = mark();
      const o1 = await executeTask(r.migrationTaskId);
      const t1 = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      const clear = (t1.steps as any[]).find((st) => st.key === "clear_client" && !st.guard);
      check("the recycle switches to our admin, then stops at clear_client: nothing deleted, the step names the domain it did not set out to remove", o1 === "waiting" && clear?.status === "waiting" && new RegExp(rx(late)).test(t1.errorMessage ?? "") && /did not set out to remove/.test(t1.errorMessage ?? "") && !any(since(m), /^(users\.delete|domains\.delete) /) && [P.admin, `amy@${P.domain}`, `lou@${late}`].every((e) => P.w.users.has(e)), { o1, clear, err: t1.errorMessage, g: gUsers(P.w) });
      const rj: any = await cancelOrderDomain(L.ods[0]!.od.id, actor);
      const tj = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
      check("cancelling that domain joins it to the running recycle (listed on the task, being cancelled)", rj.deferred === true && rj.migrationTaskId === r.migrationTaskId && (tj.orderDomainIds as string[]).includes(L.ods[0]!.od.id) && (await domRow(L.ods[0]!.od.id)).status === "cancelling", { rj, ids: tj.orderDomainIds });
      const res = await runTaskUntilDone(r.migrationTaskId, 8);
      const sub = res.task.targetSubdomain as string;
      const both = await prisma.orderDomain.findMany({ where: { id: { in: [odA.id, L.ods[0]!.od.id] } } });
      check("the recycle then removes both domains and every user; the pool is ours and available", res.task.status === "succeeded" && [...P.w.domains.keys()].join() === sub && gUsers(P.w).length === 1 && both.every((d: any) => d.status === "cancelled" && !!d.removedAt) && (await pool(P.id)).isPlaceholder === true, { st: res.task.status, err: res.task.errorMessage, domains: [...P.w.domains.keys()], g: gUsers(P.w) });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR11. review: a pool of ours added as a client's workspace (its own sub-domain recorded as the client's domain) is never recycled: the cancel is refused up front");
    {
      await prisma.systemDomain.delete({ where: { domain: "dukori.test" } });
      let Q: Awaited<ReturnType<typeof mkClientPool>>;
      try {
        Q = await mkClientPool("q-pr11.dukori", { users: ["admin"], seats: 3 });
      } finally {
        await prisma.systemDomain.upsert({ where: { domain: "dukori.test" }, create: { domain: "dukori.test", active: true }, update: { active: true } });
      }
      const odQ = Q.ods.get(Q.domain);
      check("setup: added before dukori.test was a System Domain: a client's workspace, its admin recorded as the client's user on q-pr11.dukori.test", (await pool(Q.id)).addedAs === "client" && !!odQ && (await prisma.orderUser.count({ where: { adminAccountId: Q.id } })) === 1, { addedAs: (await pool(Q.id)).addedAs, ods: [...Q.ods.keys()] });
      const m = mark();
      const e = await rejects(cancelOrderDomain(odQ!.id, actor));
      check("the cancel is refused, saying the sub-domain is recorded as the client's; nothing queued, no Google write, the domain not being cancelled", !!e && /recorded as one of this client's domains/.test(e.message) && /Nothing was deleted/.test(e.message) && (await prisma.migrationTask.count({ where: { adminAccountId: Q.id } })) === 0 && gWrites(since(m)).length === 0 && !["cancelling", "cancelled"].includes((await domRow(odQ!.id)).status), { e: e?.message, writes: gWrites(since(m)), st: (await domRow(odQ!.id)).status });
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PR7. placement: one domain per pool, only empty pools of ours, never an old-style or client pool");
    {
      // only this section's pools are active while it runs
      const others = (await prisma.adminAccount.findMany({ where: { status: "active" }, select: { id: true } })).map((x: any) => x.id);
      await prisma.adminAccount.updateMany({ where: { id: { in: others } }, data: { status: "suspended" } });
      try {
        const big: Pool[] = [];
        for (let i = 0; i < 6; i++) {
          const p = await mkRecycledPool(`pr7-big${i}`, 10);
          recycleState().pools.push(p.id);
          big.push(p);
        }
        const L = await mkLegacyPool("pr7-legacy", 10);
        recycleState().pools.push(L.id);
        await prisma.adminAccount.update({ where: { id: L.id }, data: { workspaceUserCount: 0 } });
        const C = await mkClientPool("pr7-clientpool", { users: ["admin"], seats: 10 });
        const cands = await listPoolCandidates({ clientId: null });
        const cl = cands.find((x: any) => x.id === L.id);
        const cc = cands.find((x: any) => x.id === C.id);
        check("an old-style (legacy) pool is never offered for a new domain, with the reason", cl?.eligible === false && /old-style pool: its first client's domain is still primary, so it can't take a new client/.test(cl?.reason ?? ""), cl);
        check("nor a client's own workspace", cc?.eligible === false && /client's own workspace/.test(cc?.reason ?? ""), cc);
        check("the 6 idle pools of ours are offered", big.every((p) => cands.find((x: any) => x.id === p.id)?.eligible === true), big.map((p) => cands.find((x: any) => x.id === p.id)?.reason));
        const doms = [1, 2, 3, 4, 5].map((i) => `five-${i}-pr7.test`);
        const o5 = await createOrder({
          newClient: { fullName: "Five Domains", email: "owner@five-pr7.test" },
          subscriptionType: "Google Workspace Business Starter",
          domains: doms.map((d) => ({ domain: d, users: [{ emailPrefix: "a", fullName: "A One" }, { emailPrefix: "b", fullName: "B Two" }] })),
        });
        const ds5 = await prisma.orderDomain.findMany({ where: { orderId: o5.id } });
        recycleState().orders.push({ order: o5, ods: ds5.map((od: any) => ({ od, users: [] })) });
        const pools5 = new Set(ds5.map((d: any) => d.adminAccountId));
        check("a five-domain order fills five pools (each 10 seats, room for all five domains): one domain per pool", ds5.length === 5 && pools5.size === 5 && [...pools5].every((id) => big.some((p) => p.id === id)), ds5.map((d: any) => [d.domain, d.adminAccountId?.slice(0, 8)]));
        const admins5 = await prisma.orderUser.findMany({ where: { orderId: o5.id, isWorkspaceAdmin: true } });
        check("  the first user of each domain is that domain's admin", admins5.length === 5 && admins5.every((u: any) => u.emailPrefix === "a"), admins5.map((u: any) => u.email));
        const taken = ds5[0]!.adminAccountId!;
        const free = big.find((p) => !pools5.has(p.id))!;
        const eTaken = await rejects(createOrder({ newClient: { fullName: "Other", email: "owner@other-pr7.test" }, subscriptionType: "x", domains: [{ domain: "other-pr7.test", users: [{ emailPrefix: "o", fullName: "O" }], adminAccountId: taken }] }));
        check("a staff pick of a pool that holds another client's domain is refused, saying why", !!eTaken && /can't take other-pr7\.test: already used by another client/.test(eTaken.message), eTaken?.message);
        const eOwn = await rejects(createOrder({ clientId: o5.clientId, subscriptionType: "x", domains: [{ domain: "six-pr7.test", users: [{ emailPrefix: "s", fullName: "S" }], adminAccountId: taken }] }));
        check("a staff pick of the client's own occupied pool for a new domain is refused (one domain per pool)", !!eOwn && /already holds this client's domain/.test(eOwn.message) && /pool of its own/.test(eOwn.message), eOwn?.message);
        const eTwice = await rejects(createOrder({ newClient: { fullName: "Twice", email: "owner@twice-pr7.test" }, subscriptionType: "x", domains: [
          { domain: "twice-1-pr7.test", users: [{ emailPrefix: "t", fullName: "T" }], adminAccountId: free.id },
          { domain: "twice-2-pr7.test", users: [{ emailPrefix: "t", fullName: "T" }], adminAccountId: free.id },
        ] }));
        check("a staff pick of one pool for two domains of an order is refused", !!eTwice && /already picked for twice-1-pr7\.test in this order/.test(eTwice.message), eTwice?.message);
        const eFull = await rejects(createOrder({ newClient: { fullName: "Two More", email: "owner@twomore-pr7.test" }, subscriptionType: "x", domains: [
          { domain: "more-1-pr7.test", users: [{ emailPrefix: "m", fullName: "M" }] },
          { domain: "more-2-pr7.test", users: [{ emailPrefix: "m", fullName: "M" }] },
        ] }));
        check("two new domains with one empty pool left: refused (never two domains in one pool)", !!eFull && /No empty pool of ours/.test(eFull.message) && /each new domain goes into an empty pool of its own/.test(eFull.message), eFull?.message);
        const add = await createOrder({ clientId: o5.clientId, subscriptionType: "x", domains: [{ domain: doms[0]!, users: [{ emailPrefix: "c", fullName: "C Three" }] }] });
        const addOd = await prisma.orderDomain.findFirstOrThrow({ where: { orderId: add.id } });
        const addUserRow = await prisma.orderUser.findFirstOrThrow({ where: { orderId: add.id } });
        recycleState().orders.push({ order: add, ods: [{ od: addOd, users: [] }] });
        const home = ds5.find((d: any) => d.domain === doms[0])!.adminAccountId;
        check("adding users to a domain the client already has still goes to that domain's pool (not a new admin)", addOd.adminAccountId === home && addUserRow.isWorkspaceAdmin === false, { pool: addOd.adminAccountId, home, admin: addUserRow.isWorkspaceAdmin });
      } finally {
        await prisma.adminAccount.updateMany({ where: { id: { in: others } }, data: { status: "active" } });
      }
    }
  } catch (e) {
    check("PR the pool recycle sections ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    await fx.off();
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Frontend checks of the pool types and rule 9 (2026-12-03), in Chrome against this
// backend's real API: they prove the console reads the JSON the backend really sends.
// Run inside FE0's browser session (default run), or alone with QA_ONLY=pooltype
// (fePoolTypeAlone builds the console and starts its own browser).
//   FE15 Add pool: Verify DWD says the detected pool type; the form preselects it, says
//        why, warns on a pick against it, forgets it when the email changes, and sends it
//        with the create (ours: a recycled pool of ours, available once audited empty)
//   FE16 CSV import: the poolType column; the results show each new pool's type
//   FE17 a client's own workspace (rule 9, the owner's example: its admin + 2 users, 3
//        seats): 3 of 3 used, 3 client users, 0 free; its admin is the client's admin
//        everywhere (header, Users, live tab, audit card), never "our admin"; nothing
//        "not in our records"
//   FE18 an idle pool of ours: every seat free for a new client, run by our admin; the
//        pools list marks pools of ours and counts a client pool's admin as a client user
//   FE19 New Order: old-style and client pools are never offered for a new domain; a pool
//        one domain picked is not offered to another
//   FE20 the Migrations page of a pool_recycle task: its kind and its 5 steps, no guards
// ═════════════════════════════════════════════════════════════════════════════
interface FeKit {
  page: any;
  open: (p: string, ready: string | RegExp) => Promise<void>;
  bodyText: () => Promise<string>;
  until: <T>(fn: () => Promise<T>, ms?: number) => Promise<T>;
  shot: (name: string) => Promise<void>;
  /** pools and orders to retire when the frontend group ends */
  track: (poolId: string) => void;
  trackOrder: (m: Made) => void;
}

async function fePoolTypeSections(fe: FeKit): Promise<void> {
  const { page, open, bodyText, until, shot } = fe;
  const { listPoolCandidates } = await import(`${SRC}/modules/admins/poolEligibility.ts`);
  const seatLine = async () => (await bodyText()).match(/\d+ of \d+ seats? used[^·]*·[^·]*·[^·]*free[^·]*(· our admin's seat is freed when the client comes)?/)?.[0]?.trim() ?? null;
  const ourAdminChips = () => page.locator("span", { hasText: /^Our admin$/ }).count();
  const SYS = "fe-ours-sys.test";
  await prisma.systemDomain.upsert({ where: { domain: SYS }, create: { domain: SYS, active: false }, update: { active: false } });
  try {
    // ── FE15 Add pool ─────────────────────────────────────────────────────────
    section("FE15. frontend pool type: Add pool reads the type Verify DWD detected, says why, and sends the one chosen");
    {
      const oursSub = `quartz.${SYS}`;
      const oursAdmin = `admin@${oursSub}`;
      const wO = mkWorkspace("fe-add-ours", 3);
      wO.domains.set(oursSub, { domainName: oursSub, isPrimary: true, verified: true });
      addUser(wO, oursAdmin, { isAdmin: true, licensed: true });
      await open("/admin-pools/new", "Add admin pool");
      await page.locator("#np-impersonation").fill(oursAdmin);
      const v1 = page.waitForResponse((r: any) => r.url().endsWith("/api/admins/verify"), { timeout: 30000 });
      await page.getByRole("button", { name: "Verify DWD" }).click();
      const v1r = await v1;
      const v1b = await v1r.json().catch(() => ({}));
      await page.getByText("DWD works").first().waitFor({ timeout: 20000 });
      const oursRadio = page.locator('input[name="np-pool-type"][value="ours"]');
      const clientRadio = page.locator('input[name="np-pool-type"][value="client"]');
      const hint1 = await bodyText();
      check("FE15 Verify DWD answers detectedPoolType 'ours' with its reason (an inactive System Domain counts)",
        v1r.status() === 200 && v1b.detectedPoolType === "ours" && v1b.poolTypeReason === `${oursSub} is a sub-domain of ${SYS}, one of our System Domains`, v1b);
      check("FE15 the form shows 'Pool type' with Ours preselected, and the reason",
        (await oursRadio.isChecked()) && !(await clientRadio.isChecked()) && hint1.includes(`Detected: ${oursSub} is a sub-domain of ${SYS}, one of our System Domains`),
        hint1.match(/Pool type.{0,400}/)?.[0]);
      await clientRadio.check();
      const against = await bodyText();
      check("FE15 a pick against the detected type warns, and a client's workspace asks for the password the cancel needs",
        /It was detected as ours\. Pick Client A's workspace only if/.test(against) && /Password \(needed when the client cancels\)/.test(against), against.match(/Pool type.{0,600}/)?.[0]);
      await oursRadio.check();
      check("FE15 back to the detected type: no warning", !/It was detected as ours/.test(await bodyText()));
      await page.locator("#np-seats").fill("3");
      await shot("fe15-add-ours");
      const post1 = page.waitForRequest((r: any) => r.method() === "POST" && /\/api\/admins$/.test(new URL(r.url()).pathname), { timeout: 30000 });
      const resp1 = page.waitForResponse((r: any) => r.request().method() === "POST" && /\/api\/admins$/.test(new URL(r.url()).pathname), { timeout: 30000 });
      await page.getByRole("button", { name: "Create admin pool" }).click();
      const sent1 = (await post1).postDataJSON();
      const made1 = await (await resp1).json().catch(() => ({}));
      await page.waitForURL(/\/admin-pools$/, { timeout: 30000 }).catch(() => {});
      const p1 = await prisma.adminAccount.findFirst({ where: { domain: oursSub } });
      if (p1) fe.track(p1.id);
      check("FE15 the create sends poolType 'ours'; the answer and the record say ours (a pool of ours run by that admin on its domain)",
        sent1?.poolType === "ours" && made1?.poolType === "ours" && p1?.addedAs === "ours" && p1?.isPlaceholder === true && p1?.placeholderDomain === oursSub && p1?.placeholderEmail === oursAdmin,
        { sent: sent1, answer: made1?.poolType, p1: p1 && [p1.addedAs, p1.isPlaceholder, p1.placeholderDomain] });
      if (p1) {
        await auditPool(p1.id);
        const c1 = (await listPoolCandidates({ clientId: null, poolId: p1.id }))[0];
        check("FE15 audited (only our admin in it), the new pool of ours is offered to a new client", c1?.eligible === true, c1);
      }

      const clientDomain = "fe-add-client.test";
      const boss = `boss@${clientDomain}`;
      const wC = mkWorkspace("fe-add-client", 3);
      wC.domains.set(clientDomain, { domainName: clientDomain, isPrimary: true, verified: true });
      addUser(wC, boss, { isAdmin: true, licensed: true, password: "Client-Pass-1" });
      addUser(wC, `ann@${clientDomain}`);
      await open("/admin-pools/new", "Add admin pool");
      await page.locator("#np-impersonation").fill(boss);
      await page.getByRole("button", { name: "Verify DWD" }).click();
      await page.getByText("DWD works").first().waitFor({ timeout: 20000 });
      const hint2 = await bodyText();
      check("FE15 a client's own domain: Client A's workspace preselected, with the reason; password and recovery email asked for the cancel",
        (await clientRadio.isChecked()) && hint2.includes(`Detected: ${clientDomain} is not one of our System Domains or a sub-domain of one`) &&
          /Password \(needed when the client cancels\)/.test(hint2) && /Recovery email \(needed when the client cancels\)/.test(hint2),
        hint2.match(/Pool type.{0,500}/)?.[0]);
      await page.locator("#np-impersonation").fill(`boss@${clientDomain}x`);
      const gone = (await page.locator("legend", { hasText: "Pool type" }).count()) === 0;
      await page.locator("#np-impersonation").fill(boss);
      check("FE15 changing the super-admin email forgets the verified type (verify again)", gone && (await page.locator("legend", { hasText: "Pool type" }).count()) === 0);
      await page.getByRole("button", { name: "Verify DWD" }).click();
      await page.getByText("DWD works").first().waitFor({ timeout: 20000 });
      await page.locator("#np-password").fill("Client-Pass-1");
      await page.locator("#np-recovery").fill("rescue@elsewhere.test");
      await page.locator("#np-seats").fill("3");
      const post2 = page.waitForRequest((r: any) => r.method() === "POST" && /\/api\/admins$/.test(new URL(r.url()).pathname), { timeout: 30000 });
      await page.getByRole("button", { name: "Create admin pool" }).click();
      const sent2 = (await post2).postDataJSON();
      await page.waitForURL(/\/admin-pools$/, { timeout: 30000 }).catch(() => {});
      const p2 = await until(async () => prisma.adminAccount.findFirst({ where: { domain: clientDomain } }), 10000);
      if (p2) fe.track(p2.id);
      check("FE15 the create sends poolType 'client' with the password; the pool is a client pool (not ours, not legacy)",
        sent2?.poolType === "client" && sent2?.password === "Client-Pass-1" && p2?.addedAs === "client" && p2?.isPlaceholder === false && p2?.placeholderDomain === null && p2?.recoveryEmail === "rescue@elsewhere.test",
        { sent: { ...sent2, password: sent2?.password ? "(set)" : null }, p2: p2 && [p2.addedAs, p2.isPlaceholder, p2.placeholderDomain] });
    }

    // ── FE16 CSV import ───────────────────────────────────────────────────────
    section("FE16. frontend pool type: the CSV import's poolType column, and each new pool's type in the results");
    {
      const csv = [
        "displayName,projectName,projectSheet,primaryEmail,password,impersonationEmail,totalLicenses,adminCreatedAt,provider,recoveryEmail,poolType",
        `FE CSV Ours,,,admin@csv1.${SYS},Pw1-secret!,admin@csv1.${SYS},3,,,,`,
        "FE CSV Client,FE CSV Project,,boss@fe-csv-client.test,Pw2-secret!,boss@fe-csv-client.test,3,,,rescue@elsewhere.test,client",
        "FE CSV Bad,,,admin@fe-csv-bad.test,Pw3-secret!,admin@fe-csv-bad.test,3,,,,theirs",
      ].join("\n");
      await open("/admin-pools/bulk-import", "Upload CSV");
      const placeholder = (await page.locator("#csv-text").getAttribute("placeholder")) ?? "";
      const optional = await page.locator("dd code").allTextContents();
      check("FE16 the CSV header (the paste box's placeholder) ends with poolType, listed as an optional column",
        placeholder.endsWith(",recoveryEmail,poolType") && optional.includes("poolType"), { placeholder, optional });
      await page.locator("#csv-text").fill(csv);
      await page.getByRole("button", { name: "Import", exact: true }).click();
      await page.getByRole("heading", { name: "Results" }).waitFor({ timeout: 60000 });
      const row = async (domain: string) => ((await page.locator("tbody tr", { hasText: domain }).first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      const r1 = await row(`csv1.${SYS}`);
      const r2 = await row("fe-csv-client.test");
      const r3 = await row("fe-csv-bad.test");
      await shot("fe16-csv-results");
      check("FE16 the results show a Pool type column: the empty cell detected as ours, the explicit client, the bad value refused with its reason",
        (await page.locator("th", { hasText: "Pool type" }).count()) === 1 && /Created/.test(r1) && /Our pool/.test(r1) && /Created/.test(r2) && /Client A's workspace/.test(r2) &&
          /Failed/.test(r3) && /poolType "theirs" must be ours or client/.test(r3),
        { r1, r2, r3 });
      const made = await prisma.adminAccount.findMany({ where: { domain: { in: [`csv1.${SYS}`, "fe-csv-client.test", "fe-csv-bad.test"] } } });
      for (const p of made) fe.track(p.id);
      const byDomain = (d: string) => made.find((p: any) => p.domain === d);
      check("FE16 records: ours on our sub-domain (a pool of ours), the client row a client pool, nothing for the bad row",
        byDomain(`csv1.${SYS}`)?.addedAs === "ours" && byDomain(`csv1.${SYS}`)?.placeholderDomain === `csv1.${SYS}` && byDomain("fe-csv-client.test")?.addedAs === "client" && !byDomain("fe-csv-bad.test"),
        made.map((p: any) => [p.domain, p.addedAs, p.placeholderDomain]));
    }

    // ── FE17 a client's own workspace (rule 9) ────────────────────────────────
    section("FE17. frontend rule 9: a client's own workspace with its admin + 2 users on 3 seats reads 3 of 3 used, 3 client users, 0 free; its admin is the client's");
    const U = await mkClientPool("fe-umbrelly", { users: ["admin", "sara", "tom"], seats: 3, project: "FE Umbrelly" });
    fe.track(U.id);
    await syncAdminLicense(U.id);
    {
      await open(`/admin-pools/${U.id}`, /seats? used/);
      const text = await bodyText();
      const line = await seatLine();
      await shot("fe17-client-pool");
      check("FE17 header: 3 of 3 seats used · 3 client users · 0 free (no '+ our admin')", !!line && /^3 of 3 seats used · 3 client users · 0 free/.test(line) && !/our admin/.test(line), line);
      check("FE17 header: a client's own workspace (not old-style), run as the client's admin",
        /Client A's workspace/.test(text) && !/old-style pool/.test(text) && new RegExp(`Runs as ${rx(U.admin)} · client's admin`).test(text),
        text.slice(0, 500));
      check("FE17 nothing 'not in our records': the import recorded the admin too", !/(isn't|aren't) in our records/.test(text), text.match(/Google has[^.]*/)?.[0]);
      check("FE17 the audit card counts 3 client users, the client's admin included", /3 client users, the client's admin included, 1 super admin/.test(text), text.match(/\d+ client users?[^.]{0,80}/)?.[0]);
      await page.getByRole("tab", { name: /^Users/ }).click();
      const adminRow = ((await page.locator("tr", { hasText: U.admin }).first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      const others = await Promise.all(["sara", "tom"].map(async (n) => ((await page.locator("tr", { hasText: `${n}@${U.domain}` }).first().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ")));
      check("FE17 Users: the 3 recorded users, the admin marked as the client's admin", /Client's admin/.test(adminRow) && others.every((r) => !!r && !/Client's admin|Our admin/.test(r)), { adminRow, others });
      check("FE17 no 'Our admin' chip on the page", (await ourAdminChips()) === 0);
      await page.getByRole("tab", { name: /Workspace users \(live\)/ }).click();
      await page.getByText("Live from Google, not saved").waitFor({ timeout: 20000 });
      const live = ((await page.locator("div", { hasText: "Live from Google, not saved" }).last().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      const liveAdmin = ((await page.locator("tr", { hasText: U.admin }).last().innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      await shot("fe17-client-pool-live");
      check("FE17 live tab: 3 of 3 seats used · 3 client users · 0 free; the admin row is the client's admin and super admin, no 'Our admin'",
        /3 of 3 seats used · 3 client users · 0 free/.test(live) && /Client's admin/.test(liveAdmin) && /Super admin/.test(liveAdmin) && (await ourAdminChips()) === 0,
        { live, liveAdmin });
    }

    // ── FE18 an idle pool of ours, and the pools list ─────────────────────────
    section("FE18. frontend pool type: an idle pool of ours reads every seat free for a new client; the pools list marks pools of ours");
    const I = await mkRecycledPool("frontend-pt-idle", 3);
    fe.track(I.id);
    await syncAdminLicense(I.id);
    {
      await open(`/admin-pools/${I.id}`, /seats? used/);
      const text = await bodyText();
      const line = await seatLine();
      await shot("fe18-idle-ours");
      check("FE18 header: 0 of 3 seats used · 0 client users · 3 free for a new client · our admin's seat is freed when the client comes",
        !!line && /^0 of 3 seats used · 0 client users · 3 free for a new client · our admin's seat is freed when the client comes/.test(line), line);
      check("FE18 header: our pool, run as our admin", /Our pool/.test(text) && new RegExp(`Runs as ${rx(I.op)} · our admin`).test(text), text.slice(0, 400));
      await open("/admin-pools", "Every Google Workspace admin pool");
      const rowOf = async (search: string, has: string) => {
        await page.getByLabel("Search pools").fill(search);
        await until(async () => (await page.locator("tr", { hasText: has }).count()) > 0, 10000);
        await page.waitForLoadState("networkidle");
        return page.locator("tr", { hasText: has }).first();
      };
      const idleRow = await rowOf("frontend-pt-idle", I.sub);
      const idleText = ((await idleRow.innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      const clientRow = await rowOf("fe-umbrelly", U.domain);
      const clientText = ((await clientRow.innerText().catch(() => "")) ?? "").replace(/\s+/g, " ");
      const clientUsersCell = await clientRow.locator(`span[title^="3 client users, the client's admin included"]`).count();
      await shot("fe18-pools-list");
      check("FE18 the pools list: 'Our pool' on the pool of ours only; the client pool counts 3 client users, its admin included",
        /Our pool/.test(idleText) && !/Our pool/.test(clientText) && clientUsersCell === 1,
        { idleText, clientText, clientUsersCell });
    }

    // ── FE19 New Order ────────────────────────────────────────────────────────
    section("FE19. frontend placement: New Order never offers an old-style or client pool for a new domain, and a pool one domain picked is not offered to another");
    {
      const N1 = await mkRecycledPool("frontend-pt-n1", 4);
      const N2 = await mkRecycledPool("frontend-pt-n2", 4);
      const L = await mkLegacyPool("frontend-pt-legacy", 4);
      for (const p of [N1, N2, L]) fe.track(p.id);
      await open("/orders/new", /pools? can take this client/);
      // New Order (2026-12-07 redesign): the domains come from the CSV only (no template mode), and each
      // domain row's pool button ("Pool and DNS for <domain>") opens the same popup as before.
      await page.locator("input[type=file]").setInputFiles({
        name: "fe19.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("domain,emailPrefix,fullName,password\nfe19-a.test,amy,Amy Tester,\nfe19-b.test,bob,Bob Tester,\n"),
      });
      const openers = page.getByRole("button", { name: /^Pool and DNS for / });
      await until(async () => (await openers.count()) >= 2, 10000);
      const rowsOf = async (i: number) => {
        await openers.nth(i).click();
        const dlg = page.getByRole("dialog");
        await dlg.waitFor({ timeout: 10000 });
        const unav = dlg.getByLabel(/Show unavailable/);
        if ((await unav.count()) > 0 && (await unav.isEnabled())) await unav.check().catch(() => {});
        await page.waitForTimeout(200);
        return dlg.locator("label:has(input[type=radio])").evaluateAll((ls: Element[]) =>
          ls.map((l) => ({ text: l.textContent ?? "", disabled: (l.querySelector("input") as HTMLInputElement).disabled })),
        );
      };
      const rowOf = (rows: Array<{ text: string; disabled: boolean }>, needle: string) => rows.find((r) => r.text.includes(needle)) ?? null;
      const n1 = "frontend-pt-n1.dukori.test", n2 = "frontend-pt-n2.dukori.test", lg = "frontend-pt-legacy.test", um = "fe-umbrelly.test";
      const r0 = await rowsOf(0);
      await shot("fe19-new-order");
      check("FE19 the empty pools of ours are offered; the old-style pool and the client's own workspace are not, each with its group",
        rowOf(r0, n1)?.disabled === false && rowOf(r0, n2)?.disabled === false &&
          rowOf(r0, lg)?.disabled === true && /Old-style pool/.test(rowOf(r0, lg)?.text ?? "") &&
          rowOf(r0, um)?.disabled === true && /Client's own workspace/.test(rowOf(r0, um)?.text ?? ""),
        { n1: rowOf(r0, n1), n2: rowOf(r0, n2), legacy: rowOf(r0, lg), client: rowOf(r0, um) });
      await page.getByRole("dialog").locator("label:has(input[type=radio])", { hasText: n1 }).click();
      await page.getByRole("dialog").getByRole("button", { name: /^Apply$/ }).click();
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
      const r1 = await rowsOf(1);
      await page.getByRole("dialog").getByRole("button", { name: /^Cancel$/ }).click();
      const r0b = await rowsOf(0);
      await page.getByRole("dialog").getByRole("button", { name: /^Cancel$/ }).click();
      check("FE19 once domain 1 picks a pool, domain 2 is not offered it (each domain a pool of its own); the other pool still is",
        rowOf(r1, n1)?.disabled === true && /Taken by/.test(rowOf(r1, n1)?.text ?? "") && rowOf(r1, n2)?.disabled === false && rowOf(r0b, n1)?.disabled === false,
        { domain2N1: rowOf(r1, n1), domain2N2: rowOf(r1, n2), domain1N1: rowOf(r0b, n1) });
    }

    // ── FE20 the Migrations page of a pool recycle ────────────────────────────
    section("FE20. frontend pool recycle: the Migrations page names a pool_recycle task and lists its 5 steps (no guard entries)");
    {
      const fx = await recycleFixtures();
      try {
        const R = await mkClientPool("fe-recycle", { users: ["admin", "amy"], seats: 4 });
        fe.track(R.id);
        const r: any = await cancelOrderDomain(R.ods.get(R.domain)!.id, actor);
        const task = await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } });
        await open(`/migrations/${task.migrationRunId}`, R.domain);
        const detail = await bodyText();
        await shot("fe20-pool-recycle-task");
        const labels = [
          "Add our sub-domain + DNS TXT",
          "Make our sub-domain primary (browser)",
          "Create our admin on the sub-domain",
          "Delete the client's users (its admin too)",
          "Remove the client's domains + make the pool available",
        ];
        const at = labels.map((l) => detail.indexOf(l));
        check("FE20 the task reads 'Cancel <domain>: recycled onto <sub-domain>' and says what a recycle does",
          r.deferred === true && new RegExp(`Cancel ${rx(R.domain)}: recycled onto ${rx(task.targetSubdomain ?? "?")}`).test(detail) && /every user of the client \(its admin too\) and its domains are deleted/.test(detail),
          detail.slice(0, 600));
        check("FE20 its 5 steps in order, and none of the guard entries kept for older versions",
          at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1]!)) && (await page.locator("ol > li").count()) === 5 && !/Not part of this task|Verify \+ change primary/.test(detail),
          { at, items: await page.locator("ol > li").count() });
        // the check runs nothing: keep later sweeps away from this task
        await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "failed", errorMessage: "frontend check: not run" } });
        // [review 2026-12-03] a Retry the backend refuses says why on the page: here the recycle has
        // nothing left to do (its domain is gone and the pool was made available since)
        await prisma.orderDomain.update({ where: { id: R.ods.get(R.domain)!.id }, data: { status: "cancelled", removedAt: new Date() } });
        await prisma.adminPoolEvent.create({ data: { adminAccountId: R.id, eventType: "pool_available", detail: "frontend check: made available" } });
        await open(`/migrations/${task.migrationRunId}`, R.domain);
        const retryResp = page.waitForResponse((resp: any) => /\/retry$/.test(resp.url()), { timeout: 60000 });
        await page.getByRole("button", { name: /^Retry$/ }).click();
        const rr = await retryResp;
        const refused = await until(async () => /Not retried: Nothing to retry/.test(await bodyText()), 8000);
        await shot("fe20-retry-refused");
        check("FE20 a Retry the backend refuses (a recycle with nothing left to do) is shown with the backend's reason; the task stays failed",
          rr.status() === 409 && refused && (await prisma.migrationTask.findUniqueOrThrow({ where: { id: task.id } })).status === "failed",
          { status: rr.status(), body: (await bodyText()).slice(0, 600) });
      } finally {
        await fx.off();
        recycleState().pools.length = 0;
        recycleState().orders.length = 0;
      }
    }
  } catch (e) {
    check("FE15-FE20 the pool type checks ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    await prisma.systemDomain.deleteMany({ where: { domain: SYS } });
  }
}

/**
 * QA_ONLY=pooltype: FE15-FE20 alone. Builds the console and opens it in Chrome against this
 * backend, as FE0 does, then retires what the checks made.
 */
async function fePoolTypeAlone(): Promise<void> {
  const fs = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const FE_DIR = process.env.FRONTEND_DIR ?? path.resolve(BACKEND, "../frontend");
  const DIST = path.join(HERE, `.fe-dist-${process.pid}`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const cleanups: Array<() => Promise<void> | void> = [];
  const pools: string[] = [];
  const orders: Made[] = [];
  section("FE0b. frontend: build the console and open it in Chrome against this backend (pool type checks alone)");
  try {
    const vite = path.join(FE_DIR, "node_modules/.bin/vite");
    const b = spawnSync(vite, ["build", "--configLoader", "runner", "--logLevel", "error", "--outDir", DIST, "--emptyOutDir"], {
      cwd: FE_DIR,
      encoding: "utf8",
      env: { ...process.env, BROWSERSLIST_IGNORE_OLD_DATA: "1" },
    });
    cleanups.push(() => fs.rmSync(DIST, { recursive: true, force: true }));
    check("FE0b the console builds", b.status === 0 && fs.existsSync(path.join(DIST, "index.html")), (b.stderr || b.stdout || "").slice(-1200));
    const { createApp } = await import(`${SRC}/app.ts`);
    const { signToken } = await import(`${SRC}/modules/auth/auth.service.ts`);
    const app = createApp();
    let ipSeq = 0;
    const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    const server = http.createServer((rq, rs) => {
      const u = new URL(rq.url ?? "/", "http://127.0.0.1");
      if (u.pathname.startsWith("/api/") || u.pathname === "/auth/me") {
        ipSeq++;
        rq.headers["x-forwarded-for"] = `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
        (app as any)(rq, rs);
        return;
      }
      let f = path.join(DIST, decodeURIComponent(u.pathname));
      if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, "index.html");
      rs.writeHead(200, { "content-type": TYPES[path.extname(f)] ?? "application/octet-stream" });
      fs.createReadStream(f).pipe(rs);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const BASE = `http://127.0.0.1:${(server.address() as any).port}`;
    const { chromium } = createRequire(`${BACKEND}/package.json`)("playwright");
    const ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"];
    let browser: any;
    try {
      browser = await chromium.launch({ channel: "chrome", headless: true, args: ARGS });
    } catch {
      browser = await chromium.launch({ headless: true, args: ARGS });
    }
    cleanups.push(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await ctx.route("**/*", (route: any) => (new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()));
    const token = signToken({ sub: "00000000-0000-0000-0000-0000000000fe", email: "frontend-qa@local", role: "super_admin" });
    await ctx.addInitScript((t: string) => localStorage.setItem("alms_token", t), token);
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e: Error) => pageErrors.push(e.message));
    page.on("dialog", (d: any) => d.accept());
    const open = async (p: string, ready: string | RegExp) => {
      await page.goto(BASE + p);
      await page.getByText(ready).first().waitFor({ timeout: 20000 });
      await page.waitForLoadState("networkidle");
    };
    const bodyText = async () => ((await page.evaluate(() => document.body.innerText)) ?? "").replace(/\s+/g, " ");
    const until = async <T,>(fn: () => Promise<T>, ms = 15000): Promise<T> => {
      const end = Date.now() + ms;
      let v = await fn();
      while (!v && Date.now() < end) {
        await sleep(200);
        v = await fn();
      }
      return v;
    };
    const shot = async (name: string) => {
      if (process.env.FE_SHOTS) await page.screenshot({ path: path.join(process.env.FE_SHOTS, `${name}.png`) });
    };
    await fePoolTypeSections({ page, open, bodyText, until, shot, track: (id) => pools.push(id), trackOrder: (m) => orders.push(m) });
    check("FE9b no script errors in the pages", pageErrors.length === 0, pageErrors);
  } catch (e) {
    check("FE0b the browser run finished", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    for (const f of cleanups.reverse()) await Promise.resolve(f()).catch(() => {});
    if (pools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: pools } }, data: { status: "decommissioned" } });
    for (const m of orders) await retire(m);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// The order page's Progress card (integration 2026-12-04), in Chrome against the real
// progress API and the fake Google above. Pools and domains frontend-pg-*. In FE0 (default
// run), or alone with the console built and opened as FE0 does: QA_ONLY=feprogress.
//   FE21  a placement waiting for the hand-over: the 7 steps in order above Order info, the
//         current one and why it waits, the activity; the page reads the progress every 3 s;
//         the hand-over and the last user show up by themselves (the users table too), then
//         the polling stops
//   FE22  a user Google refused while the order is pending (not partially active): the
//         failed step says to press Retry failed users and the page offers that button;
//         Retry runs and the steps follow it to the end
//   FE23  Cancel entire order: the hand-back's own 3 steps right away, live, to Cancelled
// ═════════════════════════════════════════════════════════════════════════════
async function feProgressSections(fe: FeKit): Promise<void> {
  const { page, open, until, shot } = fe;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const reqs: Array<{ method: string; path: string; at: number }> = [];
  const refused: Array<{ path: string; status: number }> = [];
  const onReq = (r: any) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/")) reqs.push({ method: r.method(), path: u.pathname, at: Date.now() });
  };
  const onResp = (r: any) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/orders/") && r.status() >= 400) refused.push({ path: u.pathname, status: r.status() });
  };
  page.on("request", onReq);
  page.on("response", onResp);
  const card = page.locator('section[aria-labelledby="order-progress-title"]');
  const cardText = async () => (((await card.innerText({ timeout: 2000 }).catch(() => "")) as string) ?? "").replace(/\s+/g, " ");
  const progressGets = (orderId: string, from: number) => reqs.filter((r) => r.method === "GET" && r.path === `/api/orders/${orderId}/progress` && r.at >= from).length;
  const usersTable = (domain: string) => page.locator("article", { has: page.locator("h3", { hasText: domain }) }).locator("tbody tr");
  const LABELS = [
    "Domain added to the workspace",
    "DNS record for Google published",
    "Domain verified by Google",
    "Client's admin created",
    "Client's admin in charge, our admin removed",
    "Other users created",
    "Order active",
  ];
  const STAFF = "00000000-0000-0000-0000-0000000000fe";
  try {
    // the console's signed-in staff member (its token's id) initiates the jobs it queues
    await prisma.staffUser.upsert({ where: { id: STAFF }, create: { id: STAFF, email: "frontend-qa@local", role: "super_admin" }, update: {} });

    // ── FE21 ──────────────────────────────────────────────────────────────────
    section("FE21. frontend: the order page's Progress card follows a placement live (real progress API)");
    const P = await mkRecycledPool("frontend-pg-live", 3, { newTokenWait: 100000 });
    fe.track(P.id);
    const D = "frontend-pg-live-client.test";
    const O = await mkOrder(P, [{ domain: D, users: ["nina", "nash", "noel"] }]);
    fe.trackOrder(O);
    await executeOrderProvisioning(O.order.id);
    check("setup FE21: nina (the client's admin) and nash created, our admin still runs the pool, noel waits", P.w.users.get(`nina@${D}`)?.isAdmin === true && P.w.users.has(`nash@${D}`) && (await pool(P.id)).impersonationEmail === P.op, gUsers(P.w));
    await open(`/orders/${O.order.id}`, "Client's admin in charge, our admin removed");
    let t = await cardText();
    const above = await page.evaluate(() => {
      const c = document.querySelector('section[aria-labelledby="order-progress-title"]');
      const info = [...document.querySelectorAll("h2")].find((h) => h.textContent?.trim() === "Order info");
      return !!c && !!info && !!(c.compareDocumentPosition(info) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    check(
      "FE21 the Progress card shows the domain's 7 placement steps in order, with its pool, above Order info",
      above && LABELS.every((l, i) => t.indexOf(l) >= 0 && (i === 0 || t.indexOf(l) > t.indexOf(LABELS[i - 1]!))) && t.includes(`Pool — ${P.sub}`) && t.includes(D),
      t,
    );
    const current = ((await card.locator('li[aria-current="step"]').innerText().catch(() => "")) as string).replace(/\s+/g, " ");
    check(
      "FE21 the current step is the hand-over, waiting, saying why in plain words",
      (await card.locator('li[aria-current="step"]').count()) === 1 && current.includes("Client's admin in charge, our admin removed") && current.includes(`Google is still setting up the client's new admin nina@${D} (usually 2-3 minutes)`),
      current,
    );
    check(
      "FE21 'Updating live' shows; the activity says what happened (nina made super admin, the wait for Google)",
      t.includes("Updating live") && t.includes(`nina@${D} made super admin`) && t.includes(`Waiting for Google to let the system act through the client's admin nina@${D}`),
      t,
    );
    await shot("fe21-progress-waiting");
    const from = Date.now();
    await sleep(7000);
    const n7 = progressGets(O.order.id, from);
    check("FE21 while it waits the page reads the progress every 3 s (2-3 reads in 7 s), none refused", n7 >= 2 && n7 <= 4 && refused.length === 0, { n7, refused });

    // Google lets the system act through nina: the hand-over, then the last user, by the sweep
    P.w.users.get(`nina@${D}`)!.tokenWait = 0;
    P.w.newTokenWait = 0;
    await sweepPendingVerifications();
    check("setup FE21: the sweep handed the pool to nina, deleted our admin, created noel; the order is active", (await pool(P.id)).impersonationEmail === `nina@${D}` && !P.w.users.has(P.op) && P.w.users.has(`noel@${D}`) && (await orderRow(O.order.id)).status === "active", { imp: (await pool(P.id)).impersonationEmail, g: gUsers(P.w), status: (await orderRow(O.order.id)).status });
    const allDone = await until(async () => (await cardText()).includes("7 of 7 steps done"), 10000);
    t = await cardText();
    check(
      "FE21 without a reload the card shows every step done, the hand-over saying the system works through nina and our admin was removed",
      allDone && t.includes(`The system works through nina@${D}; our admin ${P.op} was removed.`) && t.includes("Active") && (await card.locator("ol").first().locator("li").count()) === 7,
      t,
    );
    const stopped = await until(async () => !(await cardText()).includes("Updating live"), 8000);
    const rows = await until(async () => {
      const texts = (await usersTable(D).allInnerTexts()) as string[];
      return texts.length === 3 && texts.every((x) => /\bActive\b/.test(x)) ? texts : null;
    }, 8000);
    check("FE21 then the polling stops, and the order was reloaded with it: every user Active in the table", stopped && !!rows, { stopped, rows: await usersTable(D).allInnerTexts() });
    const quiet = Date.now();
    await sleep(4000);
    check("FE21 no more progress reads once nothing changes by itself", progressGets(O.order.id, quiet) === 0, progressGets(O.order.id, quiet));
    await shot("fe21-progress-active");

    // ── FE22 ──────────────────────────────────────────────────────────────────
    section("FE22. frontend: a user Google refused while the order is pending: the page offers Retry failed users");
    const P2 = await mkRecycledPool("frontend-pg-refuse", 4);
    fe.track(P2.id);
    const D2 = "frontend-pg-refuse-client.test";
    const O2 = await mkOrder(P2, [{ domain: D2, users: ["kim", "kai"] }]);
    fe.trackOrder(O2);
    P2.w.failNext.set(`users.insert:kai@${D2}`, 1);
    await executeOrderProvisioning(O2.order.id);
    const kai = (await usersOf(O2.ods[0]!.od.id)).find((u: any) => u.emailPrefix === "kai");
    check("setup FE22: kai refused; the order is pending (not partially active); the pool runs through kim", (await orderRow(O2.order.id)).status === "pending" && kai?.status === "failed" && (await pool(P2.id)).impersonationEmail === `kim@${D2}`, { status: (await orderRow(O2.order.id)).status, kai: kai?.status });
    await open(`/orders/${O2.order.id}`, "Other users created");
    t = await cardText();
    const retryBtn = page.getByRole("button", { name: "Retry failed users" });
    check(
      "FE22 the failed step says why and to press Retry failed users; the page offers that button; nothing polls",
      t.includes(`Google refused kai@${D2}: TEST: forced failure of users.insert:kai@${D2}. Press Retry failed users.`) && (await retryBtn.count()) === 1 && !t.includes("Updating live"),
      { t, buttons: await page.getByRole("button", { name: /Retry/ }).allInnerTexts() },
    );
    await shot("fe22-progress-failed");
    const rr = page.waitForResponse((r: any) => r.url().endsWith(`/api/orders/${O2.order.id}/retry`), { timeout: 60000 });
    await retryBtn.click();
    const rrr = await rr;
    const again = await until(async () => {
      const x = await cardText();
      return x.includes("Trying again. Last time: 0 of 1 created") && x.includes("Updating live");
    }, 8000);
    check("FE22 Retry is sent; the card shows the step running again (with the last failure) and updates live", rrr.status() < 300 && again, { status: rrr.status(), t: await cardText() });
    await executeOrderProvisioning(O2.order.id);
    const fixed = await until(async () => (await cardText()).includes("7 of 7 steps done") && !(await cardText()).includes("Updating live"), 10000);
    check("FE22 once the job has run, every step shows done by itself and Retry is no longer offered", fixed && (await page.getByRole("button", { name: /^Retry/ }).count()) === 0, { t: await cardText(), buttons: await page.getByRole("button", { name: /Retry/ }).allInnerTexts() });

    // ── FE23 ──────────────────────────────────────────────────────────────────
    section("FE23. frontend: Cancel entire order shows the hand-back's own steps, live, to the end");
    // an order opened when nothing happens on it any more shows its steps folded
    await open(`/orders/${O.order.id}`, "7 of 7 steps done");
    check("FE23 (an active order opened later) its finished steps are folded behind Show steps", (await card.getByRole("button", { name: /Show steps/ }).count()) === 1 && !(await cardText()).includes("Order active"), await cardText());
    await page.getByRole("button", { name: "Cancel order" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill(O.order.orderNumber);
    const cr = page.waitForResponse((r: any) => r.url().endsWith(`/api/orders/${O.order.id}/cancel`), { timeout: 120000 });
    await page.getByRole("dialog").getByRole("button", { name: "Cancel entire order" }).click();
    const crr = await cr;
    const HB = (TASK_STEPS.client_handback as Array<{ label: string }>).map((s) => s.label);
    const queued = await until(async () => {
      const x = await cardText();
      return HB.every((l) => x.includes(l)) && x.includes("Queued: starts within a minute.") && x.includes("Updating live") && x.includes("Cancelling");
    }, 8000);
    check("FE23 right after the cancel the card shows the hand-back's 3 steps, the first queued, and updates live", crr.status() === 200 && queued, { status: crr.status(), t: await cardText() });
    await shot("fe23-progress-cancel-queued");
    const task = await prisma.migrationTask.findFirstOrThrow({ where: { orderDomainId: O.ods[0]!.od.id }, orderBy: { createdAt: "desc" } });
    const res = await runTaskUntilDone(task.id, 10);
    const ended = await until(async () => {
      const x = await cardText();
      return x.includes("Cancelled") && x.includes("3 of 3 steps done") && !x.includes("Updating live");
    }, 12000);
    t = await cardText();
    check(
      "FE23 when the hand-back has finished the card shows Cancelled, its 3 steps done (still in sight), and the polling stops",
      res.task.status === "succeeded" && ended && HB.every((l) => t.includes(l)) && t.includes("Pool available for a new client again"),
      { outcomes: res.outcomes, t },
    );
    await shot("fe23-progress-cancelled");
  } catch (e) {
    check("FE21-FE23 the progress card checks ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    page.off("request", onReq);
    page.off("response", onResp);
  }
}

/**
 * QA_ONLY=feprogress: FE21-FE23 alone. Builds the console and opens it in Chrome against
 * this backend, as FE0 does, then retires what the checks made.
 */
async function feProgressAlone(): Promise<void> {
  const fs = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const FE_DIR = process.env.FRONTEND_DIR ?? path.resolve(BACKEND, "../frontend");
  const DIST = path.join(HERE, `.fe-dist-${process.pid}`);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const cleanups: Array<() => Promise<void> | void> = [];
  const pools: string[] = [];
  const orders: Made[] = [];
  section("FE0c. frontend: build the console and open it in Chrome against this backend (progress card checks alone)");
  try {
    const vite = path.join(FE_DIR, "node_modules/.bin/vite");
    const b = spawnSync(vite, ["build", "--configLoader", "runner", "--logLevel", "error", "--outDir", DIST, "--emptyOutDir"], {
      cwd: FE_DIR,
      encoding: "utf8",
      env: { ...process.env, BROWSERSLIST_IGNORE_OLD_DATA: "1" },
    });
    cleanups.push(() => fs.rmSync(DIST, { recursive: true, force: true }));
    check("FE0c the console builds", b.status === 0 && fs.existsSync(path.join(DIST, "index.html")), (b.stderr || b.stdout || "").slice(-1200));
    const { createApp } = await import(`${SRC}/app.ts`);
    const { signToken } = await import(`${SRC}/modules/auth/auth.service.ts`);
    const app = createApp();
    let ipSeq = 0;
    const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    const server = http.createServer((rq, rs) => {
      const u = new URL(rq.url ?? "/", "http://127.0.0.1");
      if (u.pathname.startsWith("/api/") || u.pathname === "/auth/me") {
        ipSeq++;
        rq.headers["x-forwarded-for"] = `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
        (app as any)(rq, rs);
        return;
      }
      let f = path.join(DIST, decodeURIComponent(u.pathname));
      if (!f.startsWith(DIST) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, "index.html");
      rs.writeHead(200, { "content-type": TYPES[path.extname(f)] ?? "application/octet-stream" });
      fs.createReadStream(f).pipe(rs);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const BASE = `http://127.0.0.1:${(server.address() as any).port}`;
    const { chromium } = createRequire(`${BACKEND}/package.json`)("playwright");
    const ARGS = ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"];
    let browser: any;
    try {
      browser = await chromium.launch({ channel: "chrome", headless: true, args: ARGS });
    } catch {
      browser = await chromium.launch({ headless: true, args: ARGS });
    }
    cleanups.push(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await ctx.route("**/*", (route: any) => (new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()));
    const token = signToken({ sub: "00000000-0000-0000-0000-0000000000fe", email: "frontend-qa@local", role: "super_admin" });
    await ctx.addInitScript((t: string) => localStorage.setItem("alms_token", t), token);
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e: Error) => pageErrors.push(e.message));
    page.on("dialog", (d: any) => d.accept());
    const open = async (p: string, ready: string | RegExp) => {
      await page.goto(BASE + p);
      await page.getByText(ready).first().waitFor({ timeout: 20000 });
      await page.waitForLoadState("networkidle");
    };
    const bodyText = async () => ((await page.evaluate(() => document.body.innerText)) ?? "").replace(/\s+/g, " ");
    const until = async <T,>(fn: () => Promise<T>, ms = 15000): Promise<T> => {
      const end = Date.now() + ms;
      let v = await fn();
      while (!v && Date.now() < end) {
        await sleep(200);
        v = await fn();
      }
      return v;
    };
    const shot = async (name: string) => {
      if (process.env.FE_SHOTS) await page.screenshot({ path: path.join(process.env.FE_SHOTS, `${name}.png`), fullPage: true });
    };
    await feProgressSections({ page, open, bodyText, until, shot, track: (id) => pools.push(id), trackOrder: (m) => orders.push(m) });
    check("FE9c no script errors in the pages", pageErrors.length === 0, pageErrors);
  } catch (e) {
    check("FE0c the browser run finished", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    for (const f of cleanups.reverse()) await Promise.resolve(f()).catch(() => {});
    if (pools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: pools } }, data: { status: "decommissioned" } });
    for (const m of orders) await retire(m);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Order progress (GET /api/orders/:id/progress, 2026-12-04): the order page's live view of
// a placement and of a cancel, read over HTTP from createApp() (staff tokens) with a fake
// Cloudflare (the zones given here) and the fake Google above. Pools and domains pg-*.
// Default run (at the end), or alone: QA_ONLY=progress.
//   PG1  client B on a recycled pool, created through the API: every stage of the
//        placement (job queued, domain added + TXT published, Google not verified yet,
//        verified + the client's admin waiting for DWD, the hand-over + a user waiting for
//        Google to release our admin's seat, active), then its hand-back cancel step by
//        step (queued, running, our admin waiting for DWD, a failed attempt, Google still
//        counting deleted users, finished)
//   PG2  a user Google refuses: failed with the reason; Retry runs it again
//   PG3  verification: DNS by hand, Verify now failing, Cloudflare not set up, the 3-day
//        window, Cloudflare refusing the record, Google refusing the domain
//   PG4  an order on an old pool: no hand-over step
//   PG5  a cancel done at once (our admin still in charge of the pool)
//   PG6  a pool_recycle task (client A): queued, a failed attempt, failed, Retry, finished
//   PG7  a hand-back that fails (the system can no longer act in the workspace)
//   PG8  404, auth, the poll is not rate limited, a handful of queries, the hold reasons
// ═════════════════════════════════════════════════════════════════════════════
async function progressSections(): Promise<void> {
  const { createApp } = await import(`${SRC}/app.ts`);
  const { signToken } = await import(`${SRC}/modules/auth/auth.service.ts`);
  const { getOrderProgress } = await import(`${SRC}/modules/orders/orderProgress.service.ts`);
  const { holdKindOf } = await import(`${SRC}/modules/orders/orderProvisioningEngine.ts`);
  const pgPools: string[] = [];
  const pgOrders: Made[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  const track = async (p: Promise<Pool>) => {
    const x = await p;
    pgPools.push(x.id);
    return x;
  };
  const order = async (P: Pool, ds: Array<{ domain: string; users: string[]; addToGoogle?: boolean }>) => {
    const m = await mkOrder(P, ds);
    pgOrders.push(m);
    return m;
  };

  // ── a fake Cloudflare: zones, TXT records kept per name, a zone whose records it refuses ──
  const zones = new Set<string>();
  const refuseTxt = new Set<string>();
  const txt = new Map<string, string[]>();
  // (records 2026-12-07) the other record types (MX) by "TYPE name"
  const other = new Map<string, Array<{ content: string; priority?: number }>>();
  const cfCalls: string[] = [];
  const cfSettings = async (on: boolean) => {
    if (!on) {
      await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
      return;
    }
    await prisma.setting.upsert({ where: { key: "cloudflare_api_email" }, create: { key: "cloudflare_api_email", value: "cf@local" }, update: { value: "cf@local" } });
    await prisma.setting.upsert({ where: { key: "cloudflare_api_key" }, create: { key: "cloudflare_api_key", value: "k" }, update: { value: "k" } });
  };
  await cfSettings(true);
  const cfBefore = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (u.hostname === "api.cloudflare.com") {
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (u.pathname.endsWith("/zones")) {
        const name = u.searchParams.get("name") ?? "";
        return json({ success: true, result: zones.has(name) ? [{ id: `z-${name}`, name, status: "active" }] : [] });
      }
      const zone = decodeURIComponent(u.pathname.split("/zones/")[1]?.split("/")[0] ?? "").replace(/^z-/, "");
      // (records 2026-12-07) answered per type asked, as Cloudflare does: the mail records (MX,
      // SPF, DMARC) are listed and written here too now; answers still leave out type and name
      if (u.pathname.endsWith("/dns_records") && (init?.method ?? "GET") === "GET") {
        const name = u.searchParams.get("name") ?? "";
        const type = u.searchParams.get("type") ?? "TXT";
        if (type !== "TXT") return json({ success: true, result: (other.get(`${type} ${name}`) ?? []).map((r, i) => ({ id: `${type}${i}`, ...r })) });
        return json({ success: true, result: (txt.get(name) ?? []).map((c, i) => ({ id: `r${i}`, content: `"${c}"` })) });
      }
      if (u.pathname.endsWith("/dns_records")) {
        const b = JSON.parse(init?.body ?? "{}");
        if (refuseTxt.has(zone)) {
          cfCalls.push(`refused ${b.name}`);
          return json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, 403);
        }
        // "txt <name>" stays the verification TXT; a mail record is logged with its type and value
        if (b.type !== "TXT") {
          cfCalls.push(`${String(b.type).toLowerCase()} ${b.name} ${b.content}`);
          other.set(`${b.type} ${b.name}`, [...(other.get(`${b.type} ${b.name}`) ?? []), { content: b.content, priority: b.priority }]);
          return json({ success: true, result: { id: "r-new" } });
        }
        cfCalls.push(/^google-site-verification=/.test(b.content) ? `txt ${b.name}` : `txt ${b.name} ${b.content}`);
        txt.set(b.name, [...(txt.get(b.name) ?? []), b.content]);
        return json({ success: true, result: { id: "r-new" } });
      }
      return json({ success: true, result: {} });
    }
    return cfBefore(input, init);
  }) as typeof fetch;
  cleanups.push(() => {
    globalThis.fetch = cfBefore;
  });
  cleanups.push(() => cfSettings(false));

  try {
    // ── the API ─────────────────────────────────────────────────────────────
    const app = createApp();
    const server = http.createServer(app as any);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const BASE = `http://127.0.0.1:${(server.address() as any).port}`;
    // staff accounts on record (a setup job names who started it)
    const owner = await prisma.staffUser.upsert({ where: { email: "owner-qa@local" }, create: { email: "owner-qa@local", role: "super_admin" }, update: {} });
    const viewer = await prisma.staffUser.upsert({ where: { email: "viewer-qa@local" }, create: { email: "viewer-qa@local", role: "read_only" }, update: {} });
    const ownerTok = signToken({ sub: owner.id, email: owner.email, role: "super_admin" });
    const viewerTok = signToken({ sub: viewer.id, email: viewer.email, role: "read_only" });
    let ipSeq = 0;
    const call = async (method: string, p: string, o: { body?: unknown; token?: string | null; ip?: string } = {}) => {
      ipSeq++;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        // a fresh address per request unless given: the rate limits count per address
        "x-forwarded-for": o.ip ?? `10.88.${(ipSeq >> 8) & 255}.${ipSeq & 255}`,
      };
      if (o.token !== null) headers.authorization = `Bearer ${o.token ?? ownerTok}`;
      const r = await fetch(BASE + p, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
      const text = await r.text();
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: r.status, body };
    };
    /** the progress as the order page reads it (a read-only viewer) */
    const progress = async (orderId: string): Promise<any> => {
      const r = await call("GET", `/api/orders/${orderId}/progress`, { token: viewerTok });
      if (r.status !== 200) {
        // a 5xx: read it once more in this process, for the stack (the API answers a bare 500)
        const direct = r.status >= 500 ? await getOrderProgress(orderId).then(() => "a direct read right after worked", (e: any) => String(e?.stack ?? e).slice(0, 1500)) : null;
        return { status: r.status, live: null, domains: [], activity: [], error: { body: r.body, direct } };
      }
      return { status: 200, ...r.body };
    };
    /**
     * PG_DUMP_DIR=<dir>: what the order page reads at a stage (the order, its progress, its
     * billing), saved as <dir>/<name>.json for a render of the page against a mocked API.
     */
    const dumpStage = async (name: string, orderId: string) => {
      const dir = process.env.PG_DUMP_DIR;
      if (!dir) return;
      const fs = await import("node:fs");
      fs.mkdirSync(dir, { recursive: true });
      const o = await call("GET", `/api/orders/${orderId}`, { token: viewerTok });
      const p = await call("GET", `/api/orders/${orderId}/progress`, { token: viewerTok });
      const b = await call("GET", `/api/billing/orders/${orderId}`, { token: viewerTok });
      fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ order: o.body, progress: p.body, billing: b.body }, null, 2));
    };
    const dOf = (pr: any, domain: string) => (pr.domains ?? []).find((d: any) => d.domain === domain) ?? { steps: [] };
    const stepOf = (d: any, key: string) => (d.steps ?? []).find((s: any) => s.key === key) ?? {};
    const st = (d: any, key: string) => stepOf(d, key).state ?? "(none)";
    const nt = (d: any, key: string) => String(stepOf(d, key).note ?? "");
    const keys = (d: any) => (d.steps ?? []).map((s: any) => s.key).join(",");
    const states = (d: any) => (d.steps ?? []).map((s: any) => `${s.key}:${s.state}`).join(" ");
    const said = (pr: any, re: RegExp) => (pr.activity ?? []).some((a: any) => re.test(a.text));
    const show = (pr: any) => ({ live: pr.live, domains: (pr.domains ?? []).map((d: any) => ({ d: d.domain, phase: d.phase, steps: d.steps.map((s: any) => `${s.key}:${s.state}${s.note ? ` (${String(s.note).slice(0, 160)})` : ""}`) })), activity: (pr.activity ?? []).slice(0, 8).map((a: any) => `${a.tone}: ${a.text}`) });
    const STATES = new Set(["done", "running", "waiting", "failed", "todo", "skipped"]);
    const PHASES = new Set(["placing", "active", "cancelling", "cancelled", "failed"]);
    const TONES = new Set(["info", "success", "warning", "danger"]);
    const isIso = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v as string).toISOString() === v;
    /**
     * The contract's shape, exactly; every waiting or failed step has a note; live is true
     * exactly when a step runs or waits; activity newest first, at most 30.
     */
    const shape = (pr: any, tag: string) => {
      const problems: string[] = [];
      if (pr.status !== 200) problems.push(`status ${pr.status}: ${JSON.stringify(pr.error ?? null).slice(0, 600)}`);
      if (typeof pr.live !== "boolean") problems.push("live not a boolean");
      if (Object.keys(pr).filter((k) => k !== "status").sort().join() !== "activity,domains,live") problems.push(`top keys ${Object.keys(pr)}`);
      for (const d of pr.domains ?? []) {
        // (records 2026-12-07) each domain also lists its DNS records for Google mail
        if (Object.keys(d).sort().join() !== "domain,domainId,phase,poolId,poolName,records,steps") problems.push(`domain keys ${Object.keys(d)}`);
        if (!PHASES.has(d.phase)) problems.push(`phase ${d.phase}`);
        for (const s of d.steps ?? []) {
          if (Object.keys(s).sort().join() !== "at,key,label,note,state") problems.push(`step keys ${Object.keys(s)}`);
          if (!STATES.has(s.state)) problems.push(`state ${s.state}`);
          if (typeof s.label !== "string" || !s.label) problems.push(`label of ${s.key}`);
          if (s.at !== null && !isIso(s.at)) problems.push(`at of ${s.key}: ${s.at}`);
          if ((s.state === "waiting" || s.state === "failed") && !(typeof s.note === "string" && s.note.trim().length > 10)) problems.push(`no note on ${d.domain} ${s.key}:${s.state}`);
          if (s.note !== null && typeof s.note !== "string") problems.push(`note of ${s.key}`);
        }
      }
      // (records 2026-12-07) a record still pending (the sweep writes it within minutes) keeps the page live too
      const liveNow = (pr.domains ?? []).some(
        (d: any) => d.steps.some((s: any) => s.state === "running" || s.state === "waiting") || (["placing", "active"].includes(d.phase) && (d.records ?? []).some((r: any) => r.state === "pending")),
      );
      if (pr.live !== liveNow) problems.push(`live ${pr.live} but a step runs or waits (or a record is pending): ${liveNow}`);
      const acts = pr.activity ?? [];
      if (acts.length > 30) problems.push(`activity ${acts.length}`);
      for (let i = 0; i < acts.length; i++) {
        const a = acts[i];
        if (Object.keys(a).sort().join() !== "at,domain,text,tone") problems.push(`activity keys ${Object.keys(a)}`);
        if (!isIso(a.at) || !TONES.has(a.tone) || typeof a.text !== "string" || !a.text || (a.domain !== null && typeof a.domain !== "string")) problems.push(`activity item ${JSON.stringify(a)}`);
        if (i > 0 && acts[i - 1].at < a.at) problems.push("activity not newest first");
      }
      check(`${tag}: the answer has the contract's shape; waiting and failed steps say why; live matches the steps`, problems.length === 0, { problems, pr: show(pr) });
    };
    const audits = (targetId: string, eventType: string) => prisma.auditLog.findMany({ where: { targetId, eventType } });
    const { TASK_STEPS: STEPS } = await import(`${SRC}/modules/migrations/migrationKinds.ts`);

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG1. order progress: client B on a recycled pool of ours, created through the API: every stage of the placement");
    const P = await track(mkRecycledPool("pg-quartz", 3, { newTokenWait: 100000 }));
    const dom = "velnaxo-pg.test";
    zones.add(dom);
    const made = await call("POST", "/api/orders", {
      body: {
        newClient: { fullName: "Nora Whitfield", email: "nora-pg@clients.test" },
        subscriptionType: "Google Workspace Business Starter",
        paymentMethod: "manual",
        domains: [
          {
            domain: dom,
            adminAccountId: P.id,
            users: [
              { emailPrefix: "nora", fullName: "Nora Whitfield" },
              { emailPrefix: "liam", fullName: "Liam Park" },
              { emailPrefix: "ava", fullName: "Ava Reyes" },
            ],
          },
        ],
      },
    });
    check("setup: the order is created through the API on the pool picked (202)", made.status === 202 && !!made.body?.order?.id, made);
    const orderId: string = made.body?.order?.id;
    pgOrders.push({ order: { id: orderId }, ods: [] });
    const odRow = await prisma.orderDomain.findFirstOrThrow({ where: { orderId } });
    const userRows = await prisma.orderUser.findMany({ where: { orderId } });
    // users are created the client's admin first, then by address: nora, ava, then liam (who waits)
    const liam = userRows.find((u: any) => u.emailPrefix === "liam")!;

    // A. the setup job is queued
    let pr = await progress(orderId);
    let d = dOf(pr, dom);
    info("PG1 A", show(pr));
    shape(pr, "A");
    check(
      "A (job queued): one domain on the pool picked, placing; the 7 placement steps in order with the contract's labels",
      pr.domains.length === 1 && d.domainId === odRow.id && d.poolId === P.id && d.poolName === `Pool — ${P.sub}` && d.phase === "placing" &&
        keys(d) === "domain_added,dns_record,verified,admin_created,handed_over,users_created,ready" &&
        d.steps.map((s: any) => s.label).join("|") === "Domain added to the workspace|DNS record for Google published|Domain verified by Google|Client's admin created|Client's admin in charge, our admin removed|Other users created|Order active",
      d,
    );
    check("A: the first step runs (adding the domain), the rest are to come; live", st(d, "domain_added") === "running" && /Adding velnaxo-pg\.test/.test(nt(d, "domain_added")) && d.steps.slice(1).every((s: any) => s.state === "todo") && pr.live === true, states(d));
    check("A: admin_created names the client's admin", /nora@velnaxo-pg\.test/.test(nt(d, "admin_created")), nt(d, "admin_created"));
    check("A: activity: the order created (by whom), the setup started", said(pr, /^Order created by owner-qa@local$/) && said(pr, /^Setup started$/), pr.activity);

    // B. the job ran: the domain is in the workspace, its TXT record published; not verified yet
    await executeOrderProvisioning(orderId);
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1 B", show(pr));
    shape(pr, "B");
    check(
      "B (job ran): domain_added and dns_record done, with their times; verified waiting: Google checks every few minutes, usually within 10 minutes; live",
      st(d, "domain_added") === "done" && isIso(stepOf(d, "domain_added").at) && st(d, "dns_record") === "done" && isIso(stepOf(d, "dns_record").at) &&
        st(d, "verified") === "waiting" && /every few minutes; usually done within 10 minutes/.test(nt(d, "verified")) && pr.live === true,
      states(d),
    );
    check("B: the client's admin, the hand-over, the other users and the order still to come", ["admin_created", "handed_over", "users_created", "ready"].every((k) => st(d, k) === "todo"), states(d));
    check("B: the TXT record went to our fake Cloudflare, and its publishing is journaled once", cfCalls.filter((c) => c === `txt ${dom}`).length === 1 && (await audits(odRow.id, "order_domain.dns_record_published")).length === 1, { cfCalls, n: (await audits(odRow.id, "order_domain.dns_record_published")).length });
    check("B: addedAt is recorded on the domain", !!(await domRow(odRow.id)).addedAt);
    await dumpStage("1-verification-waiting", orderId);
    check("B: activity: the domain added to the workspace, the DNS record published through the DNS account", said(pr, /^velnaxo-pg\.test added to the pool's Google workspace$/) && said(pr, /^DNS record for Google published through Cloudflare \(Settings\) for velnaxo-pg\.test$/), pr.activity);

    // C. a sweep: Google has not verified the domain yet
    await sweepPendingVerifications();
    pr = await progress(orderId);
    d = dOf(pr, dom);
    shape(pr, "C");
    check("C (a sweep, Google not verified yet): verified still waiting; the TXT record found in Cloudflare is not journaled again", st(d, "verified") === "waiting" && (await domRow(odRow.id)).verificationStatus === "verifying" && (await audits(odRow.id, "order_domain.dns_record_published")).length === 1 && cfCalls.filter((c) => c === `txt ${dom}`).length === 1, { s: states(d), cfCalls });

    // D. Google verifies; nora and liam are created; the system waits until it can act through nora
    P.w.verifyOnInsert = true;
    await sweepPendingVerifications();
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1 D", show(pr));
    // PG_DUMP=1: the whole answer at this stage (a waiting placement), as the page gets it
    if (process.env.PG_DUMP) console.log(`DUMP  PG1 D ${JSON.stringify((({ status, ...rest }: any) => rest)(pr), null, 2)}`);
    shape(pr, "D");
    check("setup D: nora (super admin) and ava in Google, our admin still runs the pool, liam waits", P.w.users.get(`nora@${dom}`)?.isAdmin === true && P.w.users.has(`ava@${dom}`) && (await pool(P.id)).impersonationEmail === P.op && (await userRow(liam.id)).status === "pending", { g: gUsers(P.w), liam: (await userRow(liam.id)).errorMessage });
    check("D: verified done (at = verifiedAt); admin_created done: nora@velnaxo-pg.test, made super admin", st(d, "verified") === "done" && stepOf(d, "verified").at === (await domRow(odRow.id)).verifiedAt?.toISOString() && st(d, "admin_created") === "done" && nt(d, "admin_created") === "nora@velnaxo-pg.test, made super admin.", states(d));
    check(
      "D: handed_over WAITING: Google is still setting up the client's new admin (usually 2-3 minutes), then our admin is removed",
      st(d, "handed_over") === "waiting" && /Google is still setting up the client's new admin nora@velnaxo-pg\.test \(usually 2-3 minutes\)/.test(nt(d, "handed_over")) && new RegExp(`removes our admin ${rx(P.op)}`).test(nt(d, "handed_over")) && isIso(stepOf(d, "handed_over").at),
      stepOf(d, "handed_over"),
    );
    check("D: users_created to come after the hand-over: 1 of 2 created; ready to come; live", st(d, "users_created") === "todo" && /^1 of 2 created; the rest are created once the client's admin is in charge/.test(nt(d, "users_created")) && st(d, "ready") === "todo" && pr.live === true, stepOf(d, "users_created"));
    check("D: activity: Google verified the domain, nora created (the client's admin), made super admin, the wait for nora", said(pr, /^Google verified velnaxo-pg\.test$/) && said(pr, /^nora@velnaxo-pg\.test created \(the client's admin\)$/) && said(pr, /^nora@velnaxo-pg\.test made super admin$/) && said(pr, /^Waiting for Google to let the system act through the client's admin nora@velnaxo-pg\.test$/) && said(pr, /^ava@velnaxo-pg\.test created$/), pr.activity);
    await dumpStage("2-handover-waiting", orderId);
    check("D: activity items about the domain carry it", (pr.activity ?? []).filter((a: any) => /velnaxo-pg/.test(a.text)).every((a: any) => a.domain === dom), pr.activity);

    // E. Google lets the system act through nora: the hand-over deletes our admin; Google keeps its seat a while
    P.w.users.get(`nora@${dom}`)!.tokenWait = 0;
    P.w.newTokenWait = 0;
    const pgAdmin = google.admin;
    google.admin = (opts: any) => {
      const a = pgAdmin(opts);
      const del = a.users.delete;
      a.users.delete = async (p: any) => {
        const r = await del(p);
        if (lc(p?.userKey) === P.op) P.w.seats -= 1; // its seat is released later
        return r;
      };
      return a;
    };
    try {
      await sweepPendingVerifications();
    } finally {
      google.admin = pgAdmin;
    }
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1 E", show(pr));
    shape(pr, "E");
    check("setup E: handed over to nora, our admin deleted, liam waiting for a seat", (await pool(P.id)).impersonationEmail === `nora@${dom}` && !P.w.users.has(P.op) && holdKindOf((await userRow(liam.id)).errorMessage) === "seat", { imp: (await pool(P.id)).impersonationEmail, liam: (await userRow(liam.id)).errorMessage });
    check("E: handed_over done (the system works through nora; our admin removed), with its time", st(d, "handed_over") === "done" && nt(d, "handed_over") === `The system works through nora@${dom}; our admin ${P.op} was removed.` && isIso(stepOf(d, "handed_over").at), stepOf(d, "handed_over"));
    check(
      "E: users_created WAITING: 1 of 2 created, waiting for Google to release our admin's seat (usually 2-3 minutes); ready to come; live",
      st(d, "users_created") === "waiting" && /^1 of 2 created\. Waiting for Google to release our admin's seat \(usually 2-3 minutes\); checked every few minutes\.$/.test(nt(d, "users_created")) && st(d, "ready") === "todo" && pr.live === true,
      stepOf(d, "users_created"),
    );
    await dumpStage("3-handed-over-seat-wait", orderId);
    check("E: activity: the system now works through nora, our admin removed", said(pr, new RegExp(`^The system now works through the client's admin nora@velnaxo-pg\\.test; our admin removed$`)), pr.activity);

    // F. Google released the seat: ava is created, the order is active
    P.w.seats = 3;
    await sweepPendingVerifications();
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1 F", show(pr));
    shape(pr, "F");
    check("F (active): every step done, users 2 of 2, the order active; not live", d.phase === "active" && d.steps.every((s: any) => s.state === "done") && nt(d, "users_created") === "2 of 2 created." && pr.live === false && (await orderRow(orderId)).status === "active", states(d));
    check("F: every step has a time", d.steps.every((s: any) => isIso(s.at)), d.steps.map((s: any) => `${s.key}:${s.at}`));
    await dumpStage("4-active", orderId);
    check("F: activity: liam created; at most 30 items, newest first", said(pr, /^liam@velnaxo-pg\.test created$/) && pr.activity.length <= 30, pr.activity);

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG1c. order progress: the hand-back cancel of that order, step by step");
    const cancelled = await call("POST", `/api/orders/${orderId}/cancel`);
    check("setup: the cancel is accepted and queues a hand-back", cancelled.status === 200 && cancelled.body?.queued === 1, cancelled);
    const task = await prisma.migrationTask.findFirstOrThrow({ where: { orderDomainId: odRow.id } });
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1c G", show(pr));
    shape(pr, "G");
    check(
      "G (queued): phase cancelling; the hand-back's own 3 steps with their labels; the first waits (queued: starts within a minute), the rest to come; live",
      d.phase === "cancelling" && keys(d) === "restore_operator,remove_users,remove_client_domain" &&
        d.steps.map((s: any) => s.label).join("|") === STEPS.client_handback.map((s: any) => s.label).join("|") &&
        st(d, "restore_operator") === "waiting" && nt(d, "restore_operator") === "Queued: starts within a minute." && st(d, "remove_users") === "todo" && st(d, "remove_client_domain") === "todo" && pr.live === true,
      d,
    );
    check("G: activity: the cancel queued, the order cancelled by whom", said(pr, /^Cancel of velnaxo-pg\.test queued$/) && said(pr, /^Order cancelled by owner-qa@local$/), pr.activity);
    {
      // the runner claims the task and runs its first step (what the page sees meanwhile)
      const saved = task.steps;
      await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "running", steps: (saved as any[]).map((s, i) => (i === 0 ? { ...s, status: "running" } : s)) } });
      const prR = await progress(orderId);
      shape(prR, "G running");
      check("G: while the runner works on a step it shows running; live", st(dOf(prR, dom), "restore_operator") === "running" && prR.live === true, states(dOf(prR, dom)));
      await dumpStage("5-cancel-running", orderId);
      await prisma.migrationTask.update({ where: { id: task.id }, data: { status: "pending", steps: saved as any } });
    }

    // H. our admin is created again, but Google does not let the system act through it yet
    P.w.newTokenWait = 1;
    const rH = await executeTask(task.id);
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1c H", show(pr));
    shape(pr, "H");
    check("H (waiting for Google): restore_operator waiting, the note says our admin is created and what it waits for; live", rH === "waiting" && st(d, "restore_operator") === "waiting" && /waiting until Google lets the system act through it/.test(nt(d, "restore_operator")) && pr.live === true, { rH, step: stepOf(d, "restore_operator") });
    await dumpStage("6-cancel-waiting-google", orderId);
    check("H: activity: a seat freed for our admin (the workspace was full), our admin being created", said(pr, /deleted to free a seat for our admin$/) && said(pr, new RegExp(`^Creating our admin ${rx(P.op)}$`)), pr.activity);

    // I. our admin works now; deleting the client's users fails once (an attempt is used)
    P.w.newTokenWait = 0;
    for (const u of P.w.users.values()) u.tokenWait = 0;
    const left = [...P.w.users.keys()].find((e) => e.endsWith(`@${dom}`) && e !== `nora@${dom}`)!;
    P.w.failNext.set(`users.delete:${left}`, 50);
    const rI = await executeTask(task.id);
    P.w.failNext.delete(`users.delete:${left}`);
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1c I", show(pr));
    shape(pr, "I");
    check("I: restore_operator done (with when and what it did); remove_users WAITING after a failed attempt: attempt 1 did not work, tried again in about 2 minutes, with Google's reason; live", rI === "waiting" && st(d, "restore_operator") === "done" && isIso(stepOf(d, "restore_operator").at) && !!nt(d, "restore_operator") && st(d, "remove_users") === "waiting" && /^Attempt 1 did not work; tried again in about 2 minutes\. .*TEST: forced failure/.test(nt(d, "remove_users")) && pr.live === true, { rI, steps: d.steps });
    check("I: activity: our admin is back in charge; the step done", said(pr, new RegExp(`^Our admin ${rx(P.op)} is back in charge$`)) && said(pr, /^Bring our admin back \(acting as the client's admin\): done$/), pr.activity);

    // J. the users go; Google still counts them, so it refuses to remove the domain for now
    const pgAdmin2 = google.admin;
    let refusals = 1;
    google.admin = (opts: any) => {
      const a = pgAdmin2(opts);
      const del0 = a.domains.delete;
      a.domains.delete = async (p: any) => {
        if (refusals > 0 && lc(p.domainName) === dom) {
          refusals -= 1;
          throw apiErr(400, "A user still exists in the domain to be deleted.", "invalid");
        }
        return del0(p);
      };
      return a;
    };
    let rJ = "";
    try {
      rJ = await executeTask(task.id);
    } finally {
      google.admin = pgAdmin2;
    }
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1c J", show(pr));
    shape(pr, "J");
    check("J: remove_users done; remove_client_domain WAITING: Google has not finished deleting the users yet (a few minutes), tried again shortly; live", rJ === "waiting" && refusals === 0 && st(d, "remove_users") === "done" && st(d, "remove_client_domain") === "waiting" && /Google has not finished deleting the users of velnaxo-pg\.test yet/.test(nt(d, "remove_client_domain")) && pr.live === true, { rJ, steps: d.steps });
    check("J: activity: Google did not remove the domain yet", said(pr, /^Google did not remove velnaxo-pg\.test yet/), pr.activity);

    // K. finished
    const rK = await runTaskUntilDone(task.id, 4);
    pr = await progress(orderId);
    d = dOf(pr, dom);
    info("PG1c K", show(pr));
    shape(pr, "K");
    check("K (finished): phase cancelled; every step done, with times; not live", rK.task.status === "succeeded" && d.phase === "cancelled" && d.steps.every((s: any) => s.state === "done" && isIso(s.at)) && pr.live === false, { outcomes: rK.outcomes, steps: d.steps });
    await dumpStage("7-cancelled", orderId);
    check("K: activity: the domain removed, the pool available again", said(pr, /^velnaxo-pg\.test removed from the workspace$/) && said(pr, /^Pool available for a new client again$/), pr.activity);
    check("K: the order's ordinary GET still answers", (await call("GET", `/api/orders/${orderId}`, { token: viewerTok })).status === 200);

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG2. order progress: a user Google refuses; Retry runs it again");
    {
      const P2 = await track(mkRecycledPool("pg-refuse", 4));
      const dom2 = "pg-refuse-client.test";
      const O2 = await order(P2, [{ domain: dom2, users: ["kim", "kai"] }]);
      P2.w.failNext.set(`users.insert:kai@${dom2}`, 1);
      await executeOrderProvisioning(O2.order.id);
      let p2 = await progress(O2.order.id);
      let d2 = dOf(p2, dom2);
      info("PG2 failed", { show: show(p2), order: (await orderRow(O2.order.id)).status });
      shape(p2, "PG2 failed");
      check("a refused user: phase failed; users_created FAILED: 0 of 1 created, Google refused kai with its reason, press Retry failed users; not live", d2.phase === "failed" && st(d2, "users_created") === "failed" && /^0 of 1 created\. 1 failed: Google refused kai@pg-refuse-client\.test: TEST: forced failure of users\.insert:kai@pg-refuse-client\.test\. Press Retry failed users\.$/.test(nt(d2, "users_created")) && st(d2, "handed_over") === "done" && st(d2, "ready") === "todo" && p2.live === false, d2.steps);
      check("activity: kai not created, with the reason (danger)", (p2.activity ?? []).some((a: any) => a.tone === "danger" && /^kai@pg-refuse-client\.test not created: TEST: forced failure/.test(a.text)), p2.activity);
      const retried = await call("POST", `/api/orders/${O2.order.id}/retry`);
      p2 = await progress(O2.order.id);
      d2 = dOf(p2, dom2);
      shape(p2, "PG2 retry queued");
      check("Retry pressed (the job queued): users_created runs again, the last failure kept in the note; live", retried.status === 200 && st(d2, "users_created") === "running" && /^Trying again\. Last time: 0 of 1 created/.test(nt(d2, "users_created")) && p2.live === true, d2.steps);
      check("activity: Retry pressed, by whom", said(p2, /^Retry pressed by owner-qa@local$/), p2.activity);
      await executeOrderProvisioning(O2.order.id);
      p2 = await progress(O2.order.id);
      d2 = dOf(p2, dom2);
      shape(p2, "PG2 done");
      check("the job ran again: kai created, every step done; not live", d2.steps.every((s: any) => s.state === "done") && p2.live === false, d2.steps);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG2b. order progress: the hand-over could not delete our admin yet; a user waits for its seat");
    {
      const P9 = await track(mkRecycledPool("pg-stubborn", 3));
      const dom9 = "pg-stubborn-client.test";
      P9.w.failNext.set(`users.delete:${P9.op}`, 2);
      const O9 = await order(P9, [{ domain: dom9, users: ["fay", "fio", "fox"] }]);
      await executeOrderProvisioning(O9.order.id);
      let p9 = await progress(O9.order.id);
      let d9 = dOf(p9, dom9);
      info("PG2b", show(p9));
      shape(p9, "PG2b");
      check("setup: the pool runs through fay, our admin still in Google (its removal pending), fox waits", (await pool(P9.id)).impersonationEmail === `fay@${dom9}` && (await pool(P9.id)).operatorRemovalPending === true && P9.w.users.has(P9.op), { imp: (await pool(P9.id)).impersonationEmail });
      check("handed_over WAITING: the system works through fay; our admin is still being removed (tried again every few minutes), with the last try", st(d9, "handed_over") === "waiting" && new RegExp(`^The system works through fay@pg-stubborn-client\\.test now\\. Our admin ${rx(P9.op)} is still being removed to free its seat \\(tried again every few minutes\\)\\. Last try: `).test(nt(d9, "handed_over")), stepOf(d9, "handed_over"));
      check("users_created WAITING: 1 of 2 created, waiting until our admin is removed to free its seat; live", st(d9, "users_created") === "waiting" && new RegExp(`^1 of 2 created\\. Waiting until our admin ${rx(P9.op)} is removed to free its seat; tried again every few minutes\\.$`).test(nt(d9, "users_created")) && p9.live === true, stepOf(d9, "users_created"));
      check("activity: removing our admin is tried again every few minutes", said(p9, /^The system now works through the client's admin fay@pg-stubborn-client\.test; removing our admin is tried again every few minutes$/) || said(p9, /^Our admin \S+ not removed yet; tried again every few minutes$/), p9.activity);
      {
        // unpaid meanwhile: the sweeps create no waiting user for a suspended order
        const was = (await orderRow(O9.order.id)).status;
        await prisma.order.update({ where: { id: O9.order.id }, data: { status: "suspended" } });
        const ps = await progress(O9.order.id);
        const ds = dOf(ps, dom9);
        shape(ps, "PG2b suspended");
        check("a suspended order: users_created is not waiting (users are created once billing lifts the hold); the hand-over still finishes by itself", st(ds, "users_created") === "todo" && /\(billing\): users are created once billing lifts that\.$/.test(nt(ds, "users_created")) && st(ds, "handed_over") === "waiting", ds.steps);
        await prisma.order.update({ where: { id: O9.order.id }, data: { status: was } });
      }
      await sweepPendingVerifications();
      p9 = await progress(O9.order.id);
      d9 = dOf(p9, dom9);
      shape(p9, "PG2b done");
      check("the sweep removes our admin and creates fox: every step done; not live", d9.steps.every((s: any) => s.state === "done") && p9.live === false, d9.steps);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG3. order progress: verification (DNS by hand, Verify now failing, Cloudflare not set up, 3-day window, Cloudflare refusing, Google refusing the domain)");
    {
      // (a) the domain's DNS is not in our Cloudflare account: the TXT record goes in by hand
      const P3 = await track(mkRecycledPool("pg-hand", 3));
      const dom3 = "pg-hand-client.test";
      const O3 = await order(P3, [{ domain: dom3, users: ["hana", "hugo"], addToGoogle: false }]);
      await executeOrderProvisioning(O3.order.id);
      let p3 = await progress(O3.order.id);
      let d3 = dOf(p3, dom3);
      info("PG3a", show(p3));
      shape(p3, "PG3a");
      check("(a) DNS by hand: dns_record WAITING: not in our Cloudflare account, add the record by hand, Google checks every few minutes; verified waiting for it; live", st(d3, "domain_added") === "done" && st(d3, "dns_record") === "waiting" && /^pg-hand-client\.test's DNS is in none of our DNS accounts \(Settings → DNS accounts\), so the TXT record shown on this page has to be added by hand at the domain's DNS provider\. Google checks for it every few minutes\.$/.test(nt(d3, "dns_record")) && st(d3, "verified") === "waiting" && /once the TXT record is in place/.test(nt(d3, "verified")) && p3.live === true, d3.steps);
      check("(a) journaled once (not_published, no_zone); activity says the record has to be added by hand", (await audits(O3.ods[0]!.od.id, "order_domain.dns_record_not_published")).length === 1 && said(p3, /^pg-hand-client\.test's DNS is in none of our DNS accounts: the TXT record has to be added by hand$/), p3.activity);
      await sweepPendingVerifications();
      check("(a) a sweep does not journal it again", (await audits(O3.ods[0]!.od.id, "order_domain.dns_record_not_published")).length === 1);

      // (b) staff press Verify now; Google does not find the record
      const svBefore = google.siteVerification;
      google.siteVerification = (opts: any) => {
        const a = svBefore(opts);
        a.webResource.insert = async () => {
          throw apiErr(400, "The necessary verification token could not be found on your site.", "verificationNotConfirmed");
        };
        return a;
      };
      let v: any;
      try {
        v = await call("POST", `/api/orders/domains/${O3.ods[0]!.od.id}/verify`);
      } finally {
        google.siteVerification = svBefore;
      }
      p3 = await progress(O3.order.id);
      d3 = dOf(p3, dom3);
      shape(p3, "PG3b");
      check("(b) Verify now failed: verified still waiting, the note gives the last check (record not found yet); live", v.status === 200 && v.body?.ok === false && st(d3, "verified") === "waiting" && /Last check: DNS TXT record not found yet/.test(nt(d3, "verified")) && p3.live === true, { v: v.body, step: stepOf(d3, "verified") });
      check("(b) activity: Verify now by whom, with what Google said", said(p3, /^Verify now by owner-qa@local: DNS TXT record not found yet/), p3.activity);

      // (c) Cloudflare not set up in Settings: nothing checks by itself, staff act (not live)
      await cfSettings(false);
      p3 = await progress(O3.order.id);
      d3 = dOf(p3, dom3);
      shape(p3, "PG3c");
      check("(c) no Cloudflare: dns_record FAILED (add the record by hand, then press Verify now); verified to come (press Verify now); not live", st(d3, "dns_record") === "failed" && /^No DNS account is set up \(Settings → DNS accounts\), so the system can't publish it: add the TXT record shown on this page at pg-hand-client\.test's DNS provider, then press Verify now\.$/.test(nt(d3, "dns_record")) && st(d3, "verified") === "todo" && /press Verify now once the TXT record is in place/.test(nt(d3, "verified")) && p3.live === false, d3.steps);
      await cfSettings(true);

      // (d) 3 days on, Google never verified it: the sweep stopped checking (not live)
      await prisma.orderDomain.update({ where: { id: O3.ods[0]!.od.id }, data: { createdAt: new Date(Date.now() - 4 * 86400_000) } });
      p3 = await progress(O3.order.id);
      d3 = dOf(p3, dom3);
      shape(p3, "PG3d");
      check("(d) past 3 days: verified FAILED: Google has not verified it within 3 days, the system stopped checking, press Verify now; not live", st(d3, "verified") === "failed" && /^Google has not verified pg-hand-client\.test within 3 days, so the system stopped checking it\. Check the TXT record at the domain's DNS provider, then press Verify now\./.test(nt(d3, "verified")) && st(d3, "dns_record") === "todo" && p3.live === false, d3.steps);

      // (e) Cloudflare refuses the record
      const P4 = await track(mkRecycledPool("pg-cferr", 3));
      const dom4 = "pg-cferr-client.test";
      zones.add(dom4);
      refuseTxt.add(dom4);
      const O4 = await order(P4, [{ domain: dom4, users: ["cora"], addToGoogle: false }]);
      await executeOrderProvisioning(O4.order.id);
      const p4 = await progress(O4.order.id);
      const d4 = dOf(p4, dom4);
      info("PG3e", show(p4));
      shape(p4, "PG3e");
      // DNS accounts (2026-12-07): the sweep asks Google even when the record could not be published
      // (the record may have been added by hand), so verified is waiting, not to come.
      check("(e) Cloudflare refused the record: dns_record WAITING with Cloudflare's reason, tried again every few minutes; verified waiting; live", st(d4, "dns_record") === "waiting" && /^The TXT record could not be published \(Cloudflare API error \(403\): 10000: Authentication error\); tried again every few minutes\.$/.test(nt(d4, "dns_record")) && st(d4, "verified") === "waiting" && p4.live === true, d4.steps);
      check("(e) activity: the DNS record could not be published, with Cloudflare's reason", said(p4, /^The DNS record for pg-cferr-client\.test could not be published: Cloudflare API error \(403\)/), p4.activity);

      // (f) Google refuses to add the domain to the workspace
      const P5 = await track(mkRecycledPool("pg-addfail", 3));
      const dom5 = "pg-addfail-client.test";
      const O5 = await order(P5, [{ domain: dom5, users: ["finn"], addToGoogle: false }]);
      P5.w.failNext.set(`domains.insert:${dom5}`, 1);
      await executeOrderProvisioning(O5.order.id);
      const p5 = await progress(O5.order.id);
      const d5 = dOf(p5, dom5);
      info("PG3f", show(p5));
      shape(p5, "PG3f");
      check("(f) Google refused the domain: phase failed; domain_added FAILED with Google's reason, fix it and press Retry; the rest to come; not live", d5.phase === "failed" && st(d5, "domain_added") === "failed" && /^Google did not add pg-addfail-client\.test: TEST: forced failure of domains\.insert:pg-addfail-client\.test\. Fix that, then press Retry\.$/.test(nt(d5, "domain_added")) && st(d5, "verified") === "todo" && p5.live === false, d5.steps);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG4. order progress: an order on an old pool has no hand-over step");
    {
      const L = await track(mkLegacyPool("pg-legacy", 4));
      const domL = "pg-legacy-client.test";
      const OL = await order(L, [{ domain: domL, users: ["lia", "leo"] }]);
      await executeOrderProvisioning(OL.order.id);
      const pl = await progress(OL.order.id);
      const dl = dOf(pl, domL);
      info("PG4", show(pl));
      shape(pl, "PG4");
      check("old pool: the steps without the hand-over, all done; admin_created names lia, made super admin; not live", keys(dl) === "domain_added,dns_record,verified,admin_created,users_created,ready" && dl.steps.every((s: any) => s.state === "done") && nt(dl, "admin_created") === "lia@pg-legacy-client.test, made super admin." && dl.phase === "active" && pl.live === false, dl.steps);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG5. order progress: a cancel done at once (our admin still runs the pool, the placement waiting)");
    {
      const P6 = await track(mkRecycledPool("pg-inline", 3, { newTokenWait: 100000 }));
      const dom6 = "pg-inline-client.test";
      const O6 = await order(P6, [{ domain: dom6, users: ["ivy", "ian"] }]);
      await executeOrderProvisioning(O6.order.id);
      const before = dOf(await progress(O6.order.id), dom6);
      check("setup: the hand-over is waiting for Google", st(before, "handed_over") === "waiting", states(before));
      const r: any = await cancelOrderDomain(O6.ods[0]!.od.id, actor);
      const p6 = await progress(O6.order.id);
      const d6 = dOf(p6, dom6);
      info("PG5", show(p6));
      shape(p6, "PG5");
      check("cancelled at once (no task): phase cancelled; one done step 'Users and domain removed' at removedAt; not live", !r.deferred && d6.phase === "cancelled" && keys(d6) === "removed" && d6.steps[0].label === "Users and domain removed" && st(d6, "removed") === "done" && stepOf(d6, "removed").at === (await domRow(O6.ods[0]!.od.id)).removedAt?.toISOString() && p6.live === false, { r, d6 });

      // (integration 2026-12-04) the pool is offered again and a next client is placed on it:
      // the pool's journal from then on is about that client, not this cancelled order
      check("setup: the pool is offered again after the cancel (pool_available)", (await events(P6.id, "pool_available")).length >= 1, (await events(P6.id)).map((e: any) => e.eventType));
      const dom6b = "pg-inline-next.test";
      const O6b = await order(P6, [{ domain: dom6b, users: ["zed", "zoe"] }]);
      await executeOrderProvisioning(O6b.order.id);
      const after = await progress(O6.order.id);
      shape(after, "PG5 next client");
      info("PG5 after a next client", show(after));
      check(
        "a next client placed on the pool: the cancelled order's activity leaves that client out (no zed/zoe, its own 'Pool taken' only); its step unchanged",
        !said(after, /pg-inline-next|zed@|zoe@/) && (after.activity ?? []).filter((a: any) => /^Pool taken for this order/.test(a.text)).length === 1 && JSON.stringify(dOf(after, dom6).steps) === JSON.stringify(d6.steps),
        after.activity,
      );
      const nextPr = await progress(O6b.order.id);
      shape(nextPr, "PG5 the next client's order");
      check(
        "the next client's order shows its own placement (the pool taken, zed made super admin) and nothing of the cancelled order",
        said(nextPr, /^Pool taken for this order/) && said(nextPr, /^zed@pg-inline-next\.test made super admin$/) && !said(nextPr, /pg-inline-client|ivy@|ian@/),
        nextPr.activity,
      );
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG7. order progress: a hand-back that fails (the workspace no longer grants our API access)");
    {
      const P7 = await track(mkRecycledPool("pg-hbfail", 3));
      const dom7 = "pg-hbfail-client.test";
      const O7 = await order(P7, [{ domain: dom7, users: ["dee"] }]);
      await executeOrderProvisioning(O7.order.id);
      check("setup: handed over to dee", (await pool(P7.id)).impersonationEmail === `dee@${dom7}`);
      P7.w.dwd = false;
      const r: any = await cancelOrderDomain(O7.ods[0]!.od.id, actor);
      const outs: string[] = [];
      for (let i = 0; i < 8; i++) {
        const o = await executeTask(r.migrationTaskId);
        outs.push(o);
        if (o === "failed") break;
      }
      const p7 = await progress(O7.order.id);
      const d7 = dOf(p7, dom7);
      info("PG7", { outs, show: show(p7) });
      shape(p7, "PG7");
      check("a failed hand-back: phase cancelling; restore_operator FAILED with why and what to do (press Retry on the Migrations page); the rest to come; not live", outs.at(-1) === "failed" && d7.phase === "cancelling" && st(d7, "restore_operator") === "failed" && /domain-wide delegation|API access/i.test(nt(d7, "restore_operator")) && /press Retry on the Migrations page\.$/.test(nt(d7, "restore_operator")) && st(d7, "remove_users") === "todo" && p7.live === false, { outs, steps: d7.steps });
      check("activity: our admin could not be brought back (danger)", (p7.activity ?? []).some((a: any) => a.tone === "danger" && /^Our admin could not be brought back yet/.test(a.text)), p7.activity);
      P7.w.dwd = true;
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG8. order progress: 404, auth, the poll is not rate limited, a handful of queries, the hold reasons");
    {
      const nf = await call("GET", "/api/orders/00000000-0000-0000-0000-00000000dead/progress", { token: viewerTok });
      check("an order that does not exist: 404 NOT_FOUND", nf.status === 404 && nf.body?.error === "NOT_FOUND", nf);
      const anon = await call("GET", `/api/orders/${orderId}/progress`, { token: null });
      check("no token: 401", anon.status === 401, anon);
      const ip = "10.99.0.1";
      const codes: number[] = [];
      for (let i = 0; i < 40; i++) codes.push((await call("GET", `/api/orders/${orderId}/progress`, { token: viewerTok, ip })).status);
      check("40 polls in a minute from one address: all answered (not counted by the write limit of /api/orders)", codes.every((c) => c === 200), codes);
      const ip2 = "10.99.0.2";
      const plain: number[] = [];
      for (let i = 0; i < 32; i++) plain.push((await call("GET", `/api/orders/${orderId}`, { token: viewerTok, ip: ip2 })).status);
      check("control: other reads under /api/orders still count (the 31st of a minute gets 429)", plain.slice(0, 30).every((c) => c === 200) && plain.slice(30).every((c) => c === 429), plain);
      // a handful of queries per poll
      if (typeof (prisma as any).$use === "function") {
        let counting = false;
        let n = 0;
        (prisma as any).$use(async (params: any, next: any) => {
          if (counting) n++;
          return next(params);
        });
        counting = true;
        await getOrderProgress(orderId);
        counting = false;
        info("queries for one progress read", n);
        // DNS accounts (2026-12-07) added the account check and each domain's account: 8.
        check("one progress read is a handful of queries (8)", n > 0 && n <= 8, n);
      } else info("prisma.$use not available: query count not checked");
      check("hold reasons read back: a task on the pool, our admin left behind, Google not read", holdKindOf("A cancel on this pool is bringing our admin back right now; this user is created after that (tried again every few minutes).") === "task" && holdKindOf("Our admin s-patel@x.test is still in the workspace and holds a seat; the system is removing it") === "operator_removal" && holdKindOf("Google could not be read through our admin s@x: boom. Tried again every few minutes.") === "google" && holdKindOf("The cancel of a.test on this pool stopped (migration task 1234abcd, failed), and no user ...") === "task_stopped" && holdKindOf("something else") === null && holdKindOf(null) === null);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // (review 2026-12-04, truthful states #1) the domain's newest migration task is shown
    // only while it tells where the cancel stands: not once the domain was dealt with
    // another way after the task stopped
    section("PG9. order progress: a hand-back that stopped, then the domain cancelled again by hand: the stopped task is not shown as where the cancel stands");
    {
      const P9 = await track(mkRecycledPool("pg-stale", 4));
      const dom9 = "pg-stale-client.test";
      const O9 = await order(P9, [{ domain: dom9, users: ["sam", "sue"] }]);
      const od9 = O9.ods[0]!.od.id;
      await executeOrderProvisioning(O9.order.id);
      check("setup: handed over to sam", (await pool(P9.id)).impersonationEmail === `sam@${dom9}`, (await pool(P9.id)).impersonationEmail);
      // the client made its own domain the workspace primary: the hand-back stops once our admin is back
      for (const x of P9.w.domains.values()) x.isPrimary = x.domainName === dom9;
      const r9: any = await cancelOrderDomain(od9, actor);
      const t9 = await runTaskUntilDone(r9.migrationTaskId, 10);
      let p9 = await progress(O9.order.id);
      let d9 = dOf(p9, dom9);
      info("PG9 task stopped", show(p9));
      shape(p9, "PG9 stopped");
      check(
        "setup + control: the hand-back stopped at remove_users (the client's domain is primary): phase cancelling, remove_users FAILED with what to do (Retry on the Migrations page); not live",
        t9.task.status === "failed" && d9.phase === "cancelling" && st(d9, "restore_operator") === "done" && st(d9, "remove_users") === "failed" && /primary domain/.test(nt(d9, "remove_users")) && /press Retry on the Migrations page\.$/.test(nt(d9, "remove_users")) && st(d9, "remove_client_domain") === "todo" && p9.live === false,
        { outcomes: t9.outcomes, err: t9.task.errorMessage, steps: d9.steps },
      );

      // staff make our sub-domain the primary again and press Cancel domain (not Retry): the
      // cancel runs at once through our admin, and Google refuses the removal this time
      for (const x of P9.w.domains.values()) x.isPrimary = x.domainName === P9.sub;
      const pgAdmin9 = google.admin;
      google.admin = (opts: any) => {
        const a = pgAdmin9(opts);
        const del0 = a.domains.delete;
        a.domains.delete = async (p: any) => {
          if (lc(p.domainName) === dom9) throw apiErr(400, "TEST: domain removal refused", "invalid");
          return del0(p);
        };
        return a;
      };
      let again: any;
      try {
        again = await cancelOrderDomain(od9, actor).catch((e: any) => ({ threw: String(e?.message ?? e) }));
      } finally {
        google.admin = pgAdmin9;
      }
      p9 = await progress(O9.order.id);
      d9 = dOf(p9, dom9);
      info("PG9 refused again", { again, show: show(p9) });
      shape(p9, "PG9 refused");
      check(
        "EXPECTED (review #1): Google refused the newer removal: one FAILED step with Google's newer reason (Not finished: remove domain: …; cancel the domain again), not the stopped task's older failure; not live",
        /TEST: domain removal refused/.test(String(again?.threw ?? "")) && (await domRow(od9)).status === "cancelling" && d9.phase === "cancelling" && keys(d9) === "removed" && st(d9, "removed") === "failed" && /^Not finished: remove domain: TEST: domain removal refused/.test(nt(d9, "removed")) && /Cancel the domain again\.$/.test(nt(d9, "removed")) && p9.live === false,
        { again, steps: d9.steps },
      );

      // pressed again: removed
      const done9: any = await cancelOrderDomain(od9, actor).catch((e: any) => ({ threw: String(e?.message ?? e) }));
      const row9 = await domRow(od9);
      p9 = await progress(O9.order.id);
      d9 = dOf(p9, dom9);
      info("PG9 removed", { done9, show: show(p9), activity: p9.activity?.length });
      shape(p9, "PG9 removed");
      check(
        "EXPECTED (review #1): removed by the cancel pressed again: phase cancelled; one DONE step 'Users and domain removed' at removedAt (not the stopped task's red step and a step never started); not live",
        done9?.ok === true && row9.status === "cancelled" && !!row9.removedAt && d9.phase === "cancelled" && keys(d9) === "removed" && st(d9, "removed") === "done" && stepOf(d9, "removed").at === row9.removedAt?.toISOString() && p9.live === false,
        { done9, steps: d9.steps },
      );
      check(
        "the activity still tells the hand-back's stop, then the domain removed and the pool offered again",
        said(p9, /^Delete the client's users: stopped$/) && said(p9, /^pg-stale-client\.test removed from the workspace$/) && said(p9, /^Pool available for a new client again$/),
        p9.activity,
      );
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // (review 2026-12-04, truthful states #2) a cancel done at once works under the pool's
    // lock from before it marks the domain until it ends: once nothing holds the lock, a
    // domain still marked as being cancelled (no task, no error) is a cancel that stopped
    section("PG10. order progress: a cancel done at once that stopped half way (the pool's lock lost): not shown as running for ever");
    {
      const { withRedisLock: lockFor } = await import(`${SRC}/lib/redisLock.ts`);
      const P10 = await track(mkRecycledPool("pg-halt", 3, { newTokenWait: 100000 }));
      const dom10 = "pg-halt-client.test";
      const O10 = await order(P10, [{ domain: dom10, users: ["tia", "tom"] }]);
      const od10 = O10.ods[0]!.od.id;
      await executeOrderProvisioning(O10.order.id);
      const before10 = dOf(await progress(O10.order.id), dom10);
      check("setup: the hand-over is waiting for Google (our admin runs the pool)", st(before10, "handed_over") === "waiting" && (await pool(P10.id)).impersonationEmail === P10.op, states(before10));
      // Redis loses the pool's lock while the cancel deletes the client's first user: the
      // cancel stops before its next change, the domain left marked as being cancelled
      const lockKey = `pool-lock:${P10.id}`;
      const pgAdmin10 = google.admin;
      let lostOnce = false;
      google.admin = (opts: any) => {
        const a = pgAdmin10(opts);
        const del0 = a.users.delete;
        a.users.delete = async (p: any) => {
          try {
            return await del0(p);
          } finally {
            if (!lostOnce && lc(p.userKey).endsWith(`@${dom10}`)) {
              lostOnce = true;
              await redis.del(lockKey);
            }
          }
        };
        return a;
      };
      let stopped: any;
      try {
        stopped = await cancelOrderDomain(od10, actor).catch((e: any) => ({ threw: String(e?.message ?? e) }));
      } finally {
        google.admin = pgAdmin10;
      }
      const row10 = await domRow(od10);
      const tasks10 = await prisma.migrationTask.count({ where: { orderDomainId: od10 } });
      const users10 = await usersOf(od10);
      let p10 = await progress(O10.order.id);
      let d10 = dOf(p10, dom10);
      info("PG10 stopped", { stopped, status: row10.status, err: row10.verifyLastError, tasks10, users: users10.map((u: any) => [u.email, u.status]), show: show(p10) });
      shape(p10, "PG10 stopped");
      check(
        "setup: the cancel stopped half way: answered busy; the domain left cancelling with no task and no error; a user left",
        lostOnce && /Another job is working on this pool/.test(String(stopped?.threw ?? "")) && row10.status === "cancelling" && !row10.verifyLastError && tasks10 === 0 && users10.some((u: any) => u.status !== "deleted") && users10.some((u: any) => u.status === "deleted"),
        { stopped, row: { status: row10.status, err: row10.verifyLastError }, tasks10, users: users10.map((u: any) => [u.email, u.status]) },
      );
      check(
        "EXPECTED (review #2): nothing works on it now: one FAILED step (the cancel stopped before it finished; cancel the domain again); not live, so not 'running' for ever",
        d10.phase === "cancelling" && keys(d10) === "removed" && st(d10, "removed") === "failed" && /stopped before it finished/.test(nt(d10, "removed")) && /Cancel the domain again\.$/.test(nt(d10, "removed")) && p10.live === false,
        d10.steps,
      );

      // while a cancel works on the pool (it holds the pool's lock) the same state reads as
      // running; a placement's old error left on the domain (Google's last verification
      // answer) is not the cancel's
      await prisma.orderDomain.update({ where: { id: od10 }, data: { verifyLastError: "TEST: Google could not find the TXT record" } });
      const held: any = await lockFor(lockKey, async () => progress(O10.order.id), { waitMs: 2000 });
      const dh = held.acquired ? dOf(held.value, dom10) : { steps: [] };
      info("PG10 running", held.acquired ? show(held.value) : held);
      if (held.acquired) shape(held.value, "PG10 running");
      check(
        "while a job holds the pool's lock: the step RUNNING (removing the users and the domain); live; a placement's old error is not shown as the cancel's",
        held.acquired && st(dh, "removed") === "running" && /^Removing the users and the domain/.test(nt(dh, "removed")) && held.value.live === true && !/TXT record/.test(nt(dh, "removed")),
        dh.steps,
      );
      p10 = await progress(O10.order.id);
      d10 = dOf(p10, dom10);
      check(
        "the lock released (nothing works on it): stopped, cancel the domain again; the placement's old error is not given as the reason",
        st(d10, "removed") === "failed" && /stopped before it finished/.test(nt(d10, "removed")) && !/TXT record/.test(nt(d10, "removed")) && p10.live === false,
        d10.steps,
      );

      // Redis away (the client waits for ever): the look gives up within a moment and can't
      // tell, so the step reads as before the review (running); an error reads the same
      const ownExists = Object.prototype.hasOwnProperty.call(redis, "exists");
      const exists0 = (redis as any).exists;
      const away = async (fake: () => Promise<number>) => {
        // only the look at this pool's lock: other users of the shared client go on as usual
        (redis as any).exists = (key: unknown, ...rest: unknown[]) => (key === lockKey ? fake() : exists0.call(redis, key, ...rest));
        const t0 = Date.now();
        try {
          return { pr: await progress(O10.order.id), ms: Date.now() - t0 };
        } finally {
          if (ownExists) (redis as any).exists = exists0;
          else delete (redis as any).exists;
        }
      };
      const hang = await away(() => new Promise<number>(() => {}));
      const boom = await away(() => Promise.reject(new Error("TEST: Redis refused")));
      check(
        "Redis not answering, or failing: the progress still answers within a moment (the look gives up after half a second); can't tell, so the step reads running as before",
        hang.pr.status === 200 && hang.ms < 3000 && st(dOf(hang.pr, dom10), "removed") === "running" && boom.pr.status === 200 && st(dOf(boom.pr, dom10), "removed") === "running" && (await progress(O10.order.id)).status === 200,
        { hangMs: hang.ms, hang: dOf(hang.pr, dom10).steps, boom: dOf(boom.pr, dom10).steps },
      );

      // pressed again: the cancel finishes
      const fin10: any = await cancelOrderDomain(od10, actor).catch((e: any) => ({ threw: String(e?.message ?? e) }));
      const rowF = await domRow(od10);
      p10 = await progress(O10.order.id);
      d10 = dOf(p10, dom10);
      info("PG10 finished", { fin10, show: show(p10) });
      shape(p10, "PG10 finished");
      check(
        "Cancel the domain again: removed; phase cancelled; one done step at removedAt; not live",
        fin10?.ok === true && rowF.status === "cancelled" && d10.phase === "cancelled" && keys(d10) === "removed" && st(d10, "removed") === "done" && stepOf(d10, "removed").at === rowF.removedAt?.toISOString() && p10.live === false,
        { fin10, steps: d10.steps },
      );
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // (review 2026-12-04, truthful states #1) a hand-back that stopped at its LAST step
    // after removing the domain itself (securing our admin failed) still tells where the
    // cancel stands; once the pool is offered again (Finish cancel), that stop is history
    section("PG11. order progress: a hand-back stopped at its last step (securing our admin failed), then Finish cancel");
    {
      const P11 = await track(mkRecycledPool("pg-secure", 4));
      const dom11 = "pg-secure-client.test";
      const O11 = await order(P11, [{ domain: dom11, users: ["ada", "abe"] }]);
      const od11 = O11.ods[0]!.od.id;
      await executeOrderProvisioning(O11.order.id);
      check("setup: handed over to ada", (await pool(P11.id)).impersonationEmail === `ada@${dom11}`, (await pool(P11.id)).impersonationEmail);
      // our admin comes back first (the client's domain being primary stops the hand-back right after)
      for (const x of P11.w.domains.values()) x.isPrimary = x.domainName === dom11;
      const r11: any = await cancelOrderDomain(od11, actor);
      await executeTask(r11.migrationTaskId);
      const op11 = (await pool(P11.id)).impersonationEmail;
      for (const x of P11.w.domains.values()) x.isPrimary = x.domainName === P11.sub;
      // Google keeps refusing our admin's new password (a 504), so securing it fails every time
      P11.w.failNext.set(`users.update:${op11}`, 100);
      (P11.w.failCode ??= new Map()).set(`users.update:${op11}`, 504);
      const t11 = await runTaskUntilDone(r11.migrationTaskId, 12);
      const row11 = await domRow(od11);
      let p11 = await progress(O11.order.id);
      let d11 = dOf(p11, dom11);
      info("PG11 stopped at the last step", { op11, outcomes: t11.outcomes, err: t11.task.errorMessage, show: show(p11) });
      shape(p11, "PG11 stopped");
      check(
        "control: the hand-back removed the domain, then stopped at its last step (securing failed): the task's steps, the last one FAILED with why (the pool is not offered yet); not live",
        op11.endsWith(`@${P11.sub}`) && t11.task.status === "failed" && row11.status === "cancelled" && !!row11.removedAt && d11.phase === "cancelled" && keys(d11) === "restore_operator,remove_users,remove_client_domain" && st(d11, "remove_users") === "done" && st(d11, "remove_client_domain") === "failed" && /not offered to new clients yet/.test(nt(d11, "remove_client_domain")) && p11.live === false,
        { op11, outcomes: t11.outcomes, err: t11.task.errorMessage, dom: [row11.status, row11.removedAt], steps: d11.steps },
      );

      // Google takes the password again; staff press Finish cancel
      P11.w.failNext.delete(`users.update:${op11}`);
      P11.w.failCode?.delete(`users.update:${op11}`);
      const fin11: any = await cancelOrderDomain(od11, actor).catch((e: any) => ({ threw: String(e?.message ?? e) }));
      const pool11 = await pool(P11.id);
      p11 = await progress(O11.order.id);
      d11 = dOf(p11, dom11);
      info("PG11 finished", { fin11, show: show(p11) });
      shape(p11, "PG11 finished");
      check(
        "EXPECTED (review #1): Finish cancel offered the pool again, so the stopped last step is history: one DONE step 'Users and domain removed' at removedAt; not live",
        fin11?.finished === true && pool11.isPlaceholder === true && !!pool11.idleSince && d11.phase === "cancelled" && keys(d11) === "removed" && st(d11, "removed") === "done" && stepOf(d11, "removed").at === row11.removedAt?.toISOString() && p11.live === false,
        { fin11, pool: [pool11.isPlaceholder, pool11.idleSince], steps: d11.steps },
      );
      check("the activity keeps the stop, then the pool offered again", said(p11, /^Remove client domain \+ finalize cancel: stopped$/) && said(p11, /^Pool available for a new client again$/), p11.activity);
    }

    // ═══════════════════════════════════════════════════════════════════════════
    section("PG6. order progress: a pool_recycle task (client A): queued, a failed attempt, failed, Retry, finished");
    {
      const fx = await recycleFixtures();
      try {
        const C = await mkClientPool("pg-acme", { users: ["boss", "amy"], seats: 3 });
        const cod = C.ods.get(C.domain)!;
        const r: any = await cancelOrderDomain(cod.id, actor);
        let pc = await progress(C.order.id);
        let dc = dOf(pc, C.domain);
        info("PG6 queued", show(pc));
        shape(pc, "PG6 queued");
        check("queued: phase cancelling; the recycle's own 5 steps with their labels; the first waits (queued); live", dc.phase === "cancelling" && keys(dc) === "prepare,make_primary,bring_operator,clear_client,remove_client_domains" && dc.steps.map((s: any) => s.label).join("|") === STEPS.pool_recycle.map((s: any) => s.label).join("|") && st(dc, "prepare") === "waiting" && nt(dc, "prepare") === "Queued: starts within a minute." && pc.live === true, dc.steps);
        recycleState().swapMode = "blocked";
        // until the browser's refusal used an attempt (preparing our sub-domain may wait first)
        for (let i = 0; i < 4; i++) {
          await executeTask(r.migrationTaskId);
          if ((await prisma.migrationTask.findUniqueOrThrow({ where: { id: r.migrationTaskId } })).attempts >= 1) break;
        }
        pc = await progress(C.order.id);
        dc = dOf(pc, C.domain);
        shape(pc, "PG6 attempt");
        check("a failed attempt: prepare done; make_primary WAITING: attempt 1 did not work, tried again in about 2 minutes, with the reason; live", st(dc, "prepare") === "done" && st(dc, "make_primary") === "waiting" && /^Attempt 1 did not work; tried again in about 2 minutes\. Sign-in blocked/.test(nt(dc, "make_primary")) && pc.live === true, dc.steps);
        const outs: string[] = [];
        for (let i = 0; i < 8; i++) {
          const o = await executeTask(r.migrationTaskId);
          outs.push(o);
          if (o === "failed") break;
        }
        pc = await progress(C.order.id);
        dc = dOf(pc, C.domain);
        shape(pc, "PG6 failed");
        check("attempts used up: make_primary FAILED, the reason and 'press Retry on the Migrations page'; not live", outs.at(-1) === "failed" && st(dc, "make_primary") === "failed" && /Sign-in blocked.*press Retry on the Migrations page\.$/.test(nt(dc, "make_primary")) && pc.live === false, { outs, steps: dc.steps });
        await retryMigrationTask(r.migrationTaskId);
        pc = await progress(C.order.id);
        dc = dOf(pc, C.domain);
        shape(pc, "PG6 retry");
        check("Retry pressed: make_primary queued again (waiting, with what failed last time); live", st(dc, "make_primary") === "waiting" && /^Queued again after: Sign-in blocked/.test(nt(dc, "make_primary")) && pc.live === true, dc.steps);
        recycleState().swapMode = "ok";
        const res = await runTaskUntilDone(r.migrationTaskId, 10);
        pc = await progress(C.order.id);
        dc = dOf(pc, C.domain);
        info("PG6 done", show(pc));
        shape(pc, "PG6 done");
        check("finished: phase cancelled; all 5 steps done; not live; activity: the recycle queued, the pool available", res.task.status === "succeeded" && dc.phase === "cancelled" && dc.steps.every((s: any) => s.state === "done") && pc.live === false && said(pc, /^Recycle of the client's workspace queued$/) && said(pc, /^Pool available for a new client again$/), { outcomes: res.outcomes, steps: dc.steps, activity: pc.activity });
      } finally {
        await fx.off();
      }
    }
  } catch (e) {
    check("PG the order progress sections ran to the end", false, String((e as Error)?.stack ?? e).slice(0, 1500));
  } finally {
    for (const f of cleanups.reverse()) await Promise.resolve(f()).catch(() => {});
    if (pgPools.length > 0) await prisma.adminAccount.updateMany({ where: { id: { in: pgPools } }, data: { status: "decommissioned" } });
    for (const m of pgOrders) await retire(m);
  }
}
