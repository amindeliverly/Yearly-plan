// The Cloudflare adapter against a fake API (no network, no database).
import { check, installFakeFetch, json, section, summary, throwsAsync } from "../lib/check";
import { CloudflareProvider } from "../../src/lib/dns/providers/cloudflare";
import { DnsProviderError } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";
import { FakeCloudflare } from "./core-fakecf";

async function main() {
  const cf = new FakeCloudflare();
  cf.addToken("tok-123456789", [{ id: "z-ex", name: "example.com", status: "active" }]);
  cf.addGlobalKey("ops@deliverly.ai", "gkey-abcdef123456", [{ id: "z-pend", name: "pending.org", status: "pending" }]);
  const restore = installFakeFetch(cf.handler);
  try {
    section("auth modes");
    const tokenCf = new CloudflareProvider({ apiToken: "tok-123456789" }); // mode inferred from the fields
    const v1 = await tokenCf.verify();
    const s1 = cf.seen.at(-1)!;
    check("token: verify ok", v1.ok, v1);
    check("token: GET /user/tokens/verify", s1.method === "GET" && s1.path === "/user/tokens/verify", s1.path);
    check("token: Authorization Bearer", s1.headers.get("authorization") === "Bearer tok-123456789");
    check("token: no X-Auth headers", !s1.headers.get("x-auth-key") && !s1.headers.get("x-auth-email"));

    const keyCf = new CloudflareProvider({ authType: "global_key", email: "ops@deliverly.ai", apiKey: "gkey-abcdef123456" });
    const v2 = await keyCf.verify();
    const s2 = cf.seen.at(-1)!;
    check("global key: verify ok with the email as identity", v2.ok && v2.identity === "ops@deliverly.ai", v2);
    check("global key: GET /user", s2.path === "/user");
    check("global key: X-Auth-Email + X-Auth-Key", s2.headers.get("x-auth-email") === "ops@deliverly.ai" && s2.headers.get("x-auth-key") === "gkey-abcdef123456");
    check("global key: no Bearer", !s2.headers.get("authorization"));

    const bad = new CloudflareProvider({ authType: "token", apiToken: "wrong-token-xyz" });
    const v3 = await bad.verify();
    check("bad token: verify answers ok=false without throwing", v3.ok === false && typeof v3.error === "string", v3);
    check("bad token: the error never repeats the token", !String(v3.error).includes("wrong-token-xyz"), v3.error);
    const e401 = await throwsAsync(() => bad.findZone("example.com"));
    check("bad key -> DnsProviderError kind auth", e401 instanceof DnsProviderError && e401.kind === "auth", e401?.message);

    const missing = await throwsAsync(() => new CloudflareProvider({ authType: "global_key", email: "", apiKey: "" }).findZone("example.com"));
    check("missing credentials -> auth error", missing instanceof DnsProviderError && missing.kind === "auth");

    section("zones");
    cf.reset();
    const z = await tokenCf.findZone("a.sub.example.com");
    check("sub-domain finds its parent zone", z?.id === "z-ex" && z.name === "example.com" && z.status === "active", z);
    const asked = cf.seen.filter((s) => s.path === "/zones").map((s) => s.query.get("name"));
    check("candidates asked longest first", JSON.stringify(asked) === JSON.stringify(["a.sub.example.com", "sub.example.com", "example.com"]), asked);
    check("no zone -> null", (await tokenCf.findZone("nothere.net")) === null);
    const zp = await keyCf.findZone("pending.org");
    check("pending zone mapped to pending", zp?.status === "pending", zp);

    section("records");
    const rec = await tokenCf.createRecord(z!, { type: "TXT", name: "example.com", content: "google-site-verification=AAA", ttl: 10 });
    const post = cf.seen.at(-1)!;
    const pb = post.body as { content: string; ttl: number; type: string; name: string };
    check("create returns the id", typeof rec === "string" && rec.startsWith("rec-"));
    check("TXT sent bare (as the Settings-key code did)", pb.content === "google-site-verification=AAA", pb);
    check("ttl raised to the provider minimum (60)", pb.ttl === 60, pb);
    cf.addRecord("z-ex", { type: "TXT", name: "example.com", content: "v=spf1 -all", ttl: 300 });
    cf.addRecord("z-ex", { type: "A", name: "example.com", content: "1.2.3.4", ttl: 300 });
    const txts = await tokenCf.listRecords(z!, { type: "TXT", name: "example.com" });
    check("list filters by type and name", txts.length === 2 && txts.every((t) => t.type === "TXT"), txts);
    check("TXT listed unquoted", txts.some((t) => t.content === "google-site-verification=AAA"), txts);

    const dup = await throwsAsync(() => tokenCf.createRecord(z!, { type: "TXT", name: "example.com", content: "google-site-verification=AAA" }));
    check("identical record (81058) -> duplicate", dup instanceof DnsProviderError && dup.kind === "duplicate", dup?.message);

    // pagination: 250 records on one name = 3 pages of 100
    for (let i = 0; i < 250; i++) cf.addRecord("z-ex", { type: "TXT", name: "many.example.com", content: `v${i}`, ttl: 300 });
    cf.reset();
    const many = await tokenCf.listRecords(z!, { type: "TXT", name: "many.example.com" });
    check("list follows every page", many.length === 250 && cf.count("GET", "/dns_records") === 3, { n: many.length, calls: cf.count("GET", "/dns_records") });

    await tokenCf.deleteRecord(z!, rec);
    const del = cf.seen.at(-1)!;
    check("delete: DELETE /zones/:id/dns_records/:rid", del.method === "DELETE" && del.path === `/zones/z-ex/dns_records/${rec}`, del.path);
    const after = await tokenCf.listRecords(z!, { type: "TXT", name: "example.com" });
    check("only that record is gone", after.length === 1 && after[0]!.content === "v=spf1 -all", after);

    section("error kinds");
    const restore2 = installFakeFetch(() => json(429, { success: false, errors: [{ code: 971, message: "Please wait" }] }));
    const rl = await throwsAsync(() => tokenCf.findZone("example.com"));
    check("429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited", rl?.message);
    restore2();
    const restore3 = installFakeFetch(() => json(401, { success: false, errors: [{ code: 10000, message: "Authentication error" }] }));
    const au = await throwsAsync(() => tokenCf.listRecords(z!));
    check("401 -> auth", au instanceof DnsProviderError && au.kind === "auth", au?.message);
    restore3();
    const restore4 = installFakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const un = await throwsAsync(() => tokenCf.findZone("example.com"));
    check("network failure -> unavailable", un instanceof DnsProviderError && un.kind === "unavailable", un?.message);
    restore4();
  } finally {
    restore();
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await redis.quit().catch(() => {});
    summary();
    process.exit(process.exitCode ?? 0);
  });
