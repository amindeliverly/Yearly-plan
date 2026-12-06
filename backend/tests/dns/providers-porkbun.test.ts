// Porkbun adapter against an in-memory fake of its JSON API v3 (no network).
import { check, section, summary, throwsAsync, installFakeFetch, json } from "../lib/check";
import { PorkbunProvider } from "../../src/lib/dns/providers/porkbun";
import { DnsProviderError, type DnsZone } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const KEY = "pk1_aaaa1111bbbb";
const SECRET = "sk1_cccc2222dddd";

type Rec = { id: string; name: string; type: string; content: string; ttl: string; prio: string; notes: string };

const domains: Record<string, { apiAccess: boolean; ns: string[] }> = {
  "example.com": { apiAccess: true, ns: ["curitiba.ns.porkbun.com", "fortaleza.ns.porkbun.com", "maceio.ns.porkbun.com", "salvador.ns.porkbun.com"] },
  "elsewhere.com": { apiAccess: true, ns: ["ns1.cloudflare.com", "ns2.cloudflare.com"] },
  "closed.com": { apiAccess: false, ns: ["curitiba.ns.porkbun.com"] },
};
const zones: Record<string, Rec[]> = {
  "example.com": [
    { id: "1001", name: "example.com", type: "A", content: "1.2.3.4", ttl: "600", prio: "0", notes: "" },
    { id: "1002", name: "example.com", type: "TXT", content: "v=spf1 include:_spf.google.com ~all", ttl: "600", prio: "0", notes: "" },
    { id: "1003", name: "example.com", type: "MX", content: "aspmx.l.google.com", ttl: "600", prio: "1", notes: "" },
    { id: "1004", name: "www.example.com", type: "CNAME", content: "pixie.porkbun.com", ttl: "600", prio: "0", notes: "" },
  ],
};
let nextId = 2000;
const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
let force429 = false;

const err = (status: number, message: string) => json(status, { status: "ERROR", message });

function fake() {
  return installFakeFetch(({ method, url, body }) => {
    if (url.host !== "api.porkbun.com") throw new Error(`unexpected host ${url.host}`);
    if (method !== "POST") return err(400, "All HTTP request must use POST.");
    const b = JSON.parse(body || "{}") as Record<string, unknown>;
    calls.push({ path: url.pathname, body: b });
    if (b.apikey !== KEY || b.secretapikey !== SECRET) return err(400, "Invalid API key. (002)");
    if (force429) return err(429, "Rate limit exceeded.");
    const parts = url.pathname.replace(/^\/api\/json\/v3\//, "").split("/").map(decodeURIComponent);
    const route = `${parts[0]}/${parts[1]}`;
    if (parts[0] === "ping") return json(200, { status: "SUCCESS", yourIp: "203.0.113.10", credentialsValid: true });
    const d = parts[2] ?? "";
    const dom = domains[d];
    if (!dom) return err(400, "Invalid domain.");
    if (route === "domain/getNs") return json(200, { status: "SUCCESS", ns: dom.ns });
    if (!dom.apiAccess) return err(400, "Domain is not opted in to API access.");
    const store = (zones[d] ??= []);
    if (route === "dns/retrieve") return json(200, { status: "SUCCESS", cloudflare: "enabled", records: store });
    if (route === "dns/create") {
      if (Number(b.ttl) < 600) return err(400, "TTL too low.");
      const sub = String(b.name ?? "");
      const id = String(nextId++);
      store.push({ id, name: sub ? `${sub}.${d}` : d, type: String(b.type), content: String(b.content), ttl: String(b.ttl ?? "600"), prio: String(b.prio ?? "0"), notes: "" });
      return json(200, { status: "SUCCESS", id: Number(id) });
    }
    if (route === "dns/delete") {
      const i = store.findIndex((r) => r.id === parts[3]);
      if (i < 0) return err(400, "Invalid record ID.");
      store.splice(i, 1);
      return json(200, { status: "SUCCESS" });
    }
    return err(404, "Unknown endpoint.");
  });
}

async function main() {
  const restore = fake();
  try {
    const pb = new PorkbunProvider({ apiKey: KEY, secretApiKey: SECRET });

    section("verify");
    const ok = await pb.verify();
    check("verify ok with good keys", ok.ok === true, ok);
    const bad = await new PorkbunProvider({ apiKey: KEY, secretApiKey: "sk1_WRONG_9999" }).verify();
    check("verify fails with a bad secret", bad.ok === false && /rejected/i.test(bad.error ?? ""), bad);
    check("the error does not echo the secret", !(bad.error ?? "").includes("sk1_WRONG_9999"), bad);
    check("no keys -> fails without a call", (await new PorkbunProvider({}).verify()).ok === false);

    section("findZone");
    const z = await pb.findZone("example.com");
    check("apex found, active on Porkbun nameservers", z?.id === "example.com" && z.status === "active", z);
    const sub = await pb.findZone("x.y.example.com");
    check("sub-domain resolves to the registered domain", sub?.name === "example.com", sub);
    const ext = await pb.findZone("elsewhere.com");
    check("other nameservers -> external_ns", ext?.status === "external_ns", ext);
    check("unknown domain -> null", (await pb.findZone("nothere.com")) === null);

    const zone = z as DnsZone;

    section("listRecords");
    const all = await pb.listRecords(zone);
    check("all 4 listed with Porkbun ids", all.length === 4 && all.every((r) => /^\d+$/.test(r.id)), all);
    const mx = all.find((r) => r.type === "MX");
    check("MX priority read; apex name is the zone", mx?.priority === 1 && mx.name === "example.com", mx);
    const www = await pb.listRecords(zone, { type: "CNAME", name: "WWW.example.com" });
    check("filter by type + name (full names)", www.length === 1 && www[0]!.content === "pixie.porkbun.com", www);

    section("createRecord adds one record only");
    calls.length = 0;
    const id = await pb.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 60 });
    const create = calls.find((c) => c.path.includes("/dns/create/"));
    check("sent relative name '' for the apex", create?.body.name === "", create?.body);
    check("TTL clamped up to 600", create?.body.ttl === "600", create?.body);
    check("returned the new numeric id", /^\d+$/.test(id), id);
    const store = zones["example.com"]!;
    check("SPF, A, MX, CNAME still there", store.length === 5 && store.some((r) => r.content.startsWith("v=spf1")), store);
    calls.length = 0;
    const again = await pb.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123" });
    check("same record again: same id, no create call", again === id && !calls.some((c) => c.path.includes("/dns/create/")), calls);
    const subId = await pb.createRecord(zone, { type: "TXT", name: "_dmarc.example.com", content: "v=DMARC1; p=none" });
    check("sub-domain record sent as '_dmarc'", calls.some((c) => c.path.includes("/dns/create/") && c.body.name === "_dmarc"), calls);

    section("deleteRecord removes only that record");
    await pb.deleteRecord(zone, id);
    const left = zones["example.com"]!;
    check("verification TXT gone, SPF TXT kept", !left.some((r) => r.id === id) && left.some((r) => r.content.startsWith("v=spf1")), left);
    check("other records untouched", left.length === 5 && left.some((r) => r.id === subId), left);
    const nf = await throwsAsync(() => pb.deleteRecord(zone, id));
    check("deleting it again -> not_found", nf instanceof DnsProviderError && nf.kind === "not_found", String(nf));
    const badId = await throwsAsync(() => pb.deleteRecord(zone, "TXT|example.com|x"));
    check("a non-numeric id -> invalid", badId instanceof DnsProviderError && badId.kind === "invalid", String(badId));

    section("TXT quoting round trip");
    const qid = await pb.createRecord(zone, { type: "TXT", name: "q.example.com", content: '"hello world"' });
    check("sent unquoted", zones["example.com"]!.find((r) => r.id === qid)?.content === "hello world");
    zones["example.com"]!.push({ id: "3001", name: "q2.example.com", type: "TXT", content: '"quoted in the panel"', ttl: "600", prio: "0", notes: "" });
    const q2 = await pb.listRecords(zone, { type: "TXT", name: "q2.example.com" });
    check("a stored quoted TXT lists unquoted", q2[0]?.content === "quoted in the panel", q2);

    section("errors");
    // getNs answers even with the domain's API Access off (as faked here); the write then explains the switch
    const closedZone = await pb.findZone("closed.com");
    const closedWrite = await throwsAsync(() => pb.createRecord({ id: "closed.com", name: "closed.com", status: "active" }, { type: "TXT", name: "closed.com", content: "x" }));
    check(
      "API Access off -> invalid with the fix in the message",
      closedWrite instanceof DnsProviderError && closedWrite.kind === "invalid" && /API Access/.test(closedWrite.message),
      String(closedWrite),
    );
    check("findZone on a domain with API Access off still finds it", closedZone?.id === "closed.com", closedZone);
    force429 = true;
    const rl = await throwsAsync(() => pb.listRecords(zone));
    force429 = false;
    check("429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited" && rl.status === 429, String(rl));
    const auth = await throwsAsync(() => new PorkbunProvider({ apiKey: KEY, secretApiKey: "nope_0000" }).listRecords(zone));
    check("bad key on a record call -> auth", auth instanceof DnsProviderError && auth.kind === "auth", String(auth));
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
