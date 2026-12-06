// lib/dns/records.ts: Google's MX, SPF and DMARC planned and written through any provider
// (an in-memory DnsProvider; Redis db for withDnsLock), and the public DNS checks with an
// injected resolver. Nothing reaches the network.
import { check, section, summary, throwsAsync } from "../lib/check";
import { prisma } from "../../src/lib/database";
import { redis } from "../../src/lib/redis";
import { withDnsLock } from "../../src/lib/dns/util";
import { DnsProviderError } from "../../src/lib/dns/types";
import {
  DEFAULT_SPF,
  describeMx,
  ensureDmarc,
  ensureGoogleMx,
  ensureGoogleSpf,
  isDmarc,
  isGoogleMx,
  mergeSpf,
  publicDmarc,
  publicGoogleMx,
  publicGoogleSpf,
  publicTxtValue,
  recordTtl,
  replaceGoogleMx,
  setPublicDnsForTests,
  spfIncludesGoogle,
  spfLookupCount,
} from "../../src/lib/dns/records";
import { MemProvider, memAccount } from "./fake-provider";

function target(name: string, kind: "godaddy" | "cloudflare" | "namesilo" = "godaddy", status: "active" | "pending" = "active") {
  const p = new MemProvider(kind, { id: name, name, status });
  return { p, t: { account: memAccount(p), zone: p.zone } };
}

async function main() {
  section("what counts as Google's, SPF and DMARC");
  check("Google MX: smtp.google.com and the older set", ["smtp.google.com", "ASPMX.L.GOOGLE.COM.", "alt1.aspmx.l.google.com", "alt4.aspmx.l.google.com", "aspmx2.googlemail.com", "aspmx.googlemail.com"].every(isGoogleMx));
  check("not Google MX: others and look-alikes", !["mx1.zoho.com", "alt5.aspmx.l.google.com", "google.com.evil.net", "smtp.google.com.evil.net", "aspmx.l.google.co"].some(isGoogleMx));
  check("merge puts the include before the final all", mergeSpf("v=spf1 include:zoho.com -all") === "v=spf1 include:zoho.com include:_spf.google.com -all", mergeSpf("v=spf1 include:zoho.com -all"));
  check("merge before a redirect", mergeSpf("v=spf1 a redirect=_spf.example.com") === "v=spf1 a include:_spf.google.com redirect=_spf.example.com");
  check("merge before the first all (terms after it are never read), keeps exp", mergeSpf("v=spf1 mx ?all exp=x.example.com") === "v=spf1 mx include:_spf.google.com ?all exp=x.example.com");
  check("merge with no all: appended", mergeSpf("v=spf1 ip4:1.2.3.4") === "v=spf1 ip4:1.2.3.4 include:_spf.google.com");
  check("includes Google, any case", spfIncludesGoogle("v=spf1 INCLUDE:_spf.google.com ~all") && spfIncludesGoogle("v=spf1 +include:_spf.google.com -all") && !spfIncludesGoogle("v=spf1 include:_spf.google.com.evil ~all"));
  check("SPF lookups counted", spfLookupCount("v=spf1 a mx include:a.com include:b.com exists:x.com ptr ip4:1.1.1.1 redirect=c.com -all") === 7, spfLookupCount("v=spf1 a mx include:a.com include:b.com exists:x.com ptr ip4:1.1.1.1 redirect=c.com -all"));
  check("DMARC recognised", isDmarc("v=DMARC1; p=none") && isDmarc('"v=DMARC1;p=reject"') && !isDmarc("v=spf1 -all") && !isDmarc("v=DMARC10; p=none"));
  check("TTL at least 300 and the provider's minimum", recordTtl({ provider: "cloudflare" }) === 300 && recordTtl({ provider: "godaddy" }) === 600 && recordTtl({ provider: "namesilo" }) === 3600);

  section("MX");
  {
    const { p, t } = target("fresh-mx.test");
    const r = await ensureGoogleMx(t, "fresh-mx.test");
    const mx = p.of("MX", "fresh-mx.test");
    check("none -> added: smtp.google.com, priority 1", r.state === "added" && r.wrote && mx.length === 1 && mx[0]!.content === "smtp.google.com" && mx[0]!.priority === 1 && r.providerRecordId === mx[0]!.id, { r, mx });
    check("TTL is the provider minimum (GoDaddy 600)", p.calls.some((c) => c === "create MX fresh-mx.test smtp.google.com 1 ttl=600"), p.calls);
    check("read back after the write", p.calls.filter((c) => c.startsWith("list MX")).length === 2, p.calls);
    p.calls = [];
    const again = await ensureGoogleMx(t, "fresh-mx.test");
    check("second run: exists, nothing written", again.state === "exists" && p.writes().length === 0, { again, calls: p.calls });
  }
  {
    const { p, t } = target("old-google.test");
    for (const [h, pr] of [["aspmx.l.google.com", 1], ["alt1.aspmx.l.google.com", 5], ["alt2.aspmx.l.google.com", 5], ["aspmx2.googlemail.com", 10]] as const) p.add("MX", "old-google.test", h, pr);
    const r = await ensureGoogleMx(t, "old-google.test");
    check("Google's older set -> exists, nothing written", r.state === "exists" && p.writes().length === 0 && p.of("MX", "old-google.test").length === 4, { r, calls: p.calls });
  }
  {
    const { p, t } = target("foreign.test");
    p.add("MX", "foreign.test", "mx2.zoho.com", 20);
    p.add("MX", "foreign.test", "mx.zoho.com", 10);
    // a record on another name, never touched
    p.add("MX", "sub.foreign.test", "mail.other.net", 10);
    const before = JSON.stringify(p.records);
    const r = await ensureGoogleMx(t, "foreign.test");
    check("foreign MX -> conflict, listing them, untouched", r.state === "conflict" && r.previousValue === "10 mx.zoho.com, 20 mx2.zoho.com" && /10 mx\.zoho\.com, 20 mx2\.zoho\.com/.test(r.note) && /Replace with Google MX/.test(r.note) && p.writes().length === 0 && JSON.stringify(p.records) === before, { r, calls: p.calls });

    // staff confirm, but a third server appeared meanwhile: nothing changes
    const extra = p.add("MX", "foreign.test", "mx3.zoho.com", 30);
    const changed = await replaceGoogleMx(t, "foreign.test", r.previousValue!);
    check("replace when the MX changed since: nothing written, the new list given", changed.changed === true && p.writes().length === 0 && changed.previousValue === "10 mx.zoho.com, 20 mx2.zoho.com, 30 mx3.zoho.com", changed);
    p.records = p.records.filter((x) => x.id !== extra.id);

    p.calls = [];
    const rep = await replaceGoogleMx(t, "foreign.test", r.previousValue!);
    const mx = p.of("MX", "foreign.test");
    check("replace: the listed foreign MX deleted, Google's added, previousValue kept", rep.state === "added" && rep.wrote && mx.length === 1 && mx[0]!.content === "smtp.google.com" && mx[0]!.priority === 1 && rep.previousValue === "10 mx.zoho.com, 20 mx2.zoho.com", { rep, mx });
    check("replace: Google's MX created before anything is deleted", p.calls.findIndex((c) => c.startsWith("create MX")) < p.calls.findIndex((c) => c.startsWith("delete")), p.calls);
    check("replace: the other name's MX untouched", p.of("MX", "sub.foreign.test").length === 1);
  }
  {
    const { p, t } = target("mixed.test");
    p.add("MX", "mixed.test", "aspmx.l.google.com", 1);
    p.add("MX", "mixed.test", "backup.other.net", 50);
    const r = await ensureGoogleMx(t, "mixed.test");
    check("Google's MX plus another -> conflict listing only the other", r.state === "conflict" && r.previousValue === "50 backup.other.net", r);
    const rep = await replaceGoogleMx(t, "mixed.test", r.previousValue!);
    check("replace there: the other deleted, Google's kept, no smtp.google.com added", rep.state === "added" && p.of("MX", "mixed.test").map((x) => x.content).join() === "aspmx.l.google.com" && !p.calls.some((c) => c.startsWith("create")), { rep, calls: p.calls });
  }
  {
    const { p, t } = target("deletefail.test");
    p.add("MX", "deletefail.test", "mx.other.net", 10);
    p.failDelete = () => new DnsProviderError("locked record", "invalid");
    const rep = await replaceGoogleMx(t, "deletefail.test", "10 mx.other.net");
    check("replace with a delete refused: failed, says what is left, Google's MX in place", rep.state === "failed" && /mx\.other\.net/.test(rep.note) && /locked record/.test(rep.note) && p.of("MX", "deletefail.test").some((x) => x.content === "smtp.google.com"), rep);
  }
  {
    const { p, t } = target("lag.test");
    p.hideCreated = true;
    const r = await ensureGoogleMx(t, "lag.test");
    check("created but not listed back: failed (unconfirmed), with its id", r.state === "failed" && r.wrote && !!r.providerRecordId && /does not list it/.test(r.note), r);
    p.calls = [];
    const r2 = await ensureGoogleMx(t, "lag.test", { unconfirmedId: r.providerRecordId });
    check("next pass with the unconfirmed id: not created a second time", r2.state === "failed" && p.writes().length === 0, { r2, calls: p.calls });
  }

  section("SPF");
  {
    const { p, t } = target("spf-none.test");
    p.add("TXT", "spf-none.test", "google-site-verification=abc");
    const r = await ensureGoogleSpf(t, "spf-none.test");
    check("none -> created with the default value", r.state === "added" && r.value === DEFAULT_SPF && p.of("TXT", "spf-none.test").filter((x) => x.content === "v=spf1 include:_spf.google.com ~all").length === 1, { r, txt: p.of("TXT", "spf-none.test") });
    check("the verification TXT untouched", p.of("TXT", "spf-none.test").some((x) => x.content === "google-site-verification=abc"));
  }
  {
    const { p, t } = target("spf-merge.test");
    const old = p.add("TXT", "spf-merge.test", "v=spf1 include:zoho.com -all", undefined, 7200);
    p.add("TXT", "spf-merge.test", "some-other=txt");
    const r = await ensureGoogleSpf(t, "spf-merge.test");
    const spf = p.of("TXT", "spf-merge.test").filter((x) => x.content.startsWith("v=spf1"));
    check(
      "one without Google -> merged: exactly 'v=spf1 include:zoho.com include:_spf.google.com -all', old kept in previousValue",
      r.state === "added" && r.merged === true && r.value === "v=spf1 include:zoho.com include:_spf.google.com -all" && r.previousValue === "v=spf1 include:zoho.com -all" && spf.length === 1 && spf[0]!.content === r.value,
      { r, spf },
    );
    check("merge: the old record deleted first, then the merged one created", p.calls.indexOf(`delete ${old.id}`) >= 0 && p.calls.indexOf(`delete ${old.id}`) < p.calls.findIndex((c) => c.startsWith("create TXT")), p.calls);
    check("merge: other TXT records untouched", p.of("TXT", "spf-merge.test").some((x) => x.content === "some-other=txt"));
  }
  {
    const { p, t } = target("spf-restore.test");
    p.add("TXT", "spf-restore.test", "v=spf1 mx ~all", undefined, 7200);
    p.failCreate = (rec) => (rec.content.includes("_spf.google.com") ? new DnsProviderError("TXT too long", "invalid") : null);
    const r = await ensureGoogleSpf(t, "spf-restore.test");
    const spf = p.of("TXT", "spf-restore.test");
    check("merge whose create fails -> failed, the old SPF restored unchanged (and its TTL)", r.state === "failed" && !r.spfLost && spf.length === 1 && spf[0]!.content === "v=spf1 mx ~all" && spf[0]!.ttl === 7200 && /put back/.test(r.note) && /TXT too long/.test(r.note), { r, spf, calls: p.calls });
  }
  {
    const { p, t } = target("spf-lost.test");
    p.add("TXT", "spf-lost.test", "v=spf1 mx ~all");
    p.failCreate = () => new DnsProviderError("provider down", "unavailable");
    const r = await ensureGoogleSpf(t, "spf-lost.test");
    check("merge and restore both fail -> failed, spfLost, the old value in the note to add by hand", r.state === "failed" && r.spfLost === true && /v=spf1 mx ~all/.test(r.note) && /by hand/.test(r.note) && r.previousValue === "v=spf1 mx ~all", r);
    p.failCreate = null;
    const again = await ensureGoogleSpf(t, "spf-lost.test", { previousSpf: r.previousValue });
    check("the next pass creates the merged value (not the bare default)", again.state === "added" && again.value === "v=spf1 mx include:_spf.google.com ~all" && p.of("TXT", "spf-lost.test").length === 1, again);
  }
  {
    const { p, t } = target("spf-two.test");
    p.add("TXT", "spf-two.test", "v=spf1 include:a.com ~all");
    p.add("TXT", "spf-two.test", "v=spf1 include:b.com -all");
    const r = await ensureGoogleSpf(t, "spf-two.test");
    check("two SPF -> conflict, nothing added", r.state === "conflict" && p.writes().length === 0 && p.of("TXT", "spf-two.test").length === 2 && /2 SPF records/.test(r.note), { r, calls: p.calls });
  }
  {
    const { p, t } = target("spf-ok.test");
    p.add("TXT", "spf-ok.test", "v=spf1 include:_spf.google.com include:sendgrid.net ~all");
    const r = await ensureGoogleSpf(t, "spf-ok.test");
    check("already includes Google -> exists, nothing written", r.state === "exists" && p.writes().length === 0 && r.value === "v=spf1 include:_spf.google.com include:sendgrid.net ~all", r);
  }
  {
    const { p, t } = target("spf-long.test");
    p.add("TXT", "spf-long.test", "v=spf1 include:a.com include:b.com include:c.com include:d.com include:e.com include:f.com include:g.com include:h.com include:i.com include:j.com ~all");
    const r = await ensureGoogleSpf(t, "spf-long.test");
    check("a merge past 10 lookups says so", r.state === "added" && /11 DNS lookups/.test(r.note), r.note);
  }

  section("DMARC");
  {
    const { p, t } = target("dmarc-none.test");
    const value = "v=DMARC1; p=none; rua=mailto:ceo@dmarc-none.test";
    const r = await ensureDmarc(t, "dmarc-none.test", value);
    check("none -> created at _dmarc.<domain>", r.state === "added" && p.of("TXT", "_dmarc.dmarc-none.test").map((x) => x.content).join() === value, { r, recs: p.records });
  }
  {
    const { p, t } = target("dmarc-there.test");
    p.add("TXT", "_dmarc.dmarc-there.test", "v=DMARC1; p=reject; rua=mailto:sec@client.test");
    const r = await ensureDmarc(t, "dmarc-there.test", "v=DMARC1; p=none; rua=mailto:x@y.test");
    check("existing DMARC -> exists, untouched", r.state === "exists" && p.writes().length === 0 && r.value === "v=DMARC1; p=reject; rua=mailto:sec@client.test", r);
  }

  section("every write holds the account's zone lock");
  {
    const { p, t } = target("locked.test");
    let ran = false;
    const busy = withDnsLock(`${t.account.id}:locked.test`, async () => {
      await new Promise((r) => setTimeout(r, 700));
      ran = p.writes().length === 0;
    });
    await new Promise((r) => setTimeout(r, 100));
    const r = await ensureGoogleMx(t, "locked.test");
    await busy;
    check("the MX write waited for the lock's holder", ran && r.state === "added", { ran, r });
    const short = withDnsLock(`${t.account.id}:locked.test`, () => new Promise((r) => setTimeout(r, 2500)));
    await new Promise((r) => setTimeout(r, 100));
    const e = await throwsAsync(() => withDnsLock(`${t.account.id}:locked.test`, async () => 1, 300));
    await short;
    check("a lock kept busy: rate_limited (the pass marks the record failed, tried again later)", e instanceof DnsProviderError && e.kind === "rate_limited", String(e));
  }

  section("public DNS (records added by hand), injected resolver");
  const mx = new Map<string, Array<{ exchange: string; priority: number }>>();
  const txt = new Map<string, string[][]>();
  let asked: string[] = [];
  setPublicDnsForTests({
    resolveMx: async (n) => {
      asked.push(`MX ${n}`);
      const v = mx.get(n);
      if (!v) throw Object.assign(new Error("queryMx ENODATA"), { code: "ENODATA" });
      return v;
    },
    resolveTxt: async (n) => {
      asked.push(`TXT ${n}`);
      if (n === "down.test") throw Object.assign(new Error("queryTxt ETIMEOUT"), { code: "ETIMEOUT" });
      const v = txt.get(n);
      if (!v) throw Object.assign(new Error("queryTxt ENOTFOUND"), { code: "ENOTFOUND" });
      return v;
    },
  });
  check("nothing there: not found (ENODATA / ENOTFOUND are 'nothing')", !(await publicGoogleMx("byhand.test")).found && !(await publicGoogleSpf("byhand.test")).found && !(await publicDmarc("byhand.test")).found);
  mx.set("byhand.test", [{ exchange: "mx.zoho.com", priority: 10 }]);
  const pm = await publicGoogleMx("byhand.test");
  check("public MX of another server: not found, the note names it", !pm.found && /mx\.zoho\.com/.test(pm.note ?? ""), pm);
  mx.set("byhand.test", [{ exchange: "aspmx.l.google.com", priority: 1 }]);
  check("public MX of Google's older set: found", (await publicGoogleMx("byhand.test")).found);
  txt.set("byhand.test", [["v=spf1 include:zoho.com -all"]]);
  const ps = await publicGoogleSpf("byhand.test");
  check("public SPF without Google: not found, the merged value to set", !ps.found && ps.value === "v=spf1 include:zoho.com include:_spf.google.com -all", ps);
  txt.set("byhand.test", [["v=spf1 include:_spf.goo", "gle.com ~all"], ["google-site-verification=TOK"]]);
  check("public SPF split in chunks that includes Google: found", (await publicGoogleSpf("byhand.test")).found);
  check("public verification TXT: found by value", (await publicTxtValue("byhand.test", "google-site-verification=TOK")).found && !(await publicTxtValue("byhand.test", "google-site-verification=OTHER")).found);
  txt.set("_dmarc.byhand.test", [["v=DMARC1; p=quarantine"]]);
  check("public DMARC: found", (await publicDmarc("byhand.test")).found);
  check("a resolver timeout is an error, not 'nothing there'", (await throwsAsync(() => publicGoogleSpf("down.test"))) !== null);
  setPublicDnsForTests(null);
  asked = [];
  const special = await publicGoogleMx("never-asked.test");
  check("the real resolver is never asked for a special-use name (.test)", !special.found && asked.length === 0, special);

  check("describeMx is stable", describeMx([{ content: "b.x", priority: 5 }, { content: "A.x.", priority: 5 }, { content: "c.x", priority: 1 }]) === "1 c.x, 5 a.x, 5 b.x");
}

main()
  .catch((e) => check("no crash", false, String(e?.stack ?? e)))
  .finally(async () => {
    await prisma.$disconnect();
    await redis.quit().catch(() => {});
    summary();
    process.exit(process.exitCode ?? 0);
  });
