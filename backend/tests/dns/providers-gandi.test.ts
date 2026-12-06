// Gandi LiveDNS adapter against an in-memory fake of its v5 API (fake fetch: never the network).
// LiveDNS replaces a whole rrset on PUT, so these tests check the full value list sent.
import { check, installFakeFetch, json, section, summary, throwsAsync } from "../lib/check";
import { GandiProvider } from "../../src/lib/dns/providers/gandi";
import { DnsProviderError } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const TOKEN = "gandi-pat-0000-abcd";
const SPF = '"v=spf1 include:_mailcust.gandi.net ?all"';

interface Rrset {
  rrset_ttl: number;
  rrset_values: string[];
}

// zone -> "name/TYPE" -> rrset
const zones: Record<string, Map<string, Rrset>> = {
  "example.com": new Map([
    ["@/A", { rrset_ttl: 10800, rrset_values: ["192.0.2.1"] }],
    ["@/TXT", { rrset_ttl: 10800, rrset_values: [SPF] }],
    ["@/MX", { rrset_ttl: 10800, rrset_values: ["10 spool.mail.gandi.net.", "50 fb.mail.gandi.net."] }],
    ["www/CNAME", { rrset_ttl: 10800, rrset_values: ["webredir.vip.gandi.net."] }],
  ]),
  "elsewhere.net": new Map(),
  "external-registrar.org": new Map(),
};
// what the registrar side says (a LiveDNS zone for a domain registered elsewhere has none)
const registered: Record<string, unknown> = {
  "example.com": { fqdn: "example.com", nameserver: { current: "livedns", hosts: ["ns-1.gandi.net", "ns-2.gandi.net"] } },
  "elsewhere.net": { fqdn: "elsewhere.net", nameserver: { current: "other", hosts: ["ana.ns.cloudflare.com"] } },
};

let force429 = false;
let dropOnPut = false; // a misbehaving API that loses values on PUT
let putDelayMs = 0;
const puts: Array<{ path: string; body: Rrset }> = [];
const deletes: string[] = [];

const rrsetList = (zone: Map<string, Rrset>, onlyName?: string) =>
  [...zone.entries()]
    .filter(([k]) => !onlyName || k.split("/")[0] === onlyName)
    .map(([k, v]) => ({ rrset_name: k.split("/")[0], rrset_type: k.split("/")[1], ...v }));

const restore = installFakeFetch(async ({ method, url, headers, body }) => {
  if (url.host !== "api.gandi.net") throw new Error(`unexpected host ${url.host}`);
  if (force429) return json(429, { code: 429, message: "Too many requests", object: "HTTPTooManyRequests" });
  if (headers.get("authorization") !== `Bearer ${TOKEN}`) {
    return json(401, { code: 401, message: "The server could not verify that you are authorized", object: "HTTPUnauthorized", cause: "Unauthorized" });
  }
  const path = url.pathname.replace(/^\/v5\//, "");
  if (path === "organization/user-info") return json(200, { username: "deliverly-ops", email: "ops@example.com" });
  const reg = /^domain\/domains\/([^/]+)$/.exec(path);
  if (reg) {
    const d = registered[decodeURIComponent(reg[1]!)];
    return d ? json(200, d) : json(404, { code: 404, message: "Not found", object: "HTTPNotFound" });
  }
  if (path === "livedns/domains") return json(200, Object.keys(zones).map((fqdn) => ({ fqdn })));
  const m = /^livedns\/domains\/([^/]+)(?:\/records(?:\/([^/]+))?(?:\/([^/]+))?)?$/.exec(path);
  if (!m) return json(404, { code: 404, message: "Not found" });
  const zone = zones[decodeURIComponent(m[1]!)];
  if (!zone) return json(404, { code: 404, message: "Domain not found", object: "HTTPNotFound" });
  if (!path.includes("/records")) return json(200, { fqdn: m[1] });
  const name = m[2] ? decodeURIComponent(m[2]) : undefined;
  const type = m[3];
  if (!name) return json(200, rrsetList(zone));
  if (!type) return json(200, rrsetList(zone, name));
  const key = `${name}/${type}`;
  if (method === "GET") {
    const rr = zone.get(key);
    return rr ? json(200, { rrset_name: name, rrset_type: type, ...rr }) : json(404, { code: 404, message: "Record not found" });
  }
  if (method === "PUT") {
    const b = JSON.parse(body) as Rrset;
    puts.push({ path, body: b });
    if (b.rrset_ttl < 300 || b.rrset_ttl > 2592000) return json(400, { status: "error", errors: [{ name: "rrset_ttl", description: "out of range" }] });
    // give a concurrent writer the chance to interleave, as a slow API would
    if (putDelayMs) await new Promise((r) => setTimeout(r, putDelayMs));
    zone.set(key, { rrset_ttl: b.rrset_ttl, rrset_values: dropOnPut ? b.rrset_values.slice(-1) : [...b.rrset_values] });
    return json(201, { message: "DNS Record Created" });
  }
  if (method === "DELETE") {
    deletes.push(path);
    zone.delete(key);
    return new Response(null, { status: 204 });
  }
  return json(405, { code: 405, message: "Method not allowed" });
});

const g = new GandiProvider({ token: TOKEN });
const lastPut = () => puts[puts.length - 1]!;

async function main() {
  section("verify");
  const ok = await g.verify();
  check("verify ok, identity = the user's email", ok.ok === true && ok.identity === "ops@example.com", ok);
  const bad = await new GandiProvider({ token: "wrong-token-9999" }).verify();
  check("verify fails with a bad token", bad.ok === false && /401/.test(bad.error ?? ""), bad);
  check("the error never contains the token", !(bad.error ?? "").includes("wrong-token-9999"), bad);
  const badErr = await throwsAsync(() => new GandiProvider({ token: "wrong-token-9999" }).findZone("example.com"));
  check("a bad token is an auth error", badErr instanceof DnsProviderError && badErr.kind === "auth", String(badErr));

  section("findZone");
  const zone = await g.findZone("example.com");
  check("apex found, active on LiveDNS", zone?.id === "example.com" && zone.status === "active", zone);
  const sub = await g.findZone("x.y.example.com");
  check("sub-domain walks up to example.com", sub?.id === "example.com", sub);
  const ext = await g.findZone("elsewhere.net");
  check("Gandi-registered but nameservers elsewhere -> external_ns", ext?.status === "external_ns", ext);
  const unk = await g.findZone("external-registrar.org");
  check("LiveDNS zone for a domain registered elsewhere -> unknown", unk?.status === "unknown", unk);
  check("unknown domain -> null", (await g.findZone("not-ours.org")) === null);
  if (!zone) throw new Error("no zone");

  section("listRecords");
  const all = await g.listRecords(zone);
  check("one record per rrset value", all.length === 5, all.map((r) => r.id));
  const spf = all.find((r) => r.type === "TXT");
  check("TXT listed unquoted, full name", spf?.content === "v=spf1 include:_mailcust.gandi.net ?all" && spf.name === "example.com", spf);
  check("synthetic id TYPE|name|value", spf?.id === "TXT|example.com|v=spf1 include:_mailcust.gandi.net ?all", spf?.id);
  const mx = all.filter((r) => r.type === "MX");
  check("MX split into priority + target", mx.length === 2 && mx[0]!.priority === 10 && mx[0]!.content === "spool.mail.gandi.net", mx);
  const www = all.find((r) => r.type === "CNAME");
  check("CNAME target without trailing dot", www?.name === "www.example.com" && www.content === "webredir.vip.gandi.net", www);
  const txtApex = await g.listRecords(zone, { type: "TXT", name: "example.com" });
  check("filter by type and name", txtApex.length === 1 && txtApex[0]!.id === spf?.id, txtApex);
  check("filter on a name with nothing -> []", (await g.listRecords(zone, { type: "TXT", name: "none.example.com" })).length === 0);

  section("createRecord keeps the rest of the rrset");
  const id = await g.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 60 });
  const p1 = lastPut();
  check("PUT to the apex TXT rrset", p1.path === "livedns/domains/example.com/records/@/TXT", p1.path);
  check("the full set sent: old SPF + new value", p1.body.rrset_values.length === 2 && p1.body.rrset_values[0] === SPF && p1.body.rrset_values[1] === '"google-site-verification=abc123"', p1.body);
  check("the rrset keeps its TTL (other values unchanged)", p1.body.rrset_ttl === 10800, p1.body);
  check("returns the synthetic id", id === "TXT|example.com|google-site-verification=abc123", id);
  const listed = await g.listRecords(zone, { type: "TXT", name: "example.com" });
  check("both listed, the id matches the listing", listed.length === 2 && listed.some((r) => r.id === id), listed);
  check("other rrsets untouched", zones["example.com"]!.get("@/MX")!.rrset_values.length === 2 && zones["example.com"]!.has("www/CNAME"));

  const putsBefore = puts.length;
  const again = await g.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123" });
  check("the same value again: same id, nothing written", again === id && puts.length === putsBefore, { again, puts: puts.length - putsBefore });

  await g.createRecord(zone, { type: "MX", name: "example.com", content: "mx3.example.net", priority: 20 });
  check("MX: existing values kept, new one absolute", JSON.stringify(lastPut().body.rrset_values) === JSON.stringify(["10 spool.mail.gandi.net.", "50 fb.mail.gandi.net.", "20 mx3.example.net."]), lastPut().body);

  section("TTL clamp (new rrset)");
  await g.createRecord(zone, { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none", ttl: 60 });
  check("a new rrset: TTL raised to 300", lastPut().body.rrset_ttl === 300 && lastPut().path.endsWith("/_dmarc/TXT"), lastPut());
  await g.createRecord(zone, { type: "A", name: "far.example.com", content: "192.0.2.50", ttl: 99_999_999 });
  check("and lowered to the 30-day maximum", lastPut().body.rrset_ttl === 2592000, lastPut().body);

  section("TXT quoting round trip");
  const tricky = 'say "hi"; ok';
  const qid = await g.createRecord(zone, { type: "TXT", name: "q.example.com", content: tricky });
  check("written quoted with escaped inner quotes", lastPut().body.rrset_values[0] === '"say \\"hi\\"; ok"', lastPut().body);
  const q = (await g.listRecords(zone, { name: "q.example.com" }))[0];
  check("listed back bare, same id", q?.content === tricky && q.id === qid, q);
  const long = "k=rsa; p=" + "A".repeat(400);
  const lid = await g.createRecord(zone, { type: "TXT", name: "long.example.com", content: long });
  const lv = lastPut().body.rrset_values[0]!;
  check("a long TXT is split into 255-character strings", /^"[^"]{255}" "[^"]{154}"$/.test(lv), lv.length);
  const l = (await g.listRecords(zone, { name: "long.example.com" }))[0];
  check("and joined back on listing", l?.content === long && l.id === lid, l?.content.length);

  section("deleteRecord removes only that value");
  await g.deleteRecord(zone, id);
  const p2 = lastPut();
  check("PUT the rrset without that value (SPF stays)", p2.body.rrset_values.length === 1 && p2.body.rrset_values[0] === SPF && p2.body.rrset_ttl === 10800, p2.body);
  const after = await g.listRecords(zone, { type: "TXT", name: "example.com" });
  check("SPF is the only TXT left", after.length === 1 && after[0]!.content.startsWith("v=spf1"), after);
  await g.deleteRecord(zone, qid);
  check("the last value: the rrset is deleted", deletes[deletes.length - 1] === "livedns/domains/example.com/records/q/TXT", deletes);
  const gone = await throwsAsync(() => g.deleteRecord(zone, id));
  check("deleting a missing value -> not_found", gone instanceof DnsProviderError && gone.kind === "not_found", String(gone));
  const junk = await throwsAsync(() => g.deleteRecord(zone, "12345"));
  check("a malformed id -> invalid", junk instanceof DnsProviderError && junk.kind === "invalid", String(junk));

  section("concurrent writes on one rrset (lock)");
  putDelayMs = 150;
  await Promise.all([
    g.createRecord(zone, { type: "TXT", name: "race.example.com", content: "one" }),
    g.createRecord(zone, { type: "TXT", name: "race.example.com", content: "two" }),
    g.createRecord(zone, { type: "TXT", name: "race.example.com", content: "three" }),
  ]);
  putDelayMs = 0;
  const race = (await g.listRecords(zone, { name: "race.example.com" })).map((r) => r.content).sort();
  check("all three values survive parallel creates", JSON.stringify(race) === JSON.stringify(["one", "three", "two"]), race);

  section("re-read confirms the write");
  dropOnPut = true;
  const lost = await throwsAsync(() => g.createRecord(zone, { type: "TXT", name: "race.example.com", content: "four" }));
  dropOnPut = false;
  check("an API that dropped values -> error, not silent success", lost instanceof DnsProviderError && /not as written/.test(lost.message), String(lost));

  section("errors");
  force429 = true;
  const rl = await throwsAsync(() => g.listRecords(zone));
  force429 = false;
  check("HTTP 429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited", String(rl));
  check("no error message carries the token", [badErr, gone, junk, lost, rl].every((e) => !String(e?.message).includes(TOKEN)));
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    restore();
    redis.disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
