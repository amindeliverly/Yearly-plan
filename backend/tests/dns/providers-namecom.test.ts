// Name.com adapter against an in-memory fake of its v4 API (fake fetch: never the network).
import { check, installFakeFetch, json, section, summary, throwsAsync } from "../lib/check";
import { NameComProvider } from "../../src/lib/dns/providers/namecom";
import { DnsProviderError } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const USER = "deliverly";
const TOKEN = "nc-token-0000-abcd";
const GOOD_AUTH = `Basic ${Buffer.from(`${USER}:${TOKEN}`).toString("base64")}`;
// the fake pages at 2 records whatever perPage asks, so paging is exercised
const FAKE_PAGE = 2;

interface FakeRec {
  id: number;
  domainName: string;
  host: string;
  fqdn: string;
  type: string;
  answer: string;
  ttl: number;
  priority?: number;
}

const domains: Record<string, { nameservers: string[]; records: FakeRec[] }> = {
  "example.com": {
    nameservers: ["ns1jkl.name.com", "ns2qvz.name.com", "ns3cna.name.com", "ns4lrt.name.com"],
    records: [
      { id: 1, domainName: "example.com", host: "", fqdn: "example.com.", type: "A", answer: "192.0.2.1", ttl: 300 },
      { id: 2, domainName: "example.com", host: "", fqdn: "example.com.", type: "TXT", answer: "v=spf1 include:_spf.google.com ~all", ttl: 300 },
      { id: 3, domainName: "example.com", host: "", fqdn: "example.com.", type: "MX", answer: "mail.example.com", ttl: 300, priority: 10 },
      { id: 4, domainName: "example.com", host: "www", fqdn: "www.example.com.", type: "CNAME", answer: "example.com.", ttl: 300 },
      { id: 5, domainName: "example.com", host: "google._domainkey", fqdn: "google._domainkey.example.com.", type: "TXT", answer: '"v=DKIM1; k=rsa"', ttl: 300 },
    ],
  },
  "elsewhere.net": { nameservers: ["ana.ns.cloudflare.com", "bob.ns.cloudflare.com"], records: [] },
};

let nextId = 100;
let force429 = false;
const posts: Array<Record<string, unknown>> = [];

const restore = installFakeFetch(({ method, url, headers, body }) => {
  if (url.host !== "api.name.com") throw new Error(`unexpected host ${url.host}`);
  if (force429) return json(429, { message: "Too Many Requests" });
  if (headers.get("authorization") !== GOOD_AUTH) return json(401, { message: "Unauthenticated" });
  const parts = url.pathname.replace(/^\/v4\//, "").split("/");
  if (parts[0] !== "domains") return json(404, { message: "Not Found" });
  if (parts.length === 1) return json(200, { domains: Object.keys(domains).map((d) => ({ domainName: d })).slice(0, 1) });
  const name = decodeURIComponent(parts[1]!);
  const d = domains[name];
  if (!d) return json(404, { message: "Not Found" });
  if (parts.length === 2 && method === "GET") return json(200, { domainName: name, nameservers: d.nameservers, locked: true });
  if (parts[2] !== "records") return json(404, { message: "Not Found" });
  if (parts.length === 3 && method === "GET") {
    const page = Number(url.searchParams.get("page") ?? "1");
    const rows = d.records.slice((page - 1) * FAKE_PAGE, page * FAKE_PAGE);
    const last = Math.max(1, Math.ceil(d.records.length / FAKE_PAGE));
    return json(200, { records: rows, ...(page < last ? { nextPage: page + 1 } : {}), lastPage: last });
  }
  if (parts.length === 3 && method === "POST") {
    if (!/json/.test(headers.get("content-type") ?? "")) return json(403, { message: "Permission Denied" });
    const b = JSON.parse(body) as { host: string; type: string; answer: string; ttl: number; priority?: number };
    posts.push(b);
    if (b.ttl < 300) return json(400, { message: "Invalid Argument", details: "TTL must be at least 300" });
    const fqdn = b.host ? `${b.host}.${name}.` : `${name}.`;
    if (d.records.some((r) => r.fqdn === fqdn && r.type === b.type && r.answer === b.answer)) {
      return json(400, { message: "Invalid Argument", details: "Parameter Value Error - Duplicate Record" });
    }
    const rec: FakeRec = { id: nextId++, domainName: name, host: b.host, fqdn, type: b.type, answer: b.answer, ttl: b.ttl, priority: b.priority };
    d.records.push(rec);
    return json(200, rec);
  }
  if (parts.length === 4 && method === "DELETE") {
    const i = d.records.findIndex((r) => String(r.id) === parts[3]);
    if (i < 0) return json(404, { message: "Not Found" });
    d.records.splice(i, 1);
    return json(200, {});
  }
  return json(404, { message: "Not Found" });
});

const nc = new NameComProvider({ username: USER, apiToken: TOKEN });

async function main() {
  section("verify");
  const ok = await nc.verify();
  check("verify ok, identity = the username", ok.ok === true && ok.identity === USER, ok);
  const bad = await new NameComProvider({ username: USER, apiToken: "wrong-token-9999" }).verify();
  check("verify fails with a bad token", bad.ok === false && /401/.test(bad.error ?? ""), bad);
  check("the error never contains the token", !(bad.error ?? "").includes("wrong-token-9999"), bad);
  const badErr = await throwsAsync(() => new NameComProvider({ username: USER, apiToken: "wrong-token-9999" }).findZone("example.com"));
  check("a bad token is an auth error", badErr instanceof DnsProviderError && badErr.kind === "auth", String(badErr));
  check("verify fails without a username", (await new NameComProvider({ apiToken: TOKEN }).verify()).ok === false);

  section("findZone");
  const zone = await nc.findZone("example.com");
  check("apex found, active on name.com nameservers", zone?.id === "example.com" && zone.status === "active", zone);
  const sub = await nc.findZone("a.b.example.com");
  check("sub-domain walks up to example.com", sub?.id === "example.com", sub);
  const ext = await nc.findZone("elsewhere.net");
  check("nameservers elsewhere -> external_ns", ext?.status === "external_ns", ext);
  check("unknown domain -> null", (await nc.findZone("not-ours.org")) === null);
  if (!zone) throw new Error("no zone");

  section("listRecords");
  const all = await nc.listRecords(zone);
  check("all five records across three pages", all.length === 5, all.map((r) => r.id));
  const www = all.find((r) => r.id === "4");
  check("full names, CNAME target without trailing dot", www?.name === "www.example.com" && www.content === "example.com", www);
  const dkim = all.find((r) => r.id === "5");
  check("quoted TXT is listed unquoted", dkim?.content === "v=DKIM1; k=rsa", dkim);
  check("MX priority", all.find((r) => r.type === "MX")?.priority === 10);
  const txtApex = await nc.listRecords(zone, { type: "TXT", name: "example.com" });
  check("filter by type and name", txtApex.length === 1 && txtApex[0]!.id === "2", txtApex);

  section("createRecord");
  const before = domains["example.com"]!.records.map((r) => r.id);
  const id = await nc.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 60 });
  const post = posts[posts.length - 1]!;
  check("returns Name.com's record id", id === "100", id);
  check("apex written as empty host", post.host === "", post);
  check("TTL raised to the 300 minimum", post.ttl === 300, post);
  const afterIds = domains["example.com"]!.records.map((r) => r.id);
  check("every existing record kept", before.every((x) => afterIds.includes(x)) && afterIds.length === before.length + 1, afterIds);
  await nc.createRecord(zone, { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none", ttl: 3600 });
  check("sub-domain written relative, TTL kept", posts[posts.length - 1]!.host === "_dmarc" && posts[posts.length - 1]!.ttl === 3600, posts[posts.length - 1]);
  await nc.createRecord(zone, { type: "MX", name: "example.com", content: "mx2.example.net", priority: 20 });
  check("MX priority sent", posts[posts.length - 1]!.priority === 20, posts[posts.length - 1]);

  section("TXT quoting round trip");
  const qid = await nc.createRecord(zone, { type: "TXT", name: "q.example.com", content: '"say \\"hi\\""' });
  check("quoted input is sent bare", posts[posts.length - 1]!.answer === 'say "hi"', posts[posts.length - 1]);
  const q = (await nc.listRecords(zone, { name: "q.example.com" }))[0];
  check("and listed back bare", q?.id === qid && q.content === 'say "hi"', q);

  section("deleteRecord");
  await nc.deleteRecord(zone, id);
  const left = await nc.listRecords(zone, { type: "TXT", name: "example.com" });
  check("only that record removed (SPF on the same name stays)", left.length === 1 && left[0]!.id === "2", left);
  check("other records untouched", domains["example.com"]!.records.some((r) => r.id === 1 && r.answer === "192.0.2.1"));
  const gone = await throwsAsync(() => nc.deleteRecord(zone, "999"));
  check("deleting a missing record -> not_found", gone instanceof DnsProviderError && gone.kind === "not_found", String(gone));

  section("errors");
  const dup = await throwsAsync(() => nc.createRecord(zone, { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all" }));
  check("an identical record -> duplicate", dup instanceof DnsProviderError && dup.kind === "duplicate", String(dup));
  force429 = true;
  const rl = await throwsAsync(() => nc.listRecords(zone));
  force429 = false;
  check("HTTP 429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited", String(rl));
  check("no error message carries the token", [badErr, gone, dup, rl].every((e) => !String(e?.message).includes(TOKEN)));
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    restore();
    redis.disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
