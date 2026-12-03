import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";

export interface RecordPoolEventInput {
  adminAccountId: string;
  eventType: string;
  projectName?: string | null;
  clientLabel?: string | null;
  adminEmail?: string | null;
  detail?: string | null;
}

/**
 * Append an entry to an admin pool's life journey. Non-fatal: the timeline must
 * never break a real provisioning/cancellation operation.
 */
export async function recordPoolEvent(input: RecordPoolEventInput): Promise<void> {
  try {
    await prisma.adminPoolEvent.create({
      data: {
        adminAccountId: input.adminAccountId,
        eventType: input.eventType,
        projectName: input.projectName ?? null,
        clientLabel: input.clientLabel ?? null,
        adminEmail: input.adminEmail ?? null,
        detail: input.detail ?? null,
      },
    });
  } catch {
    // swallow — journaling must not fail the caller
  }
}

const REPEAT_WINDOW_MS = 24 * 3600 * 1000;

/**
 * recordPoolEvent, unless the journal already shows the same thing (same type, admin
 * and detail). For states a sweep finds again every few minutes, such as waiting for a
 * new admin, so the journal shows them once.
 *
 * Without `opts.after`: skipped when the pool's latest event of this type, in the last
 * day, says the same thing.
 * With `opts.after` (the event types that end or replace this state, e.g. a hand-over or
 * a hand-back): skipped only when the pool's newest event among this type and those is
 * this very entry, however old. So a state that comes back after one of them (a second
 * client on the pool the same day) is journaled again.
 */
export async function recordPoolEventOnce(
  input: RecordPoolEventInput,
  opts: { after?: string[] } = {},
): Promise<void> {
  try {
    const types = opts.after ? [...new Set([input.eventType, ...opts.after])] : [input.eventType];
    const last = await prisma.adminPoolEvent.findFirst({
      where: {
        adminAccountId: input.adminAccountId,
        eventType: { in: types },
        ...(opts.after ? {} : { createdAt: { gte: new Date(Date.now() - REPEAT_WINDOW_MS) } }),
      },
      orderBy: { createdAt: "desc" },
      select: { eventType: true, adminEmail: true, detail: true },
    });
    if (
      last &&
      last.eventType === input.eventType &&
      (last.adminEmail ?? null) === (input.adminEmail ?? null) &&
      (last.detail ?? null) === (input.detail ?? null)
    ) {
      return;
    }
  } catch {
    // fall through: journal it
  }
  await recordPoolEvent(input);
}

/**
 * The newest event among `types` for each of the pools (pool id → event type). Only
 * for showing the journal: where a recycled pool's hand-over stands is kept on the pool
 * row (operatorRemovalPending, operatorGoogleId), never read back from the journal,
 * whose writes are best effort.
 */
export async function latestEventTypes(adminAccountIds: string[], types: string[]): Promise<Map<string, string>> {
  if (adminAccountIds.length === 0 || types.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ admin_account_id: string; event_type: string }>>`
    SELECT DISTINCT ON (admin_account_id) admin_account_id, event_type
    FROM admin_pool_events
    WHERE admin_account_id IN (${Prisma.join(adminAccountIds)})
      AND event_type IN (${Prisma.join(types)})
    ORDER BY admin_account_id, created_at DESC
  `;
  return new Map(rows.map((r) => [r.admin_account_id, r.event_type]));
}

export async function listPoolEvents(adminAccountId: string) {
  const items = await prisma.adminPoolEvent.findMany({
    where: { adminAccountId },
    orderBy: { createdAt: "desc" },
  });
  return { items };
}
