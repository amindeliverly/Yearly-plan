// Spaceship adapter against an in-memory fake of its REST API v1 (no network).
// The fake's PUT takes the worst reading of the docs: it REPLACES the custom records of
// each name+type it is sent, so a create that forgot to re-send the old values would lose them.
import { check, section, summary, throwsAsync, installFakeFetch, json } from "../lib/check";
import { SpaceshipProvider } from "../../src/lib/dns/providers/spaceship";
import { DnsProviderError, type DnsZone } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const KEY = "ssKey_1111aaaa";
const SECRET = "ssSecret_2222bbbb";

type Rec = { type: string; name: string; ttl: number; group?: { type: string }; [f: string]: unknown };

const domains: Record<string, { provider: string; hosts: string[] }> = {
  "example.com": { provider: "basic", hosts: ["launch1.spaceship.net", "launch2.spaceship.net"] },
  "elsewhere.com": { provider: "custom", hosts: ["ns1.cloudflare.com", "ns2.cloudflare.com"] },
  "big.com": { provider: "basic", hosts: ["launch1.spaceship.net", "launch2.spaceship.net"] },
};
const zones: Record<string, Rec[]> = {
  "example.com": [
    { type: "A", name: "@", address: "1.2.3.4", ttl: 3600, group: { type: "custom" } },
    { type: "TXT", name: "@", value: "v=spf1 include:_spf.google.com ~all", ttl: 3600, group: { type: "custom" } },
    { type: "TXT", name: "@", value: "spacemail-verify=zzz", ttl: 3600, group: { type: "product" } },
    { type: "MX", name: "@", exchange: "aspmx.l.google.com", preference: 1, ttl: 3600, group: { type: "custom" } },
    { type: "CNAME", name: "www", cname: "example.com", ttl: 3600, group: { type: "custom" } },
  ],
  "big.com": Array.from({ length: 612 }, (_, i) => ({ type: "A", name: `h${i}`, address: `10.0.${i >> 8}.${i & 255}`, ttl: 3600, group: { type: "custom" } })),
};

const calls: Array<{ method: string; path: string; body: unknown }> = [];
let force429 = false;

const VALUE: Record<string, string> = { A: "address", AAAA: "address", CNAME: "cname", MX: "exchange", TXT: "value", NS: "nameserver" };
const same = (a: Rec, b: Rec) => a.type === b.type && a.name === b.name && a[VALUE[a.type] ?? "value"] === b[VALUE[b.type] ?? "value"];

function fake() {
  return installFakeFetch(({ method, url, headers, body }) => {
    if (url.host !== "spaceship.dev") throw new Error(`unexpected host ${url.host}`);
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method, path: url.pathname + url.search, body: parsed });
    if (headers.get("x-api-key") !== KEY || headers.get("x-api-secret") !== SECRET) return json(401, { detail: "Unauthorized" });
    if (force429) return json(429, { detail: "Too many requests" });
    const parts = url.pathname.replace(/^\/api\/v1\//, "").split("/").map(decodeURIComponent);
    if (parts[0] === "domains" && parts.length === 1) return json(200, { items: [{ name: "example.com" }], total: Object.keys(domains).length });
    if (parts[0] === "domains") {
      const d = domains[parts[1]!];
      if (!d) return json(404, { detail: "Domain not found" });
      return json(200, { name: parts[1], lifecycleStatus: "registered", nameservers: d });
    }
    if (parts[0] === "dns" && parts[1] === "records") {
      const d = parts[2]!;
      if (!domains[d]) return json(404, { detail: "Domain not found" });
      const store = (zones[d] ??= []);
      if (method === "GET") {
        const take = Number(url.searchParams.get("take"));
        const skip = Number(url.searchParams.get("skip"));
        if (!(take >= 1 && take <= 500) || !(skip >= 0)) return json(422, { detail: "take/skip required" });
        return json(200, { items: store.slice(skip, skip + take), total: store.length });
      }
      if (method === "PUT") {
        const items = (parsed as { force: boolean; items: Rec[] }).items;
        if (items.some((r) => r.group)) return json(422, { detail: "group is read-only" });
        if (items.some((r) => r.ttl < 60 || r.ttl > 86400)) return json(422, { detail: "ttl out of range" });
        const sets = new Set(items.map((r) => `${r.type}|${r.name}`));
        zones[d] = store.filter((r) => !(sets.has(`${r.type}|${r.name}`) && r.group?.type === "custom"));
        for (const r of items) zones[d]!.push({ ...r, group: { type: "custom" } });
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE") {
        const items = parsed as Rec[];
        zones[d] = store.filter((r) => !items.some((x) => same(r, x)));
        return new Response(null, { status: 204 });
      }
    }
    return json(404, { detail: "no route" });
  });
}

async function main() {
  const restore = fake();
  try {
    const sp = new SpaceshipProvider({ apiKey: KEY, apiSecret: SECRET });

    section("verify");
    check("verify ok with a good key", (await sp.verify()).ok === true);
    const bad = await new SpaceshipProvider({ apiKey: KEY, apiSecret: "ssSecret_WRONG" }).verify();
    check("verify fails with a bad secret", bad.ok === false && /401/.test(bad.error ?? ""), bad);
    check("the error does not echo the secret", !(bad.error ?? "").includes("ssSecret_WRONG"), bad);

    section("findZone");
    const z = await sp.findZone("example.com");
    check("apex found, active on Spaceship DNS", z?.id === "example.com" && z.status === "active", z);
    const sub = await sp.findZone("a.b.example.com");
    check("sub-domain resolves to the registered domain", sub?.name === "example.com", sub);
    check("custom nameservers -> external_ns", (await sp.findZone("elsewhere.com"))?.status === "external_ns");
    check("unknown domain -> null", (await sp.findZone("nothere.com")) === null);

    const zone = z as DnsZone;

    section("listRecords");
    const all = await sp.listRecords(zone);
    check("all 5 listed with full names", all.length === 5 && all.some((r) => r.name === "www.example.com"), all);
    const mx = all.find((r) => r.type === "MX");
    check("MX priority from preference", mx?.priority === 1 && mx.content === "aspmx.l.google.com", mx);
    const txt = await sp.listRecords(zone, { type: "TXT", name: "example.com" });
    check("filter by type + name", txt.length === 2, txt);
    const big = await sp.listRecords({ id: "big.com", name: "big.com", status: "active" });
    check("pages past 500 records", big.length === 612, big.length);

    section("createRecord keeps the other values of the set");
    calls.length = 0;
    const id = await sp.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 1 });
    const put = calls.find((c) => c.method === "PUT")?.body as { force: boolean; items: Rec[] } | undefined;
    const values = (put?.items ?? []).map((r) => r.value);
    check("PUT re-sends the custom SPF value with the new one", values.length === 2 && values.includes("v=spf1 include:_spf.google.com ~all") && values.includes("google-site-verification=abc123"), put);
    check("product records are not re-sent; no group field sent", !values.includes("spacemail-verify=zzz") && !(put?.items ?? []).some((r) => r.group), put);
    check("TTL clamped up to 60", (put?.items ?? []).find((r) => r.value === "google-site-verification=abc123")?.ttl === 60, put);
    const store = zones["example.com"]!;
    check(
      "SPF, product TXT, A, MX, CNAME all still there",
      store.length === 6 && store.some((r) => r.value === "v=spf1 include:_spf.google.com ~all") && store.some((r) => r.value === "spacemail-verify=zzz"),
      store,
    );
    check("returned id is listed", (await sp.listRecords(zone)).some((r) => r.id === id), id);
    calls.length = 0;
    check("same record again: same id, no write", (await sp.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123" })) === id && !calls.some((c) => c.method !== "GET"));

    section("deleteRecord removes only that record");
    calls.length = 0;
    await sp.deleteRecord(zone, id);
    const del = calls.find((c) => c.method === "DELETE")?.body as Rec[] | undefined;
    check("DELETE names just that record", del?.length === 1 && del[0]!.value === "google-site-verification=abc123" && !("group" in del[0]!), del);
    const left = zones["example.com"]!;
    check("SPF and product TXT stay", left.length === 5 && left.some((r) => r.value?.toString().startsWith("v=spf1")), left);
    const nf = await throwsAsync(() => sp.deleteRecord(zone, id));
    check("deleting it again -> not_found", nf instanceof DnsProviderError && nf.kind === "not_found", String(nf));

    section("CNAME conflicts are refused, not forced");
    calls.length = 0;
    const conflict = await throwsAsync(() => sp.createRecord(zone, { type: "TXT", name: "www.example.com", content: "x" }));
    check("TXT beside a CNAME -> invalid, nothing written", conflict instanceof DnsProviderError && conflict.kind === "invalid" && !calls.some((c) => c.method === "PUT"), String(conflict));

    section("TXT quoting round trip");
    const qid = await sp.createRecord(zone, { type: "TXT", name: "_q.example.com", content: '"v=DMARC1; p=none"' });
    check("sent unquoted", zones["example.com"]!.some((r) => r.name === "_q" && r.value === "v=DMARC1; p=none"));
    const q = await sp.listRecords(zone, { type: "TXT", name: "_q.example.com" });
    check("listed unquoted with the same id", q[0]?.content === "v=DMARC1; p=none" && q[0]?.id === qid, q);

    section("errors");
    force429 = true;
    const rl = await throwsAsync(() => sp.listRecords(zone));
    force429 = false;
    check("429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited" && rl.status === 429, String(rl));
    const auth = await throwsAsync(() => new SpaceshipProvider({ apiKey: KEY, apiSecret: "x_bad_1234" }).findZone("example.com"));
    check("401 on a lookup -> auth", auth instanceof DnsProviderError && auth.kind === "auth", String(auth));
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
