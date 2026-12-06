// Namecheap adapter against an in-memory fake of its XML API (no network).
import { check, section, summary, throwsAsync, installFakeFetch } from "../lib/check";
import { NamecheapProvider } from "../../src/lib/dns/providers/namecheap";
import { DnsProviderError, type DnsZone } from "../../src/lib/dns/types";
import { redis } from "../../src/lib/redis";

const USER = "acme";
const KEY = "ncKEY_1234567890abcdef";
const IP = "203.0.113.10";

type Host = { Name: string; Type: string; Address: string; MXPref: string; TTL: string };

const domains: Record<string, { usingOurDns: boolean; ns: string[] }> = {
  "example.co.uk": { usingOurDns: true, ns: ["dns1.registrar-servers.com", "dns2.registrar-servers.com"] },
  "elsewhere.com": { usingOurDns: false, ns: ["ns1.cloudflare.com", "ns2.cloudflare.com"] },
};
const store: Record<string, { emailType: string; hosts: Host[] }> = {
  "example.co.uk": {
    emailType: "MX",
    hosts: [
      { Name: "@", Type: "A", Address: "1.2.3.4", MXPref: "10", TTL: "1800" },
      { Name: "@", Type: "TXT", Address: "v=spf1 include:_spf.google.com ~all", MXPref: "10", TTL: "1800" },
      { Name: "@", Type: "MX", Address: "aspmx.l.google.com.", MXPref: "1", TTL: "1800" },
      { Name: "www", Type: "CNAME", Address: "parkingpage.namecheap.com.", MXPref: "10", TTL: "1800" },
      { Name: "go", Type: "URL301", Address: "https://example.org/?a=1&b=2", MXPref: "10", TTL: "1800" },
    ],
  },
};

const setHostsCalls: Array<Record<string, string>> = [];
let calls: string[] = [];
let forceTooMany = false;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function answer(command: string, inner: string): Response {
  const xml =
    `<?xml version="1.0" encoding="utf-8"?>\r\n<ApiResponse Status="OK" xmlns="http://api.namecheap.com/xml.response">` +
    `<Errors /><Warnings /><RequestedCommand>${command}</RequestedCommand>` +
    `<CommandResponse Type="${command}">${inner}</CommandResponse><Server>PHX01</Server><ExecutionTime>0.05</ExecutionTime></ApiResponse>`;
  return new Response(xml, { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
}

function failure(num: string, text: string): Response {
  const xml =
    `<?xml version="1.0" encoding="utf-8"?><ApiResponse Status="ERROR" xmlns="http://api.namecheap.com/xml.response">` +
    `<Errors><Error Number="${num}">${esc(text)}</Error></Errors><Warnings /><RequestedCommand /></ApiResponse>`;
  return new Response(xml, { status: 200, headers: { "content-type": "text/xml" } });
}

function fake() {
  return installFakeFetch(({ method, url, body }) => {
    if (url.host !== "api.namecheap.com") throw new Error(`unexpected host ${url.host}`);
    const p = method === "POST" ? Object.fromEntries(new URLSearchParams(body)) : Object.fromEntries(url.searchParams);
    calls.push(`${method} ${p.Command}`);
    if (p.ApiUser !== USER || p.UserName !== USER) return failure("1011101", "Parameter APIUser is invalid");
    if (p.ApiKey !== KEY) return failure("1011102", "API Key is invalid or API access has not been enabled");
    if (p.ClientIp !== IP) return failure("1011150", "Invalid request IP: 198.51.100.7");
    if (forceTooMany) return failure("500000", "Too many requests");
    const domain = p.SLD ? `${p.SLD}.${p.TLD}` : (p.DomainName ?? "");
    switch (p.Command) {
      case "namecheap.domains.getList":
        return answer(p.Command, `<DomainGetListResult>${Object.keys(domains).map((d) => `<Domain Name="${d}" />`).join("")}</DomainGetListResult>`);
      case "namecheap.domains.getInfo": {
        const d = domains[domain];
        if (!d) return failure("2019166", "Domain not found");
        return answer(
          p.Command,
          `<DomainGetInfoResult Status="Ok" DomainName="${domain}" IsOwner="true"><DnsDetails ProviderType="${d.usingOurDns ? "FREE" : "CUSTOM"}" IsUsingOurDNS="${d.usingOurDns}" HostCount="5" EmailType="MX">` +
            d.ns.map((n) => `<Nameserver>${n}</Nameserver>`).join("") +
            `</DnsDetails></DomainGetInfoResult>`,
        );
      }
      case "namecheap.domains.dns.getHosts": {
        const d = domains[domain];
        if (!d) return failure("2019166", "Domain not found");
        if (!d.usingOurDns) return failure("2030288", "Cannot complete this command as this domain is not using proper DNS servers");
        const z = store[domain]!;
        const hosts = z.hosts
          .map((h, i) => `<host HostId="${100 + i}" Name="${esc(h.Name)}" Type="${h.Type}" Address="${esc(h.Address)}" MXPref="${h.MXPref}" TTL="${h.TTL}" IsActive="true" />`)
          .join("");
        return answer(p.Command, `<DomainDNSGetHostsResult Domain="${domain}" EmailType="${z.emailType}" IsUsingOurDNS="true">${hosts}</DomainDNSGetHostsResult>`);
      }
      case "namecheap.domains.dns.setHosts": {
        if (method !== "POST") return failure("2011999", "use POST");
        setHostsCalls.push(p);
        const hosts: Host[] = [];
        for (let i = 1; p[`HostName${i}`] !== undefined; i++) {
          const ttl = Number(p[`TTL${i}`] ?? "1800");
          if (ttl < 60 || ttl > 60000) return failure("2011331", "TTL out of range");
          hosts.push({ Name: p[`HostName${i}`]!, Type: p[`RecordType${i}`]!, Address: p[`Address${i}`]!, MXPref: p[`MXPref${i}`] ?? "10", TTL: String(ttl) });
        }
        store[domain] = { emailType: p.EmailType ?? "NONE", hosts };
        return answer(p.Command, `<DomainDNSSetHostsResult Domain="${domain}" IsSuccess="true" />`);
      }
    }
    return failure("1010104", "Parameter Command is missing");
  });
}

async function main() {
  const restore = fake();
  try {
    const nc = new NamecheapProvider({ username: USER, apiKey: KEY, clientIp: IP });

    section("verify");
    const ok = await nc.verify();
    check("verify ok; identity is the username", ok.ok === true && ok.identity === USER, ok);
    const bad = await new NamecheapProvider({ username: USER, apiKey: "WRONGKEY_zzzz9999", clientIp: IP }).verify();
    check("verify fails with a bad key", bad.ok === false && /1011102/.test(bad.error ?? ""), bad);
    check("the error does not echo the key", !(bad.error ?? "").includes("WRONGKEY_zzzz9999"), bad);
    const ipBad = await new NamecheapProvider({ username: USER, apiKey: KEY, clientIp: "198.51.100.7" }).verify();
    check("wrong IP -> whitelist hint", ipBad.ok === false && /Whitelist 198\.51\.100\.7/.test(ipBad.error ?? ""), ipBad);
    const noIp = await new NamecheapProvider({ username: USER, apiKey: KEY }).verify();
    check("no server IP -> clear error, no call", noIp.ok === false && /Whitelisted server IP/.test(noIp.error ?? ""), noIp);

    section("findZone");
    const z = await nc.findZone("example.co.uk");
    check("apex (two-label TLD) found, active", z?.id === "example.co.uk" && z.status === "active" && z.nameServers?.length === 2, z);
    const sub = await nc.findZone("x.y.example.co.uk");
    check("sub-domain resolves to the registered domain", sub?.name === "example.co.uk", sub);
    const ext = await nc.findZone("elsewhere.com");
    check("not on Namecheap DNS -> external_ns", ext?.status === "external_ns", ext);
    check("unknown domain -> null", (await nc.findZone("nothere.com")) === null);

    const zone = z as DnsZone;

    section("listRecords");
    const all = await nc.listRecords(zone);
    check("URL301 not listed, the 4 DNS records are", all.length === 4, all);
    const mx = all.find((r) => r.type === "MX");
    check("MX target without trailing dot, priority read", mx?.content === "aspmx.l.google.com" && mx.priority === 1 && mx.name === "example.co.uk", mx);
    const txt = await nc.listRecords(zone, { type: "TXT", name: "example.co.uk" });
    check("filter by type + name", txt.length === 1 && txt[0]!.content.startsWith("v=spf1"), txt);

    section("createRecord rewrites the whole list without losing a host");
    calls = [];
    const id = await nc.createRecord(zone, { type: "TXT", name: "example.co.uk", content: "google-site-verification=abc123", ttl: 5 });
    const sent = setHostsCalls.at(-1)!;
    const sentHosts: string[] = [];
    for (let i = 1; sent[`HostName${i}`] !== undefined; i++) sentHosts.push(`${sent[`RecordType${i}`]}|${sent[`HostName${i}`]}|${sent[`Address${i}`]}`);
    check("setHosts sent all 5 old hosts + the new one", sentHosts.length === 6, sentHosts);
    check("the SPF TXT is in the set sent", sentHosts.includes("TXT|@|v=spf1 include:_spf.google.com ~all"), sentHosts);
    check("the URL301 redirect is in the set sent, unchanged", sentHosts.includes("URL301|go|https://example.org/?a=1&b=2"), sentHosts);
    check("MX sent as read (trailing dot, MXPref 1)", sentHosts.includes("MX|@|aspmx.l.google.com.") && Object.entries(sent).some(([k, v]) => k.startsWith("MXPref") && v === "1"), sent);
    check("EmailType echoed (MX)", sent.EmailType === "MX", sent.EmailType);
    check("TTL clamped up to 60", sent.TTL6 === "60", sent.TTL6);
    check("written under a lock, then re-read", calls.join(",") === "GET namecheap.domains.dns.getHosts,POST namecheap.domains.dns.setHosts,GET namecheap.domains.dns.getHosts", calls);
    check("returned id is listed", (await nc.listRecords(zone)).some((r) => r.id === id), id);
    const before = setHostsCalls.length;
    const again = await nc.createRecord(zone, { type: "TXT", name: "example.co.uk", content: "google-site-verification=abc123" });
    check("same record again: same id, no write", again === id && setHostsCalls.length === before);

    section("deleteRecord removes only that record");
    await nc.deleteRecord(zone, id);
    const del = setHostsCalls.at(-1)!;
    const delHosts: string[] = [];
    for (let i = 1; del[`HostName${i}`] !== undefined; i++) delHosts.push(`${del[`RecordType${i}`]}|${del[`HostName${i}`]}`);
    check("setHosts sent the 5 others", delHosts.length === 5 && !Object.values(del).includes("google-site-verification=abc123"), del);
    const left = store["example.co.uk"]!.hosts;
    check("SPF TXT and the redirect stay", left.some((h) => h.Address.startsWith("v=spf1")) && left.some((h) => h.Type === "URL301"), left);
    const nf = await throwsAsync(() => nc.deleteRecord(zone, id));
    check("deleting it again -> not_found", nf instanceof DnsProviderError && nf.kind === "not_found", String(nf));

    section("TXT quoting and XML escaping round trip");
    const value = 'k=v&x<y> "inner"';
    const qid = await nc.createRecord(zone, { type: "TXT", name: "_q.example.co.uk", content: value });
    const stored = store["example.co.uk"]!.hosts.find((h) => h.Name === "_q");
    check("bare value with XML specials sent as is", stored?.Address === value, stored);
    const listed = await nc.listRecords(zone, { type: "TXT", name: "_q.example.co.uk" });
    check("listed back identical with the same id", listed[0]?.content === value && listed[0]?.id === qid, listed);
    await nc.createRecord(zone, { type: "TXT", name: "_q2.example.co.uk", content: '"hello \\"world\\""' });
    const q2 = store["example.co.uk"]!.hosts.find((h) => h.Name === "_q2");
    check("a quoted input is sent unquoted", q2?.Address === 'hello "world"', q2);
    store["example.co.uk"]!.hosts.push({ Name: "_q3", Type: "TXT", Address: '"set quoted in the panel"', MXPref: "10", TTL: "1800" });
    const q3 = await nc.listRecords(zone, { type: "TXT", name: "_q3.example.co.uk" });
    check("a TXT stored with quotes lists unquoted", q3[0]?.content === "set quoted in the panel", q3);

    section("TTL upper bound");
    await nc.createRecord(zone, { type: "TXT", name: "_t.example.co.uk", content: "t", ttl: 999_999 });
    check("TTL clamped down to 60000", store["example.co.uk"]!.hosts.find((h) => h.Name === "_t")?.TTL === "60000");

    section("errors");
    forceTooMany = true;
    const rl = await throwsAsync(() => nc.listRecords(zone));
    forceTooMany = false;
    check("error 500000 -> rate_limited", rl instanceof DnsProviderError && rl.kind === "rate_limited", String(rl));
    const extZone = await throwsAsync(() => nc.createRecord({ id: "elsewhere.com", name: "elsewhere.com", status: "external_ns" }, { type: "TXT", name: "elsewhere.com", content: "x" }));
    check("writing to a domain off Namecheap DNS -> invalid", extZone instanceof DnsProviderError && extZone.kind === "invalid", String(extZone));
    const caa = await throwsAsync(() => nc.createRecord(zone, { type: "CAA", name: "example.co.uk", content: '0 issue "x"' }));
    check("unsupported type -> not_supported", caa instanceof DnsProviderError && caa.kind === "not_supported", String(caa));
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
