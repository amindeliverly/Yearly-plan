// GoDaddy adapter against an in-memory fake of the Domains API v1 (no network).
import { check, section, summary, throwsAsync, installFakeFetch, json } from "../lib/check";
import { GoDaddyProvider } from "../../src/lib/dns/providers/godaddy";
import { DnsProviderError, type DnsZone } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const KEY = "gdkey_AAAA1111";
const SECRET = "gdsecret_BBBB2222";

type Rec = { type: string; name: string; data: string; ttl: number; priority?: number };

const domains: Record<string, { status: string; nameServers: string[] }> = {
  "example.com": { status: "ACTIVE", nameServers: ["ns51.domaincontrol.com", "ns52.domaincontrol.com"] },
  "elsewhere.com": { status: "ACTIVE", nameServers: ["kate.ns.cloudflare.com", "bob.ns.cloudflare.com"] },
};
const zones: Record<string, Rec[]> = {
  "example.com": [
    { type: "A", name: "@", data: "1.2.3.4", ttl: 600 },
    { type: "TXT", name: "@", data: "v=spf1 include:_spf.google.com ~all", ttl: 3600 },
    { type: "MX", name: "@", data: "aspmx.l.google.com", ttl: 3600, priority: 1 },
    { type: "CNAME", name: "www", data: "@", ttl: 3600 },
    { type: "SOA", name: "@", data: "ns51.domaincontrol.com", ttl: 3600 },
  ],
};

const calls: Array<{ method: string; path: string; body: unknown }> = [];
let force429 = false;

function fake() {
  return installFakeFetch(({ method, url, headers, body }) => {
    if (url.host !== "api.godaddy.com") throw new Error(`unexpected host ${url.host}`);
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method, path: url.pathname, body: parsed });
    if (headers.get("authorization") !== `sso-key ${KEY}:${SECRET}`) {
      return json(401, { code: "UNABLE_TO_AUTHENTICATE", message: "Unable to authenticate" });
    }
    if (force429) return json(429, { code: "TOO_MANY_REQUESTS", message: "Too many requests", retryAfterSec: 30 });
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); // v1, domains, d, records, type, name
    if (parts[0] !== "v1" || parts[1] !== "domains") return json(404, { code: "NOT_FOUND", message: "no route" });
    if (parts.length === 2 && method === "GET") return json(200, Object.keys(domains).map((d) => ({ domain: d })));
    const d = parts[2]!;
    if (d === "other-shopper.com") return json(403, { code: "ACCESS_DENIED", message: "Authenticated user is not allowed access" });
    if (!domains[d]) return json(404, { code: "NOT_FOUND", message: `Domain ${d} not found` });
    if (parts.length === 3 && method === "GET") return json(200, { domain: d, ...domains[d] });
    if (parts[3] !== "records") return json(404, { code: "NOT_FOUND", message: "no route" });
    const store = (zones[d] ??= []);
    const type = parts[4];
    const name = parts[5];
    if (method === "GET") {
      return json(200, store.filter((r) => (!type || r.type === type) && (!name || r.name === name)));
    }
    if (method === "PATCH" && !type) {
      for (const r of parsed as Rec[]) {
        if (r.ttl < 600) return json(422, { code: "INVALID_BODY", message: "ttl below 600" });
        store.push({ ...r });
      }
      return new Response(null, { status: 200 });
    }
    if (method === "PUT" && type && name) {
      zones[d] = store.filter((r) => !(r.type === type && r.name === name));
      for (const r of parsed as Rec[]) zones[d]!.push({ ...r, type, name });
      return new Response(null, { status: 200 });
    }
    if (method === "DELETE" && type && name) {
      zones[d] = store.filter((r) => !(r.type === type && r.name === name));
      return new Response(null, { status: 204 });
    }
    return json(404, { code: "NOT_FOUND", message: "no route" });
  });
}

async function main() {
  const restore = fake();
  try {
    const gd = new GoDaddyProvider({ apiKey: KEY, apiSecret: SECRET });

    section("verify");
    const ok = await gd.verify();
    check("verify ok with a good key", ok.ok === true, ok);
    const bad = await new GoDaddyProvider({ apiKey: KEY, apiSecret: "wrong_secret_ZZZZ" }).verify();
    check("verify fails with a bad secret", bad.ok === false && /401/.test(bad.error ?? ""), bad);
    check("the error does not echo the secret", !(bad.error ?? "").includes("wrong_secret_ZZZZ"), bad);
    const none = await new GoDaddyProvider({}).verify();
    check("verify fails without credentials (no call)", none.ok === false, none);

    section("findZone");
    const z = await gd.findZone("example.com");
    check("apex found, active on domaincontrol.com", z?.id === "example.com" && z.status === "active", z);
    const sub = await gd.findZone("a.b.Example.com.");
    check("sub-domain resolves to the registered domain", sub?.name === "example.com", sub);
    const ext = await gd.findZone("elsewhere.com");
    check("other nameservers -> external_ns", ext?.status === "external_ns", ext);
    check("unknown domain -> null", (await gd.findZone("nothere.com")) === null);
    check("403 for another shopper's domain (account readable) -> null", (await gd.findZone("other-shopper.com")) === null);

    const zone = z as DnsZone;

    section("listRecords");
    const all = await gd.listRecords(zone);
    check("SOA skipped, others listed", all.length === 4, all);
    const www = all.find((r) => r.type === "CNAME");
    check("names are full; @ target -> zone name", www?.name === "www.example.com" && www.content === "example.com", www);
    const txt = await gd.listRecords(zone, { type: "TXT", name: "example.com" });
    check("filter by type + name", txt.length === 1 && txt[0]!.content === "v=spf1 include:_spf.google.com ~all", txt);
    check("synthetic id TYPE|name|content", txt[0]!.id === "TXT|example.com|v=spf1 include:_spf.google.com ~all", txt[0]);

    section("createRecord keeps other records");
    calls.length = 0;
    const id = await gd.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 60 });
    const patch = calls.find((c) => c.method === "PATCH");
    check("written with PATCH (append), never PUT", !!patch && !calls.some((c) => c.method === "PUT"), calls);
    const sent = (patch?.body ?? []) as Rec[];
    check("PATCH carries only the new record", sent.length === 1 && sent[0]!.data === "google-site-verification=abc123" && sent[0]!.name === "@", sent);
    check("TTL clamped up to 600", sent[0]?.ttl === 600, sent);
    const after = zones["example.com"]!;
    check(
      "SPF, A, MX and CNAME still there",
      after.some((r) => r.data.startsWith("v=spf1")) && after.some((r) => r.type === "A") && after.some((r) => r.type === "MX") && after.some((r) => r.type === "CNAME"),
      after,
    );
    check("returned id is listed", (await gd.listRecords(zone)).some((r) => r.id === id), id);
    calls.length = 0;
    const again = await gd.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123" });
    check("same record again: same id, no write", again === id && !calls.some((c) => c.method !== "GET"), calls);

    section("deleteRecord removes only that record");
    calls.length = 0;
    await gd.deleteRecord(zone, id);
    const put = calls.find((c) => c.method === "PUT");
    const putBody = (put?.body ?? []) as Rec[];
    check("PUT of the TXT @ set keeps the SPF value", putBody.length === 1 && putBody[0]!.data.startsWith("v=spf1"), putBody);
    const left = zones["example.com"]!;
    check("verification TXT gone", !left.some((r) => r.data.includes("google-site-verification")), left);
    check("SPF still there", left.some((r) => r.type === "TXT" && r.data.startsWith("v=spf1")), left);
    const nf = await throwsAsync(() => gd.deleteRecord(zone, id));
    check("deleting it again -> not_found", nf instanceof DnsProviderError && nf.kind === "not_found", String(nf));

    section("last value of a set -> DELETE of that set only");
    const id2 = await gd.createRecord(zone, { type: "TXT", name: "_acme.example.com", content: "token-1" });
    calls.length = 0;
    await gd.deleteRecord(zone, id2);
    check("DELETE used", calls.some((c) => c.method === "DELETE" && c.path.endsWith("/records/TXT/_acme")), calls);
    check("apex TXT untouched", zones["example.com"]!.some((r) => r.type === "TXT" && r.name === "@"));

    section("TXT quoting round trip");
    const qid = await gd.createRecord(zone, { type: "TXT", name: "q.example.com", content: '"hello world" ' });
    const stored = zones["example.com"]!.find((r) => r.name === "q");
    check("sent unquoted", stored?.data === "hello world", stored);
    const listed = await gd.listRecords(zone, { type: "TXT", name: "q.example.com" });
    check("listed unquoted with the same id", listed[0]?.content === "hello world" && listed[0]?.id === qid, listed);
    zones["example.com"]!.push({ type: "TXT", name: "q2", data: '"quoted by the panel"', ttl: 600 });
    const q2 = await gd.listRecords(zone, { type: "TXT", name: "q2.example.com" });
    check("a stored quoted TXT lists unquoted", q2[0]?.content === "quoted by the panel", q2);

    section("errors");
    const outside = await throwsAsync(() => gd.createRecord(zone, { type: "TXT", name: "other.org", content: "x" }));
    check("name outside the zone -> invalid", outside instanceof DnsProviderError && outside.kind === "invalid", String(outside));
    force429 = true;
    const rl = await throwsAsync(() => gd.listRecords(zone));
    force429 = false;
    check("429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited" && rl.status === 429, String(rl));
    const badZone = await throwsAsync(() => new GoDaddyProvider({ apiKey: KEY, apiSecret: "nope_9999" }).listRecords(zone));
    check("401 -> auth", badZone instanceof DnsProviderError && badZone.kind === "auth", String(badZone));
  } finally {
    restore();
  }
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    redis.disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
