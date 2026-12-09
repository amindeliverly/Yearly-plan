// Bulk cancel (ticked orders, a client's orders, a project's orders): the preview of what
// goes and what is left out, the projects chosen on New Order on the Projects pages, and the
// pool-tag project cancel refusing a project that has open orders. Scratch database only;
// nothing here calls Google, a DNS provider or the cancel itself.
import { check, section, summary, throwsAsync } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { bulkCancelPreviewSchema } from "../../src/modules/orders/order.controller";
import { previewBulkCancel } from "../../src/modules/orders/bulkCancel.service";
import { cancelProjectByName } from "../../src/modules/orders/orderCancellation.service";
import { getProjectByName, listProjects } from "../../src/modules/projects/projects.service";

type AppErr = Error & { statusCode?: number };

let seq = 0;
const day = new Date("2026-12-01");

/** A recycled pool of ours (on our sub-domain), as New Order places clients in. */
function ourPool(n: number) {
  return prisma.adminAccount.create({
    data: {
      displayName: `Bulk pool ${n}`,
      primaryEmail: `op@bulk${n}.dukori.test`,
      domain: `bulkpool${n}.test`,
      impersonationEmail: `op@bulk${n}.dukori.test`,
      placeholderDomain: `bulk${n}.dukori.test`,
      isPlaceholder: true,
      addedAs: "ours",
      accessStatus: "ok",
      totalLicenses: 3,
    },
  });
}

/** An old pool (added before pool types existed). */
function oldPool(n: number, projectName?: string) {
  return prisma.adminAccount.create({
    data: {
      displayName: `Old pool ${n}`,
      primaryEmail: `admin@old${n}.test`,
      domain: `old${n}.test`,
      impersonationEmail: `admin@old${n}.test`,
      totalLicenses: 5,
      ...(projectName ? { projectName } : {}),
    },
  });
}

async function order(
  clientId: string,
  opts: {
    status?: "pending" | "active" | "cancelled";
    projectId?: string;
    domains?: Array<{ domain: string; poolId?: string; status?: "active" | "cancelled"; users?: Array<"active" | "deleted"> }>;
  } = {},
) {
  seq++;
  const o = await prisma.order.create({
    data: {
      orderNumber: `ORD-TEST-${String(seq).padStart(4, "0")}`,
      clientId,
      subscriptionType: "Google Workspace Business Starter",
      totalSeats: 1,
      startDate: day,
      endDate: day,
      renewalDate: day,
      status: opts.status ?? "active",
      projectId: opts.projectId ?? null,
    },
  });
  for (const d of opts.domains ?? []) {
    const od = await prisma.orderDomain.create({
      data: {
        orderId: o.id,
        domain: d.domain,
        seatsRequested: 1,
        status: d.status ?? "active",
        adminAccountId: d.poolId ?? null,
        ...(d.status === "cancelled" ? { removedAt: day } : {}),
      },
    });
    for (const [i, st] of (d.users ?? []).entries()) {
      await prisma.orderUser.create({
        data: {
          orderId: o.id,
          orderDomainId: od.id,
          emailPrefix: `u${i}`,
          email: `u${i}@${d.domain}`,
          fullName: `User ${i}`,
          status: st,
        },
      });
    }
  }
  return o;
}

async function main() {
  section("The preview's scope: exactly one of ticked orders, a client, a project");
  const id = "6f1c1b7e-8a6d-4d7e-9b51-3c3f6f0a1111";
  check("ticked orders", bulkCancelPreviewSchema.safeParse({ orderIds: [id] }).success);
  check("a client", bulkCancelPreviewSchema.safeParse({ clientId: id }).success);
  check("a project", bulkCancelPreviewSchema.safeParse({ projectId: id }).success);
  check("nothing: refused", !bulkCancelPreviewSchema.safeParse({}).success);
  check("two scopes at once: refused", !bulkCancelPreviewSchema.safeParse({ orderIds: [id], clientId: id }).success);
  check("no ticked orders: refused", !bulkCancelPreviewSchema.safeParse({ orderIds: [] }).success);
  check("not an id: refused", !bulkCancelPreviewSchema.safeParse({ clientId: "abc" }).success);
  check("over 200 orders: refused", !bulkCancelPreviewSchema.safeParse({ orderIds: Array(201).fill(id) }).success);

  const nora = await prisma.client.create({ data: { fullName: "Nora Bulk", email: "nora@bulk.test" } });
  const omar = await prisma.client.create({ data: { fullName: "Omar Other", email: "omar@bulk.test" } });
  const project = await prisma.project.create({ data: { code: "PRJ-T001", name: "Bulk launch" } });
  const p1 = await ourPool(1);
  const p2 = await ourPool(2);
  const old = await oldPool(1);

  const live = await order(nora.id, {
    projectId: project.id,
    domains: [{ domain: "nora-a.test", poolId: p1.id, users: ["active", "active", "deleted"] }],
  });
  const two = await order(nora.id, {
    projectId: project.id,
    domains: [
      { domain: "nora-b.test", poolId: p2.id, users: ["active"] },
      { domain: "nora-gone.test", poolId: p2.id, status: "cancelled", users: ["deleted"] },
    ],
  });
  const onOld = await order(nora.id, { domains: [{ domain: "nora-old.test", poolId: old.id, users: ["active"] }] });
  const closed = await order(nora.id, { status: "cancelled", domains: [{ domain: "nora-c.test", poolId: p1.id, status: "cancelled" }] });
  const unplaced = await order(nora.id, { status: "pending", projectId: project.id, domains: [{ domain: "nora-wait.test" }] });
  const others = await order(omar.id, { domains: [{ domain: "omar.test", poolId: p2.id, status: "cancelled" }] });

  section("Ticked orders");
  const ticked = await previewBulkCancel({ orderIds: [live.id, two.id, onOld.id, closed.id, unplaced.id] });
  const by = (oid: string) => ticked.orders.find((o) => o.id === oid);
  check("every ticked order is listed", ticked.orders.length === 5, ticked.orders.map((o) => o.orderNumber));
  check("a live order is cancelled: its live domain, pool and users", by(live.id)?.skip === null && by(live.id)?.domains === 1 && by(live.id)?.pools === 1 && by(live.id)?.users === 2, by(live.id));
  check("  a cancelled domain and a deleted user don't count", by(two.id)?.domains === 1 && by(two.id)?.users === 1, by(two.id));
  check("an order on an old pool is left out, naming the domain", by(onOld.id)?.skip === "old_pool" && !!by(onOld.id)?.reason?.includes("nora-old.test"), by(onOld.id));
  check("a cancelled order is left out", by(closed.id)?.skip === "closed", by(closed.id));
  check("an order not placed yet is cancelled (no pool)", by(unplaced.id)?.skip === null && by(unplaced.id)?.pools === 0, by(unplaced.id));
  check(
    "totals count only what is cancelled",
    ticked.totals.orders === 3 && ticked.totals.domains === 3 && ticked.totals.pools === 2 && ticked.totals.users === 3 && ticked.totals.leftOut === 2,
    ticked.totals,
  );
  check("the client is named on each order", by(live.id)?.client.email === "nora@bulk.test");

  section("A client's orders");
  const client = await previewBulkCancel({ clientId: nora.id });
  check("all of Nora's orders, none of Omar's", client.orders.length === 5 && !client.orders.some((o) => o.id === others.id), client.orders.length);
  check("  same totals as ticking them", client.totals.orders === 3 && client.totals.users === 3, client.totals);

  section("A project's orders");
  const proj = await previewBulkCancel({ projectId: project.id });
  check("only the project's orders", proj.orders.length === 3 && proj.orders.every((o) => [live.id, two.id, unplaced.id].includes(o.id)), proj.orders.map((o) => o.orderNumber));
  check("  all three are cancelled", proj.totals.orders === 3 && proj.totals.leftOut === 0, proj.totals);

  section("An empty scope");
  const none = await previewBulkCancel({ clientId: "6f1c1b7e-8a6d-4d7e-9b51-3c3f6f0a9999" });
  check("no orders: nothing to cancel", none.orders.length === 0 && none.totals.orders === 0);

  section("Projects: a project chosen on New Order is listed and shows its orders");
  await oldPool(2, "Old batch");
  const list = await listProjects();
  const row = list.items.find((r) => r.projectName === "Bulk launch");
  check("listed, with the pools its orders sit in", row?.adminCount === 2 && row?.code === "PRJ-T001", row);
  check("a pool-tag project is still listed", list.items.some((r) => r.projectName === "Old batch" && r.adminCount === 1));
  check("untagged pools stay under (Unassigned)", list.items.some((r) => r.projectName === "(Unassigned)"));
  const searched = await listProjects({ search: "bulk" });
  check("search finds it, and not (Unassigned)", searched.items.some((r) => r.projectName === "Bulk launch") && !searched.items.some((r) => r.projectName === "(Unassigned)"), searched.items.map((r) => r.projectName));
  await prisma.project.create({ data: { code: "PRJ-T002", name: "Only waiting" } });
  await order(omar.id, { status: "pending", projectId: (await prisma.project.findUniqueOrThrow({ where: { name: "Only waiting" } })).id });
  const waiting = (await listProjects()).items.find((r) => r.projectName === "Only waiting");
  check("a project whose orders have no pool yet is listed with 0 pools", waiting?.adminCount === 0, waiting);

  const detail = await getProjectByName("Bulk launch");
  check("detail lists its orders", detail.orders.length === 3 && detail.orders.every((o) => o.client.email === "nora@bulk.test"), detail.orders.map((o) => o.orderNumber));
  check("detail has its pools", detail.pools.length === 2);
  const domains = detail.pools.flatMap((u) => u.domains.map((d) => d.domain)).sort();
  check(
    "a pool reached through an order lists only the project's domains (not an earlier client's)",
    !domains.includes("omar.test") && !domains.includes("nora-c.test") && domains.includes("nora-a.test") && domains.includes("nora-gone.test"),
    domains,
  );
  check("detail of a project with only an unplaced order works", (await getProjectByName("Only waiting")).orders.length === 1);
  const oldDetail = await getProjectByName("Old batch");
  check("a pool-tag project has no orders", oldDetail.orders.length === 0 && oldDetail.pools.length === 1);
  const missing = (await throwsAsync(() => getProjectByName("No such project"))) as AppErr | null;
  check("an unknown project: 404", missing?.statusCode === 404, missing?.message);

  section("The pool-tag project cancel refuses a project that has open orders");
  const before = await prisma.orderDomain.count({ where: { status: "cancelled" } });
  const refused = (await throwsAsync(() => cancelProjectByName("Bulk launch"))) as AppErr | null;
  check("409, pointing to the order-by-order cancel", refused?.statusCode === 409 && /open order/.test(refused.message), refused?.message);
  check("  nothing changed", (await prisma.orderDomain.count({ where: { status: "cancelled" } })) === before);
}

/** Everything this file made: the test files share one scratch database. */
async function cleanup() {
  const clients = (await prisma.client.findMany({ where: { email: { endsWith: "@bulk.test" } }, select: { id: true } })).map((c) => c.id);
  await prisma.orderUser.deleteMany({ where: { order: { clientId: { in: clients } } } });
  await prisma.orderDomain.deleteMany({ where: { order: { clientId: { in: clients } } } });
  await prisma.order.deleteMany({ where: { clientId: { in: clients } } });
  await prisma.project.deleteMany({ where: { code: { startsWith: "PRJ-T" } } });
  await prisma.adminAccount.deleteMany({ where: { OR: [{ displayName: { startsWith: "Bulk pool" } }, { displayName: { startsWith: "Old pool" } }] } });
  await prisma.client.deleteMany({ where: { id: { in: clients } } });
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await cleanup().catch((e) => check("cleanup", false, String(e?.message ?? e)));
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
