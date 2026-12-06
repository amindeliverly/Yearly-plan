// An in-memory Cloudflare API for the records service tests (installed with
// installFakeFetch: nothing reaches the network). One API token sees the zones given;
// records keep their MX priority; switches make creates fail or created records go
// missing from listings. Every request is recorded.
import { json, type FakeHandler } from "../lib/check";

export interface CfRec {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
  priority?: number;
}

export interface Seen {
  method: string;
  path: string;
  zone: string | null;
  query: URLSearchParams;
  body: Record<string, unknown> | undefined;
}

export class FakeCf {
  /** zone name -> its Cloudflare status ("active", "pending", "moved", …) */
  zones = new Map<string, string>();
  records = new Map<string, CfRec[]>();
  seen: Seen[] = [];
  /** answer a create with this Cloudflare error (null: create it) */
  failCreate: ((zone: string, b: CfRec) => { status: number; code: number; message: string } | null) | null = null;
  /** zones whose created records are left out of listings */
  hideCreated = new Set<string>();
  private hidden = new Set<string>();
  private seq = 0;

  constructor(readonly token: string) {}

  zone(name: string, status = "active"): void {
    this.zones.set(name, status);
  }

  recs(zone: string): CfRec[] {
    if (!this.records.has(zone)) this.records.set(zone, []);
    return this.records.get(zone)!;
  }

  add(zone: string, type: string, name: string, content: string, priority?: number, ttl = 3600): CfRec {
    const r: CfRec = { id: `cf-${++this.seq}`, type, name, content, ttl, ...(priority !== undefined ? { priority } : {}) };
    this.recs(zone).push(r);
    return r;
  }

  of(zone: string, type: string, name: string): CfRec[] {
    return this.recs(zone).filter((r) => r.type === type && r.name === name);
  }

  /** list the hidden records again (the provider caught up) */
  reveal(): void {
    this.hidden.clear();
  }

  /** requests about one zone (or none) */
  about(zone: string, method?: string): Seen[] {
    return this.seen.filter((s) => s.zone === zone && (!method || s.method === method));
  }

  handler: FakeHandler = (req) => {
    if (req.url.host !== "api.cloudflare.com") throw new Error(`unexpected host ${req.url.host}`);
    const path = req.url.pathname.replace(/^\/client\/v4/, "");
    let body: Record<string, unknown> | undefined;
    try {
      body = req.body ? JSON.parse(req.body) : undefined;
    } catch {
      body = undefined;
    }
    const zoneId = path.match(/^\/zones\/([^/]+)/)?.[1] ?? null;
    const zoneName = zoneId ? decodeURIComponent(zoneId).replace(/^z-/, "") : null;
    this.seen.push({ method: req.method, path, zone: zoneName, query: req.url.searchParams, body });
    if (req.headers.get("authorization") !== `Bearer ${this.token}`) {
      return json(403, { success: false, errors: [{ code: 9109, message: "Invalid access token" }] });
    }
    if (req.method === "GET" && path === "/zones") {
      const name = req.url.searchParams.get("name") ?? "";
      const status = this.zones.get(name);
      return json(200, { success: true, result: status ? [{ id: `z-${name}`, name, status, name_servers: status === "moved" ? ["ns1.other-host.net"] : ["a.ns.cloudflare.com"] }] : [] });
    }
    const m = path.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/);
    if (m && zoneName && this.zones.has(zoneName)) {
      const recs = this.recs(zoneName);
      if (req.method === "GET" && !m[2]) {
        const type = req.url.searchParams.get("type");
        const name = req.url.searchParams.get("name");
        const all = recs.filter((r) => !this.hidden.has(r.id) && (!type || r.type === type) && (!name || r.name === name));
        // Cloudflare returns TXT content quoted
        const shown = all.map((r) => ({ ...r, content: r.type === "TXT" ? `"${r.content}"` : r.content }));
        return json(200, { success: true, result: shown, result_info: { page: 1, per_page: 100, count: shown.length, total_pages: 1 } });
      }
      if (req.method === "POST" && !m[2]) {
        const b = body as unknown as CfRec;
        const fail = this.failCreate?.(zoneName, b);
        if (fail) return json(fail.status, { success: false, errors: [{ code: fail.code, message: fail.message }] });
        if (recs.some((r) => r.type === b.type && r.name === b.name && r.content === b.content)) {
          return json(400, { success: false, errors: [{ code: 81058, message: "An identical record already exists." }] });
        }
        const r = this.add(zoneName, b.type, b.name, b.content, b.priority, b.ttl);
        if (this.hideCreated.has(zoneName)) this.hidden.add(r.id);
        return json(200, { success: true, result: r });
      }
      if (req.method === "DELETE" && m[2]) {
        const i = recs.findIndex((r) => r.id === m[2]);
        if (i < 0) return json(404, { success: false, errors: [{ code: 81044, message: "Record does not exist." }] });
        recs.splice(i, 1);
        return json(200, { success: true, result: { id: m[2] } });
      }
    }
    return json(404, { success: false, errors: [{ code: 7003, message: `no route ${req.method} ${path}` }] });
  };
}
