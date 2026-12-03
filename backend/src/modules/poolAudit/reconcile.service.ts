import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { AppError, NotFoundError } from "../../lib/errors.js";
import { writeAudit } from "../audit/audit.service.js";
import { recordPoolEvent } from "../admins/poolEvent.service.js";
import { isOurAccount, operatorOnSubdomain, recycledSubdomain } from "../admins/poolOperator.js";
import { POOL_PLACEMENT_LOCK } from "../orders/order.service.js";
import { auditPool } from "./poolAudit.service.js";
import { adoptPoolsWithDetail, splitName, type AdoptReport } from "./adopt.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// "Save live data": make our records of one pool match its Google Workspace.
// Google is the truth here: people add, rename and delete users straight in the
// Admin console. This re-reads the workspace (an audit), then
//   - when the pool has no order records yet, records its users as the pool's
//     client order (the same import as "Import existing clients"), or
//   - otherwise updates the records: users found only in Google are added, users
//     renamed there are renamed, users gone from Google are marked deleted, and
//     the seat counts follow the users.
// It never writes to Google and never touches order users that are still pending
// or failed. A dry run (the default) reports the changes and saves nothing.
// ─────────────────────────────────────────────────────────────────────────────

interface Actor {
  actorId?: string;
  actorEmail?: string;
  ip?: string;
}

export type SaveLiveMode = "import" | "update" | "nothing" | "busy" | "no_access";

export interface SaveLiveReport {
  dryRun: boolean;
  mode: SaveLiveMode;
  /** one plain sentence for the UI, no trailing period */
  message: string;
  added: Array<{ email: string; fullName: string | null; domain: string }>;
  /** from === to when only the name changed */
  renamed: Array<{ from: string; to: string; fullName: string | null }>;
  removed: Array<{ email: string }>;
  newDomains: string[];
  seatChanges: Array<{ orderNumber: string; from: number; to: number }>;
  /** Google users that can't be recorded on this pool, and why */
  skipped: Array<{ email: string; reason: string }>;
  /** the import plan or result, when mode is "import" */
  adopt?: AdoptReport;
}

type Db = Prisma.TransactionClient;

const POOL_SELECT = {
  id: true,
  displayName: true,
  status: true,
  accessStatus: true,
  impersonationEmail: true,
  consoleEmail: true,
  isPlaceholder: true,
  placeholderEmail: true,
  placeholderDomain: true,
  // who "our" operator is (isOurAccount): its Google id, and whether a removal is pending
  operatorGoogleId: true,
  operatorRemovalPending: true,
} satisfies Prisma.AdminAccountSelect;

type Pool = Prisma.AdminAccountGetPayload<{ select: typeof POOL_SELECT }>;

const ACCESS_LABEL: Record<string, string> = {
  admin_missing: "our admin no longer exists in Google",
  dwd_missing: "API access (DWD) is not granted",
  not_admin: "our account is not an admin there",
  suspended: "the account or workspace is suspended",
  error: "the check failed, try again",
};

/**
 * Compare the pool's records with Google and, unless dryRun, save Google's version.
 * refresh (default true) re-reads Google first; without it the last stored audit is used.
 */
export async function saveLiveToRecords(
  adminAccountId: string,
  opts: { dryRun?: boolean; refresh?: boolean; actor?: Actor } = {},
): Promise<SaveLiveReport> {
  const dryRun = opts.dryRun !== false;

  // a. Read Google now: the audit replaces the stored users and domains.
  if (opts.refresh !== false) await auditPool(adminAccountId);
  const pool = await prisma.adminAccount.findUnique({ where: { id: adminAccountId }, select: POOL_SELECT });
  if (!pool) throw new NotFoundError("Admin account");
  if (pool.accessStatus !== "ok") {
    const why = (pool.accessStatus && ACCESS_LABEL[pool.accessStatus]) || "it has not been checked yet";
    return noChange(dryRun, "no_access", `Google could not be read for this pool: ${why}`);
  }

  const live = await prisma.orderDomain.count({
    where: { adminAccountId, status: { not: "cancelled" }, removedAt: null },
  });
  if (live === 0) {
    // b. Nothing may change while an order or a recycle is in flight on the pool.
    const busy = await busyReason(prisma, adminAccountId);
    if (busy) return noChange(dryRun, "busy", busy);
    // c. No records yet: import the users as the pool's client order.
    return importPool(pool, dryRun, opts.actor);
  }

  // d. Update the existing records (the plan checks b. itself).
  if (dryRun) return (await planUpdate(prisma, pool, true)).report;
  return applyUpdate(pool, opts.actor);
}

// ── import ───────────────────────────────────────────────────────────────────

async function importPool(pool: Pool, dryRun: boolean, actor?: Actor): Promise<SaveLiveReport> {
  const clientUsers = await prisma.poolWorkspaceUser.count({
    where: { adminAccountId: pool.id, isOperator: false },
  });
  if (clientUsers === 0) {
    return noChange(dryRun, "nothing", "Google has no users here besides our admin, so there is nothing to record");
  }

  const { report: adopt, domains, ordersChanged, failures } = await adoptPoolsWithDetail({
    adminIds: [pool.id],
    dryRun,
    actor,
  });
  const added = domains.flatMap((d) =>
    d.users.map((u) => ({ email: u.email, fullName: u.fullName, domain: d.domain })),
  );
  if (added.length === 0) {
    // The pool had no orders when Google was read: one landed or went meanwhile (a
    // new order, a cancel, another import of this pool). Running again decides anew.
    if (ordersChanged) {
      return { ...noChange(dryRun, "busy", "This pool's orders changed after Google was read, try again"), adopt };
    }
    if (failures.length > 0) {
      throw new AppError(500, "IMPORT_FAILED", `The import failed: ${lastLine(failures[0]!)}`);
    }
    const why =
      adopt.skipped[0]?.reason ?? (pool.status === "active" ? "no users left to record" : `the pool is ${pool.status}`);
    return { ...noChange(dryRun, "nothing", `Nothing to import: ${why}`), adopt };
  }

  const newDomains = domains.map((d) => d.domain);
  const client = adopt.plan[0]?.client;
  const what = `${count(added.length, "user")} on ${count(newDomains.length, "domain")}`;
  const forClient = client ? ` for ${client}` : "";
  let message = dryRun
    ? `${capitalize(what)} will be recorded as a new order${forClient}`
    : `Recorded ${what} as a new order${forClient}`;
  if (adopt.skipped.length > 0) message += `; ${adopt.skipped.length} skipped`;
  // Records only: our operator keeps running a recycled pool, and the system does not hand
  // it to the imported client's admin on its own (see adopt.service.ts).
  if (operatorOnSubdomain(pool)) {
    message += `. Our admin ${pool.impersonationEmail} still runs this pool${dryRun ? " after the import" : ""}: the system does not hand it to the client's admin on its own. To do that (our admin is then removed, freeing its seat), press Retry on the imported order`;
  }

  return {
    dryRun,
    mode: "import",
    message,
    added,
    renamed: [],
    removed: [],
    newDomains,
    seatChanges: [],
    skipped: [],
    adopt,
  };
}

// ── update ───────────────────────────────────────────────────────────────────

/** Where a user goes: an existing order domain, or a domain to create under orderId. */
interface Placement {
  orderId: string;
  orderDomainId: string | null;
  domain: string;
}

interface Writes {
  removedIds: string[];
  renames: Array<{
    id: string;
    emailChanged: boolean;
    data: Prisma.OrderUserUncheckedUpdateInput;
    move: Placement | null;
  }>;
  newDomains: Array<{ orderId: string; domain: string; seats: number }>;
  adds: Array<{ place: Placement; data: Omit<Prisma.OrderUserCreateManyInput, "orderId" | "orderDomainId"> }>;
  /** Google id and admin flag of matched users (not reported as changes) */
  bookkeeping: Array<{ id: string; data: Prisma.OrderUserUncheckedUpdateInput }>;
  domainSeats: Array<{ id: string; seats: number }>;
  orderSeats: Array<{ id: string; totalSeats: number }>;
}

/**
 * Work out what Save live data changes on a pool that has live order records. Pure
 * reads, so the dry run and the real run (inside the lock) share it. `writes` is
 * null when nothing may be written.
 */
async function planUpdate(
  db: Db,
  pool: Pool,
  dryRun: boolean,
): Promise<{ report: SaveLiveReport; writes: Writes | null }> {
  const id = pool.id;
  const stop = (mode: SaveLiveMode, message: string) => ({ report: noChange(dryRun, mode, message), writes: null });

  const busy = await busyReason(db, id);
  if (busy) return stop("busy", busy);

  const [googleRows, recorded, poolDomains, lastUserChange] = await Promise.all([
    db.poolWorkspaceUser.findMany({ where: { adminAccountId: id } }),
    db.orderUser.findMany({
      where: { adminAccountId: id, status: "active" },
      select: {
        id: true,
        email: true,
        fullName: true,
        googleUserId: true,
        isWorkspaceAdmin: true,
        orderId: true,
        orderDomainId: true,
        orderDomain: { select: { domain: true } },
      },
    }),
    db.orderDomain.findMany({
      where: { adminAccountId: id },
      select: {
        id: true,
        orderId: true,
        domain: true,
        status: true,
        removedAt: true,
        createdAt: true,
        order: { select: { createdAt: true } },
      },
    }),
    db.orderUser.aggregate({ where: { adminAccountId: id }, _max: { updatedAt: true } }),
  ]);

  const liveDomains = poolDomains.filter((d) => d.status !== "cancelled" && d.removedAt === null);
  if (liveDomains.length === 0) return stop("busy", "This pool's orders changed while saving, try again");
  if (googleRows.length === 0) return stop("nothing", "Google has not been read for this pool yet, run an audit first");

  // The stored Google list must be newer than every change to the pool's order
  // records, or a user provisioned or cancelled since then would be removed or
  // brought back by mistake.
  const readAt = Math.max(...googleRows.map((g) => g.auditedAt.getTime()));
  const changedAt = Math.max(
    lastUserChange._max.updatedAt?.getTime() ?? 0,
    ...poolDomains.map((d) => Math.max(d.createdAt.getTime(), d.removedAt?.getTime() ?? 0)),
  );
  if (changedAt > readAt) return stop("busy", "This pool's orders changed after Google was read, try again");

  // Our own accounts are never client users, on either side: on a recycled pool our
  // operator (the client's admin the system runs through is the client's), on a
  // client pool a legacy placeholder admin (its stored admin is the client's admin, a
  // client user: rule 9). A client user on a recycled pool's system sub-domain is
  // reported but never recorded: the sub-domain is ours and never becomes an order
  // domain.
  // Both sides are judged alike: a Google user the stored audit marked as ours (an audit
  // saved before rule 9 marked a client pool's stored admin so) is left out, and so is a
  // record of that very account, so it is neither reported gone nor recorded twice.
  const ours = (email: string, googleId: string | null) => isOurAccount(pool, email, googleId);
  const markedOurs = googleRows.filter((g) => g.isOperator);
  const markedOursIds = new Set(markedOurs.flatMap((g) => (g.googleUserId ? [g.googleUserId] : [])));
  const markedOursEmails = new Set(markedOurs.map((g) => g.email.toLowerCase()));
  const systemSub = recycledSubdomain(pool);
  const google = googleRows.filter((g) => !g.isOperator && !ours(g.email, g.googleUserId));
  const records = recorded.filter(
    (r) =>
      !ours(r.email, r.googleUserId) &&
      !(r.googleUserId ? markedOursIds.has(r.googleUserId) : markedOursEmails.has(r.email.toLowerCase())),
  );
  type GoogleRow = (typeof google)[number];
  type RecordRow = (typeof records)[number];

  // Match each recorded user to a Google user: by Google id first (it survives a
  // rename), then by email.
  const byId = new Map<string, GoogleRow>();
  for (const g of google) if (g.googleUserId) byId.set(g.googleUserId, g);
  const byEmail = new Map(google.map((g) => [g.email.toLowerCase(), g] as const));
  const taken = new Set<string>();
  const pairs: Array<{ rec: RecordRow; g: GoogleRow }> = [];
  const noIdMatch: RecordRow[] = [];
  for (const rec of records) {
    const g = rec.googleUserId ? byId.get(rec.googleUserId) : undefined;
    if (g && !taken.has(g.id)) {
      taken.add(g.id);
      pairs.push({ rec, g });
    } else noIdMatch.push(rec);
  }
  const gone: RecordRow[] = [];
  for (const rec of noIdMatch) {
    const g = byEmail.get(rec.email.toLowerCase());
    if (g && !taken.has(g.id)) {
      taken.add(g.id);
      pairs.push({ rec, g });
    } else gone.push(rec);
  }
  const fresh = google.filter((g) => !taken.has(g.id));

  // Renames and the quiet facts (Google id, admin flag) of matched users.
  const bookkeeping: Writes["bookkeeping"] = [];
  const renaming: Array<{
    rec: RecordRow;
    g: GoogleRow;
    email: string;
    emailChanged: boolean;
    name: string | null;
    facts: Prisma.OrderUserUncheckedUpdateInput;
  }> = [];
  for (const { rec, g } of pairs) {
    const email = g.email.toLowerCase();
    const emailChanged = rec.email.toLowerCase() !== email;
    // Google sometimes has no full name; that is not a rename.
    const googleName = g.fullName?.trim() || null;
    const name = googleName !== null && googleName !== rec.fullName.trim() ? googleName : null;
    const facts: Prisma.OrderUserUncheckedUpdateInput = {};
    if (g.googleUserId && g.googleUserId !== rec.googleUserId) facts.googleUserId = g.googleUserId;
    if (g.isAdmin !== rec.isWorkspaceAdmin) facts.isWorkspaceAdmin = g.isAdmin;
    if (emailChanged || name !== null) renaming.push({ rec, g, email, emailChanged, name, facts });
    else if (Object.keys(facts).length > 0) bookkeeping.push({ id: rec.id, data: facts });
  }

  // An email can be live on one order user only (unique index), so a Google user
  // already recorded elsewhere (another pool, or a failed user here) is skipped.
  const targetEmails = [
    ...fresh.map((g) => g.email.toLowerCase()),
    ...renaming.filter((c) => c.emailChanged).map((c) => c.email),
  ];
  const clashes = targetEmails.length
    ? await db.orderUser.findMany({
        where: { email: { in: targetEmails }, status: { not: "deleted" }, id: { notIn: records.map((r) => r.id) } },
        select: { email: true, status: true, adminAccountId: true },
      })
    : [];
  const clashByEmail = new Map(clashes.map((c) => [c.email.toLowerCase(), c] as const));
  const clashReason = (c: (typeof clashes)[number]) =>
    c.adminAccountId === id
      ? `already recorded on this pool as a ${c.status} order user`
      : "already recorded as an order user of another pool";

  // Placement: a user goes to the pool's live order domain for its domain (an
  // active one first, then the newest). A domain the pool has no live record of
  // is created once: under a renamed user's own order when that order never had
  // it (a rename is not a purchase), else under the pool's most recent live order
  // that never had it. Every other user on that domain joins the same new record.
  const liveByDomain = new Map<string, (typeof liveDomains)[number]>();
  for (const d of [...liveDomains].sort(
    (a, b) =>
      Number(a.status !== "active") - Number(b.status !== "active") || b.createdAt.getTime() - a.createdAt.getTime(),
  )) {
    if (!liveByDomain.has(d.domain.toLowerCase())) liveByDomain.set(d.domain.toLowerCase(), d);
  }
  const targetDomains = new Set([
    ...fresh.map((g) => domainOf(g.email)),
    ...renaming.filter((c) => c.emailChanged).map((c) => domainOf(c.email)),
  ]);
  const unknownDomains = [...targetDomains].filter((d) => !liveByDomain.has(d));
  const liveOrderIds = [
    ...new Map(
      [...liveDomains]
        .sort((a, b) => b.order.createdAt.getTime() - a.order.createdAt.getTime())
        .map((d) => [d.orderId, d] as const),
    ).keys(),
  ];
  // A domain live on another pool can't be recorded here (a domain lives in one
  // workspace), and an order can hold a domain only once (even a cancelled one).
  const elsewhere = unknownDomains.length
    ? await db.orderDomain.findMany({
        where: {
          domain: { in: unknownDomains },
          status: { not: "cancelled" },
          removedAt: null,
          OR: [{ adminAccountId: null }, { adminAccountId: { not: id } }],
        },
        select: { domain: true },
      })
    : [];
  const existingRows = unknownDomains.length
    ? await db.orderDomain.findMany({
        where: { orderId: { in: liveOrderIds }, domain: { in: unknownDomains } },
        select: { orderId: true, domain: true },
      })
    : [];
  const onOtherPool = new Set(elsewhere.map((d) => d.domain.toLowerCase()));
  const inOrder = new Set(existingRows.map((r) => `${r.orderId}|${r.domain.toLowerCase()}`));
  const newDomainOrder = new Map<string, string>();
  const placementFor = (domain: string, ownOrderId?: string): Placement | { reason: string } => {
    if (systemSub && domain === systemSub) {
      return { reason: `${domain} is this pool's system sub-domain, not a client domain; manage that user in Google` };
    }
    const od = liveByDomain.get(domain);
    if (od) return { orderId: od.orderId, orderDomainId: od.id, domain };
    if (onOtherPool.has(domain)) return { reason: `${domain} belongs to an order on another pool` };
    const canTake = (o: string) => liveOrderIds.includes(o) && !inOrder.has(`${o}|${domain}`);
    const orderId =
      newDomainOrder.get(domain) ??
      (ownOrderId !== undefined && canTake(ownOrderId) ? ownOrderId : liveOrderIds.find(canTake));
    if (!orderId) return { reason: `${domain} was cancelled from this pool's orders before; record it with a new order` };
    newDomainOrder.set(domain, orderId);
    return { orderId, orderDomainId: null, domain };
  };

  const report = noChange(dryRun, "nothing", "");
  const writes: Writes = {
    removedIds: [],
    renames: [],
    newDomains: [],
    adds: [],
    bookkeeping,
    domainSeats: [],
    orderSeats: [],
  };
  // Seat bookkeeping: change per existing order domain, users per new domain.
  const seatDelta = new Map<string, number>();
  const orderOfDomain = new Map<string, string>();
  const bump = (place: { orderId: string; orderDomainId: string | null; domain: string }, n: number) => {
    if (place.orderDomainId) {
      seatDelta.set(place.orderDomainId, (seatDelta.get(place.orderDomainId) ?? 0) + n);
      orderOfDomain.set(place.orderDomainId, place.orderId);
      return;
    }
    let nd = writes.newDomains.find((d) => d.domain === place.domain);
    if (!nd) {
      nd = { orderId: place.orderId, domain: place.domain, seats: 0 };
      writes.newDomains.push(nd);
      report.newDomains.push(place.domain);
    }
    nd.seats += n;
  };
  const now = new Date();

  // Users gone from Google.
  for (const rec of gone) {
    writes.removedIds.push(rec.id);
    report.removed.push({ email: rec.email });
    bump({ orderId: rec.orderId, orderDomainId: rec.orderDomainId, domain: rec.orderDomain.domain }, -1);
  }

  // Users renamed in Google (a new domain moves them to that domain's record).
  for (const c of renaming) {
    let email = c.email;
    let move: Placement | null = null;
    if (c.emailChanged) {
      const clash = clashByEmail.get(c.email);
      const domain = domainOf(c.email);
      const place = clash
        ? { reason: clashReason(clash) }
        : domain === c.rec.orderDomain.domain.toLowerCase()
          ? null
          : placementFor(domain, c.rec.orderId);
      if (place && "reason" in place) {
        report.skipped.push({ email: c.email, reason: `can't rename ${c.rec.email}: ${place.reason}` });
        email = c.rec.email.toLowerCase();
      } else move = place;
    }
    const emailChanged = email !== c.rec.email.toLowerCase();
    if (!emailChanged && c.name === null) {
      if (Object.keys(c.facts).length > 0) bookkeeping.push({ id: c.rec.id, data: c.facts });
      continue;
    }
    const prefix = email.split("@")[0]!;
    const data: Prisma.OrderUserUncheckedUpdateInput = { ...c.facts };
    if (emailChanged) {
      data.email = email;
      data.emailPrefix = prefix;
    }
    if (c.name !== null) {
      data.fullName = c.name;
      Object.assign(data, splitName(c.name, prefix));
    }
    writes.renames.push({ id: c.rec.id, emailChanged, data, move });
    report.renamed.push({ from: c.rec.email, to: email, fullName: c.g.fullName ?? null });
    if (move) {
      bump({ orderId: c.rec.orderId, orderDomainId: c.rec.orderDomainId, domain: c.rec.orderDomain.domain }, -1);
      bump(move, 1);
    }
  }

  // Users found only in Google.
  for (const g of fresh) {
    const email = g.email.toLowerCase();
    const domain = domainOf(email);
    const clash = clashByEmail.get(email);
    const place = clash ? { reason: clashReason(clash) } : placementFor(domain);
    if ("reason" in place) {
      report.skipped.push({ email, reason: place.reason });
      continue;
    }
    const prefix = email.split("@")[0]!;
    writes.adds.push({
      place,
      data: {
        adminAccountId: id,
        emailPrefix: prefix,
        email,
        fullName: g.fullName?.trim() || prefix,
        ...splitName(g.fullName, prefix),
        googleUserId: g.googleUserId,
        isWorkspaceAdmin: g.isAdmin,
        status: "active",
        provisionedAt: g.googleCreatedAt ?? now,
        errorMessage: g.suspended ? "Suspended in Google when recorded." : null,
      },
    });
    report.added.push({ email, fullName: g.fullName ?? null, domain });
    bump(place, 1);
  }

  // Seats move with the users this save records: each touched order domain, and
  // each order (the billed seats), by exactly the users added to it or taken off
  // it. Seats kept for anything else (a user or domain cancelled earlier, a failed
  // user) stay as they are, so the change shown is the change made.
  const touched = [...seatDelta.keys()];
  const orderIds = [...new Set([...orderOfDomain.values(), ...writes.newDomains.map((d) => d.orderId)])];
  if (orderIds.length > 0) {
    const [orders, touchedDomains] = await Promise.all([
      db.order.findMany({
        where: { id: { in: orderIds } },
        select: { id: true, orderNumber: true, totalSeats: true },
        orderBy: { orderNumber: "asc" },
      }),
      db.orderDomain.findMany({
        where: { id: { in: touched } },
        select: { id: true, orderId: true, seatsRequested: true },
      }),
    ]);
    const orderDelta = new Map<string, number>();
    const addToOrder = (orderId: string, n: number) => orderDelta.set(orderId, (orderDelta.get(orderId) ?? 0) + n);
    for (const d of touchedDomains) {
      const seats = Math.max(0, d.seatsRequested + (seatDelta.get(d.id) ?? 0));
      if (seats === d.seatsRequested) continue;
      writes.domainSeats.push({ id: d.id, seats });
      addToOrder(d.orderId, seats - d.seatsRequested);
    }
    for (const nd of writes.newDomains) addToOrder(nd.orderId, nd.seats);
    for (const o of orders) {
      const total = Math.max(0, o.totalSeats + (orderDelta.get(o.id) ?? 0));
      if (total !== o.totalSeats) {
        writes.orderSeats.push({ id: o.id, totalSeats: total });
        report.seatChanges.push({ orderNumber: o.orderNumber, from: o.totalSeats, to: total });
      }
    }
  }

  const changes = report.added.length + report.renamed.length + report.removed.length;
  report.mode = changes > 0 ? "update" : "nothing";
  report.message = updateMessage(report);
  return { report, writes };
}

/** Plan again under the placement lock and write the plan in one transaction. */
async function applyUpdate(pool: Pool, actor?: Actor): Promise<SaveLiveReport> {
  const today = new Date().toISOString().slice(0, 10);
  const report = await prisma.$transaction(
    async (tx) => {
      // Same lock as createOrder and the import, so no order lands on the pool meanwhile.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${POOL_PLACEMENT_LOCK})`;
      const plan = await planUpdate(tx, pool, false);
      if (plan.writes) await writePlan(tx, pool.id, plan.writes, today);
      return plan.report;
    },
    { maxWait: 10_000, timeout: 60_000 },
  );

  if (report.mode === "update") {
    const parts = [
      report.added.length && `${report.added.length} added`,
      report.renamed.length && `${report.renamed.length} renamed`,
      report.removed.length && `${report.removed.length} removed`,
      report.newDomains.length && count(report.newDomains.length, "new domain"),
    ].filter(Boolean);
    await recordPoolEvent({
      adminAccountId: pool.id,
      eventType: "records_synced",
      detail: `Records saved from Google: ${parts.join(", ")}.`,
    });
    await writeAudit({
      eventType: "admin_pool.live_data_saved",
      actorType: "staff",
      actorId: actor?.actorId,
      actorEmail: actor?.actorEmail,
      ip: actor?.ip,
      targetType: "admin_account",
      targetId: pool.id,
      targetLabel: pool.displayName,
      adminAccountId: pool.id,
      payload: report,
    });
  }
  return report;
}

async function writePlan(tx: Db, poolId: string, w: Writes, today: string): Promise<void> {
  const now = new Date();

  // 1. Users gone from Google first, so their emails are free for renames and adds.
  if (w.removedIds.length > 0) {
    await tx.orderUser.updateMany({
      where: { id: { in: w.removedIds } },
      data: {
        status: "deleted",
        deletedAt: now,
        errorMessage: `Not found in Google on ${today}; removed by Save live data`,
      },
    });
  }

  // 2. Order domains Google has users on but our records lack.
  const created = new Map<string, string>();
  for (const d of w.newDomains) {
    const od = await tx.orderDomain.create({
      data: {
        orderId: d.orderId,
        domain: d.domain,
        adminAccountId: poolId,
        seatsRequested: d.seats,
        status: "active",
        verificationStatus: "verified",
        verifiedAt: now,
      },
    });
    created.set(d.domain, od.id);
  }
  const domainId = (p: Placement) => p.orderDomainId ?? created.get(p.domain)!;

  // 3. Renames in two steps: changed emails are parked on a unique placeholder
  //    first, so two users who swapped emails never collide on the email index.
  for (const r of w.renames) {
    if (r.emailChanged) {
      await tx.orderUser.update({ where: { id: r.id }, data: { email: `renaming-${r.id}@save-live.invalid` } });
    }
  }
  for (const r of w.renames) {
    const move = r.move ? { orderId: r.move.orderId, orderDomainId: domainId(r.move) } : {};
    await tx.orderUser.update({ where: { id: r.id }, data: { ...r.data, ...move } });
  }

  // 4. Users found only in Google.
  if (w.adds.length > 0) {
    await tx.orderUser.createMany({
      data: w.adds.map((a) => ({ ...a.data, orderId: a.place.orderId, orderDomainId: domainId(a.place) })),
    });
  }

  // 5. Google ids and admin flags of matched users.
  for (const b of w.bookkeeping) {
    await tx.orderUser.update({ where: { id: b.id }, data: b.data });
  }

  // 6. Seats.
  for (const d of w.domainSeats) {
    await tx.orderDomain.update({ where: { id: d.id }, data: { seatsRequested: d.seats } });
  }
  for (const o of w.orderSeats) {
    await tx.order.update({ where: { id: o.id }, data: { totalSeats: o.totalSeats } });
  }
}

// ── shared ───────────────────────────────────────────────────────────────────

/** Why the pool's records can't change right now (an order or a recycle in flight), or null. */
async function busyReason(db: Db, adminAccountId: string): Promise<string | null> {
  const [settingUp, pendingUsers, removing, recycles] = await Promise.all([
    db.orderDomain.count({
      where: {
        adminAccountId,
        OR: [
          { status: { in: ["pending_provision", "provisioning"] } },
          { status: { in: ["active", "failed"] }, order: { status: { in: ["pending", "provisioning"] } } },
        ],
      },
    }),
    db.orderUser.count({ where: { adminAccountId, status: "pending" } }),
    db.orderDomain.count({ where: { adminAccountId, status: "cancelling" } }),
    db.migrationTask.count({ where: { adminAccountId, status: { in: ["pending", "running", "waiting"] } } }),
  ]);
  if (settingUp > 0 || pendingUsers > 0) return "An order is still being set up on this pool";
  if (removing > 0 || recycles > 0) return "A domain is still being removed from this pool";
  return null;
}

function noChange(dryRun: boolean, mode: SaveLiveMode, message: string): SaveLiveReport {
  return { dryRun, mode, message, added: [], renamed: [], removed: [], newDomains: [], seatChanges: [], skipped: [] };
}

function updateMessage(r: SaveLiveReport): string {
  const unrecorded = r.skipped.length > 0 ? `; ${count(r.skipped.length, "Google user")} can't be recorded` : "";
  if (r.mode === "nothing") return `Our records already match Google${unrecorded}`;
  const verb = (dry: string, done: string) => (r.dryRun ? dry : done);
  const parts = [
    r.added.length && `${verb("add", "added")} ${count(r.added.length, "user")}`,
    r.renamed.length && `${verb("rename", "renamed")} ${count(r.renamed.length, "user")}`,
    r.removed.length && `${verb("remove", "removed")} ${count(r.removed.length, "user")}`,
  ].filter((p): p is string => typeof p === "string");
  const domains = r.newDomains.length
    ? `, with ${count(r.newDomains.length, "new domain")}`
    : "";
  const text = `${joinList(parts)}${domains}${unrecorded}`;
  return r.dryRun ? `Will ${text}` : capitalize(text);
}

/** The telling line of an error message (Prisma's start blank and end with the reason). */
function lastLine(message: string): string {
  const lines = message.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "unknown error").slice(0, 300);
}

function domainOf(email: string): string {
  return (email.split("@")[1] ?? "").toLowerCase();
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
