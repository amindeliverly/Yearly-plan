
// ═════════════════════════════════════════════════════════════════════════════
// Reviewer probes (each prints what happens; "FAIL" = the invariant is broken)
// ═════════════════════════════════════════════════════════════════════════════

section("R1. every user fits in the free seats, the new admin is not usable yet on the first run");
{
  const R = await mkRecycledPool("r1pool", "r1pool.dukori.test", 4);
  R.w.tokenDelayMs = 10 * 60_000;
  const O = await mkOrder(R.pool.id, R.w, [{ domain: "fits.test", users: ["amy", "ben"] }]);
  const r1 = await provisionUsersForDomain(O.ods[0]!.od.id);
  const od1 = await prisma.orderDomain.findUniqueOrThrow({ where: { id: O.ods[0]!.od.id } });
  console.log("   first run:", JSON.stringify(r1), "domain status:", od1.status);
  // Google finishes setting amy up.
  R.w.users.get("amy@fits.test")!.readyAt = 0;
  const sw = await sweepPendingVerifications();
  const p = await pool(R.pool.id);
  console.log("   sweep:", JSON.stringify(sw), "runs as:", p.impersonationEmail, "operator still in Google:", R.w.users.has(R.op));
  check("R1: a later sweep hands the pool over once the admin works", p.impersonationEmail === "amy@fits.test" && !R.w.users.has(R.op), { runsAs: p.impersonationEmail, sw });
  const sync = await syncAdminLicense(R.pool.id);
  console.log("   license sync:", JSON.stringify(sync), "Google accounts:", R.w.users.size, "licensed:", [...R.w.users.values()].filter((u) => u.licensed).length);
  check("R1: reported free seats match Google while our operator still holds one", sync.free === R.w.seats - [...R.w.users.values()].filter((u) => u.licensed).length, sync);
}

section("R2. a primary-swap task is between migrate_admin and remove_domain; a placement on another domain of the same client runs");
{
  const sub = "r2pool.dukori.test";
  const R = await mkRecycledPool("r2pool", sub, 3); // operator already moved to the sub-domain by migrate_admin
  // the old primary (being cancelled) is still in the workspace, users already deleted inline
  R.w.domains.set("oldprimary.test", { domainName: "oldprimary.test", isPrimary: false, verified: true });
  const O = await mkOrder(R.pool.id, R.w, [
    { domain: "oldprimary.test", users: ["pat"] },
    { domain: "second.test", users: ["sam", "sue"] },
  ]);
  const [P, S] = O.ods;
  await prisma.orderDomain.update({ where: { id: P!.od.id }, data: { status: "cancelling" } });
  await prisma.orderUser.update({ where: { id: P!.users[0].id }, data: { status: "deleted" } });
  addUser(R.w, "sam@second.test", { isAdmin: true, licensed: true });
  await prisma.orderUser.update({ where: { id: S!.users[0].id }, data: { status: "active" } });
  await prisma.orderDomain.update({ where: { id: S!.od.id }, data: { status: "provisioning" } });
  const run = await createMigrationRun({ label: "Recycle oldprimary.test" });
  const task = await enqueueMigrationTask({ migrationRunId: run.id, adminAccountId: R.pool.id, orderDomainId: P!.od.id, clientDomain: "oldprimary.test", targetSubdomain: sub });
  const steps = (task.steps as any[]).map((s) => (s.key === "remove_domain" ? s : { ...s, status: "done" }));
  await prisma.migrationTask.update({ where: { id: task.id }, data: { steps, status: "pending" } });
  await provisionUsersForDomain(S!.od.id);
  const p = await pool(R.pool.id);
  console.log("   after placing second.test: runs as", p.impersonationEmail, "| operator in Google:", R.w.users.has(R.op));
  await executeTask(task.id);
  const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: task.id } });
  console.log("   primary-swap task:", t.status, "|", t.errorMessage);
  check("R2: the primary swap finishes (no hand-over while it runs)", t.status === "succeeded", { status: t.status, err: t.errorMessage, runsAs: p.impersonationEmail });
}

section("R3. cancel the whole order while a placement holds the pool lock");
{
  const R = await mkRecycledPool("r3pool", "r3pool.dukori.test", 3);
  R.w.tokenDelayMs = 10 * 60_000;
  const O = await mkOrder(R.pool.id, R.w, [{ domain: "busy.test", users: ["amy", "ben", "cid"] }]);
  await provisionUsersForDomain(O.ods[0]!.od.id); // amy + ben created, cid pending (waiting for amy)
  let release!: () => void;
  const holder = withPoolLock(R.pool.id, () => new Promise<void>((r) => (release = r)));
  await new Promise((r) => setTimeout(r, 300));
  // the fixed cancel throws (names the busy domain) instead of returning ok
  let res: any;
  try {
    res = await cancelOrder(O.order.id, actor);
  } catch (e) {
    res = { ok: false, error: (e as Error).message };
  }
  release();
  await holder;
  const order = await prisma.order.findUniqueOrThrow({ where: { id: O.order.id } });
  const od = await prisma.orderDomain.findUniqueOrThrow({ where: { id: O.ods[0]!.od.id } });
  console.log("   cancelOrder returned:", JSON.stringify(res), "| order:", order.status, "| domain:", od.status);
  check("R3: cancelOrder does not report success while a domain was not cancelled", !(res.ok && order.status === "cancelled" && od.status !== "cancelled" && od.status !== "cancelling"), { res, order: order.status, domain: od.status });
  await prisma.order.update({ where: { id: O.order.id }, data: { status: "cancelled" } });
  R.w.users.get("amy@busy.test")!.readyAt = 0;
  await sweepPendingVerifications();
  const p = await pool(R.pool.id);
  const cid = await userRow(O.ods[0]!.users[2].id);
  console.log("   after the next sweep: runs as", p.impersonationEmail, "| cid:", cid.status, "| operator in Google:", R.w.users.has(R.op));
  check("R3: a cancelled order's pool is not handed to its client afterwards", p.impersonationEmail === R.op, { runsAs: p.impersonationEmail, cid: cid.status });
}

section("R4. hand-back when the client re-created our operator's address as its own super admin");
{
  const R = await mkRecycledPool("r4pool", "r4pool.dukori.test", 3);
  const O = await mkOrder(R.pool.id, R.w, [{ domain: "sly.test", users: ["amy", "ben", "cid"] }]);
  await provisionUsersForDomain(O.ods[0]!.od.id);
  const p0 = await pool(R.pool.id);
  console.log("   after placement: runs as", p0.impersonationEmail, "| consoleEmail", p0.consoleEmail, "| operator in Google:", R.w.users.has(R.op));
  check("R4a: consoleEmail does not point at a deleted account after the hand-over", R.w.users.has((p0.consoleEmail ?? p0.impersonationEmail).toLowerCase()), { consoleEmail: p0.consoleEmail });
  // the client (super admin) restores / re-creates s-patel@ and makes it super admin with its own password
  addUser(R.w, R.op, { isAdmin: true, licensed: false, password: "client-knows-this" });
  const c = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  for (let i = 0; i < 4; i++) {
    const t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: (c as any).migrationTaskId } });
    if (t.status === "succeeded" || t.status === "failed") break;
    await prisma.migrationTask.update({ where: { id: t.id }, data: { status: "pending", nextAttemptAt: null } });
    await executeTask(t.id);
  }
  const p = await pool(R.pool.id);
  const g = R.w.users.get(p.impersonationEmail);
  console.log("   after hand-back: runs as", p.impersonationEmail, "| stored password:", p.password, "| Google password:", g?.password);
  check("R4b: after the hand-back only the system knows our operator's password (our admin at a new address; the client's account at R.op left alone)", p.impersonationEmail !== R.op && g && g.password === p.password, { imp: p.impersonationEmail, stored: p.password, google: g?.password });
}

section("R5. the client creates a user on the workspace primary (our sub-domain) while it holds the pool");
{
  const R = await mkRecycledPool("r5pool", "r5pool.dukori.test", 4);
  const O = await mkOrder(R.pool.id, R.w, [{ domain: "own.test", users: ["amy", "ben", "cid"] }]);
  await provisionUsersForDomain(O.ods[0]!.od.id);
  addUser(R.w, "joe@r5pool.dukori.test", { licensed: true }); // created by the client in the Admin console (default domain = primary)
  const sync = await syncAdminLicense(R.pool.id);
  const p = await pool(R.pool.id);
  const licensed = [...R.w.users.values()].filter((u) => u.licensed).length;
  console.log("   Google: accounts", R.w.users.size, "licensed", licensed, "| sync:", JSON.stringify(sync), "| client users:", p.workspaceUserCount);
  check("R5: used/free and client users count the client's own sub-domain user", sync.used === licensed && p.workspaceUserCount === R.w.users.size, { sync, clientUsers: p.workspaceUserCount });
}

section("R6. the client made its own domain the workspace primary, then is cancelled");
{
  const R = await mkRecycledPool("r6pool", "r6pool.dukori.test", 3);
  const O = await mkOrder(R.pool.id, R.w, [{ domain: "primary-now.test", users: ["amy", "ben", "cid"] }]);
  await provisionUsersForDomain(O.ods[0]!.od.id);
  R.w.domains.get("primary-now.test")!.isPrimary = true;
  R.w.domains.get("r6pool.dukori.test")!.isPrimary = false;
  const c = await cancelOrderDomain(O.ods[0]!.od.id, actor);
  let t: any;
  for (let i = 0; i < 4; i++) {
    t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: (c as any).migrationTaskId } });
    if (t.status === "succeeded" || t.status === "failed") break;
    await prisma.migrationTask.update({ where: { id: t.id }, data: { status: "pending", nextAttemptAt: null } });
    await executeTask(t.id);
  }
  t = await prisma.migrationTask.findUniqueOrThrow({ where: { id: (c as any).migrationTaskId } });
  console.log("   task:", t.status, "| attempts", t.attempts, "| step messages:", JSON.stringify((t.steps as any[]).map((s) => [s.key, s.status, s.message])));
  check("R6: the task says plainly what blocks it", t.status !== "waiting" || !/primary-swap still propagating/.test(JSON.stringify(t.steps)), t.steps);
}

section("R7. a domain with two designated admins (creation order vs the admin chosen)");
{
  const R = await mkRecycledPool("r7pool", "r7pool.dukori.test", 4);
  const O = await mkOrder(R.pool.id, R.w, [{ domain: "two.test", users: ["zed", "amy"] }]);
  const [zed, amy] = O.ods[0]!.users;
  await prisma.orderUser.update({ where: { id: zed.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
  await prisma.orderUser.update({ where: { id: amy.id }, data: { isWorkspaceAdmin: true } });
  const r = await provisionUsersForDomain(O.ods[0]!.od.id);
  const rows = await prisma.orderUser.findMany({ where: { orderDomainId: O.ods[0]!.od.id }, select: { email: true, status: true, errorMessage: true } });
  console.log("   result:", JSON.stringify(r), JSON.stringify(rows));
  check("R7: users are created", r.ok === 2, rows);
}

console.log(`\n${failures === 0 ? "ALL PASSED" : `${failures} FAILED`} (${passes} passed)`);
for (const q of [queues.poolAuditQueue, queues.licenseSyncQueue, queues.notificationQueue, queues.provisionQueue]) {
  await q.obliterate({ force: true }).catch(() => {});
}
await redis.flushdb().catch(() => {});
process.exit(failures === 0 ? 0 : 1);
