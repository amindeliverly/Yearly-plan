// New Order additions: project name (find-or-create, labels the order; pools are not stamped), the order's DNS
// account and per-domain overrides, and what the order answers say about them.
// Runs on the scratch database only; nothing here calls Google or a DNS provider.
import { randomUUID } from "node:crypto";
import { check, section, summary, throwsAsync } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { createOrderSchema } from "../../src/modules/orders/order.controller";
import {
  assertDnsAccountsUsable,
  createOrder,
  getOrder,
  listOrders,
} from "../../src/modules/orders/order.service";
import { findOrCreateProject } from "../../src/modules/projects/project.repo";

const SECRET = "sealed-credential-blob-never-returned";

type AppErr = Error & { statusCode?: number };

/** An idle recycled pool of ours that takes a new client (see poolEligibility.ts). */
async function makePool(n: number, projectName: string | null = null) {
  return prisma.adminAccount.create({
    data: {
      displayName: `Pool ${n}`,
      primaryEmail: `op@x${n}.dukori.test`,
      domain: `pool${n}.test`,
      impersonationEmail: `op@x${n}.dukori.test`,
      placeholderDomain: `x${n}.dukori.test`,
      isPlaceholder: true,
      idleSince: new Date(),
      addedAs: "ours",
      accessStatus: "ok",
      workspaceUserCount: 0,
      totalLicenses: 5,
      projectName,
    },
  });
}

function users(...prefixes: string[]) {
  return prefixes.map((p) => ({ emailPrefix: p, fullName: `${p} Tester` }));
}

async function main() {
  // ── 1. Request schema ─────────────────────────────────────────────────────
  section("createOrderSchema: new fields");
  const base = {
    newClient: { fullName: "A Client", email: "a@client.test" },
    subscriptionType: "Google Workspace Business Starter",
    domains: [{ domain: "a.test", users: users("alice") }],
  };
  const uuid = randomUUID();
  check("plain order still parses", createOrderSchema.safeParse(base).success);
  check("order dnsAccountId: a uuid", createOrderSchema.safeParse({ ...base, dnsAccountId: uuid }).success);
  check("order dnsAccountId: null (auto-detect)", createOrderSchema.safeParse({ ...base, dnsAccountId: null }).success);
  check(
    "order dnsAccountId: the legacy Settings account id",
    createOrderSchema.safeParse({ ...base, dnsAccountId: "settings-cloudflare" }).success,
  );
  const bad = createOrderSchema.safeParse({ ...base, dnsAccountId: "cloudflare" });
  check(
    "order dnsAccountId: any other string is refused with a readable message",
    !bad.success && bad.error.issues[0]?.message === "Not a DNS account id",
    bad.success ? null : bad.error.issues,
  );
  check(
    "domain dnsAccountId: uuid and null accepted",
    createOrderSchema.safeParse({
      ...base,
      domains: [
        { domain: "a.test", users: users("alice"), dnsAccountId: uuid },
        { domain: "b.test", users: users("bob"), dnsAccountId: null },
      ],
    }).success,
  );
  check(
    "domain dnsAccountId: junk refused",
    !createOrderSchema.safeParse({ ...base, domains: [{ domain: "a.test", users: users("a"), dnsAccountId: "x" }] })
      .success,
  );
  const trimmed = createOrderSchema.safeParse({ ...base, projectName: "  Acme batch  " });
  check("projectName is trimmed", trimmed.success && trimmed.data.projectName === "Acme batch");
  check("projectName of 120 chars passes", createOrderSchema.safeParse({ ...base, projectName: "p".repeat(120) }).success);
  check("projectName over 120 chars refused", !createOrderSchema.safeParse({ ...base, projectName: "p".repeat(121) }).success);

  // ── 2. DNS accounts named on the order ────────────────────────────────────
  section("DNS accounts must exist and be active");
  const ours = await prisma.dnsAccount.create({
    data: { provider: "cloudflare", label: "Our Cloudflare", credentials: SECRET, isDefault: true },
  });
  const clientKey = await prisma.dnsAccount.create({
    data: { provider: "godaddy", label: "Client GoDaddy", credentials: SECRET },
  });
  const disabled = await prisma.dnsAccount.create({
    data: { provider: "porkbun", label: "Old Porkbun", credentials: SECRET, active: false },
  });

  check("no ids: nothing to check", (await throwsAsync(() => assertDnsAccountsUsable([null, undefined]))) === null);
  check("active accounts pass", (await throwsAsync(() => assertDnsAccountsUsable([ours.id, clientKey.id, ours.id]))) === null);
  const unknownErr = (await throwsAsync(() => assertDnsAccountsUsable([randomUUID()]))) as AppErr | null;
  check("unknown account: 400", unknownErr?.statusCode === 400, unknownErr?.message);
  const disabledErr = (await throwsAsync(() => assertDnsAccountsUsable([ours.id, disabled.id]))) as AppErr | null;
  check(
    "disabled account: 400 naming the account",
    disabledErr?.statusCode === 400 && disabledErr.message.includes("Old Porkbun"),
    disabledErr?.message,
  );
  check("the message carries no credential", !disabledErr?.message.includes(SECRET));
  const legacyErr = (await throwsAsync(() => assertDnsAccountsUsable(["settings-cloudflare"]))) as AppErr | null;
  check("settings-cloudflare without its row: 400", legacyErr?.statusCode === 400, legacyErr?.message);
  await prisma.dnsAccount.create({
    data: { id: "settings-cloudflare", provider: "cloudflare", label: "Settings Cloudflare", credentials: SECRET },
  });
  check(
    "settings-cloudflare once the row exists: passes",
    (await throwsAsync(() => assertDnsAccountsUsable(["settings-cloudflare"]))) === null,
  );

  const refusedEmail = "refused@client.test";
  // compared with the count before: other test files share this scratch database
  const ordersBefore = await prisma.order.count();
  const refused = (await throwsAsync(() =>
    createOrder({
      newClient: { fullName: "Refused", email: refusedEmail },
      subscriptionType: "Starter",
      domains: [{ domain: "refused.test", users: users("r"), dnsAccountId: disabled.id }],
    }),
  )) as AppErr | null;
  check("createOrder with a disabled domain account: 400", refused?.statusCode === 400, refused?.message);
  check(
    "  and nothing was written (no client, no order)",
    (await prisma.client.count({ where: { email: refusedEmail } })) === 0 && (await prisma.order.count()) === ordersBefore,
  );

  // ── 3. Project find-or-create ─────────────────────────────────────────────
  section("Project find-or-create");
  const p1 = await findOrCreateProject("Acme batch");
  const p2 = await findOrCreateProject("Acme batch");
  check("same name twice: one project", !!p1 && p1.id === p2?.id && (await prisma.project.count()) === 1);
  check("it gets a PRJ code", /^PRJ-\d{4}$/.test(p1?.code ?? ""), p1?.code);
  const p3 = await findOrCreateProject("  acme BATCH ");
  check("other case and spaces: the same project", p3?.id === p1?.id && (await prisma.project.count()) === 1);
  check("blank name: no project", (await findOrCreateProject("   ")) === null);
  const inTx = await prisma.$transaction((tx) => findOrCreateProject("Beta", tx));
  check("works inside a transaction, with the next code", !!inTx && inTx.code !== p1?.code, inTx);
  const raced = await Promise.all([findOrCreateProject("Gamma"), findOrCreateProject("Gamma"), findOrCreateProject("Gamma")]);
  check(
    "three at once: one row",
    new Set(raced.map((r) => r?.id)).size === 1 && (await prisma.project.count({ where: { name: "Gamma" } })) === 1,
  );

  // ── 4. createOrder writes project and DNS accounts ────────────────────────
  section("createOrder: project, DNS accounts, pools not stamped");
  const pools = [];
  for (let n = 1; n <= 7; n++) pools.push(await makePool(n, n === 1 || n === 5 ? "Previous client" : null));
  const poolIds = new Set(pools.map((p) => p.id));

  const o1 = await createOrder({
    newClient: { fullName: "Client One", email: "one@client.test" },
    subscriptionType: "Starter",
    projectName: "  Client One batch ",
    dnsAccountId: ours.id,
    domains: [
      { domain: "one-a.test", users: users("a1", "a2"), adminAccountId: pools[0]!.id },
      { domain: "one-b.test", users: users("b1"), dnsAccountId: clientKey.id },
      { domain: "one-c.test", users: users("c1"), dnsAccountId: null },
    ],
  });
  const project = await prisma.project.findUnique({ where: { name: "Client One batch" } });
  check("project created from the trimmed name", !!project);
  check("Order.projectId set", o1.projectId === project?.id, o1.projectId);
  check("Order.dnsAccountId set", o1.dnsAccountId === ours.id);
  const doms = await prisma.orderDomain.findMany({ where: { orderId: o1.id } });
  const dnsOf = (d: string) => doms.find((x) => x.domain === d)?.dnsAccountId;
  check("domain without a choice: the order's account", dnsOf("one-a.test") === ours.id);
  check("domain with its own account: that account", dnsOf("one-b.test") === clientKey.id);
  check("domain with null: the order's account", dnsOf("one-c.test") === ours.id);
  const taken = await prisma.adminAccount.findMany({ where: { id: { in: doms.map((d) => d.adminAccountId!) } } });
  check("each domain in a pool of its own", new Set(taken.map((t) => t.id)).size === 3);
  check(
    "the pools it took are not stamped with the project (their old project is cleared, as before)",
    taken.every((t) => t.projectId === null && t.projectName === null),
    taken.map((t) => [t.displayName, t.projectName]),
  );

  const o2 = await createOrder({
    newClient: { fullName: "Client Two", email: "two@client.test" },
    subscriptionType: "Starter",
    domains: [{ domain: "two-a.test", users: users("x"), adminAccountId: pools[4]!.id }],
  });
  const d2 = await prisma.orderDomain.findFirst({ where: { orderId: o2.id } });
  check("no project: Order.projectId null", o2.projectId === null);
  check("no DNS choice: order and domain null (auto-detect)", o2.dnsAccountId === null && d2?.dnsAccountId === null);
  const pool2 = await prisma.adminAccount.findUnique({ where: { id: d2!.adminAccountId! } });
  check("no project: the pool's old project is cleared, as before", pool2?.projectId === null && pool2?.projectName === null, pool2?.projectName);

  const o3 = await createOrder({
    newClient: { fullName: "Client Three", email: "three@client.test" },
    subscriptionType: "Starter",
    projectName: "client one BATCH",
    domains: [{ domain: "three-a.test", users: users("y") }],
  });
  check("another client may use the same project name (it only labels orders)", o3.projectId === project?.id);
  check("  and no pool was stamped", (await prisma.adminAccount.count({ where: { projectId: project!.id } })) === 0);

  const client1 = await prisma.client.findUnique({ where: { email: "one@client.test" } });
  const o4 = await createOrder({
    clientId: client1!.id,
    subscriptionType: "Starter",
    projectName: "client one batch",
    domains: [{ domain: "one-d.test", users: users("d1") }],
  });
  check("same client, same name in other case: the same project", o4.projectId === project?.id);
  check("still one project of that name", (await prisma.project.count({ where: { name: { equals: "client one batch", mode: "insensitive" } } })) === 1);
  check(
    "still no pool in the project",
    (await prisma.adminAccount.count({ where: { projectId: project!.id, id: { in: [...poolIds] } } })) === 0,
  );

  // A project that holds old pools: the order is filed under it, and the old pools are untouched.
  const oldPool = await prisma.adminAccount.create({
    data: {
      displayName: "Old pool",
      primaryEmail: "admin@oldclient.test",
      domain: "oldclient.test",
      impersonationEmail: "admin@oldclient.test",
      accessStatus: "ok",
      projectName: "Umbrella old",
    },
  });
  const o5 = await createOrder({
    newClient: { fullName: "Client Four", email: "four@client.test" },
    subscriptionType: "Starter",
    projectName: "Umbrella old",
    domains: [{ domain: "four-a.test", users: users("z") }],
  });
  const umbrella = await prisma.project.findUnique({ where: { name: "Umbrella old" } });
  check("a project name of old pools: the order is filed under it", !!umbrella && o5.projectId === umbrella.id);
  const oldAfter = await prisma.adminAccount.findUnique({ where: { id: oldPool.id } });
  check("  the old pool is untouched", oldAfter?.projectName === "Umbrella old" && oldAfter.projectId === null);
  const d5 = await prisma.orderDomain.findFirst({ where: { orderId: o5.id } });
  check("  the new domain did not go into the old pool", d5?.adminAccountId !== oldPool.id);

  // ── 5. Order answers ──────────────────────────────────────────────────────
  section("Order detail and list answers");
  const detail = await getOrder(o1.id);
  check(
    "detail: project {id, code, name}",
    detail.project?.id === project?.id && detail.project?.code === project?.code && detail.project?.name === "Client One batch",
    detail.project,
  );
  check(
    "detail: the order's DNS account ref",
    detail.dnsAccount?.id === ours.id &&
      detail.dnsAccount.label === "Our Cloudflare" &&
      detail.dnsAccount.provider === "cloudflare" &&
      detail.dnsAccount.providerLabel === "Cloudflare",
    detail.dnsAccount,
  );
  const b = detail.domains.find((d) => d.domain === "one-b.test");
  check("detail: each domain's DNS account ref", b?.dnsAccount?.id === clientKey.id && b.dnsAccount.providerLabel === "GoDaddy", b?.dnsAccount);
  check("detail: no credential anywhere", !JSON.stringify(detail).includes(SECRET) && !JSON.stringify(detail).includes("credentials"));
  const plain = await getOrder(o2.id);
  check("detail without project or account: both null", plain.project === null && plain.dnsAccount === null);

  const list = await listOrders({});
  const row = list.items.find((i) => i.id === o1.id);
  check("list: project and DNS account refs", row?.project?.name === "Client One batch" && row?.dnsAccount?.id === ours.id);
  check(
    "list: each domain's DNS account ref",
    row?.domains.find((d) => d.domain === "one-b.test")?.dnsAccount?.label === "Client GoDaddy",
  );
  check("list: no credential anywhere", !JSON.stringify(list).includes(SECRET));
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.$disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
