// Dynadot adapter against an in-memory fake of its API3 JSON commands (no network).
import { check, section, summary, throwsAsync, installFakeFetch, json } from "../lib/check";
import { DynadotProvider } from "../../src/lib/dns/providers/dynadot";
import { DnsProviderError, type DnsZone } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const KEY = "dyKEY_0123456789abcdef";

type Row = { Subhost?: string; RecordType: string; Value: string; Distance?: string };
type Dom = { mode: string; ns?: string[]; ttl?: string; main: Row[]; sub: Row[] };

const doms: Record<string, Dom> = {
  "example.com": {
    mode: "Dynadot DNS",
    ttl: "3600",
    main: [
      { RecordType: "A", Value: "1.2.3.4" },
      { RecordType: "MX", Value: "aspmx.l.google.com", Distance: "1" },
      { RecordType: "TXT", Value: "v=spf1 include:_spf.google.com ~all" },
    ],
    sub: [{ Subhost: "www", RecordType: "CNAME", Value: "example.com" }],
  },
  "elsewhere.com": { mode: "Name Servers", ns: ["ns1.cloudflare.com", "ns2.cloudflare.com"], main: [], sub: [] },
  "parked.com": { mode: "Dynadot Parking", main: [], sub: [] },
  "fwd.com": { mode: "Dynadot DNS", ttl: "300", main: [{ RecordType: "Forward", Value: "https://example.org" }, { RecordType: "TXT", Value: "keep-me" }], sub: [] },
};

const setCalls: Array<Record<string, string>> = [];
let commands: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
let busyLeft = 0;
let ignoreAppend = false;
let force429 = false;

const resp = (name: string, extra: Record<string, unknown> = {}) => json(200, { [name]: { ResponseCode: "0", Status: "success", ...extra } });
const fail = (name: string, error: string) => json(200, { [name]: { ResponseCode: "-1", Status: "error", Error: error } });

function parseRows(p: Record<string, string>): { main: Row[]; sub: Row[] } {
  const main: Row[] = [];
  const sub: Row[] = [];
  for (let i = 0; p[`main_record_type${i}`] !== undefined; i++) {
    const r: Row = { RecordType: p[`main_record_type${i}`]!.toUpperCase(), Value: p[`main_record${i}`] ?? "" };
    if (p[`main_recordx${i}`] !== undefined) r.Distance = p[`main_recordx${i}`];
    main.push(r);
  }
  for (let i = 0; p[`subdomain${i}`] !== undefined; i++) {
    const r: Row = { Subhost: p[`subdomain${i}`], RecordType: p[`sub_record_type${i}`]!.toUpperCase(), Value: p[`sub_record${i}`] ?? "" };
    if (p[`sub_recordx${i}`] !== undefined) r.Distance = p[`sub_recordx${i}`];
    sub.push(r);
  }
  return { main, sub };
}

function fake() {
  return installFakeFetch(async ({ url }) => {
    if (url.host !== "api.dynadot.com" || url.pathname !== "/api3.json") throw new Error(`unexpected URL ${url.host}${url.pathname}`);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((r) => setTimeout(r, 5)); // long enough for overlapping calls to show
      const p = Object.fromEntries(url.searchParams);
      commands.push(p.command ?? "");
      if (p.key !== KEY) return json(200, { Response: { ResponseCode: "-1", Error: "invalid key" } });
      if (force429) return new Response("Too Many Requests", { status: 429 });
      if (busyLeft > 0) {
        busyLeft--;
        return json(200, { Response: { ResponseCode: "-1", Error: "system_busy" } });
      }
      const d = doms[p.domain ?? ""];
      switch (p.command) {
        case "account_info":
          return resp("AccountInfoResponse", { AccountInfo: { Username: "acme-user", Contact: { Email: "ops@acme.test" } } });
        case "domain_info": {
          if (!d) return fail("DomainInfoResponse", "could not find domain in your account");
          const settings: Record<string, unknown> = { Type: d.mode };
          if (d.ns) settings.NameServers = d.ns.map((n) => ({ ServerId: "", ServerName: n }));
          return resp("DomainInfoResponse", { DomainInfo: { Name: p.domain, NameServerSettings: settings } });
        }
        case "get_dns": {
          if (!d) return fail("GetDnsResponse", "could not find domain in your account");
          const settings: Record<string, unknown> = { Type: d.mode };
          if (d.mode === "Dynadot DNS") Object.assign(settings, { MainDomains: d.main, SubDomains: d.sub, ...(d.ttl ? { TTL: d.ttl } : {}) });
          return resp("GetDnsResponse", { GetDns: { NameServerSettings: settings } });
        }
        case "set_dns2": {
          if (!d) return fail("SetDnsResponse", "could not find domain in your account");
          setCalls.push(p);
          const rows = parseRows(p);
          if (p.add_dns_to_current_setting === "1" && !ignoreAppend && d.mode === "Dynadot DNS") {
            d.main.push(...rows.main);
            d.sub.push(...rows.sub);
          } else {
            d.main = rows.main;
            d.sub = rows.sub;
          }
          d.mode = "Dynadot DNS";
          if (p.ttl) d.ttl = p.ttl;
          return resp("SetDnsResponse");
        }
      }
      return fail("Response", "unknown command");
    } finally {
      inFlight--;
    }
  });
}

async function main() {
  DynadotProvider.busyRetryMs = 0;
  const restore = fake();
  try {
    const dy = new DynadotProvider({ apiKey: KEY });
    const zoneOf = (name: string): DnsZone => ({ id: name, name, status: "active" });

    section("verify");
    const ok = await dy.verify();
    check("verify ok; identity is the username", ok.ok === true && ok.identity === "acme-user", ok);
    const bad = await new DynadotProvider({ apiKey: "dyKEY_WRONG_zzzz" }).verify();
    check("verify fails with a bad key, with the allow-list hint", bad.ok === false && /invalid key/.test(bad.error ?? "") && /allow list/.test(bad.error ?? ""), bad);
    check("the error does not echo the key", !(bad.error ?? "").includes("dyKEY_WRONG_zzzz"), bad);

    section("one request at a time per key");
    maxInFlight = 0;
    await Promise.all([dy.verify(), dy.findZone("example.com"), dy.listRecords(zoneOf("example.com"))]);
    check("calls on one key never overlap", maxInFlight === 1, maxInFlight);
    busyLeft = 1;
    check("a system_busy answer is retried", (await dy.verify()).ok === true);
    busyLeft = 5;
    const busy = await throwsAsync(() => dy.listRecords(zoneOf("example.com")));
    busyLeft = 0;
    check("still busy after 3 tries -> rate_limited", busy instanceof DnsProviderError && busy.kind === "rate_limited", String(busy));

    section("findZone");
    const z = await dy.findZone("example.com");
    check("apex found, active on Dynadot DNS", z?.id === "example.com" && z.status === "active", z);
    check("sub-domain resolves to the registered domain", (await dy.findZone("a.b.example.com"))?.name === "example.com");
    const ext = await dy.findZone("elsewhere.com");
    check("other nameservers -> external_ns", ext?.status === "external_ns" && ext.nameServers?.[0] === "ns1.cloudflare.com", ext);
    check("parked -> active", (await dy.findZone("parked.com"))?.status === "active");
    check("unknown domain -> null", (await dy.findZone("nothere.com")) === null);

    const zone = z as DnsZone;

    section("listRecords");
    const all = await dy.listRecords(zone);
    check("4 records with full names", all.length === 4 && all.some((r) => r.name === "www.example.com" && r.type === "CNAME"), all);
    const mx = all.find((r) => r.type === "MX");
    check("MX distance read as priority; domain TTL on each", mx?.priority === 1 && mx.ttl === 3600, mx);
    const txt = await dy.listRecords(zone, { type: "TXT", name: "example.com" });
    check("filter by type + name", txt.length === 1 && txt[0]!.content.startsWith("v=spf1"), txt);

    section("createRecord appends and keeps the others");
    commands = [];
    const id = await dy.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123", ttl: 5 });
    const add = setCalls.at(-1)!;
    check("set_dns2 with add_dns_to_current_setting=1", add.add_dns_to_current_setting === "1", add);
    check("only the new record is sent", add.main_record_type0 === "txt" && add.main_record0 === "google-site-verification=abc123" && add.main_record_type1 === undefined && add.subdomain0 === undefined, add);
    check("the domain's own TTL is kept (not the requested 5)", add.ttl === "3600", add.ttl);
    const d = doms["example.com"]!;
    check("A, MX, SPF and www still there", d.main.length === 4 && d.sub.length === 1 && d.main.some((r) => r.Value.startsWith("v=spf1")), d);
    check("read, write, re-read", commands.join(",") === "get_dns,set_dns2,get_dns", commands);
    const n = setCalls.length;
    check("same record again: same id, no write", (await dy.createRecord(zone, { type: "TXT", name: "example.com", content: "google-site-verification=abc123" })) === id && setCalls.length === n);

    section("deleteRecord rewrites the list minus that record");
    await dy.deleteRecord(zone, id);
    const del = setCalls.at(-1)!;
    const rows = parseRows(del);
    check("no add flag: a full list", del.add_dns_to_current_setting === undefined, del);
    check("full list sent: A, MX with distance 1, SPF, www", rows.main.length === 3 && rows.main.some((r) => r.RecordType === "MX" && r.Distance === "1") && rows.sub[0]?.Subhost === "www", rows);
    check("verification TXT gone, SPF kept", !d.main.some((r) => r.Value.includes("google-site-verification")) && d.main.some((r) => r.Value.startsWith("v=spf1")), d.main);
    check("TTL kept on the rewrite", del.ttl === "3600", del.ttl);
    const nf = await throwsAsync(() => dy.deleteRecord(zone, id));
    check("deleting it again -> not_found", nf instanceof DnsProviderError && nf.kind === "not_found", String(nf));

    section("if Dynadot ignores add-to-current, the old list is written back");
    ignoreAppend = true;
    const before = setCalls.length;
    const id2 = await dy.createRecord(zone, { type: "TXT", name: "_x.example.com", content: "token-2" });
    ignoreAppend = false;
    check("two writes: the add, then the full list", setCalls.length === before + 2 && setCalls.at(-1)!.add_dns_to_current_setting === undefined);
    check("everything back plus the new record", d.main.length === 3 && d.sub.length === 2 && d.sub.some((r) => r.Subhost === "_x"), d);
    check("the new record is listed", (await dy.listRecords(zone)).some((r) => r.id === id2));

    section("TXT quoting round trip");
    const qid = await dy.createRecord(zone, { type: "TXT", name: "_q.example.com", content: '"v=DMARC1; p=none"' });
    check("sent unquoted", d.sub.some((r) => r.Subhost === "_q" && r.Value === "v=DMARC1; p=none"));
    d.sub.push({ Subhost: "_q2", RecordType: "TXT", Value: '"quoted in the panel"' });
    const q = await dy.listRecords(zone, { type: "TXT" });
    check("listed unquoted; ids stable", q.some((r) => r.id === qid) && q.some((r) => r.name === "_q2.example.com" && r.content === "quoted in the panel"), q);

    section("TTL clamp and modes");
    const parked = zoneOf("parked.com");
    await dy.createRecord(parked, { type: "TXT", name: "parked.com", content: "google-site-verification=p", ttl: 5 });
    check("a parked domain (no TTL yet) gets the minimum 60", setCalls.at(-1)!.ttl === "60", setCalls.at(-1));
    doms["parked2.com"] = { mode: "Dynadot Parking", main: [], sub: [] };
    await dy.createRecord(zoneOf("parked2.com"), { type: "TXT", name: "parked2.com", content: "x", ttl: 9_999_999 });
    check("and at most 86400", setCalls.at(-1)!.ttl === "86400", setCalls.at(-1)?.ttl);
    doms["nottl.com"] = { mode: "Dynadot DNS", main: [{ RecordType: "A", Value: "5.6.7.8" }], sub: [] };
    await dy.createRecord(zoneOf("nottl.com"), { type: "TXT", name: "nottl.com", content: "y", ttl: 120 });
    check("domain TTL not shown but records exist -> no ttl sent", setCalls.at(-1)!.ttl === undefined && doms["nottl.com"]!.main.length === 2, setCalls.at(-1));
    const writes = setCalls.length;
    const extW = await throwsAsync(() => dy.createRecord(zoneOf("elsewhere.com"), { type: "TXT", name: "elsewhere.com", content: "x" }));
    check("other nameservers -> invalid, nothing written", extW instanceof DnsProviderError && extW.kind === "invalid" && setCalls.length === writes, String(extW));
    const fwdDel = await throwsAsync(async () => {
      const recs = await dy.listRecords(zoneOf("fwd.com"), { type: "TXT" });
      await dy.deleteRecord(zoneOf("fwd.com"), recs[0]!.id);
    });
    check("a list with a forwarding row is not rewritten -> not_supported", fwdDel instanceof DnsProviderError && fwdDel.kind === "not_supported" && setCalls.length === writes, String(fwdDel));

    section("errors");
    force429 = true;
    const rl = await throwsAsync(() => dy.listRecords(zone));
    force429 = false;
    check("HTTP 429 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited" && rl.status === 429, String(rl));
    const auth = await throwsAsync(() => new DynadotProvider({ apiKey: "nope_1234" }).findZone("example.com"));
    check("bad key on a lookup -> auth", auth instanceof DnsProviderError && auth.kind === "auth", String(auth));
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
