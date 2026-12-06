// A new order domain's DNS records for Google mail (domainRecords.service.ts): the rows
// made when the verification TXT is published, the domain-verify sweep's records step
// (writes through a fake Cloudflare account, manual rows found in an injected public
// DNS), the journal, the two staff endpoints over HTTP, the Progress answer, getOrder and
// the DMARC template. Scratch database and Redis db; nothing reaches the network.
import type { AddressInfo } from "node:net";
import { check, installFakeFetch, section, summary } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { redis } from "../../src/lib/redis";
import { sealJson } from "../../src/lib/secretBox";
import { invalidateDnsCache } from "../../src/lib/dns/index";
import { setPublicDnsForTests } from "../../src/lib/dns/records";
import { publishVerificationTxt } from "../../src/modules/orders/domainVerify.service";
import { sweepDomainRecords } from "../../src/modules/orders/domainRecords.service";
import { sweepPendingVerifications } from "../../src/modules/orders/domainAutoVerify.service";
import { getOrderProgress } from "../../src/modules/orders/orderProgress.service";
import { getOrder } from "../../src/modules/orders/order.service";
import { getDmarcTemplate, setSetting } from "../../src/modules/settings/settings.service";
import { FakeCf } from "./fake-cf";

const TOKEN = "google-site-verification=REC-TOKEN-0001";
const API_TOKEN = "tok-records-ours-0001";
const SINCE = () => new Date(Date.now() - 3 * 86400_000);
const realFetch = globalThis.fetch;

type Spec = { domain: string; users?: Array<{ prefix: string; admin?: boolean }>; createdAt?: Date };

async function mkOrder(domains: Spec[]) {
  const n = Math.random().toString(36).slice(2, 8);
  const client = await prisma.client.create({ data: { fullName: `Client ${n}`, email: `rec-${n}@records.test` } });
  const now = new Date();
  const order = await prisma.order.create({
    data: { orderNumber: `REC-${n}`, clientId: client.id, subscriptionType: "business_starter", totalSeats: 1, startDate: now, endDate: now, renewalDate: now },
  });
  const ods = [];
  for (const d of domains) {
    const od = await prisma.orderDomain.create({
      data: {
        orderId: order.id,
        domain: d.domain,
        seatsRequested: 1,
        verificationStatus: "pending_dns",
        verificationToken: TOKEN,
        ...(d.createdAt ? { createdAt: d.createdAt } : {}),
      },
    });
    let t = Date.now() - 60_000;
    for (const u of d.users ?? [{ prefix: "ann" }]) {
      await prisma.orderUser.create({
        data: {
          orderId: order.id,
          orderDomainId: od.id,
          emailPrefix: u.prefix,
          email: `${u.prefix}@${d.domain}`,
          fullName: u.prefix,
          isWorkspaceAdmin: !!u.admin,
          createdAt: new Date((t += 1000)),
        },
      });
    }
    ods.push(od);
  }
  return { order, ods };
}

const rowsOf = async (odId: string) => {
  const rows = await prisma.orderDomainRecord.findMany({ where: { orderDomainId: odId } });
  return Object.fromEntries(rows.map((r) => [r.kind, r]));
};
const RECORD_EVENTS = ["order_domain.dns_record_added", "order_domain.dns_record_exists", "order_domain.dns_record_failed", "order_domain.dns_record_conflict"];
const journal = (odId: string, eventType?: string) =>
  prisma.auditLog.findMany({ where: { targetType: "order_domain", targetId: odId, eventType: eventType ?? { in: RECORD_EVENTS } } });
/** the zone's SPF records at `name` (the verification TXT lives there too) */
const spfIn = (cf: FakeCf, zone: string, name = zone) => cf.of(zone, "TXT", name).filter((r) => r.content.startsWith("v=spf1")).map((r) => r.content);
const kindsOf = async (odId: string, eventType: string) => (await journal(odId, eventType)).map((a) => (a.payload as { kind?: string })?.kind).sort().join(",");

async function main() {
  await prisma.dnsAccount.deleteMany();
  await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key", "dmarc_template"] } } });
  const cf = new FakeCf(API_TOKEN);
  const restore = installFakeFetch(async (req) => {
    if (req.url.hostname === "127.0.0.1") {
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body !== "";
      return realFetch(req.url, { method: req.method, headers: req.headers, body: hasBody ? req.body : undefined });
    }
    return cf.handler(req);
  });
  // public DNS: what the tests put here, nothing else
  const pubMx = new Map<string, Array<{ exchange: string; priority: number }>>();
  const pubTxt = new Map<string, string[][]>();
  const nothing = (what: string) => Object.assign(new Error(`${what} ENODATA`), { code: "ENODATA" });
  setPublicDnsForTests({
    resolveMx: async (n) => pubMx.get(n) ?? Promise.reject(nothing("queryMx")),
    resolveTxt: async (n) => pubTxt.get(n) ?? Promise.reject(nothing("queryTxt")),
  });
  let server: ReturnType<ReturnType<typeof import("../../src/app").createApp>["listen"]> | null = null;
  try {
    const account = await prisma.dnsAccount.create({
      data: { provider: "cloudflare", label: "Our Cloudflare", authType: "token", credentials: sealJson({ apiToken: API_TOKEN }), isDefault: true },
    });
    for (const z of ["fresh.test", "google.test", "foreign.test", "twospf.test", "spffail.test", "lag.test", "addon.test", "fresh2.test", "fresh3.test", "fresh4.test"]) cf.zone(z);
    cf.zone("moved.test", "moved");
    invalidateDnsCache();

    cf.add("google.test", "TXT", "google.test", TOKEN);
    for (const [h, p] of [["aspmx.l.google.com", 1], ["alt1.aspmx.l.google.com", 5], ["aspmx2.googlemail.com", 10]] as const) cf.add("google.test", "MX", "google.test", h, p);
    cf.add("google.test", "TXT", "google.test", "v=spf1 include:_spf.google.com ~all");
    cf.add("google.test", "TXT", "_dmarc.google.test", "v=DMARC1; p=reject; rua=mailto:sec@google.test");
    cf.add("foreign.test", "MX", "foreign.test", "mx2.zoho.com", 20);
    cf.add("foreign.test", "MX", "foreign.test", "mx.zoho.com", 10);
    cf.add("foreign.test", "TXT", "foreign.test", "v=spf1 include:zoho.com -all");
    cf.add("twospf.test", "TXT", "twospf.test", "v=spf1 include:a.test ~all");
    cf.add("twospf.test", "TXT", "twospf.test", "v=spf1 include:b.test -all");
    cf.add("spffail.test", "TXT", "spffail.test", "v=spf1 mx ~all");
    cf.failCreate = (zone, b) =>
      zone === "spffail.test" && b.type === "TXT" && b.content.startsWith("v=spf1") && b.content.includes("_spf.google.com")
        ? { status: 400, code: 9005, message: "Content for TXT record is invalid" }
        : null;
    cf.hideCreated.add("lag.test");

    const A = await mkOrder([
      { domain: "fresh.test", users: [{ prefix: "ann" }, { prefix: "ceo", admin: true }] },
      { domain: "google.test" },
      { domain: "foreign.test" },
      { domain: "twospf.test" },
    ]);
    const B = await mkOrder([{ domain: "spffail.test" }, { domain: "lag.test" }, { domain: "moved.test" }, { domain: "nozone.test" }]);
    // addon.test: the client's already (an earlier order's live domain), users added now
    await mkOrder([{ domain: "addon.test", createdAt: new Date(Date.now() - 86400_000) }]);
    const D = await mkOrder([{ domain: "addon.test" }]);
    const [fresh, google, foreign, twospf] = A.ods as [any, any, any, any];
    const [spffail, lag, moved, nozone] = B.ods as [any, any, any, any];
    const addon = D.ods[0]!;

    section("rows made when the verification TXT is published");
    for (const od of [...A.ods, ...B.ods, addon]) await publishVerificationTxt({ id: od.id, domain: od.domain }, TOKEN, null);
    let f = await rowsOf(fresh.id);
    check("a new order domain gets its 4 rows", Object.keys(f).sort().join() === "dmarc,mx,spf,verification", Object.keys(f));
    check("verification published by us -> added, addedByUs, addedAt, the token, the account", f.verification?.state === "added" && f.verification.addedByUs && !!f.verification.addedAt && f.verification.value === TOKEN && f.verification.dnsAccountId === account.id, f.verification);
    check(
      "MX, SPF and DMARC pending with the values wanted (DMARC: the template with the workspace admin's mailbox)",
      f.mx?.state === "pending" && f.mx.type === "MX" && f.mx.value === "smtp.google.com" && f.mx.priority === 1 && f.spf?.value === "v=spf1 include:_spf.google.com ~all" && f.dmarc?.name === "_dmarc.fresh.test" && f.dmarc.value === "v=DMARC1; p=none; rua=mailto:ceo@fresh.test",
      { mx: f.mx, spf: f.spf, dmarc: f.dmarc },
    );
    await publishVerificationTxt({ id: fresh.id, domain: fresh.domain }, TOKEN, null);
    check("published again (there already): still added", (await rowsOf(fresh.id)).verification?.state === "added");
    const g0 = await rowsOf(google.id);
    check("the TXT was there already -> exists (not ours)", g0.verification?.state === "exists" && !g0.verification.addedByUs, g0.verification);
    const n0 = await rowsOf(nozone.id);
    check("no zone -> verification manual; MX, SPF, DMARC manual too", ["verification", "mx", "spf", "dmarc"].every((k) => n0[k]?.state === "manual") && /by hand/.test(n0.mx?.note ?? ""), n0);
    check("external_ns zone -> manual", (await rowsOf(moved.id)).verification?.state === "manual");
    check("a domain the client already had (add-on): no rows", (await prisma.orderDomainRecord.count({ where: { orderDomainId: addon.id } })) === 0);
    check("the verification TXT is not journaled again by the records (publishVerificationTxt does it)", (await journal(fresh.id)).length === 0);

    const pr0 = await getOrderProgress(A.order.id);
    const fd0 = pr0.domains.find((d) => d.domain === "fresh.test")!;
    check("Progress: records pending keep the page live", pr0.live === true && fd0.records.filter((r) => r.state === "pending").length === 3, { live: pr0.live, records: fd0.records });

    section("the sweep's records step: written through the account");
    cf.seen = [];
    const passes = await sweepDomainRecords({ since: SINCE() });
    check("one pass per open domain", passes === 8, passes);
    f = await rowsOf(fresh.id);
    check("fresh: MX added (smtp.google.com, priority 1), SPF added, DMARC added", f.mx?.state === "added" && f.spf?.state === "added" && f.dmarc?.state === "added" && f.mx.addedByUs && !!f.mx.addedAt && !!f.mx.providerRecordId, f);
    const freshMx = cf.of("fresh.test", "MX", "fresh.test");
    check("fresh: the zone has smtp.google.com at priority 1", freshMx.length === 1 && freshMx[0]!.content === "smtp.google.com" && freshMx[0]!.priority === 1, freshMx);
    check("fresh: DMARC from the template at _dmarc", cf.of("fresh.test", "TXT", "_dmarc.fresh.test").map((r) => r.content).join() === "v=DMARC1; p=none; rua=mailto:ceo@fresh.test");
    const ttls = cf.about("fresh.test", "POST").map((s) => s.body?.ttl);
    check("every record written with TTL 300 (Cloudflare's minimum is 60)", ttls.length === 3 && ttls.every((t) => t === 300), ttls);
    const g = await rowsOf(google.id);
    check("google: MX (older set), SPF, DMARC exist; nothing written", g.mx?.state === "exists" && g.spf?.state === "exists" && g.dmarc?.state === "exists" && cf.about("google.test", "POST").length === 0 && cf.about("google.test", "DELETE").length === 0, { g, w: cf.about("google.test", "POST") });
    check("google: the DMARC record untouched, its value shown", g.dmarc?.value === "v=DMARC1; p=reject; rua=mailto:sec@google.test");
    const fo = await rowsOf(foreign.id);
    check("foreign: MX conflict listing the other servers, untouched", fo.mx?.state === "conflict" && fo.mx.previousValue === "10 mx.zoho.com, 20 mx2.zoho.com" && cf.of("foreign.test", "MX", "foreign.test").length === 2, fo.mx);
    check("foreign: SPF merged, exactly, old value kept", fo.spf?.state === "added" && fo.spf.value === "v=spf1 include:zoho.com include:_spf.google.com -all" && fo.spf.previousValue === "v=spf1 include:zoho.com -all" && spfIn(cf, "foreign.test").join() === "v=spf1 include:zoho.com include:_spf.google.com -all", fo.spf);
    const two = await rowsOf(twospf.id);
    check("twospf: SPF conflict, no third SPF added", two.spf?.state === "conflict" && spfIn(cf, "twospf.test").length === 2 && /2 SPF records/.test(two.spf.note ?? ""), two.spf);
    const sf = await rowsOf(spffail.id);
    check("spffail: the merged create refused -> failed, the old SPF restored", sf.spf?.state === "failed" && spfIn(cf, "spffail.test").join() === "v=spf1 mx ~all" && /put back/.test(sf.spf.note ?? ""), { row: sf.spf, zone: spfIn(cf, "spffail.test") });
    check("spffail: MX and DMARC still added", sf.mx?.state === "added" && sf.dmarc?.state === "added");
    const lg = await rowsOf(lag.id);
    check("lag: created but never listed back -> failed (unconfirmed)", lg.mx?.state === "failed" && lg.mx.addedByUs && !lg.mx.addedAt && !!lg.mx.providerRecordId && /does not list it/.test(lg.mx.note ?? ""), lg.mx);
    const mv = await rowsOf(moved.id);
    check("moved (external_ns): manual, nothing listed or written in that zone", mv.mx?.state === "manual" && /nameservers point elsewhere/.test(mv.mx.note ?? "") && /ns1\.other-host\.net/.test(mv.mx.note ?? "") && cf.about("moved.test").every((s) => !s.path.includes("/dns_records")), { note: mv.mx?.note, seen: cf.about("moved.test").map((s) => s.path) });
    const nz = await rowsOf(nozone.id);
    check("nozone: manual, says to add by hand, values to add shown", nz.mx?.state === "manual" && /none of our DNS accounts/.test(nz.mx.note ?? "") && /public DNS/.test(nz.mx.note ?? "") && nz.mx.value === "smtp.google.com" && nz.dmarc?.value === "v=DMARC1; p=none; rua=mailto:ann@nozone.test", nz);

    section("the journal: once per state change, the account by name, never a key");
    check("fresh: added MX, SPF, DMARC", (await kindsOf(fresh.id, "order_domain.dns_record_added")) === "dmarc,mx,spf");
    check("google: exists MX, SPF, DMARC", (await kindsOf(google.id, "order_domain.dns_record_exists")) === "dmarc,mx,spf");
    check("foreign: MX conflict", (await kindsOf(foreign.id, "order_domain.dns_record_conflict")) === "mx");
    const added = await journal(fresh.id, "order_domain.dns_record_added");
    const pay = added.map((a) => a.payload as Record<string, unknown>);
    check("payload: kind, name, value, account label, provider", pay.every((p) => typeof p.kind === "string" && typeof p.name === "string" && typeof p.value === "string" && p.account === "Our Cloudflare" && p.provider === "cloudflare"), pay);
    check("no key anywhere in the journal", !JSON.stringify(await journal(fresh.id)).includes(API_TOKEN) && !JSON.stringify(await journal(spffail.id)).includes(API_TOKEN));
    const merged = (await journal(foreign.id, "order_domain.dns_record_added")).find((a) => (a.payload as any)?.kind === "spf");
    check("the merge is journaled as merged with the old value", (merged?.payload as any)?.merged === true && (merged?.payload as any)?.previousValue === "v=spf1 include:zoho.com -all", merged?.payload);

    section("the next sweep: done rows not checked again, one pass per domain, no repeat journal");
    cf.seen = [];
    await sweepDomainRecords({ since: SINCE() });
    check("nothing asked about the done domains (fresh, google)", cf.about("fresh.test").length === 0 && cf.about("google.test").length === 0, cf.seen.map((s) => `${s.method} ${s.zone}`));
    check("foreign: its MX looked at once, nothing written", cf.about("foreign.test", "GET").filter((s) => s.query.get("type") === "MX").length === 1 && cf.about("foreign.test", "POST").length === 0 && cf.about("foreign.test", "DELETE").length === 0, cf.about("foreign.test").map((s) => `${s.method} ${s.query}`));
    check("spffail: the failed merge is not tried again by the sweep (staff Retry)", cf.about("spffail.test", "DELETE").length === 0 && cf.about("spffail.test", "POST").length === 0, cf.about("spffail.test").map((s) => `${s.method} ${s.path}`));
    check("lag: unconfirmed records not created a second time", cf.about("lag.test", "POST").length === 0, cf.about("lag.test", "POST").map((s) => s.body));
    await sweepDomainRecords({ since: SINCE() });
    check("conflict journaled once over three sweeps", (await journal(foreign.id, "order_domain.dns_record_conflict")).length === 1 && (await journal(twospf.id, "order_domain.dns_record_conflict")).length === 1);
    check("failed journaled once per record over three sweeps", (await kindsOf(lag.id, "order_domain.dns_record_failed")) === "dmarc,mx,spf" && (await journal(spffail.id, "order_domain.dns_record_failed")).length === 1);
    check("added journaled once", (await journal(fresh.id, "order_domain.dns_record_added")).length === 3);
    cf.reveal();
    await sweepDomainRecords({ since: SINCE() });
    const lg2 = await rowsOf(lag.id);
    check("lag: listed at last -> added (ours), with addedAt", ["mx", "spf", "dmarc"].every((k) => lg2[k]?.state === "added" && !!lg2[k]?.addedAt) && cf.of("lag.test", "MX", "lag.test").length === 1, lg2);

    section("records added by hand: found in public DNS");
    pubMx.set("nozone.test", [{ exchange: "smtp.google.com", priority: 1 }]);
    pubTxt.set("nozone.test", [["v=spf1 include:_spf.google.com ~all"], [TOKEN]]);
    pubTxt.set("_dmarc.nozone.test", [["v=DMARC1; p=none"]]);
    pubMx.set("moved.test", [{ exchange: "mx.other.net", priority: 10 }]);
    pubTxt.set("moved.test", [["v=spf1 include:other.net -all"]]);
    await sweepDomainRecords({ since: SINCE() });
    const nz2 = await rowsOf(nozone.id);
    check("nozone: MX, SPF, DMARC and the verification TXT exist", ["verification", "mx", "spf", "dmarc"].every((k) => nz2[k]?.state === "exists") && /public DNS/.test(nz2.mx?.note ?? ""), nz2);
    check("nozone: exists journaled once each", (await kindsOf(nozone.id, "order_domain.dns_record_exists")) === "dmarc,mx,spf");
    const mv2 = await rowsOf(moved.id);
    check("moved: still manual; the note names the other mail server; SPF: the merged value to set", mv2.mx?.state === "manual" && /mx\.other\.net/.test(mv2.mx.note ?? "") && mv2.spf?.state === "manual" && mv2.spf.value === "v=spf1 include:other.net include:_spf.google.com -all", { mx: mv2.mx, spf: mv2.spf });

    section("the domain-verify sweep runs the records step");
    const F = await mkOrder([{ domain: "fresh3.test" }]);
    await publishVerificationTxt({ id: F.ods[0]!.id, domain: "fresh3.test" }, TOKEN, null);
    const sw = await sweepPendingVerifications();
    check("sweepPendingVerifications: a records pass ran, fresh3's MX added", sw.recordPasses >= 1 && (await rowsOf(F.ods[0]!.id)).mx?.state === "added", sw);
    const old = await mkOrder([{ domain: "fresh2.test", createdAt: new Date(Date.now() - 4 * 86400_000) }]);
    await publishVerificationTxt({ id: old.ods[0]!.id, domain: "fresh2.test" }, TOKEN, null);
    await sweepDomainRecords({ since: SINCE() });
    check("a domain older than 3 days: rows made, the sweep leaves them", (await rowsOf(old.ods[0]!.id)).mx?.state === "pending");

    section("Progress answer");
    let n = 0;
    let counting = false;
    (prisma as any).$use(async (params: any, next: any) => {
      if (counting) n++;
      return next(params);
    });
    counting = true;
    const pr = await getOrderProgress(A.order.id);
    counting = false;
    console.log(`INFO  queries for one progress read of a 4-domain order: ${n}`);
    check("one progress read stays a handful of queries (8)", n > 0 && n <= 8, n);
    const fd = pr.domains.find((d) => d.domain === "fresh.test")!;
    check(
      "each domain has records: kind, label, type, name, value, priority, state, note, at; in order",
      fd.records.map((r) => `${r.kind}:${r.label}:${r.type}`).join("|") === "verification:Google verification:TXT|mx:MX:MX|spf:SPF:TXT|dmarc:DMARC:TXT" &&
        fd.records.every((r) => Object.keys(r).sort().join() === "at,kind,label,name,note,priority,state,type,value" && typeof r.at === "string" && r.state === "added"),
      fd.records,
    );
    check("nothing pending: not live (these domains have no pool, so no step runs)", pr.live === false, pr.live);
    const said = (re: RegExp) => pr.activity.some((a) => re.test(a.text));
    check("activity: MX record added for fresh.test through Our Cloudflare", said(/^MX record added for fresh\.test through Our Cloudflare$/), pr.activity.map((a) => a.text));
    check("activity: SPF for foreign.test merged with the existing record", said(/^SPF for foreign\.test merged with the existing record$/));
    check("activity: google.test already has a DMARC record", said(/^google\.test already has a DMARC record$/));
    check("activity: Other mail servers on foreign.test: confirm Replace with Google MX", said(/^Other mail servers on foreign\.test: confirm Replace with Google MX$/));
    check("activity lines carry their domain", pr.activity.filter((a) => /\.test/.test(a.text)).every((a) => a.domain !== null && a.text.includes(a.domain)), pr.activity);

    section("getOrder");
    const o = await getOrder(A.order.id);
    const od = (o.domains as any[]).find((d) => d.domain === "fresh.test");
    check(
      "each domain's records: kind, state, name, value, priority, note, addedAt; in order",
      od.records.map((r: any) => r.kind).join() === "verification,mx,spf,dmarc" && od.records.every((r: any) => Object.keys(r).sort().join() === "addedAt,kind,name,note,priority,state,value"),
      od.records,
    );

    section("staff endpoints");
    const { createApp } = await import("../../src/app");
    const { signToken } = await import("../../src/modules/auth/auth.service");
    server = createApp().listen(0, "127.0.0.1");
    await new Promise<void>((r) => server!.once("listening", () => r()));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const support = signToken({ sub: "staff-support", email: "support@records.test", role: "support" });
    const viewer = signToken({ sub: "staff-viewer", email: "viewer@records.test", role: "read_only" });
    const post = async (path: string, token: string) => {
      const r = await fetch(`${base}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    const rep = (oid: string, did: string) => `/api/orders/${oid}/domains/${did}/records/mx/replace`;
    const retry = (oid: string, did: string) => `/api/orders/${oid}/domains/${did}/records/retry`;
    check("read_only can't replace MX (403)", (await post(rep(A.order.id, foreign.id), viewer)).status === 403);
    cf.seen = [];
    const r1 = await post(rep(A.order.id, foreign.id), support);
    const fmx = cf.of("foreign.test", "MX", "foreign.test");
    check("Replace with Google MX: 200 with the rows; MX added", r1.status === 200 && r1.body?.records?.find((r: any) => r.kind === "mx")?.state === "added", r1);
    check("...only the listed MX deleted, Google's added", fmx.length === 1 && fmx[0]!.content === "smtp.google.com" && cf.about("foreign.test", "DELETE").length === 2, fmx);
    const fm = (await rowsOf(foreign.id)).mx;
    check("...previousValue keeps the replaced MX", fm?.previousValue === "10 mx.zoho.com, 20 mx2.zoho.com" && fm.addedByUs, fm);
    const rj = (await journal(foreign.id, "order_domain.dns_record_added")).find((a) => (a.payload as any)?.kind === "mx");
    check("...journaled as replaced, by the staff member", (rj?.payload as any)?.replaced === true && rj?.actorEmail === "support@records.test", rj);
    check("replace again: 409 (no conflict now)", (await post(rep(A.order.id, foreign.id), support)).status === 409);
    cf.seen = [];
    const r2 = await post(retry(A.order.id, fresh.id), support);
    check(
      "Retry: 200 with the 4 rows (getOrder's shape); every record looked at again, nothing written",
      r2.status === 200 && r2.body?.records?.length === 4 && Object.keys(r2.body.records[0]).sort().join() === "addedAt,kind,name,note,priority,state,value" && cf.about("fresh.test", "GET").length >= 3 && cf.about("fresh.test", "POST").length === 0,
      r2,
    );
    cf.failCreate = null;
    const r3 = await post(retry(B.order.id, spffail.id), support);
    check("Retry on the failed merge: merged now", r3.status === 200 && r3.body.records.find((r: any) => r.kind === "spf")?.state === "added" && spfIn(cf, "spffail.test").join() === "v=spf1 mx include:_spf.google.com ~all", r3.body);
    check("Retry on an add-on domain: 409", (await post(retry(D.order.id, addon.id), support)).status === 409);
    check("Retry with another order's id: 404", (await post(retry(B.order.id, fresh.id), support)).status === 404);
    await prisma.orderDomain.update({ where: { id: twospf.id }, data: { status: "cancelled", removedAt: new Date() } });
    check("Retry on a cancelled domain: 409", (await post(retry(A.order.id, twospf.id), support)).status === 409);
    check("Replace on a domain whose DNS is not in an account: 409", (await post(rep(B.order.id, nozone.id), support)).status === 409);

    section("the DMARC template");
    let threw: unknown = null;
    try {
      await setSetting("dmarc_template", "p=none; rua=mailto:{admin}");
    } catch (e) {
      threw = e;
    }
    check("a template that is not v=DMARC1 is refused (400)", (threw as any)?.statusCode === 400, String(threw));
    await setSetting("dmarc_template", " v=DMARC1; p=quarantine; rua=mailto:{admin} ");
    check("a valid one is saved (trimmed)", (await getDmarcTemplate()) === "v=DMARC1; p=quarantine; rua=mailto:{admin}");
    const E = await mkOrder([{ domain: "fresh4.test", users: [{ prefix: "zed" }, { prefix: "amy" }] }]);
    await publishVerificationTxt({ id: E.ods[0]!.id, domain: "fresh4.test" }, TOKEN, null);
    await sweepDomainRecords({ since: SINCE() });
    check("a new domain's DMARC uses it, with the first user's mailbox (no workspace admin)", (await rowsOf(E.ods[0]!.id)).dmarc?.value === "v=DMARC1; p=quarantine; rua=mailto:zed@fresh4.test" && cf.of("fresh4.test", "TXT", "_dmarc.fresh4.test").length === 1, await rowsOf(E.ods[0]!.id));
    await prisma.setting.update({ where: { key: "dmarc_template" }, data: { value: "garbage" } });
    check("a saved template edited by hand into garbage: the default is used", (await getDmarcTemplate()) === "v=DMARC1; p=none; rua=mailto:{admin}");

    section("no DNS account at all");
    await prisma.dnsAccount.update({ where: { id: account.id }, data: { active: false } });
    invalidateDnsCache();
    const G = await mkOrder([{ domain: "nodns.test" }]);
    await publishVerificationTxt({ id: G.ods[0]!.id, domain: "nodns.test" }, TOKEN, null);
    const nd = await rowsOf(G.ods[0]!.id);
    check("every record manual: no DNS account is set up", ["verification", "mx", "spf", "dmarc"].every((k) => nd[k]?.state === "manual") && /No DNS account is set up/.test(nd.spf?.note ?? ""), nd);
    await sweepDomainRecords({ since: SINCE() });
    check("the sweep keeps them manual (nothing in public DNS)", (await rowsOf(G.ods[0]!.id)).mx?.state === "manual");
  } finally {
    restore();
    setPublicDnsForTests(null);
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    // leave the shared scratch database as found (later test files count rows)
    await prisma.order.deleteMany({ where: { client: { email: { endsWith: "@records.test" } } } }).catch(() => {});
    await prisma.client.deleteMany({ where: { email: { endsWith: "@records.test" } } }).catch(() => {});
    await prisma.dnsAccount.deleteMany().catch(() => {});
    await prisma.setting.deleteMany({ where: { key: "dmarc_template" } }).catch(() => {});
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
