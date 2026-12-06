// An in-memory Cloudflare API for the dns-core tests (installed with installFakeFetch:
// nothing reaches the network). Each "login" (an API token or a Global API key) sees its
// own zones; every request is recorded so tests can count and inspect them.
import { json, type FakeHandler } from "../lib/check";

export interface FakeZone {
  id: string;
  name: string;
  status: string;
}

export interface FakeRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  ttl: number;
}

export interface FakeLogin {
  /** "token:<apiToken>" or "key:<email>:<apiKey>" */
  id: string;
  zones: FakeZone[];
  /** answer every request of this login with this status (simulates an outage or a bad key) */
  failWith?: number;
}

export interface SeenRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
  login: string | null;
}

export class FakeCloudflare {
  logins = new Map<string, FakeLogin>();
  records = new Map<string, FakeRecord[]>();
  seen: SeenRequest[] = [];
  /** answer the next create with an "identical record already exists" error */
  duplicateOnNextCreate = false;
  private seq = 0;

  addToken(token: string, zones: FakeZone[]): FakeLogin {
    const l = { id: `token:${token}`, zones };
    this.logins.set(l.id, l);
    return l;
  }

  addGlobalKey(email: string, apiKey: string, zones: FakeZone[]): FakeLogin {
    const l = { id: `key:${email}:${apiKey}`, zones };
    this.logins.set(l.id, l);
    return l;
  }

  zoneRecords(zoneId: string): FakeRecord[] {
    if (!this.records.has(zoneId)) this.records.set(zoneId, []);
    return this.records.get(zoneId)!;
  }

  addRecord(zoneId: string, r: Omit<FakeRecord, "id">): FakeRecord {
    const rec = { ...r, id: `rec-${++this.seq}` };
    this.zoneRecords(zoneId).push(rec);
    return rec;
  }

  count(method: string, pathPart: string): number {
    return this.seen.filter((s) => s.method === method && s.path.includes(pathPart)).length;
  }

  reset(): void {
    this.seen = [];
  }

  handler: FakeHandler = (req) => {
    if (req.url.host !== "api.cloudflare.com") throw new Error(`unexpected host ${req.url.host}`);
    const path = req.url.pathname.replace(/^\/client\/v4/, "");
    const auth = req.headers.get("authorization");
    const xEmail = req.headers.get("x-auth-email");
    const xKey = req.headers.get("x-auth-key");
    const loginId = auth?.startsWith("Bearer ") ? `token:${auth.slice(7)}` : xEmail && xKey ? `key:${xEmail}:${xKey}` : null;
    let body: unknown = undefined;
    try {
      body = req.body ? JSON.parse(req.body) : undefined;
    } catch {
      body = req.body;
    }
    this.seen.push({ method: req.method, path, query: req.url.searchParams, headers: req.headers, body, login: loginId });
    const login = loginId ? this.logins.get(loginId) : undefined;
    if (!login) return json(403, { success: false, errors: [{ code: 9103, message: "Unknown X-Auth-Key or X-Auth-Email" }], result: null });
    if (login.failWith) return json(login.failWith, { success: false, errors: [{ code: 10000, message: `failing with ${login.failWith}` }], result: null });

    if (req.method === "GET" && path === "/user/tokens/verify") {
      return loginId!.startsWith("token:") ? json(200, { success: true, result: { id: "tok", status: "active" } }) : json(400, { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] });
    }
    if (req.method === "GET" && path === "/user") {
      return json(200, { success: true, result: { email: loginId!.split(":")[1] } });
    }
    if (req.method === "GET" && path === "/zones") {
      const name = req.url.searchParams.get("name");
      const zones = login.zones.filter((z) => !name || z.name === name);
      return json(200, { success: true, result: zones.map((z) => ({ ...z, name_servers: ["a.ns.cloudflare.com"] })) });
    }
    const m = path.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/);
    if (m) {
      const zone = login.zones.find((z) => z.id === m[1]);
      if (!zone) return json(404, { success: false, errors: [{ code: 7003, message: "Could not route to zone" }] });
      const recs = this.zoneRecords(zone.id);
      if (req.method === "GET" && !m[2]) {
        const type = req.url.searchParams.get("type");
        const name = req.url.searchParams.get("name");
        const perPage = Number(req.url.searchParams.get("per_page") ?? 100);
        const page = Number(req.url.searchParams.get("page") ?? 1);
        const all = recs.filter((r) => (!type || r.type === type) && (!name || r.name === name));
        const slice = all.slice((page - 1) * perPage, page * perPage);
        // Cloudflare returns TXT content quoted
        const shown = slice.map((r) => ({ ...r, content: r.type === "TXT" ? `"${r.content}"` : r.content }));
        return json(200, {
          success: true,
          result: shown,
          result_info: { page, per_page: perPage, count: shown.length, total_count: all.length, total_pages: Math.max(1, Math.ceil(all.length / perPage)) },
        });
      }
      if (req.method === "POST" && !m[2]) {
        const b = body as { type: string; name: string; content: string; ttl: number };
        if (this.duplicateOnNextCreate || recs.some((r) => r.type === b.type && r.name === b.name && r.content === b.content)) {
          this.duplicateOnNextCreate = false;
          return json(400, { success: false, errors: [{ code: 81058, message: "An identical record already exists." }] });
        }
        const rec = this.addRecord(zone.id, { type: b.type, name: b.name, content: b.content, ttl: b.ttl });
        return json(200, { success: true, result: rec });
      }
      if (req.method === "DELETE" && m[2]) {
        const i = recs.findIndex((r) => r.id === m[2]);
        if (i < 0) return json(404, { success: false, errors: [{ code: 81044, message: "Record does not exist." }] });
        recs.splice(i, 1);
        return json(200, { success: true, result: { id: m[2] } });
      }
    }
    return json(404, { success: false, errors: [{ code: 7000, message: `no route ${req.method} ${path}` }] });
  };
}
