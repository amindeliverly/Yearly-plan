// New Order without plan and payment (they live on the order website): the order's External ID
// (stored, unique, searchable, a duplicate refused with the order that has it) and the default plan.
// Runs on the scratch database only; nothing here calls Google or a DNS provider.
import { check, section, summary, throwsAsync } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { createOrderSchema } from "../../src/modules/orders/order.controller";
import { createOrder, DEFAULT_PLAN, getOrder, listOrders } from "../../src/modules/orders/order.service";

type AppErr = Error & { statusCode?: number };

/** An idle recycled pool of ours that takes a new client (see poolEligibility.ts). */
async function makePool(n: number) {
  return prisma.adminAccount.create({
    data: {
      displayName: `Ext pool ${n}`,
      primaryEmail: `op@ext${n}.dukori.test`,
      domain: `extpool${n}.test`,
      impersonationEmail: `op@ext${n}.dukori.test`,
      placeholderDomain: `ext${n}.dukori.test`,
      isPlaceholder: true,
      idleSince: new Date(),
      addedAs: "ours",
      accessStatus: "ok",
      workspaceUserCount: 0,
      totalLicenses: 5,
    },
  });
}

const users = (p: string) => [{ emailPrefix: p, fullName: `${p} Tester` }];

async function main() {
  section("createOrderSchema: External ID and an optional plan");
  const base = {
    newClient: { fullName: "Ext Client", email: "ext@client.test" },
    domains: [{ domain: "ext-a.test", users: users("a") }],
  };
  const noPlan = createOrderSchema.safeParse(base);
  check("no plan, no billing, no payment: parses", noPlan.success, noPlan.success ? undefined : noPlan.error.issues);
  const trimmed = createOrderSchema.safeParse({ ...base, externalId: "  WEB-1  " });
  check("externalId trimmed", trimmed.success && trimmed.data.externalId === "WEB-1");
  const blank = createOrderSchema.safeParse({ ...base, externalId: "   " });
  check("blank externalId: none", blank.success && blank.data.externalId === undefined);
  check("externalId of 100 chars passes", createOrderSchema.safeParse({ ...base, externalId: "x".repeat(100) }).success);
  check("externalId over 100 chars refused", !createOrderSchema.safeParse({ ...base, externalId: "x".repeat(101) }).success);
  check("an empty plan is still refused", !createOrderSchema.safeParse({ ...base, subscriptionType: " " }).success);

  for (let n = 1; n <= 6; n++) await makePool(n);

  section("createOrder: default plan, External ID stored");
  const o1 = await createOrder({
    newClient: { fullName: "Ext One", email: "ext-one@client.test" },
    externalId: "WEB-10234",
    domains: [{ domain: "ext-one.test", users: users("one") }],
  });
  check("no plan sent: the default plan", o1.subscriptionType === DEFAULT_PLAN, o1.subscriptionType);
  check("payment defaults to manual, not paid", o1.paymentMethod === "manual" && o1.manuallyPaid === false);
  check("externalId stored", o1.externalId === "WEB-10234");
  const detail = await getOrder(o1.id);
  check("order detail carries externalId", detail.externalId === "WEB-10234");

  section("A duplicate External ID is refused, naming the order that has it");
  const clientsBefore = await prisma.client.count();
  const dup = (await throwsAsync(() =>
    createOrder({
      newClient: { fullName: "Ext Two", email: "ext-two@client.test" },
      externalId: "WEB-10234",
      domains: [{ domain: "ext-two.test", users: users("two") }],
    }),
  )) as AppErr | null;
  check("duplicate: 409", dup?.statusCode === 409, dup?.message);
  check("duplicate: names the order", !!dup && dup.message.includes(o1.orderNumber), dup?.message);
  check("duplicate: no client was created", (await prisma.client.count()) === clientsBefore);
  const dupCase = (await throwsAsync(() =>
    createOrder({
      newClient: { fullName: "Ext Two", email: "ext-two@client.test" },
      externalId: "web-10234",
      domains: [{ domain: "ext-two.test", users: users("two") }],
    }),
  )) as AppErr | null;
  check("the same ID in other case: also 409", dupCase?.statusCode === 409, dupCase?.message);

  section("Two orders sent at once with the same new External ID: one is placed, the other gets 409");
  const race = await Promise.allSettled(
    [1, 2].map((i) =>
      createOrder({
        newClient: { fullName: `Racer ${i}`, email: `racer${i}@client.test` },
        externalId: "WEB-RACE",
        domains: [{ domain: `racer${i}.test`, users: users("r") }],
      }),
    ),
  );
  const ok = race.filter((r) => r.status === "fulfilled").length;
  const refused = race.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason as AppErr);
  check(
    "one placed, one refused with 409",
    ok === 1 && refused.length === 1 && refused[0]?.statusCode === 409,
    race.map((r) => (r.status === "fulfilled" ? "ok" : `${(r.reason as AppErr).statusCode}: ${(r.reason as AppErr).message}`)),
  );
  check("only one order has it", (await prisma.order.count({ where: { externalId: "WEB-RACE" } })) === 1);

  section("Orders search finds the External ID");
  const byFull = await listOrders({ search: "WEB-10234" });
  check("search by the whole ID", byFull.items.some((i) => i.id === o1.id));
  const byPart = await listOrders({ search: "web-102" });
  check("search by part of it, any case", byPart.items.some((i) => i.id === o1.id));
  const row = byFull.items.find((i) => i.id === o1.id);
  check("list rows carry externalId", row?.externalId === "WEB-10234");
  const none = await listOrders({ search: "WEB-NOPE" });
  check("an unknown ID finds nothing", none.items.length === 0);

  section("An order without an External ID");
  const o3 = await createOrder({
    newClient: { fullName: "Ext Three", email: "ext-three@client.test" },
    domains: [{ domain: "ext-three.test", users: users("three") }],
  });
  check("externalId null", o3.externalId === null);
  const o4 = await createOrder({
    newClient: { fullName: "Ext Four", email: "ext-four@client.test" },
    domains: [{ domain: "ext-four.test", users: users("four") }],
  });
  check("many orders may have none (unique allows several nulls)", o4.externalId === null);
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
