// The resolver across several DNS accounts (fake Cloudflare API, scratch database).
import { check, installFakeFetch, section, summary } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { redis } from "../../src/lib/redis";
import { sealJson } from "../../src/lib/secretBox";
import { invalidateDnsCache, lookupDomain, resolveDnsZone } from "../../src/lib/dns/resolve";
import { FakeCloudflare } from "./core-fakecf";

async function account(label: string, token: string, opts: { isDefault?: boolean; active?: boolean; ageMs?: number } = {}) {
  return prisma.dnsAccount.create({
    data: {
      provider: "cloudflare",
      label,
      authType: "token",
      credentials: sealJson({ apiToken: token }),
      isDefault: opts.isDefault ?? false,
      active: opts.active ?? true,
      createdAt: new Date(Date.now() - (opts.ageMs ?? 0)),
    },
  });
}

async function main() {
  await prisma.dnsAccount.deleteMany();
  await prisma.setting.deleteMany({ where: { key: { in: ["cloudflare_api_email", "cloudflare_api_key"] } } });
  const cf = new FakeCloudflare();
  const restore = installFakeFetch(cf.handler);
  try {
    section("not configured");
    invalidateDnsCache();
    check("no accounts -> not_configured", (await resolveDnsZone("example.com")).state === "not_configured");

    // A (default) holds example.com as a pending copy; B holds it live.
    const A = await account("Account A", "tok-aaaaaaaa1", { isDefault: true, ageMs: 2000 });
    const B = await account("Account B", "tok-bbbbbbbb2", { ageMs: 1000 });
    const C = await account("Account C", "tok-cccccccc3", { active: false });
    cf.addToken("tok-aaaaaaaa1", [
      { id: "za", name: "example.com", status: "pending" },
      { id: "za2", name: "only-a.com", status: "active" },
    ]);
    const loginB = cf.addToken("tok-bbbbbbbb2", [{ id: "zb", name: "example.com", status: "active" }]);
    cf.addToken("tok-cccccccc3", [{ id: "zc", name: "example.com", status: "active" }]);

    section("ranking across accounts");
    invalidateDnsCache();
    const r1 = await resolveDnsZone("www.example.com");
    check("active (B) beats pending (A, the default)", r1.state === "found" && r1.account.id === B.id && r1.zone.id === "zb", r1.state === "found" ? [r1.account.label, r1.zone] : r1);
    const r2 = await resolveDnsZone("only-a.com");
    check("a zone only A has -> A", r2.state === "found" && r2.account.id === A.id);
    check("nobody has it -> missing", (await resolveDnsZone("nowhere.net")).state === "missing");

    section("onlyAccountId never falls back");
    const o1 = await resolveDnsZone("example.com", { onlyAccountId: A.id });
    check("only A -> A's pending zone", o1.state === "found" && o1.account.id === A.id && o1.zone.status === "pending", o1.state);
    const o2 = await resolveDnsZone("only-a.com", { onlyAccountId: B.id });
    check("only B, zone only in A -> missing (no fallback)", o2.state === "missing", o2.state);
    const o3 = await resolveDnsZone("example.com", { onlyAccountId: "no-such-account" });
    check("only a missing account -> error naming it", o3.state === "error" && /no longer exists/.test(o3.error), o3);
    const o4 = await resolveDnsZone("example.com", { onlyAccountId: C.id });
    check("only a turned-off account -> error", o4.state === "error" && /turned off/.test(o4.error), o4);

    section("preferAccountId");
    const p1 = await resolveDnsZone("example.com", { preferAccountId: A.id });
    check("preferred pending loses to another account's active zone", p1.state === "found" && p1.account.id === B.id);
    cf.reset();
    invalidateDnsCache();
    const p2 = await resolveDnsZone("example.com", { preferAccountId: B.id });
    check("preferred account with a live zone wins at once", p2.state === "found" && p2.account.id === B.id);
    check("...without asking the other accounts", cf.seen.every((s) => s.login === "token:tok-bbbbbbbb2"), cf.seen.map((s) => s.login));

    section("cache");
    invalidateDnsCache();
    await resolveDnsZone("example.com");
    cf.reset();
    await resolveDnsZone("example.com");
    await resolveDnsZone("example.com", { onlyAccountId: A.id });
    check("second resolve answered from the cache", cf.seen.length === 0, cf.seen.length);
    invalidateDnsCache();
    await resolveDnsZone("example.com");
    check("invalidateDnsCache -> asked again", cf.seen.length > 0, cf.seen.length);

    section("errors");
    invalidateDnsCache();
    loginB.failWith = 500;
    const e1 = await resolveDnsZone("example.com");
    check("B failing, A has a (pending) zone -> found A", e1.state === "found" && e1.account.id === A.id, e1.state);
    const e2 = await resolveDnsZone("b-only.org");
    check("B failing, nobody has it -> error", e2.state === "error" && e2.error.includes("Account B"), e2);
    check("...saying the others answered 'not here'", e2.state === "error" && /none of the DNS accounts that answered/.test(e2.error), e2);
    const e3 = await resolveDnsZone("b-only.org", { onlyAccountId: B.id });
    check("only B, failing -> B's error alone", e3.state === "error" && e3.error.includes("Account B") && !/that answered/.test(e3.error), e3);
    check("a failure is not cached", (await resolveDnsZone("b-only.org")).state === "error");
    loginB.failWith = undefined;

    section("staff lookup");
    loginB.failWith = 403;
    const lk = await lookupDomain("WWW.Example.com.");
    check("lookup normalizes the domain", lk.domain === "www.example.com");
    check("lookup lists A's zone and B's failure", lk.matches.length === 1 && lk.matches[0]!.account.id === A.id && lk.errors.length === 1 && lk.errors[0]!.account.id === B.id, lk);
    check("lookup answers carry no adapter or key", !JSON.stringify(lk).includes("tok-") && !("adapter" in (lk.matches[0]!.account as object)));
    loginB.failWith = undefined;
    const lk2 = await lookupDomain("example.com");
    check("lookup: active match first", lk2.matches.length === 2 && lk2.matches[0]!.account.id === B.id && lk2.matches[0]!.zoneStatus === "active", lk2.matches);
  } finally {
    restore();
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.dnsAccount.deleteMany().catch(() => {});
    await prisma.$disconnect();
    await redis.quit().catch(() => {});
    summary();
    process.exit(process.exitCode ?? 0);
  });
