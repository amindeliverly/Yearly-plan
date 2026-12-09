import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { LIVE_ORDER_DOMAIN } from "../admins/adminRotation.service.js";
import { isLegacyPool } from "../admins/poolOperator.js";
import { CLOSED_ORDER_STATUSES } from "./orderProvisioningEngine.js";

/**
 * Which orders a bulk cancel covers: orders ticked on the Orders list, every order of a
 * client, or every order of a project (Order.projectId, set on New Order).
 */
export type BulkCancelScope = { orderIds: string[] } | { clientId: string } | { projectId: string };

/** Why an order of the scope is left out of the bulk cancel. */
export type BulkCancelSkip = "closed" | "old_pool";

export interface BulkCancelOrder {
  id: string;
  orderNumber: string;
  externalId: string | null;
  status: string;
  client: { id: string; fullName: string; email: string };
  /** live domains (not cancelled or removed) */
  domains: number;
  /** pools those domains sit in */
  pools: number;
  /** users of those domains that are not deleted */
  users: number;
  /** null: the bulk cancel cancels it */
  skip: BulkCancelSkip | null;
  reason: string | null;
}

/** Most orders one bulk cancel looks at. */
export const BULK_CANCEL_MAX = 200;

function whereOf(scope: BulkCancelScope): Prisma.OrderWhereInput {
  if ("orderIds" in scope) return { id: { in: scope.orderIds.slice(0, BULK_CANCEL_MAX) } };
  if ("clientId" in scope) return { clientId: scope.clientId };
  return { projectId: scope.projectId };
}

/**
 * What a bulk cancel of `scope` would do, read from the database only: each order with
 * its live domains, pools and users, and whether it is cancelled or left out.
 *
 * Left out:
 * - an order that is cancelled already;
 * - an order with a live domain on an old pool (added before pool types existed). The
 *   owner keeps old pools as they are, so a bulk cancel never touches them; the order's
 *   own page can still cancel it.
 *
 * The cancel itself is each order's own cancel (POST /orders/:id/cancel), sent one after
 * the other by the dashboard, so every order keeps its own answer and request time.
 */
export async function previewBulkCancel(scope: BulkCancelScope) {
  const rows = await prisma.order.findMany({
    where: whereOf(scope),
    orderBy: { createdAt: "asc" },
    take: BULK_CANCEL_MAX,
    select: {
      id: true,
      orderNumber: true,
      externalId: true,
      status: true,
      client: { select: { id: true, fullName: true, email: true } },
      domains: {
        where: LIVE_ORDER_DOMAIN,
        orderBy: { domain: "asc" },
        select: {
          domain: true,
          adminAccountId: true,
          adminAccount: true,
          users: { where: { status: { not: "deleted" } }, select: { id: true } },
        },
      },
    },
  });

  const orders: BulkCancelOrder[] = rows.map((o) => {
    const pools = new Set(o.domains.flatMap((d) => (d.adminAccountId ? [d.adminAccountId] : [])));
    const base = {
      id: o.id,
      orderNumber: o.orderNumber,
      externalId: o.externalId,
      status: o.status,
      client: o.client,
      domains: o.domains.length,
      pools: pools.size,
      users: o.domains.reduce((n, d) => n + d.users.length, 0),
    };
    if (CLOSED_ORDER_STATUSES.includes(o.status)) {
      return { ...base, skip: "closed" as const, reason: "Cancelled already." };
    }
    const old = o.domains.filter((d) => d.adminAccount && isLegacyPool(d.adminAccount)).map((d) => d.domain);
    if (old.length > 0) {
      return {
        ...base,
        skip: "old_pool" as const,
        reason: `${old.join(", ")} ${old.length === 1 ? "is" : "are"} on an old pool. Old pools stay as they are, so this order is left out: cancel it on its own page if you mean to.`,
      };
    }
    return { ...base, skip: null, reason: null };
  });

  const going = orders.filter((o) => o.skip === null);
  const goingIds = new Set(going.map((o) => o.id));
  const pools = new Set(
    rows.filter((o) => goingIds.has(o.id)).flatMap((o) => o.domains.flatMap((d) => (d.adminAccountId ? [d.adminAccountId] : []))),
  );
  return {
    orders,
    totals: {
      orders: going.length,
      domains: going.reduce((n, o) => n + o.domains, 0),
      pools: pools.size,
      users: going.reduce((n, o) => n + o.users, 0),
      leftOut: orders.length - going.length,
    },
  };
}
