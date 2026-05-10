import { prisma } from "../../lib/database.js";
import { logger } from "../../lib/logger.js";
import type { ActorType, Severity } from "@prisma/client";

export interface AuditEvent {
  eventType: string;
  actorType: ActorType;
  actorId?: string | null;
  actorEmail?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  adminAccountId?: string | null;
  ip?: string | string[] | null | undefined;
  userAgent?: string | string[] | null | undefined;
  payload?: unknown;
  severity?: Severity;
}

function firstString(v: string | string[] | null | undefined): string | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

export async function writeAudit(event: AuditEvent): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        eventType: event.eventType,
        actorType: event.actorType,
        actorId: event.actorId ?? null,
        actorEmail: event.actorEmail ?? null,
        targetType: event.targetType ?? null,
        targetId: event.targetId ?? null,
        targetLabel: event.targetLabel ?? null,
        adminAccountId: event.adminAccountId ?? null,
        ipAddress: firstString(event.ip),
        userAgent: firstString(event.userAgent),
        payload: (event.payload as object | null | undefined) ?? undefined,
        severity: event.severity ?? "info",
      },
    });
  } catch (err) {
    logger.error({ err, event }, "failed to write audit log");
  }
}

export interface AuditQuery {
  eventType?: string;
  actorEmail?: string;
  targetType?: string;
  targetId?: string;
  adminAccountId?: string;
  severity?: Severity;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
}

export async function listAuditLogs(q: AuditQuery) {
  const limit = Math.min(q.limit ?? 50, 500);
  const where = {
    ...(q.eventType && { eventType: q.eventType }),
    ...(q.actorEmail && { actorEmail: q.actorEmail }),
    ...(q.targetType && { targetType: q.targetType }),
    ...(q.targetId && { targetId: q.targetId }),
    ...(q.adminAccountId && { adminAccountId: q.adminAccountId }),
    ...(q.severity && { severity: q.severity }),
    ...((q.from || q.to) && {
      createdAt: {
        ...(q.from && { gte: q.from }),
        ...(q.to && { lte: q.to }),
      },
    }),
  };

  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: q.offset ?? 0,
    }),
    prisma.auditLog.count({ where }),
  ]);

  return { items, total, limit, offset: q.offset ?? 0 };
}
