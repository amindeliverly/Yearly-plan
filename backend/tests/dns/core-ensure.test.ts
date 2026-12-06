// Publishing and removing Google's verification TXT through DNS accounts (fake Cloudflare
// API, scratch database and Redis db), and publishVerificationTxt remembering the account.
import { check, installFakeFetch, section, summary } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { redis } from "../../src/lib/redis";
import { sealJson } from "../../src/lib/secretBox";
import { checkZone, ensureGoogleVerificationTxt, invalidateDnsCache, removeGoogleVerificationTxt } from "../../src/lib/dns/index";
import { LEGACY_SETTINGS_ACCOUNT_ID } from "../../src/lib/dns/accounts";
import { DNS_RECORD_PUBLISHED, dnsAccountForDomain, publishVerificationTxt } from "../../src/modules/orders/domainVerify.service";
import { FakeCloudflare } from "./core-fakecf";

const TOKEN = "google-site-verification=OURTOKEN123";
const OTHER = "google-site-verification=SOMEONEELSE456";

async function account(label: string, token: string, isDefault = false) {
  return prisma.dnsAccount.create({
    data: { provider: "cloudflare", label, authType: "token", credentials: sealJson({ apiToken: token }), isDefault },
  });
}

async function orderDomain(domain: string, dnsAccountId: string | null = null) {
  const n = Math.random().toString(36).slice(2, 8);
  const client = await prisma.client.create({ data: { fullName: `Client ${n}`, email: `c-${n}@example.test` } });
  const now = new Date();
  const order = await prisma.order.create({
    data: { orderNumber: `T-${n}`, clientId: client.id, subscriptionType: "business_starter", totalSeats: 1, startDate: now, endDate: now, renewalDate: now },
  });
  return prisma.orderDomain.create({ data: { orderId: order.id, domain, seatsRequested: 1, dnsAccountId } });
}

async function main() {
  await prisma.dnsAccount.deleteMany();
  await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
  const cf = new FakeCloudflare();
  const restore = installFakeFetch(cf.handler);
  try {
    const ours = await account("Our Cloudflare", "tok-ours-0001", true);
    const client = await account("Client key", "tok-client-0002");
    cf.addToken("tok-ours-0001", [
      { id: "z-dukori", name: "dukori.com", status: "active" },
      { id: "z-pend", name: "pending.org", status: "pending" },
      // registered with us, served by another DNS host (Cloudflare "moved" -> external_ns)
      { id: "z-moved", name: "moved.net", status: "moved" },
    ]);
    cf.addToken("tok-client-0002", [{ id: "z-acme", name: "acme.io", status: "active" }]);
    invalidateDnsCache();

    section("ensure is idempotent");
    cf.reset();
    const e1 = await ensureGoogleVerificationTxt("x1.dukori.com", TOKEN);
    check("published through the account that holds the zone", e1.ok && e1.account.id === ours.id && e1.account.label === "Our Cloudflare", e1);
    check("one create", cf.count("POST", "/dns_records") === 1);
    const post = cf.seen.find((s) => s.method === "POST")!;
    const body = post.body as { name: string; content: string; ttl: number };
    check("record on the exact sub-domain, bare token, ttl 300", body.name === "x1.dukori.com" && body.content === TOKEN && body.ttl === 300, body);
    const e2 = await ensureGoogleVerificationTxt("x1.dukori.com", TOKEN);
    check("second call: ok, no second create", e2.ok && cf.count("POST", "/dns_records") === 1, cf.count("POST", "/dns_records"));
    check("one record in the zone", cf.zoneRecords("z-dukori").filter((r) => r.content === TOKEN).length === 1);

    cf.duplicateOnNextCreate = true;
    const e3 = await ensureGoogleVerificationTxt("x2.dukori.com", TOKEN);
    check("a duplicate refusal counts as published", e3.ok === true, e3);

    const e4 = await ensureGoogleVerificationTxt("nobody-has.net", TOKEN);
    check("no zone anywhere -> no_zone", !e4.ok && e4.reason === "no_zone", e4);
    const e5 = await ensureGoogleVerificationTxt("acme.io", TOKEN, { accountId: ours.id });
    check("accountId given: that account only (acme.io is the client's) -> no_zone", !e5.ok && e5.reason === "no_zone", e5);
    const e6 = await ensureGoogleVerificationTxt("acme.io", TOKEN, { accountId: client.id });
    check("accountId given: published through it", e6.ok && e6.account.id === client.id);

    section("remove deletes only our token");
    cf.addRecord("z-dukori", { type: "TXT", name: "x1.dukori.com", content: OTHER, ttl: 300 });
    cf.addRecord("z-dukori", { type: "TXT", name: "x1.dukori.com", content: "v=spf1 -all", ttl: 300 });
    await removeGoogleVerificationTxt("x1.dukori.com", { token: TOKEN });
    const left = cf.zoneRecords("z-dukori").filter((r) => r.name === "x1.dukori.com").map((r) => r.content);
    check("our token gone, the other verification TXT and SPF kept", !left.includes(TOKEN) && left.includes(OTHER) && left.includes("v=spf1 -all"), left);
    cf.reset();
    await removeGoogleVerificationTxt("x1.dukori.com", { token: "" });
    check("empty token: nothing asked, nothing deleted", cf.seen.length === 0 && cf.zoneRecords("z-dukori").length >= 2);
    let threw = false;
    try {
      await removeGoogleVerificationTxt("nobody-has.net", { token: TOKEN });
    } catch {
      threw = true;
    }
    check("zone missing -> no-op", !threw);
    await removeGoogleVerificationTxt("acme.io", { token: TOKEN, accountId: client.id });
    check("remove through the given account", !cf.zoneRecords("z-acme").some((r) => r.content === TOKEN));

    section("checkZone");
    const c1 = await checkZone("dukori.com");
    check("active", c1.state === "active" && c1.zoneName === "dukori.com" && c1.account.id === ours.id, c1);
    const c2 = await checkZone("pending.org");
    check("pending with its status", c2.state === "pending" && c2.zoneStatus === "pending", c2);
    check("missing", (await checkZone("nobody-has.net")).state === "missing");
    check("no secret in the answer", !JSON.stringify(c1).includes("tok-"));

    section("a zone served elsewhere (external_ns) is never written");
    cf.reset();
    const x1 = await ensureGoogleVerificationTxt("moved.net", TOKEN);
    check("external_ns -> no_zone", !x1.ok && x1.reason === "no_zone", x1);
    check("...nothing listed or created there", cf.count("GET", "/dns_records") === 0 && cf.count("POST", "/dns_records") === 0, cf.seen.map((s) => `${s.method} ${s.path}`));
    const x2 = await ensureGoogleVerificationTxt("moved.net", TOKEN, { accountId: ours.id });
    check("external_ns in the chosen account -> no_zone", !x2.ok && x2.reason === "no_zone", x2);
    cf.addRecord("z-moved", { type: "TXT", name: "moved.net", content: TOKEN, ttl: 300 });
    cf.reset();
    await removeGoogleVerificationTxt("moved.net", { token: TOKEN });
    check("remove on external_ns: nothing listed or deleted", cf.seen.every((s) => !s.path.includes("/dns_records")) && cf.zoneRecords("z-moved").length === 1, cf.seen.map((s) => `${s.method} ${s.path}`));
    const odx = await orderDomain("moved.net");
    const px = await publishVerificationTxt({ id: odx.id, domain: odx.domain }, TOKEN, null);
    check("publish -> no_zone (added by hand)", px.outcome === "no_zone", px);
    const sx = await prisma.orderDomain.findUnique({ where: { id: odx.id }, select: { dnsAccountId: true } });
    check("the registrar's account is not kept on the domain", sx?.dnsAccountId === null, sx);

    section("publishVerificationTxt remembers the account");
    const od1 = await orderDomain("y1.dukori.com");
    const p1 = await publishVerificationTxt({ id: od1.id, domain: od1.domain }, TOKEN, null);
    check("published", p1.outcome === "published", p1);
    const saved = await prisma.orderDomain.findUnique({ where: { id: od1.id }, select: { dnsAccountId: true } });
    check("od.dnsAccountId saved = the account found", saved?.dnsAccountId === ours.id, saved);
    const audit = await prisma.auditLog.findFirst({ where: { targetId: od1.id, eventType: DNS_RECORD_PUBLISHED } });
    const payload = (audit?.payload ?? {}) as Record<string, unknown>;
    check("journal names provider and account, no key", payload.provider === "cloudflare" && payload.account === "Our Cloudflare" && !JSON.stringify(payload).includes("tok-"), payload);
    check("journal says the account was found (not chosen)", payload.found === true, payload);

    const od2 = await orderDomain("acme.io", client.id);
    cf.reset();
    const p2 = await publishVerificationTxt({ id: od2.id, domain: od2.domain, dnsAccountId: client.id }, TOKEN, null);
    check("chosen account used alone", p2.outcome === "published" && cf.seen.every((s) => s.login === "token:tok-client-0002"), cf.seen.map((s) => s.login));

    const od3 = await orderDomain("z.acme.io", ours.id);
    const p3 = await publishVerificationTxt({ id: od3.id, domain: od3.domain }, TOKEN, null);
    check("chosen account without the zone -> no_zone (no fallback to the client's key)", p3.outcome === "no_zone", p3);
    const still = await prisma.orderDomain.findUnique({ where: { id: od3.id }, select: { dnsAccountId: true } });
    check("chosen account kept", still?.dnsAccountId === ours.id);
    const a2 = await prisma.auditLog.findFirst({ where: { targetId: od2.id, eventType: DNS_RECORD_PUBLISHED } });
    check("a chosen account is not journaled as found", ((a2?.payload ?? {}) as Record<string, unknown>).found === undefined, a2?.payload);

    section("a found account turned off: the resolver looks again; a chosen one stays strict");
    // the same Cloudflare zone, reachable through a second key of ours
    const ours2 = await account("Our Cloudflare (token)", "tok-ours2-0003");
    cf.addToken("tok-ours2-0003", [{ id: "z-dukori", name: "dukori.com", status: "active" }]);
    const od5 = await orderDomain("y5.dukori.com", ours.id);
    await prisma.dnsAccount.update({ where: { id: ours.id }, data: { active: false } });
    invalidateDnsCache();
    check("found + turned off -> the resolver (null)", (await dnsAccountForDomain({ id: od1.id, dnsAccountId: ours.id })) === null);
    check("chosen + turned off -> still that account", (await dnsAccountForDomain({ id: od5.id, dnsAccountId: ours.id })) === ours.id);
    check("active account -> kept as it is", (await dnsAccountForDomain({ id: od2.id, dnsAccountId: client.id })) === client.id);
    const p6 = await publishVerificationTxt({ id: od1.id, domain: od1.domain }, TOKEN, null);
    check("published through the other account that holds the zone", p6.outcome === "published" && p6.account.id === ours2.id, p6);
    const s6 = await prisma.orderDomain.findUnique({ where: { id: od1.id }, select: { dnsAccountId: true } });
    check("the domain now keeps the new account", s6?.dnsAccountId === ours2.id, s6);
    const a6 = await prisma.auditLog.findFirst({ where: { targetId: od1.id, eventType: DNS_RECORD_PUBLISHED }, orderBy: { createdAt: "desc" } });
    const a6p = (a6?.payload ?? {}) as Record<string, unknown>;
    check("journaled as found through the new account", a6p.accountId === ours2.id && a6p.found === true, a6p);
    const p7 = await publishVerificationTxt({ id: od5.id, domain: od5.domain }, TOKEN, null);
    check("chosen account turned off -> error naming it, no fallback", p7.outcome === "error" && /turned off/.test(String((p7.error as Error)?.message)), p7);
    const s7 = await prisma.orderDomain.findUnique({ where: { id: od5.id }, select: { dnsAccountId: true } });
    check("the chosen account stays on the domain", s7?.dnsAccountId === ours.id, s7);

    section("legacy Settings account is never stored");
    await prisma.orderDomain.updateMany({ data: { dnsAccountId: null } });
    await prisma.dnsAccount.deleteMany();
    await prisma.setting.create({ data: { key: "cloudflare_api_email", value: "ops@deliverly.ai" } });
    await prisma.setting.create({ data: { key: "cloudflare_api_key", value: "legacy-key-123456789" } });
    cf.addGlobalKey("ops@deliverly.ai", "legacy-key-123456789", [{ id: "z-dukori", name: "dukori.com", status: "active" }]);
    invalidateDnsCache();
    const od4 = await orderDomain("y4.dukori.com");
    const p4 = await publishVerificationTxt({ id: od4.id, domain: od4.domain }, TOKEN, null);
    check("published through the Settings key", p4.outcome === "published" && p4.account.id === LEGACY_SETTINGS_ACCOUNT_ID, p4);
    const s4 = await prisma.orderDomain.findUnique({ where: { id: od4.id }, select: { dnsAccountId: true } });
    check("od.dnsAccountId stays null (the legacy id names no row)", s4?.dnsAccountId === null, s4);

    await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
    const p5 = await publishVerificationTxt({ id: od4.id, domain: od4.domain }, TOKEN, null);
    check("no DNS account at all -> not_configured", p5.outcome === "not_configured", p5);
  } finally {
    restore();
    // leave the shared scratch database as found (later test files count rows)
    await prisma.order.deleteMany({ where: { client: { email: { endsWith: "@example.test" } } } }).catch(() => {});
    await prisma.client.deleteMany({ where: { email: { endsWith: "@example.test" } } }).catch(() => {});
    await prisma.dnsAccount.deleteMany().catch(() => {});
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.$disconnect();
    await redis.quit().catch(() => {});
    summary();
    process.exit(process.exitCode ?? 0);
  });
