// NameSilo adapter against an in-memory fake of its API (fake fetch: never the network).
import { check, installFakeFetch, json, section, summary, throwsAsync } from "../lib/check";
import { NameSiloProvider } from "../../src/lib/dns/providers/namesilo";
import { DnsProviderError } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const KEY = "ns-good-key-0000-1234";

interface FakeRec {
  record_id: string;
  type: string;
  host: string;
  value: string;
  ttl: string;
  distance: string;
}

const domains: Record<string, { nameservers: string[]; records: FakeRec[] }> = {
  "example.com": {
    nameservers: ["NS1.DNSOWL.COM", "NS2.DNSOWL.COM", "NS3.DNSOWL.COM"],
    records: [
      { record_id: "r-a", type: "A", host: "example.com", value: "192.0.2.1", ttl: "7207", distance: "0" },
      { record_id: "r-spf", type: "TXT", host: "example.com", value: "v=spf1 include:_spf.google.com ~all", ttl: "7207", distance: "0" },
      { record_id: "r-mx", type: "MX", host: "example.com", value: "mail.example.com", ttl: "7207", distance: "10" },
      // some TXT come back quoted; the adapter must strip that
      { record_id: "r-dkim", type: "TXT", host: "google._domainkey.example.com", value: '"v=DKIM1; k=rsa"', ttl: "3600", distance: "0" },
    ],
  },
  "elsewhere.net": {
    nameservers: ["ana.ns.cloudflare.com", "bob.ns.cloudflare.com"],
    records: [{ record_id: "r-one", type: "A", host: "elsewhere.net", value: "192.0.2.9", ttl: "3600", distance: "0" }],
  },
};

let nextId = 100;
let force429 = false;
const calls: Array<{ op: string; params: URLSearchParams }> = [];

const restore = installFakeFetch(({ method, url }) => {
  if (url.host !== "www.namesilo.com") throw new Error(`unexpected host ${url.host}`);
  if (force429) return new Response("Too Many Requests", { status: 429 });
  const op = url.pathname.replace(/^\/api\//, "");
  const p = url.searchParams;
  calls.push({ op, params: p });
  const reply = (code: number, detail: string, extra: Record<string, unknown> = {}) =>
    json(200, { request: { operation: op, ip: "203.0.113.5" }, reply: { code, detail, ...extra } });
  if (method !== "GET") return reply(120, "API key must be passed as a GET");
  if (p.get("version") !== "1" || p.get("type") !== "json") return reply(102, "bad version/type");
  if (p.get("key") !== KEY) return reply(110, "Invalid API Key");
  const d = domains[p.get("domain") ?? ""];
  switch (op) {
    case "getAccountBalance":
      return reply(300, "success", { balance: "12.00" });
    case "getDomainInfo":
      if (!d) return reply(200, "Domain is not active, or does not belong to this user");
      return reply(300, "success", {
        status: "Active",
        nameservers: d.nameservers.map((n, i) => ({ position: i + 1, nameserver: n })),
      });
    case "dnsListRecords":
      if (!d) return reply(200, "Domain is not active, or does not belong to this user");
      // XML-born JSON: one record comes as a bare object, not a list
      return reply(300, "success", { resource_record: d.records.length === 1 ? d.records[0] : d.records });
    case "dnsAddRecord": {
      if (!d) return reply(200, "Domain is not active, or does not belong to this user");
      const host = p.get("rrhost") ?? "";
      const fqdn = host ? `${host}.${p.get("domain")}` : p.get("domain")!;
      const type = p.get("rrtype")!;
      const value = p.get("rrvalue")!;
      if (d.records.some((r) => r.type === type && r.host === fqdn && r.value === value)) {
        return reply(280, "Could not add resource record to the domain since it already exists (duplicate)");
      }
      const id = `r-${nextId++}`;
      d.records.push({ record_id: id, type, host: fqdn, value, ttl: p.get("rrttl") ?? "7207", distance: p.get("rrdistance") ?? "0" });
      return reply(300, "success", { record_id: id });
    }
    case "dnsDeleteRecord": {
      if (!d) return reply(200, "Domain is not active, or does not belong to this user");
      const i = d.records.findIndex((r) => r.record_id === p.get("rrid"));
      if (i < 0) return reply(280, "The resource record you are attempting to remove does not exist");
      d.records.splice(i, 1);
      return reply(300, "success");
    }
    default:
      return reply(107, "Invalid API operation");
  }
});

const ns = new NameSiloProvider({ apiKey: KEY });
const lastCall = (op: string) => [...calls].reverse().find((c) => c.op === op);

async function main() {
  section("verify");
  const ok = await ns.verify();
  check("verify ok with a good key", ok.ok === true, ok);
  const bad = await new NameSiloProvider({ apiKey: "wrong-key-9999" }).verify();
  check("verify fails with a bad key", bad.ok === false && /Invalid API Key/.test(bad.error ?? ""), bad);
  check("the error never contains the key", !(bad.error ?? "").includes("wrong-key-9999"), bad);
  const badErr = await throwsAsync(() => new NameSiloProvider({ apiKey: "wrong-key-9999" }).findZone("example.com"));
  check("a bad key is an auth error", badErr instanceof DnsProviderError && badErr.kind === "auth", String(badErr));
  const none = await new NameSiloProvider({}).verify();
  check("verify fails without a key", none.ok === false, none);

  section("findZone");
  const zone = await ns.findZone("Example.com.");
  check("apex found, active on dnsowl", zone?.id === "example.com" && zone.status === "active", zone);
  check("nameservers listed lower case", zone?.nameServers?.[0] === "ns1.dnsowl.com", zone);
  const sub = await ns.findZone("x.sub.example.com");
  check("sub-domain walks up to example.com", sub?.id === "example.com", sub);
  const ext = await ns.findZone("elsewhere.net");
  check("nameservers elsewhere -> external_ns", ext?.status === "external_ns", ext);
  check("unknown domain -> null", (await ns.findZone("not-ours.org")) === null);
  if (!zone) throw new Error("no zone");

  section("listRecords");
  const all = await ns.listRecords(zone);
  check("all four records listed", all.length === 4, all);
  const spf = all.find((r) => r.id === "r-spf");
  check("apex name is the full name", spf?.name === "example.com", spf);
  const dkim = all.find((r) => r.id === "r-dkim");
  check("quoted TXT is listed unquoted", dkim?.content === "v=DKIM1; k=rsa" && dkim.name === "google._domainkey.example.com", dkim);
  const mx = all.find((r) => r.type === "MX");
  check("MX priority from distance", mx?.priority === 10 && mx.content === "mail.example.com", mx);
  const txtApex = await ns.listRecords(zone, { type: "TXT", name: "example.com" });
  check("filter by type and name", txtApex.length === 1 && txtApex[0]!.id === "r-spf", txtApex);
  const ext1 = await ns.listRecords({ id: "elsewhere.net", name: "elsewhere.net", status: "external_ns" });
  check("a single record (bare object) is listed", ext1.length === 1 && ext1[0]!.id === "r-one", ext1);

  section("createRecord");
  const before = domains["example.com"]!.records.map((r) => r.record_id);
  const id = await ns.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 60 });
  const add = lastCall("dnsAddRecord")!.params;
  check("returns NameSilo's record id", id === "r-100", id);
  check("apex written as blank host", add.get("rrhost") === "", add.get("rrhost"));
  check("TTL raised to the 3600 minimum", add.get("rrttl") === "3600", add.get("rrttl"));
  const afterIds = domains["example.com"]!.records.map((r) => r.record_id);
  check("every existing record kept", before.every((x) => afterIds.includes(x)) && afterIds.length === before.length + 1, afterIds);
  const both = await ns.listRecords(zone, { type: "TXT", name: "example.com" });
  check("old SPF and new TXT both present", both.length === 2 && both.some((r) => r.id === "r-spf"), both);

  await ns.createRecord(zone, { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none", ttl: 7200 });
  const add2 = lastCall("dnsAddRecord")!.params;
  check("sub-domain written relative", add2.get("rrhost") === "_dmarc", add2.get("rrhost"));
  check("a TTL above the minimum is kept", add2.get("rrttl") === "7200", add2.get("rrttl"));

  section("TXT quoting round trip");
  const qid = await ns.createRecord(zone, { type: "TXT", name: "q.example.com", content: '"quoted value; with \\"inner\\" quotes"' });
  check("quoted input is sent bare", lastCall("dnsAddRecord")!.params.get("rrvalue") === 'quoted value; with "inner" quotes', lastCall("dnsAddRecord")!.params.get("rrvalue"));
  const q = (await ns.listRecords(zone, { name: "q.example.com" }))[0];
  check("and listed back bare", q?.id === qid && q.content === 'quoted value; with "inner" quotes', q);

  section("deleteRecord");
  await ns.deleteRecord(zone, id);
  const left = await ns.listRecords(zone, { type: "TXT", name: "example.com" });
  check("only that record removed (SPF on the same name stays)", left.length === 1 && left[0]!.id === "r-spf", left);
  check("other records untouched", domains["example.com"]!.records.some((r) => r.record_id === "r-a" && r.value === "192.0.2.1"));
  const gone = await throwsAsync(() => ns.deleteRecord(zone, "r-nope"));
  check("deleting a missing record -> not_found", gone instanceof DnsProviderError && gone.kind === "not_found", String(gone));

  section("errors");
  const dup = await throwsAsync(() => ns.createRecord(zone, { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all" }));
  check("an identical record -> duplicate", dup instanceof DnsProviderError && dup.kind === "duplicate", String(dup));
  force429 = true;
  const rl = await throwsAsync(() => ns.listRecords(zone));
  force429 = false;
  check("HTTP 429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited", String(rl));
  check("no error message carries the key", [badErr, gone, dup, rl].every((e) => !String(e?.message).includes(KEY)));
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    restore();
    redis.disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
