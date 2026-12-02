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

export async function listPoolEvents(adminAccountId: string) {
  const items = await prisma.adminPoolEvent.findMany({
    where: { adminAccountId },
    orderBy: { createdAt: "desc" },
  });
  return { items };
}
