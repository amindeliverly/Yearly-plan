// DNSimple adapter against an in-memory fake of its v2 API (fake fetch: never the network).
import { check, installFakeFetch, json, section, summary, throwsAsync } from "../lib/check";
import { DNSimpleProvider } from "../../src/lib/dns/providers/dnsimple";
import { DnsProviderError } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const ACCOUNT_TOKEN = "dnsimple-acct-0000-abcd";
const USER_TOKEN = "dnsimple-user-0000-abcd";
const MULTI_TOKEN = "dnsimple-multi-0000-abcd";
const ACCOUNT = 1010;
// the fake pages at 2 records whatever per_page asks, so paging is exercised
const FAKE_PAGE = 2;

interface FakeRec {
  id: number;
  zone_id: string;
  name: string;
  content: string;
  ttl: number;
  priority: number | null;
  type: string;
  system_record: boolean;
}

const zones: Record<string, { active: boolean; delegation?: string[]; records: FakeRec[] }> = {
  "example.com": {
    active: true,
    delegation: ["ns1.dnsimple.com", "ns2.dnsimple-edge.net", "ns3.dnsimple.com", "ns4.dnsimple-edge.org"],
    records: [
      { id: 1, zone_id: "example.com", name: "", content: "ns1.dnsimple.com admin.dnsimple.com 1 86400 7200 604800 300", ttl: 3600, priority: null, type: "SOA", system_record: true },
      { id: 2, zone_id: "example.com", name: "", content: "192.0.2.1", ttl: 3600, priority: null, type: "A", system_record: false },
      // DNSimple returns TXT content quoted
      { id: 3, zone_id: "example.com", name: "", content: '"v=spf1 include:_spf.google.com ~all"', ttl: 3600, priority: null, type: "TXT", system_record: false },
      { id: 4, zone_id: "example.com", name: "", content: "mail.example.com", ttl: 3600, priority: 10, type: "MX", system_record: false },
      { id: 5, zone_id: "example.com", name: "www", content: "example.com", ttl: 3600, priority: null, type: "CNAME", system_record: false },
    ],
  },
  "elsewhere.net": { active: true, delegation: ["ana.ns.cloudflare.com", "bob.ns.cloudflare.com"], records: [] },
  "hosted-only.io": { active: true, records: [] },
  "dns-off.org": { active: false, records: [] },
};

let nextId = 100;
let force429 = false;
const paths: string[] = [];
const posts: Array<Record<string, unknown>> = [];

const restore = installFakeFetch(({ method, url, headers, body }) => {
  if (url.host !== "api.dnsimple.com") throw new Error(`unexpected host ${url.host}`);
  if (force429) return json(429, { message: "Your rate limit has been exceeded" });
  const auth = headers.get("authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
  if (![ACCOUNT_TOKEN, USER_TOKEN, MULTI_TOKEN].includes(token)) return json(401, { message: "Authentication failed" });
  const path = url.pathname.replace(/^\/v2\//, "");
  paths.push(`${method} ${path}`);
  if (path === "whoami") {
    if (token === ACCOUNT_TOKEN) return json(200, { data: { user: null, account: { id: ACCOUNT, email: "dns@example.com" } } });
    return json(200, { data: { user: { id: 5, email: "person@example.com" }, account: null } });
  }
  if (path === "accounts") {
    const one = [{ id: ACCOUNT, email: "dns@example.com" }];
    return json(200, { data: token === MULTI_TOKEN ? [...one, { id: 2020, email: "other@example.com" }] : one });
  }
  const parts = path.split("/");
  if (parts[0] !== String(ACCOUNT)) return json(404, { message: "Account not found" });
  if (parts[1] === "registrar") {
    const z = zones[parts[3]!];
    return z?.delegation ? json(200, { data: z.delegation }) : json(404, { message: `Domain \`${parts[3]}\` not found` });
  }
  if (parts[1] !== "zones") return json(404, { message: "Not found" });
  const z = zones[parts[2]!];
  if (!z) return json(404, { message: `Zone \`${parts[2]}\` not found` });
  if (parts.length === 3) return json(200, { data: { id: 77, name: parts[2], active: z.active } });
  if (parts.length === 4 && method === "GET") {
    const name = url.searchParams.get("name");
    const type = url.searchParams.get("type");
    const rows = z.records.filter((r) => (name === null || r.name === name) && (type === null || r.type === type));
    const page = Number(url.searchParams.get("page") ?? "1");
    const total = Math.max(1, Math.ceil(rows.length / FAKE_PAGE));
    return json(200, {
      data: rows.slice((page - 1) * FAKE_PAGE, page * FAKE_PAGE),
      pagination: { current_page: page, per_page: FAKE_PAGE, total_entries: rows.length, total_pages: total },
    });
  }
  if (parts.length === 4 && method === "POST") {
    const b = JSON.parse(body) as { name: string; type: string; content: string; ttl: number; priority?: number };
    posts.push(b);
    // DNSimple stores TXT quoted
    const content = b.type === "TXT" ? `"${b.content.replace(/"/g, '\\"')}"` : b.content;
    if (z.records.some((r) => r.name === b.name && r.type === b.type && r.content === content)) {
      return json(400, { message: "Zone record already exists" });
    }
    const rec: FakeRec = { id: nextId++, zone_id: parts[2]!, name: b.name, content, ttl: b.ttl, priority: b.priority ?? null, type: b.type, system_record: false };
    z.records.push(rec);
    return json(201, { data: rec });
  }
  if (parts.length === 5 && method === "DELETE") {
    const i = z.records.findIndex((r) => String(r.id) === parts[4]);
    if (i < 0) return json(404, { message: "Record not found" });
    z.records.splice(i, 1);
    return new Response(null, { status: 204 });
  }
  return json(404, { message: "Not found" });
});

const ds = new DNSimpleProvider({ token: ACCOUNT_TOKEN });

async function main() {
  section("verify");
  const ok = await ds.verify();
  check("account token: ok, identity = the account email", ok.ok === true && ok.identity === "dns@example.com", ok);
  const bad = await new DNSimpleProvider({ token: "wrong-token-9999" }).verify();
  check("verify fails with a bad token", bad.ok === false && /401/.test(bad.error ?? ""), bad);
  check("the error never contains the token", !(bad.error ?? "").includes("wrong-token-9999"), bad);
  const badErr = await throwsAsync(() => new DNSimpleProvider({ token: "wrong-token-9999" }).findZone("example.com"));
  check("a bad token is an auth error", badErr instanceof DnsProviderError && badErr.kind === "auth", String(badErr));
  const wrongAcct = await new DNSimpleProvider({ token: ACCOUNT_TOKEN, accountId: "4444" }).verify();
  check("a saved account id that isn't the token's -> not ok", wrongAcct.ok === false && /4444/.test(wrongAcct.error ?? ""), wrongAcct);
  const user = await new DNSimpleProvider({ token: USER_TOKEN }).verify();
  check("user token reaching one account: ok", user.ok === true && user.identity === "dns@example.com", user);
  const multi = await new DNSimpleProvider({ token: MULTI_TOKEN }).verify();
  check("user token reaching two accounts, no id: asks for the Account ID", multi.ok === false && /Account ID/.test(multi.error ?? ""), multi);
  const multiId = await new DNSimpleProvider({ token: MULTI_TOKEN, accountId: String(ACCOUNT) }).verify();
  check("... and is ok once the id is given", multiId.ok === true, multiId);

  section("account id lookup");
  // a fresh adapter (verify() above already learned the id on `ds`)
  const fresh = new DNSimpleProvider({ token: ACCOUNT_TOKEN });
  paths.length = 0;
  const zone = await fresh.findZone("example.com");
  check("whoami once, then paths under the account", paths[0] === "GET whoami" && paths[1] === `GET ${ACCOUNT}/zones/example.com`, paths);
  paths.length = 0;
  await fresh.findZone("example.com");
  check("the account id is remembered", !paths.includes("GET whoami"), paths);
  paths.length = 0;
  await new DNSimpleProvider({ token: ACCOUNT_TOKEN, accountId: String(ACCOUNT) }).findZone("example.com");
  check("a saved account id skips whoami", !paths.includes("GET whoami"), paths);
  const multiFind = await throwsAsync(() => new DNSimpleProvider({ token: MULTI_TOKEN }).findZone("example.com"));
  check("an ambiguous user token can't guess the account", multiFind instanceof DnsProviderError && multiFind.kind === "invalid", String(multiFind));

  section("findZone");
  check("apex found, delegated to DNSimple -> active", zone?.id === "example.com" && zone.status === "active", zone);
  const sub = await ds.findZone("a.b.example.com");
  check("sub-domain walks up to example.com", sub?.id === "example.com", sub);
  check("delegated elsewhere -> external_ns", (await ds.findZone("elsewhere.net"))?.status === "external_ns");
  check("registered elsewhere -> unknown", (await ds.findZone("hosted-only.io"))?.status === "unknown");
  check("DNS service off -> pending", (await ds.findZone("dns-off.org"))?.status === "pending");
  check("unknown domain -> null", (await ds.findZone("not-ours.org")) === null);
  if (!zone) throw new Error("no zone");

  section("listRecords");
  const all = await ds.listRecords(zone);
  check("all supported records across pages (SOA skipped)", all.length === 4 && !all.some((r) => (r.type as string) === "SOA"), all.map((r) => r.id));
  const spf = all.find((r) => r.id === "3");
  check("quoted TXT listed unquoted, apex full name", spf?.content === "v=spf1 include:_spf.google.com ~all" && spf.name === "example.com", spf);
  const www = all.find((r) => r.id === "5");
  check("relative name -> full name", www?.name === "www.example.com", www);
  check("MX priority", all.find((r) => r.type === "MX")?.priority === 10);
  const txtApex = await ds.listRecords(zone, { type: "TXT", name: "example.com" });
  check("filter by type and apex name", txtApex.length === 1 && txtApex[0]!.id === "3", txtApex);
  const wwwOnly = await ds.listRecords(zone, { name: "www.example.com" });
  check("filter by a sub name", wwwOnly.length === 1 && wwwOnly[0]!.id === "5", wwwOnly);

  section("createRecord");
  const before = zones["example.com"]!.records.map((r) => r.id);
  const id = await ds.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 30 });
  const post = posts[posts.length - 1]!;
  check("returns DNSimple's record id", id === "100", id);
  check("apex written as empty name", post.name === "", post);
  check("TTL raised to the 60 minimum", post.ttl === 60, post);
  check("TXT sent bare", post.content === "google-site-verification=abc123", post);
  const afterIds = zones["example.com"]!.records.map((r) => r.id);
  check("every existing record kept", before.every((x) => afterIds.includes(x)) && afterIds.length === before.length + 1, afterIds);
  await ds.createRecord(zone, { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none", ttl: 3600 });
  check("sub-domain written relative, TTL kept", posts[posts.length - 1]!.name === "_dmarc" && posts[posts.length - 1]!.ttl === 3600, posts[posts.length - 1]);

  section("TXT quoting round trip");
  const qid = await ds.createRecord(zone, { type: "TXT", name: "q.example.com", content: '"say \\"hi\\""' });
  check("quoted input is sent bare", posts[posts.length - 1]!.content === 'say "hi"', posts[posts.length - 1]);
  const q = (await ds.listRecords(zone, { name: "q.example.com" }))[0];
  check("stored quoted, listed back bare", q?.id === qid && q.content === 'say "hi"', q);

  section("deleteRecord");
  await ds.deleteRecord(zone, id);
  const left = await ds.listRecords(zone, { type: "TXT", name: "example.com" });
  check("only that record removed (SPF on the same name stays)", left.length === 1 && left[0]!.id === "3", left);
  const gone = await throwsAsync(() => ds.deleteRecord(zone, "999"));
  check("deleting a missing record -> not_found", gone instanceof DnsProviderError && gone.kind === "not_found", String(gone));

  section("errors");
  const dup = await throwsAsync(() => ds.createRecord(zone, { type: "TXT", name: "example.com", content: "v=spf1 include:_spf.google.com ~all" }));
  check("an identical record -> duplicate", dup instanceof DnsProviderError && dup.kind === "duplicate", String(dup));
  force429 = true;
  const rl = await throwsAsync(() => ds.listRecords(zone));
  force429 = false;
  check("HTTP 429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited", String(rl));
  check("no error message carries a token", [badErr, multiFind, gone, dup, rl].every((e) => ![ACCOUNT_TOKEN, MULTI_TOKEN].some((t) => String(e?.message).includes(t))));
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    restore();
    redis.disconnect();
    summary();
    process.exit(process.exitCode ?? 0);
  });
