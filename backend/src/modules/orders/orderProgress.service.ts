import type { OrderStatus } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { NotFoundError } from "../../lib/errors.js";
import { HANDOVER_WAIT_EVENTS, poolLockHeldNow } from "../admins/poolHandover.service.js";
import { isRecycledPool, operatorOnSubdomain, ourOperatorEmail, recycledSubdomain, runsAsClientAdmin } from "../admins/poolOperator.js";
import { visibleSteps } from "../migrations/migrationKinds.js";
import { ADD_BUSY_NOTE, BILLING_HOLD_STATUSES, CLOSED_ORDER_STATUSES, holdKindOf, type HoldKind } from "./orderProvisioningEngine.js";
import { DNS_RECORD_NOT_PUBLISHED, DNS_RECORD_PUBLISHED } from "./domainVerify.service.js";
import { describeAccount, dnsAccountRef, isDnsConfigured } from "../../lib/dns/index.js";
import { SWEEP_WINDOW_MS } from "./domainAutoVerify.service.js";
import {
  DNS_RECORD_ADDED,
  DNS_RECORD_CONFLICT,
  DNS_RECORD_EXISTS,
  DNS_RECORD_FAILED,
  progressRecord,
  sortRecords,
  type ProgressRecord,
} from "./domainRecords.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// An order's progress, for its page while it is set up or cancelled (GET
// /api/orders/:id/progress): per domain, the steps with what is done, what runs now,
// what it waits for and why, and what comes next; and the newest things that happened.
// Read from the database (the order, its domains and users, its pools' journal since the
// order was created, its domains' migration tasks, its audit entries, whether a DNS
// account is set up) and, for a cancel done at once, whether a job holds the pool's lock
// (one look in Redis); never from Google or a DNS provider, so the page can ask every few
// seconds.
//
// Placement (a recycled pool of ours; other pools leave out what does not apply):
//   domain_added   the domain is in the pool's workspace (addedAt)
//   dns_record     its TXT record for Google is published through a DNS account (the
//                  journal publishVerificationTxt keeps), or has to be added by hand
//   verified       Google verified the domain (the domain-verify sweep, every 3 minutes)
//   admin_created  the client's admin (the domain's first user) created, made super admin
//   handed_over    the system works through the client's admin, our admin is removed
//                  (recycled pools only: the pool row and its journal)
//   users_created  the other users, n of m (a user waits with the reason holdBack gave it)
//   ready          the order is active
// Cancel: the steps of the domain's migration task (a hand-back or a pool recycle) while
// that task tells where the cancel stands, or one step for a cancel done at once.
//
// Records (a new order domain being placed or active): its DNS records for Google mail
// (verification TXT, MX, SPF, DMARC: domainRecords.service.ts), each with its state.
// One more query for all of them. A record still pending keeps the page live while the
// domain-verify sweep would write it (an open domain up to 3 days old).
// ─────────────────────────────────────────────────────────────────────────────

export type StepState = "done" | "running" | "waiting" | "failed" | "todo" | "skipped";

export interface ProgressStep {
  key: string;
  label: string;
  state: StepState;
  /** when it was done (or last changed) */
  at: string | null;
  /** what it waits for and roughly how long, or the error and what to do */
  note: string | null;
}

export type DomainPhase = "placing" | "active" | "cancelling" | "cancelled" | "failed";

export interface DomainProgress {
  domainId: string;
  domain: string;
  poolId: string | null;
  poolName: string | null;
  phase: DomainPhase;
  steps: ProgressStep[];
  /** the domain's DNS records for Google mail (none for a cancel, or a domain the client already had) */
  records: ProgressRecord[];
}

export type ActivityTone = "info" | "success" | "warning" | "danger";

export interface ActivityItem {
  at: string;
  text: string;
  tone: ActivityTone;
  domain: string | null;
}

export interface OrderProgress {
  /** a step runs or waits: the page asks again in a few seconds */
  live: boolean;
  domains: DomainProgress[];
  /** newest first */
  activity: ActivityItem[];
}

const LABEL = {
  domain_added: "Domain added to the workspace",
  dns_record: "DNS record for Google published",
  verified: "Domain verified by Google",
  admin_created: "Client's admin created",
  handed_over: "Client's admin in charge, our admin removed",
  users_created: "Other users created",
  ready: "Order active",
  removed: "Users and domain removed",
} as const;

type StepKey = keyof typeof LABEL;

const MAX_ACTIVITY = 30;

// ── reading ──────────────────────────────────────────────────────────────────

function loadOrder(id: string) {
  return prisma.order.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      createdAt: true,
      domains: {
        orderBy: { domain: "asc" },
        select: {
          id: true,
          domain: true,
          status: true,
          verificationStatus: true,
          verificationToken: true,
          verifiedAt: true,
          verifyLastError: true,
          addedAt: true,
          removedAt: true,
          createdAt: true,
          adminAccountId: true,
          dnsAccount: { select: { id: true, label: true, provider: true } },
          adminAccount: {
            select: {
              id: true,
              displayName: true,
              impersonationEmail: true,
              consoleEmail: true,
              isPlaceholder: true,
              placeholderEmail: true,
              placeholderDomain: true,
              idleSince: true,
              operatorGoogleId: true,
              operatorRemovalPending: true,
            },
          },
          users: {
            select: {
              id: true,
              email: true,
              emailPrefix: true,
              isWorkspaceAdmin: true,
              status: true,
              errorMessage: true,
              provisionedAt: true,
              deletedAt: true,
              updatedAt: true,
            },
          },
          records: {
            select: { kind: true, type: true, name: true, value: true, priority: true, state: true, note: true, addedAt: true, checkedAt: true },
          },
        },
      },
    },
  });
}

type LoadedOrder = NonNullable<Awaited<ReturnType<typeof loadOrder>>>;
type Dom = LoadedOrder["domains"][number];
type Pool = NonNullable<Dom["adminAccount"]>;
type User = Dom["users"][number];

interface PoolEvent {
  adminAccountId: string;
  eventType: string;
  clientLabel: string | null;
  adminEmail: string | null;
  detail: string | null;
  createdAt: Date;
}

interface Task {
  id: string;
  status: string;
  steps: unknown;
  errorMessage: string | null;
  attempts: number;
  orderDomainId: string | null;
  orderDomainIds: string[];
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

interface StoredStep {
  key: string;
  label: string;
  status: "pending" | "running" | "waiting" | "done" | "failed";
  message?: string;
  at?: string;
}

interface Audit {
  eventType: string;
  actorEmail: string | null;
  targetType: string | null;
  targetId: string | null;
  targetLabel: string | null;
  payload: unknown;
  createdAt: Date;
}

/** What every domain's steps are read from. */
interface Ctx {
  order: { id: string; status: OrderStatus; createdAt: Date };
  now: number;
  /** a DNS account (or the legacy Settings key) is set up: the sweep publishes records */
  dnsOn: boolean;
  /** the journal of each pool since the order was created, about this order, newest first */
  events: Map<string, PoolEvent[]>;
  /** each domain's newest migration task */
  tasks: Map<string, Task>;
  audits: Audit[];
  /**
   * whether a job holds the pool's lock now, read only for a pool with a domain marked as
   * being cancelled that no task or error explains (null: Redis did not answer)
   */
  lockHeld: Map<string, boolean | null>;
}

export async function getOrderProgress(orderId: string): Promise<OrderProgress> {
  const order = await loadOrder(orderId);
  if (!order) throw new NotFoundError("Order");
  const poolIds = [...new Set(order.domains.flatMap((d) => (d.adminAccountId ? [d.adminAccountId] : [])))];
  const domainIds = order.domains.map((d) => d.id);
  const userIds = order.domains.flatMap((d) => d.users.map((u) => u.id));
  // the journal is read from a moment before the order was created (clock granularity)
  const since = new Date(order.createdAt.getTime() - 1000);

  const [events, tasks, audits, dnsOn] = await Promise.all([
    poolIds.length === 0
      ? Promise.resolve([] as PoolEvent[])
      : prisma.adminPoolEvent.findMany({
          where: { adminAccountId: { in: poolIds }, createdAt: { gte: since } },
          orderBy: { createdAt: "desc" },
          take: 300,
          select: { adminAccountId: true, eventType: true, clientLabel: true, adminEmail: true, detail: true, createdAt: true },
        }),
    poolIds.length === 0
      ? Promise.resolve([] as Task[])
      : prisma.migrationTask.findMany({
          where: {
            adminAccountId: { in: poolIds },
            OR: [{ orderDomainId: { in: domainIds } }, { orderDomainIds: { hasSome: domainIds } }],
          },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            status: true,
            steps: true,
            errorMessage: true,
            attempts: true,
            orderDomainId: true,
            orderDomainIds: true,
            createdAt: true,
            updatedAt: true,
            finishedAt: true,
          },
        }),
    prisma.auditLog.findMany({
      where: {
        OR: [
          { targetType: "order", targetId: order.id },
          { targetType: "order_domain", targetId: { in: domainIds } },
          ...(userIds.length > 0 ? [{ targetType: "order_user", targetId: { in: userIds } }] : []),
        ],
      },
      orderBy: { createdAt: "desc" },
      take: 300,
      select: { eventType: true, actorEmail: true, targetType: true, targetId: true, targetLabel: true, payload: true, createdAt: true },
    }),
    isDnsConfigured(),
  ]);

  const newestTask = new Map<string, Task>();
  for (const t of tasks) {
    for (const id of new Set([...(t.orderDomainId ? [t.orderDomainId] : []), ...t.orderDomainIds])) {
      if (!newestTask.has(id)) newestTask.set(id, t);
    }
  }
  const poolEvents = eventsAboutOrder(order, events);

  // A cancel done at once holds its pool's lock from before it marks the domain as being
  // cancelled until it ends (cancelDomainNow): for a domain so marked that no task or
  // error explains, whether a job holds that lock now tells a cancel still running from
  // one that stopped.
  const lockPools = new Set<string>();
  for (const d of order.domains) {
    if (d.status !== "cancelling" || !d.adminAccountId || cancelError(d)) continue;
    const task = newestTask.get(d.id);
    if (task && taskTellsCancel(task, d, poolEvents.get(d.adminAccountId) ?? [])) continue;
    lockPools.add(d.adminAccountId);
  }
  const lockHeld = new Map(await Promise.all([...lockPools].map(async (id) => [id, await poolLockHeldNow(id)] as const)));

  const ctx: Ctx = {
    order: { id: order.id, status: order.status, createdAt: order.createdAt },
    now: Date.now(),
    dnsOn,
    events: poolEvents,
    tasks: newestTask,
    audits,
    lockHeld,
  };

  const domains = order.domains.map((d) => domainProgress(d, ctx));
  const live = domains.some((d) => d.steps.some((s) => s.state === "running" || s.state === "waiting")) || order.domains.some((d) => recordsPending(d, ctx));
  return { live, domains, activity: activityOf(order, ctx) };
}

/**
 * The journal entries of the order's pools that are about this order: on a recycled pool
 * (one client at a time) every entry since the order was created, except those naming
 * another domain; on another pool, only those naming one of the order's domains or
 * an account on one. Once every domain of the order on a pool is removed and the pool is
 * offered again (pool_available), what the pool's journal says after that is about the
 * next client, not this order.
 */
function eventsAboutOrder(order: LoadedOrder, events: PoolEvent[]): Map<string, PoolEvent[]> {
  const names = new Set(order.domains.map((d) => norm(d.domain)));
  const pools = new Map(order.domains.flatMap((d) => (d.adminAccount ? [[d.adminAccount.id, d.adminAccount] as const] : [])));
  const ends = new Map<string, number>();
  for (const poolId of pools.keys()) {
    const removed = order.domains.filter((d) => d.adminAccountId === poolId).map((d) => d.removedAt?.getTime() ?? null);
    if (removed.some((t) => t === null)) continue;
    const last = Math.max(...(removed as number[]));
    // the oldest pool_available at or after the last removal (`events` is newest first;
    // a second of slack for clock granularity)
    const freed = events.filter((e) => e.adminAccountId === poolId && e.eventType === "pool_available" && e.createdAt.getTime() >= last - 1000).at(-1);
    if (freed) ends.set(poolId, freed.createdAt.getTime());
  }
  const out = new Map<string, PoolEvent[]>();
  for (const e of events) {
    const pool = pools.get(e.adminAccountId);
    if (!pool) continue;
    const end = ends.get(e.adminAccountId);
    if (end !== undefined && e.createdAt.getTime() > end) continue;
    const sub = recycledSubdomain(pool);
    const label = e.clientLabel ? norm(e.clientLabel) : null;
    const about = label
      ? names.has(label) || label === sub
      : sub !== null || (!!e.adminEmail && names.has(domainOf(e.adminEmail)));
    if (!about) continue;
    out.set(e.adminAccountId, [...(out.get(e.adminAccountId) ?? []), e]);
  }
  return out;
}

// ── one domain ───────────────────────────────────────────────────────────────

function domainProgress(d: Dom, x: Ctx): DomainProgress {
  const base = {
    domainId: d.id,
    domain: d.domain,
    poolId: d.adminAccount?.id ?? null,
    poolName: d.adminAccount?.displayName ?? null,
  };
  const closedOrder = CLOSED_ORDER_STATUSES.includes(x.order.status);
  if (d.status === "cancelled") return { ...base, phase: "cancelled", steps: cancelSteps(d, x), records: [] };
  if (d.status === "cancelling") return { ...base, phase: "cancelling", steps: cancelSteps(d, x), records: [] };
  // the order is cancelled but this domain was not (a legacy pool Google refused, say)
  if (closedOrder) return { ...base, phase: "failed", steps: cancelSteps(d, x), records: [] };
  const phase: DomainPhase = d.status === "active" ? "active" : d.status === "failed" ? "failed" : "placing";
  return { ...base, phase, steps: placementSteps(d, x, phase), records: sortRecords(d.records).map(progressRecord) };
}

/** A record of the domain still pending that the domain-verify sweep will write (sweepDomainRecords' domains). */
function recordsPending(d: Dom, x: Ctx): boolean {
  return (
    ["pending_provision", "provisioning", "active"].includes(d.status) &&
    d.removedAt === null &&
    !CLOSED_ORDER_STATUSES.includes(x.order.status) &&
    x.now - d.createdAt.getTime() < SWEEP_WINDOW_MS &&
    d.records.some((r) => r.state === "pending")
  );
}

function placementSteps(d: Dom, x: Ctx, phase: DomainPhase): ProgressStep[] {
  const pool = d.adminAccount;
  const events = pool ? (x.events.get(pool.id) ?? []) : [];
  const live = creationOrder(d.users.filter((u) => u.status !== "deleted"));
  const admin = live.find((u) => u.isWorkspaceAdmin) ?? null;
  const others = live.filter((u) => u !== admin);
  const verified = d.verificationStatus === "verified";
  const provisioning = x.order.status === "provisioning";
  const inWindow = x.now - d.createdAt.getTime() < SWEEP_WINDOW_MS;
  const handsOver = !!pool && !!admin && isRecycledPool(pool);
  const dns = newestDnsEntry(d.id, x.audits);

  const steps: ProgressStep[] = [];
  const add = (key: StepKey, state: StepState, note: string | null = null, at: Date | string | null = null) =>
    steps.push({ key, label: LABEL[key], state, at: iso(at), note });

  // 1. the domain in the pool's workspace
  const addFailed = d.status === "failed" && /^add domain:/i.test(d.verifyLastError ?? "");
  const addBusy = d.verifyLastError === ADD_BUSY_NOTE;
  const added =
    !!d.addedAt ||
    verified ||
    d.users.some((u) => u.provisionedAt !== null) ||
    // a domain set up before addedAt was kept for every add: the run went past the add
    (!addFailed && !addBusy && !provisioning && d.status === "pending_provision" && ["pending_dns", "verifying"].includes(d.verificationStatus));
  if (!pool) add("domain_added", "failed", "This domain has no admin pool, so the system has no workspace to add it to.");
  else if (added) add("domain_added", "done", null, d.addedAt);
  else if (addFailed) add("domain_added", "failed", withRetry(`Google did not add ${d.domain}: ${(d.verifyLastError ?? "").replace(/^add domain:\s*/i, "")}`));
  else if (addBusy) add("domain_added", "waiting", "Another job was working on this pool; the domain is added on the next try, within a few minutes.");
  else add("domain_added", "todo");

  // 2. the TXT record Google reads to verify the domain. The domain-verify sweep (every 3
  //    minutes, for domains up to 3 days old, only with a DNS account set up or chosen for
  //    the domain) publishes it and asks Google; otherwise nothing happens until staff act
  //    (not live).
  const published = dns?.eventType === DNS_RECORD_PUBLISHED;
  const byHand = dns?.eventType === DNS_RECORD_NOT_PUBLISHED && dns.reason === "no_zone";
  const dnsError = dns?.eventType === DNS_RECORD_NOT_PUBLISHED && dns.reason === "error";
  const dnsOn = x.dnsOn || !!d.dnsAccount;
  const swept = inWindow && dnsOn;
  // the domain's DNS account by name: the one chosen for it (or found and kept), else the
  // one the newest journal entry names
  const chosen = d.dnsAccount ? describeAccount(dnsAccountRef(d.dnsAccount)) : null;
  const via = chosen ?? dns?.account ?? null;
  // the sweep works only on a domain that is in its pool's workspace and not failed
  const blocked = !pool || addFailed;
  const handNote = chosen
    ? `${d.domain}'s DNS zone is not in ${chosen}, the DNS account this domain uses, so the TXT record shown on this page has to be added by hand at the domain's DNS provider.`
    : `${d.domain}'s DNS is in none of our DNS accounts (Settings → DNS accounts), so the TXT record shown on this page has to be added by hand at the domain's DNS provider.`;
  // no account named: the resolver could not tell which account holds the zone
  const refused = via
    ? `${via} did not take the record (${dns?.error ?? "an error"})`
    : `The TXT record could not be published (${dns?.error ?? "an error"})`;
  if (verified || published) add("dns_record", "done", published ? `Published through ${dns.account ?? via ?? "our DNS account"}.` : null, published ? dns.at : null);
  else if (blocked) add("dns_record", "todo");
  else if (!d.verificationToken) {
    if (added && !provisioning && pool) {
      add("dns_record", "failed", `Google gave no TXT record for ${d.domain} (asking for it failed). Press Retry to ask again.`);
    } else add("dns_record", "todo");
  } else if (!dnsOn) {
    add("dns_record", "failed", `No DNS account is set up (Settings → DNS accounts), so the system can't publish it: add the TXT record shown on this page at ${d.domain}'s DNS provider, then press Verify now.`);
  } else if (byHand) {
    if (swept) add("dns_record", "waiting", `${handNote} Google checks for it every few minutes.`, dns.at);
    else add("dns_record", "todo", `${handNote} Then press Verify now.`, dns.at);
  } else if (dnsError) {
    if (swept) add("dns_record", "waiting", `${refused}; tried again every few minutes.`, dns.at);
    else add("dns_record", "failed", withRetry(refused), dns.at);
  } else if (swept) add("dns_record", "running", `Publishing the TXT record through ${via ?? "our DNS accounts"} (within a few minutes).`);
  else add("dns_record", "todo");

  // 3. Google verifies the domain
  const lastCheck = d.verifyLastError && !addFailed && !addBusy ? ` Last check: ${d.verifyLastError}` : "";
  if (verified) add("verified", "done", null, d.verifiedAt);
  else if (blocked || !d.verificationToken || !added) add("verified", "todo");
  else if (!inWindow) {
    add("verified", "failed", `Google has not verified ${d.domain} within 3 days, so the system stopped checking it. Check the TXT record at the domain's DNS provider, then press Verify now.${lastCheck}`);
  } else if (!dnsOn) {
    add("verified", "todo", `Without a DNS account (Settings → DNS accounts) the system does not check by itself: press Verify now once the TXT record is in place.${lastCheck}`);
  } else if (dnsError) {
    // the sweep asks Google even when the record could not be published
    add("verified", "waiting", `Google checks every few minutes and verifies the domain once the TXT record is in place (also when it is added by hand).${lastCheck}`);
  } else if (byHand) {
    add("verified", "waiting", `Google checks every few minutes and verifies the domain once the TXT record is in place.${lastCheck}`);
  } else add("verified", "waiting", `Google checks the DNS record every few minutes; usually done within 10 minutes.${lastCheck}`);

  // 4. the client's admin
  const adminKind = admin ? holdKindOf(admin.errorMessage) : null;
  const adminInGoogle = !!admin && (admin.status === "active" || (admin.status === "pending" && adminKind === "admin_ready"));
  if (admin) {
    const granted =
      events.some((e) => e.eventType === "admin_granted" && same(e.adminEmail, admin.email)) ||
      x.audits.some((a) => a.eventType === "order_user.granted_admin" && a.targetId === admin.id);
    if (admin.status === "active") add("admin_created", "done", `${admin.email}${granted ? ", made super admin" : ""}.`, admin.provisionedAt);
    else if (admin.status === "failed") add("admin_created", "failed", failedNote(admin), admin.updatedAt);
    else if (adminKind === "admin_ready") add("admin_created", "done", `${admin.email} is created in Google${granted ? " and made super admin" : ""}.`);
    else if (adminKind) add("admin_created", "waiting", `${admin.email}: ${holdNote(adminKind, admin, pool, events)}`, admin.updatedAt);
    else if (verified) add("admin_created", "running", `Creating ${admin.email} and making it super admin.`);
    else add("admin_created", "todo", `${admin.email} is created once Google has verified the domain.`);
  }

  // 5. the hand-over (a recycled pool of ours)
  let handedOver = !handsOver;
  if (handsOver && pool && admin) {
    const step = handOverStep(pool, admin, adminInGoogle, live, events, provisioning);
    handedOver = step.state === "done" || (step.state === "waiting" && runsAsClientAdmin(pool));
    add("handed_over", step.state, step.note, step.at);
  }

  // 6. the other users
  if (others.length > 0) {
    const created = others.filter((u) => u.status === "active");
    const pending = others.filter((u) => u.status === "pending");
    const failed = others.filter((u) => u.status === "failed");
    const count = `${created.length} of ${others.length} created`;
    const failedPart = failed.length > 0 ? ` ${failed.length} failed: ${failedNote(failed[0]!)}` : "";
    if (created.length === others.length) add("users_created", "done", `${count}.`, latest(created.map((u) => u.provisionedAt)));
    else if (pending.length > 0) {
      const held = pending.find((u) => u.errorMessage) ?? null;
      const kind = held ? holdKindOf(held.errorMessage) : null;
      if (!held) {
        if (verified && (adminInGoogle || !admin)) add("users_created", "running", `${count}; creating the rest.${failedPart}`);
        else add("users_created", "todo", created.length > 0 ? `${count}.` : null);
      } else if ((kind === "handover" || kind === "admin_ready") && !handedOver) {
        add("users_created", "todo", `${count}; the rest are created once the client's admin is in charge.${failedPart}`);
      } else if (kind === "task_stopped") {
        add("users_created", "failed", `${count}. ${held.errorMessage}`, held.updatedAt);
      } else add("users_created", "waiting", `${count}. ${holdNote(kind, held, pool, events)}${failedPart}`, held.updatedAt);
    } else add("users_created", "failed", `${count}.${failedPart}`, latest(failed.map((u) => u.updatedAt)));
  }

  // 7. the order active
  if (d.status === "active") {
    if (x.order.status === "active") add("ready", "done", null, latest(live.map((u) => u.provisionedAt)));
    else if (BILLING_HOLD_STATUSES.includes(x.order.status)) {
      add("ready", "todo", `This domain is set up, but the order is ${x.order.status.replace(/_/g, " ")} (billing), so it is not active.`);
    } else add("ready", "todo", "This domain is set up; the order turns active once its other domains are.");
  } else add("ready", "todo");

  // An unpaid (suspended) order: the sweeps create no waiting user for it until billing
  // lifts the hold (a domain is still verified, and a pool still handed over, by itself).
  if (BILLING_HOLD_STATUSES.includes(x.order.status)) {
    for (const s of steps) {
      if ((s.key === "admin_created" || s.key === "users_created") && (s.state === "waiting" || s.state === "running")) {
        s.state = "todo";
        s.note = `${s.note ? `${s.note} ` : ""}The order is ${x.order.status.replace(/_/g, " ")} (billing): users are created once billing lifts that.`;
      }
    }
  }

  // While a setup run is queued or runs (Create order, Retry), the first open step is what it works on.
  if (provisioning && phase !== "active") {
    const open = steps.find((s) => s.state !== "done" && s.state !== "skipped");
    if (open && (open.state === "todo" || open.state === "failed")) {
      open.note = open.state === "failed" && open.note ? `Trying again. Last time: ${open.note}` : (open.note ?? runningNote(open.key as StepKey, d));
      open.state = "running";
    }
  }
  return steps;
}

/** The hand-over step of a recycled pool (see the file header). */
function handOverStep(
  pool: Pool,
  admin: User,
  adminInGoogle: boolean,
  users: User[],
  events: PoolEvent[],
  provisioning: boolean,
): { state: StepState; note: string | null; at: Date | null } {
  const operator = ourOperatorEmail(pool) ?? "our admin";
  if (runsAsClientAdmin(pool)) {
    const done = newest(events, ["operator_handed_over", "operator_removed"]);
    if (pool.operatorRemovalPending) {
      const refused = newest(events, ["operator_remove_failed"]);
      const last = refused && (!done || refused.createdAt >= done.createdAt) && refused.detail ? ` Last try: ${clip(refused.detail, 300)}` : "";
      return {
        state: "waiting",
        note: `The system works through ${pool.impersonationEmail} now. Our admin ${operator} is still being removed to free its seat (tried again every few minutes).${last}`,
        at: done?.createdAt ?? null,
      };
    }
    return { state: "done", note: `The system works through ${pool.impersonationEmail}; our admin ${operator} was removed.`, at: done?.createdAt ?? null };
  }
  if (!operatorOnSubdomain(pool)) return { state: "todo", note: null, at: null };
  if (!adminInGoogle) {
    return { state: "todo", note: `Once ${admin.email} works, the system switches to it and removes our admin ${operator}.`, at: null };
  }
  // a cancel or recycle running on the pool holds the hand-over back
  const taskHeld = users.find((u) => u.status === "pending" && ["task", "task_stopped"].includes(holdKindOf(u.errorMessage) ?? ""));
  if (taskHeld) {
    const stopped = holdKindOf(taskHeld.errorMessage) === "task_stopped";
    return {
      state: stopped ? "failed" : "waiting",
      note: stopped ? taskHeld.errorMessage : "A cancel or recycle is running on this pool; the hand-over waits until it has finished.",
      at: taskHeld.updatedAt,
    };
  }
  const wait = newest(events, HANDOVER_WAIT_EVENTS);
  if (wait?.eventType === "client_admin_waiting") {
    return {
      state: "waiting",
      note: `Google is still setting up the client's new admin ${admin.email} (usually 2-3 minutes). Checked every few minutes; then the system switches to it and removes our admin ${operator}.`,
      at: wait.createdAt,
    };
  }
  if (wait?.eventType === "handover_reverted") {
    return {
      state: "waiting",
      note: `The system works through our admin ${operator} again: it could not act through the client's admin right after the hand-over. The pool is handed to a working admin of the client on a later try (every few minutes).`,
      at: wait.createdAt,
    };
  }
  // With every user created, the sweep hands a pool over by itself only once our admin's
  // Google id is known (a placement of an earlier version); users still pending are placed
  // again by the sweep, which records it.
  if (!pool.operatorGoogleId && !provisioning && !users.some((u) => u.status === "pending")) {
    return { state: "failed", note: `The hand-over does not start by itself for this pool (its placement began in an earlier version): press Retry.`, at: null };
  }
  const why = users.find((u) => u.status === "pending" && holdKindOf(u.errorMessage) === "handover");
  return {
    state: "running",
    note: why?.errorMessage ? clip(why.errorMessage, 400) : `Handing the pool to ${admin.email} now.`,
    at: null,
  };
}

/** What a waiting user waits for, in plain words (`kind`: holdKindOf of its reason). */
function holdNote(kind: HoldKind | null, u: User, pool: Pool | null, events: PoolEvent[]): string {
  const operator = pool ? (ourOperatorEmail(pool) ?? "our admin") : "our admin";
  switch (kind) {
    case "seat": {
      // our admin deleted at the hand-over during this order: it is its seat Google releases
      const ours = !!pool && runsAsClientAdmin(pool) && events.some((e) => e.eventType === "operator_handed_over" || e.eventType === "operator_removed");
      return ours
        ? "Waiting for Google to release our admin's seat (usually 2-3 minutes); checked every few minutes."
        : "Waiting for Google to release the seat of an account deleted a moment ago (usually a few minutes, rarely up to a day); checked every few minutes.";
    }
    case "operator_removal":
      return `Waiting until our admin ${operator} is removed to free its seat; tried again every few minutes.`;
    case "handover":
    case "admin_ready":
      return "Waiting until the client's admin is in charge (Google is still setting it up, usually 2-3 minutes).";
    case "task":
      return "A cancel or recycle is running on this pool; the rest are created once it has finished.";
    case "task_stopped":
      return u.errorMessage ?? "A cancel or recycle on this pool stopped: press Retry on it on the Migrations page.";
    case "google":
      return `Google did not answer this time; tried again every few minutes. (${clip(u.errorMessage ?? "", 300)})`;
    default:
      return clip(u.errorMessage ?? "Waiting; tried again every few minutes.", 500);
  }
}

/** Why a user failed and what to do. */
function failedNote(u: User): string {
  const msg = (u.errorMessage ?? "").trim();
  if (!msg) return `${u.email} was not created. Press Retry failed users.`;
  // the system's own explanations say what to do; Google's bare refusals get it added
  if (/retry|cancel this domain|Admin console/i.test(msg)) return `${u.email}: ${clip(msg, 600)}`;
  return `Google refused ${u.email}: ${clip(msg.replace(/\.$/, ""), 400)}. Press Retry failed users.`;
}

function runningNote(key: StepKey, d: Dom): string | null {
  switch (key) {
    case "domain_added":
      return `Adding ${d.domain} to the pool's Google workspace.`;
    case "dns_record":
      return "Publishing the TXT record for Google.";
    case "verified":
      return "Asking Google to verify the domain.";
    case "users_created":
      return "Creating the users.";
    default:
      return null;
  }
}

/** A withRetry note: a reason that does not say what to do gets "Fix that, then press Retry." */
function withRetry(text: string): string {
  const t = text.trim().replace(/\.$/, "");
  return /retry/i.test(t) ? `${t}.` : `${t}. Fix that, then press Retry.`;
}

// ── a cancel ─────────────────────────────────────────────────────────────────

function cancelSteps(d: Dom, x: Ctx): ProgressStep[] {
  const task = x.tasks.get(d.id);
  const events = d.adminAccountId ? (x.events.get(d.adminAccountId) ?? []) : [];
  if (task && taskTellsCancel(task, d, events)) return taskSteps(task);
  const one = (state: StepState, note: string | null, at: Date | null = null): ProgressStep[] => [
    { key: "removed", label: LABEL.removed, state, at: iso(at), note },
  ];
  const cancelledEntry = x.audits.find((a) => a.eventType === "order_domain.cancelled" && a.targetId === d.id);
  if (d.status === "cancelled") {
    const p = (cancelledEntry?.payload ?? {}) as { noPool?: unknown; note?: unknown };
    const note = p.noPool === true && typeof p.note === "string" ? p.note : unfinishedPoolNote(d, x);
    return one("done", note, d.removedAt ?? cancelledEntry?.createdAt ?? null);
  }
  if (d.status === "cancelling") {
    const error = cancelError(d);
    if (error) {
      const refused = events.find((e) => e.eventType === "domain_remove_failed" && same(e.clientLabel, d.domain));
      return one("failed", `Not finished: ${clip(error, 500).replace(/\.?$/, ".")} Cancel the domain again.`, refused?.createdAt ?? null);
    }
    // Nothing holds the pool's lock (see getOrderProgress): the cancel stopped (a restart,
    // the lock lost), and nothing finishes it by itself. Without a pool nothing runs it.
    const held = d.adminAccountId ? (x.lockHeld.get(d.adminAccountId) ?? null) : false;
    if (held === false) {
      return one(
        "failed",
        "The cancel stopped before it finished (the system restarted, or lost hold of the pool), and nothing is working on it now. Cancel the domain again.",
      );
    }
    return one("running", "Removing the users and the domain (usually within a minute).");
  }
  // the order is cancelled, this domain is not
  const cancelled = x.audits.find((a) => a.eventType === "order.cancelled" && a.targetType === "order");
  const left = ((cancelled?.payload ?? {}) as { notCancelled?: Array<{ domain?: string; error?: string }> }).notCancelled?.find(
    (n) => same(n.domain ?? null, d.domain),
  );
  return one(
    "failed",
    left?.error
      ? `The order is cancelled, but ${d.domain} was not removed: ${clip(left.error, 400)}`
      : `The order is cancelled, but ${d.domain} was not removed. Cancel the domain again.`,
  );
}

/**
 * The error a cancel left on the domain: Google's refusal to remove it, which
 * finalizeClientDomainRemoval keeps as "remove domain: …". Anything else there is the
 * placement's (Google's last verification answer, the add of the domain), not the cancel's.
 */
function cancelError(d: Pick<Dom, "verifyLastError">): string | null {
  const e = (d.verifyLastError ?? "").trim();
  return /^remove domain:/i.test(e) ? e : null;
}

/**
 * Whether the domain's newest migration task tells where its cancel stands. A task queued,
 * running or finished does. One that stopped (failed) does until the domain was dealt with
 * another way after it (a cancel pressed again, done at once): not once the domain was
 * removed since (it still does when the task stopped at its last step after removing the
 * domain itself, securing our admin having failed, and the pool was not offered again
 * since), nor once Google refused that newer removal (its reason is the newer one).
 * `events`: the pool's journal about the order, newest first.
 */
function taskTellsCancel(task: Task, d: Pick<Dom, "domain" | "status" | "removedAt" | "verifyLastError">, events: PoolEvent[]): boolean {
  if (task.status !== "failed") return true;
  const stoppedAt = (task.finishedAt ?? task.updatedAt).getTime();
  const since = (type: string, ofDomain: boolean) =>
    events.some((e) => e.eventType === type && e.createdAt.getTime() > stoppedAt && (!ofDomain || same(e.clientLabel, d.domain)));
  if (d.status === "cancelled") {
    const steps = visibleSteps<StoredStep>(task.steps);
    const first = steps.findIndex((s) => s.status !== "done");
    const atLastStep = first === -1 || first === steps.length - 1;
    const removedByTask = !!d.removedAt && d.removedAt.getTime() <= stoppedAt;
    return atLastStep && removedByTask && !since("pool_available", false);
  }
  if (d.status === "cancelling") return !(cancelError(d) && since("domain_remove_failed", true));
  return true;
}

/** A removed domain of a recycled pool whose pool is not offered again yet (securing our admin failed). */
function unfinishedPoolNote(d: Dom, x: Ctx): string | null {
  const pool = d.adminAccount;
  if (!pool || !isRecycledPool(pool) || !d.removedAt || (pool.isPlaceholder && pool.idleSince)) return null;
  const events = x.events.get(pool.id) ?? [];
  const last = newest(events, ["operator_secure_failed", "pool_available"]);
  if (last?.eventType !== "operator_secure_failed" || last.createdAt < d.removedAt) return null;
  return `${d.domain} is removed, but the pool is not offered to new clients yet: ${clip(last.detail ?? "securing our admin failed", 400)} Press Finish cancel.`;
}

/** A migration task's own steps (see the file header). */
function taskSteps(task: Task): ProgressStep[] {
  const stored = visibleSteps<StoredStep>(task.steps);
  const firstOpen = stored.findIndex((s) => s.status !== "done");
  const open = ["pending", "running", "waiting"].includes(task.status);
  return stored.map((s, i): ProgressStep => {
    const at = s.at ?? null;
    const msg = s.message ? s.message.trim() : "";
    const step = (state: StepState, note: string | null): ProgressStep => ({ key: s.key, label: s.label, state, at, note: note || null });
    switch (s.status) {
      case "done":
        return step("done", msg || null);
      case "failed":
        // Retry queues a failed task again: its failed step runs again
        if (open) return step("waiting", `Queued again after: ${clip(msg || task.errorMessage || "an error", 500)}`);
        return step("failed", `${clip(msg || task.errorMessage || "Failed", 600).replace(/\.?$/, ".")} Fix that, then press Retry on the Migrations page.`);
      case "waiting": {
        if (task.status === "failed") return step("failed", `${clip(task.errorMessage || msg || "Stopped", 600).replace(/\.?$/, ".")} Fix that, then press Retry on the Migrations page.`);
        // the last run of the step failed (an attempt was used), or the step waits for Google
        const failedTry = task.errorMessage === `${s.key}: ${s.message ?? "failed"}`;
        if (failedTry) return step("waiting", `Attempt ${task.attempts} did not work; tried again in about 2 minutes. ${clip(msg, 500)}`);
        if (/again/i.test(msg)) return step("waiting", clip(msg, 600));
        return step("waiting", `${clip(msg, 600).replace(/([^.!?…])$/, "$1.")} Checked again in about 2 minutes.`.trim());
      }
      case "running":
        if (task.status === "running") return step("running", null);
        if (task.status === "failed") return step("failed", `${clip(task.errorMessage || "Stopped", 600).replace(/\.?$/, ".")} Fix that, then press Retry on the Migrations page.`);
        if (task.status === "pending") return step("waiting", "Queued again: starts within a minute.");
        return step("waiting", `Stopped by an error; tried again in about 2 minutes.${task.errorMessage ? ` ${clip(task.errorMessage, 400)}` : ""}`);
      default:
        if (i === firstOpen && open) {
          if (task.status === "running") return step("running", null);
          return step("waiting", task.status === "pending" ? "Queued: starts within a minute." : "Tried again within a few minutes.");
        }
        return step("todo", null);
    }
  });
}

// ── what happened ────────────────────────────────────────────────────────────

function activityOf(order: LoadedOrder, x: Ctx): ActivityItem[] {
  const items: ActivityItem[] = [];
  const since = order.createdAt.getTime() - 1000;
  const push = (at: Date | string | null | undefined, text: string, tone: ActivityTone, domain: string | null) => {
    const t = at ? new Date(at) : null;
    if (!t || Number.isNaN(t.getTime()) || t.getTime() < since) return;
    items.push({ at: t.toISOString(), text, tone, domain });
  };
  const names = new Set(order.domains.map((d) => norm(d.domain)));
  const domainFor = (...candidates: Array<string | null | undefined>): string | null => {
    for (const c of candidates) {
      if (!c) continue;
      const n = c.includes("@") ? domainOf(c) : norm(c);
      if (names.has(n)) return order.domains.find((d) => norm(d.domain) === n)?.domain ?? n;
    }
    return null;
  };

  // the pools' journal
  for (const d of order.domains) {
    if (!d.adminAccount) continue;
    // each pool once
    if (order.domains.find((o) => o.adminAccountId === d.adminAccountId) !== d) continue;
    const pool = d.adminAccount;
    const onPool = order.domains.filter((o) => o.adminAccountId === pool.id);
    for (const e of x.events.get(pool.id) ?? []) {
      const said = poolEventText(e, pool.displayName);
      if (!said) continue;
      push(e.createdAt, said.text, said.tone, domainFor(e.clientLabel, e.adminEmail) ?? (onPool.length === 1 ? onPool[0]!.domain : null));
    }
  }

  // the order's audit entries; the setup queued with the order's creation is its start,
  // any later one a Retry (an imported order has no creation entry: each is a Retry)
  const queued = x.audits.filter((a) => a.eventType === "order.provision.queued").map((a) => a.createdAt.getTime());
  const created = x.audits.some((a) => a.eventType === "order.created");
  const firstQueued = created && queued.length > 0 ? Math.min(...queued) : null;
  const users = new Map(order.domains.flatMap((d) => d.users.map((u) => [u.id, u] as const)));
  const domainsById = new Map(order.domains.map((d) => [d.id, d] as const));
  for (const a of x.audits) {
    // a TXT record that could not be published for a domain Google verified in that same
    // run (it was verified already): it never mattered
    const dnsDomain = a.eventType === DNS_RECORD_NOT_PUBLISHED && a.targetId ? domainsById.get(a.targetId) : undefined;
    if (dnsDomain?.verifiedAt && Math.abs(dnsDomain.verifiedAt.getTime() - a.createdAt.getTime()) < 60_000) continue;
    const said = auditText(a, firstQueued);
    if (!said) continue;
    const user = a.targetType === "order_user" && a.targetId ? users.get(a.targetId) : undefined;
    const dom = a.targetType === "order_domain" ? domainFor(a.targetLabel) : user ? domainFor(user.email) : null;
    push(a.createdAt, said.text, said.tone, dom);
  }

  // what the rows themselves say
  for (const d of order.domains) {
    if (d.addedAt) push(d.addedAt, `${d.domain} added to the pool's Google workspace`, "info", d.domain);
    if (d.verifiedAt) {
      const byStaff = x.audits.some(
        (a) => a.eventType === "order_domain.verified" && a.targetId === d.id && Math.abs(a.createdAt.getTime() - d.verifiedAt!.getTime()) < 60_000,
      );
      if (!byStaff) push(d.verifiedAt, `Google verified ${d.domain}`, "success", d.domain);
    }
    for (const u of d.users) {
      if (u.provisionedAt) push(u.provisionedAt, `${u.email} created${u.isWorkspaceAdmin ? " (the client's admin)" : ""}`, "success", d.domain);
      if (u.status === "failed") push(u.updatedAt, `${u.email} not created: ${clip(u.errorMessage ?? "Google refused it", 200)}`, "danger", d.domain);
    }
    const task = x.tasks.get(d.id);
    if (task && (d.status === "cancelling" || d.status === "cancelled")) {
      for (const s of visibleSteps<StoredStep>(task.steps)) {
        if (s.status === "done" && s.at) push(s.at, `${s.label}: done`, "success", d.domain);
        else if (s.status === "failed" && s.at && task.status === "failed") push(s.at, `${s.label}: stopped`, "danger", d.domain);
      }
    }
  }

  items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  // the same thing said again within two minutes (a step tried twice in one run): once
  const kept: ActivityItem[] = [];
  for (const it of items) {
    const prev = kept[kept.length - 1];
    if (prev && prev.text === it.text && prev.domain === it.domain && Date.parse(prev.at) - Date.parse(it.at) < 120_000) continue;
    kept.push(it);
  }
  return kept.slice(0, MAX_ACTIVITY);
}

/** A pool journal entry in a few plain words, or null when the order's page leaves it out. */
function poolEventText(e: PoolEvent, poolName: string): { text: string; tone: ActivityTone } | null {
  const who = e.adminEmail ?? "";
  const dom = e.clientLabel ?? "";
  const detail = clip(e.detail ?? "", 240);
  switch (e.eventType) {
    case "pool_reclaimed":
      return { text: `Pool taken for this order (${poolName})`, tone: "info" };
    case "admin_granted":
      return { text: `${who} made super admin`, tone: "success" };
    case "client_admin_waiting":
      return { text: `Waiting for Google to let the system act through the client's admin ${who}`, tone: "warning" };
    case "operator_handed_over":
      return /could not be removed yet/i.test(e.detail ?? "")
        ? { text: `The system now works through the client's admin ${who}; removing our admin is tried again every few minutes`, tone: "warning" }
        : { text: `The system now works through the client's admin ${who}; our admin removed`, tone: "success" };
    case "operator_removed":
      return { text: `Our admin ${who} removed`, tone: "success" };
    case "operator_remove_failed":
      return { text: `Our admin ${who} not removed yet; tried again every few minutes`, tone: "warning" };
    case "handover_reverted":
      return { text: `Hand-over undone: the system works through our admin ${who} again`, tone: "warning" };
    case "domain_provisioned":
      // each user created is listed on its own
      return null;
    case "migration_enqueued":
      return /^Recycle/.test(e.detail ?? "")
        ? { text: `Recycle of the client's workspace queued`, tone: "info" }
        : { text: `Cancel of ${dom || "the domain"} queued`, tone: "info" };
    case "operator_creating":
      return { text: `Creating our admin ${who}`, tone: "info" };
    case "seat_freeing":
      return { text: `No free seat for our admin: deleting ${who} first`, tone: "warning" };
    case "seat_freed":
      return { text: `${who} deleted to free a seat for our admin`, tone: "info" };
    case "operator_replaced":
      return { text: `Our earlier admin ${who} replaced by a fresh account`, tone: "info" };
    case "operator_restored":
      return { text: `Our admin ${who} is back in charge`, tone: "success" };
    case "operator_restore_failed":
      return { text: `Our admin could not be brought back yet: ${detail}`, tone: "danger" };
    case "operator_created":
      return { text: `Our admin ${who} created on our sub-domain`, tone: "success" };
    case "client_admins_demoted":
      return { text: "The client's super admins made regular users", tone: "info" };
    case "client_users_deleted":
      return { text: detail || "The client's users deleted", tone: "info" };
    case "domain_users_purged":
      return { text: detail || `Users on ${dom} deleted`, tone: "info" };
    case "domain_remove_failed":
      return { text: `Google did not remove ${dom} yet: ${detail}`, tone: "warning" };
    case "domain_cancelled":
    case "domain_removed":
      return { text: `${dom} removed from the workspace`, tone: "success" };
    case "operator_password_set":
      return { text: "Our admin's password set", tone: "info" };
    case "operator_secured":
      return { text: "Our admin secured", tone: "success" };
    case "operator_secure_failed":
      return { text: "Securing our admin failed: the pool is not offered to new clients yet", tone: "danger" };
    case "pool_available":
      return { text: "Pool available for a new client again", tone: "success" };
    case "way_in_used":
      return { text: `Way-in account ${who} used`, tone: "warning" };
    case "way_in_removed":
      return { text: `Way-in account ${who} removed`, tone: "info" };
    case "way_in_kept":
      return { text: `Way-in account ${who} kept`, tone: "info" };
    case "way_in_remove_failed":
      return { text: `Way-in account ${who} not deleted`, tone: "warning" };
    case "access_lost":
      return { text: "Access to the pool lost", tone: "danger" };
    case "access_restored":
      return { text: "Access to the pool restored", tone: "success" };
    default:
      return { text: detail || sentence(e.eventType), tone: /fail|lost|refus/.test(e.eventType) ? "warning" : "info" };
  }
}

/** An audit entry of the order in a few plain words, or null when the page leaves it out. */
function auditText(a: Audit, firstQueued: number | null): { text: string; tone: ActivityTone } | null {
  const by = a.actorEmail ? ` by ${a.actorEmail}` : "";
  const p = (a.payload ?? {}) as Record<string, unknown>;
  const label = a.targetLabel ?? "";
  switch (a.eventType) {
    case "order.created":
      return { text: `Order created${by}`, tone: "info" };
    case "order.provision.queued":
      return a.createdAt.getTime() === firstQueued ? { text: "Setup started", tone: "info" } : { text: `Retry pressed${by}`, tone: "info" };
    case "order.provisioned":
      return { text: "Setup finished: every user created", tone: "success" };
    case "order.awaiting_verification":
    case "order_user.granted_admin":
      // the steps show the first; the pool's journal has the second
      return null;
    case DNS_RECORD_PUBLISHED:
      return { text: `DNS record for Google published through ${journaledAccount(p) ?? "our DNS account"} for ${label}`, tone: "success" };
    case DNS_RECORD_NOT_PUBLISHED: {
      const who = journaledAccount(p);
      return p.reason === "no_zone"
        ? { text: `${label}'s DNS ${who ? `zone is not in ${who}` : "is in none of our DNS accounts"}: the TXT record has to be added by hand`, tone: "warning" }
        : who
          ? { text: `${who} did not take the DNS record for ${label}: ${clip(String(p.error ?? "an error"), 200)}`, tone: "warning" }
          : { text: `The DNS record for ${label} could not be published: ${clip(String(p.error ?? "an error"), 200)}`, tone: "warning" };
    }
    case DNS_RECORD_ADDED:
    case DNS_RECORD_EXISTS:
    case DNS_RECORD_FAILED:
    case DNS_RECORD_CONFLICT:
      return recordText(a.eventType, p, label, by);
    case "order_domain.verified":
      return { text: `Google verified ${label} (Verify now${by})`, tone: "success" };
    case "order_domain.verify_failed":
      return { text: `Verify now${by}: ${clip(String(p.error ?? "not verified yet"), 200)}`, tone: "warning" };
    case "order_domain.token_regenerated":
      return { text: `New TXT record made for ${label}`, tone: "info" };
    case "order_domain.cancelled":
      // the pool's journal says it (domain_cancelled), unless the domain had no pool
      return p.noPool === true ? { text: `${label} cancelled; it had no admin pool, so nothing was removed in Google`, tone: "warning" } : null;
    case "order_user.cancelled": {
      // the user deleted to free a seat for our admin: the pool's journal says it (seat_freed)
      if (/free a seat/i.test(String(p.reason ?? ""))) return null;
      const errors = Array.isArray(p.errors) ? p.errors.map(String) : [];
      const refused = errors.find((e) => /^user delete:/.test(e));
      return refused
        ? { text: `${label} not deleted yet: ${clip(refused.replace(/^user delete:\s*/, ""), 200)}`, tone: "warning" }
        : { text: `${label} deleted`, tone: "info" };
    }
    case "order.cancelled":
      return { text: `Order cancelled${by}`, tone: "info" };
    case "order.cancel_incomplete":
      return { text: `Cancel${by} did not finish for every domain`, tone: "danger" };
    case "order.updated":
      return { text: `Order details edited${by}`, tone: "info" };
    default:
      return { text: `${sentence(a.eventType.replace(/^order(_domain|_user)?\./, ""))}${by}`, tone: /fail|incomplete/.test(a.eventType) ? "warning" : "info" };
  }
}

/** A journaled change of a domain's MX, SPF or DMARC record (domainRecords.service.ts). */
function recordText(eventType: string, p: Record<string, unknown>, domain: string, by: string): { text: string; tone: ActivityTone } {
  const kind = typeof p.kind === "string" ? p.kind : "";
  const what = kind === "mx" ? "MX" : kind === "spf" ? "SPF" : kind === "dmarc" ? "DMARC" : "DNS";
  const through = journaledAccount(p);
  const note = typeof p.note === "string" ? clip(p.note, 200) : "";
  switch (eventType) {
    case DNS_RECORD_ADDED:
      if (p.replaced === true) return { text: `Other mail servers on ${domain} replaced with Google MX${by}`, tone: "success" };
      if (p.merged === true) return { text: `SPF for ${domain} merged with the existing record`, tone: "success" };
      return { text: `${what} record added for ${domain}${through ? ` through ${through}` : ""}`, tone: "success" };
    case DNS_RECORD_EXISTS:
      return kind === "mx"
        ? { text: `${domain} already has Google's MX records`, tone: "info" }
        : kind === "spf"
          ? { text: `${domain} already has an SPF record that includes Google`, tone: "info" }
          : { text: `${domain} already has a ${what} record`, tone: "info" };
    case DNS_RECORD_CONFLICT:
      return kind === "mx"
        ? { text: `Other mail servers on ${domain}: confirm Replace with Google MX`, tone: "warning" }
        : { text: `${domain} has more than one SPF record: merge them at its DNS host`, tone: "warning" };
    default:
      return p.spfLost === true
        ? { text: `SPF of ${domain} lost: add it back by hand now. ${note}`.trim(), tone: "danger" }
        : { text: `${what} record for ${domain} not added: ${note || "an error"}`, tone: "warning" };
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** The newest DNS outcome journaled for a domain (publishVerificationTxt). */
function newestDnsEntry(
  orderDomainId: string,
  audits: Audit[],
): { eventType: string; reason: string | null; error: string | null; account: string | null; at: Date } | null {
  const a = audits.find(
    (x) => x.targetType === "order_domain" && x.targetId === orderDomainId && (x.eventType === DNS_RECORD_PUBLISHED || x.eventType === DNS_RECORD_NOT_PUBLISHED),
  );
  if (!a) return null;
  const p = (a.payload ?? {}) as Record<string, unknown>;
  return {
    eventType: a.eventType,
    reason: typeof p.reason === "string" ? p.reason : null,
    error: typeof p.error === "string" ? p.error : null,
    account: journaledAccount(p),
    at: a.createdAt,
  };
}

/**
 * The DNS account a journal entry names ("Our Cloudflare (Cloudflare)"); entries from
 * before DNS accounts say only via "cloudflare" (the key saved in Settings).
 */
function journaledAccount(p: Record<string, unknown>): string | null {
  if (typeof p.account === "string" && p.account) {
    return describeAccount({ label: p.account, providerLabel: typeof p.providerLabel === "string" ? p.providerLabel : "" });
  }
  return p.via === "cloudflare" ? "our Cloudflare account" : null;
}

/** The newest of `events` (newest first) among `types`. */
function newest(events: PoolEvent[], types: string[]): PoolEvent | null {
  return events.find((e) => types.includes(e.eventType)) ?? null;
}

/** The designated admin(s) first, then by address (the order users are created in). */
function creationOrder<T extends { isWorkspaceAdmin: boolean; emailPrefix: string }>(users: T[]): T[] {
  return [...users].sort((a, b) => Number(b.isWorkspaceAdmin) - Number(a.isWorkspaceAdmin) || a.emailPrefix.localeCompare(b.emailPrefix));
}

function latest(dates: Array<Date | null>): Date | null {
  const t = dates.filter((d): d is Date => !!d).map((d) => d.getTime());
  return t.length > 0 ? new Date(Math.max(...t)) : null;
}

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

function domainOf(email: string): string {
  return norm(email.split("@")[1] ?? "");
}

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && norm(a) === norm(b);
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** "order.lifecycle_delete_deferred" → "Lifecycle delete deferred". */
function sentence(type: string): string {
  const s = type.split(/[._\s-]+/).filter(Boolean).join(" ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
