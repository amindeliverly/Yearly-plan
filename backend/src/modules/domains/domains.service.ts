import { prisma } from "../../lib/database.js";
import { logger } from "../../lib/logger.js";

export type DomainKind = "admin_pool" | "client_order";

export interface DomainHealthRow {
  id: string;
  kind: DomainKind;
  domain: string;

  // Admin pool fields
  adminPool: {
    id: string;
    displayName: string;
    primaryEmail: string;
    status: string;
    totalLicenses?: number;
  } | null;

  // Client order fields
  client?: { id: string; fullName: string; email: string; companyName: string | null } | null;
  order?: { id: string; orderNumber: string; status: string } | null;

  // Status
  status: string;
  verificationStatus?: string;
  addedAt?: Date | null;
  removedAt?: Date | null;
  userCount?: number;
  activeUserCount?: number;
}

/**
 * Returns every domain in the system — both admin pool primary domains and
 * client order domains — with their associated client/order/admin info.
 */
export async function listAllDomains(): Promise<DomainHealthRow[]> {
  const [adminPools, orderDomains] = await Promise.all([
    prisma.adminAccount.findMany({
      select: {
        id: true,
        displayName: true,
        primaryEmail: true,
        domain: true,
        status: true,
        totalLicenses: true,
      },
    }),
    prisma.orderDomain.findMany({
      include: {
        adminAccount: {
          select: { id: true, displayName: true, primaryEmail: true, status: true },
        },
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            client: {
              select: { id: true, fullName: true, email: true, companyName: true },
            },
          },
        },
        users: { select: { id: true, status: true } },
      },
      orderBy: [{ createdAt: "desc" }],
    }),
  ]);

  const rows: DomainHealthRow[] = [];

  for (const a of adminPools) {
    rows.push({
      id: `admin:${a.id}`,
      kind: "admin_pool",
      domain: a.domain,
      adminPool: {
        id: a.id,
        displayName: a.displayName,
        primaryEmail: a.primaryEmail,
        status: a.status,
        totalLicenses: a.totalLicenses,
      },
      status: a.status,
    });
  }

  for (const od of orderDomains) {
    rows.push({
      id: `order:${od.id}`,
      kind: "client_order",
      domain: od.domain,
      adminPool: od.adminAccount
        ? {
            id: od.adminAccount.id,
            displayName: od.adminAccount.displayName,
            primaryEmail: od.adminAccount.primaryEmail,
            status: od.adminAccount.status,
          }
        : null,
      client: od.order.client,
      order: { id: od.order.id, orderNumber: od.order.orderNumber, status: od.order.status },
      status: od.status,
      verificationStatus: od.verificationStatus,
      addedAt: od.addedAt,
      removedAt: od.removedAt,
      userCount: od.users.length,
      activeUserCount: od.users.filter((u) => u.status !== "deleted").length,
    });
  }

  return rows;
}

export interface DnsCheckResult {
  domain: string;
  txt: { value: string; isGoogleVerification: boolean }[];
  mx: { exchange: string; preference: number }[];
  hasGoogleMx: boolean;
  spf: string | null;
  hasGoogleSpf: boolean;
  error?: string;
  checkedAt: string;
}

/**
 * Run a live DNS check on the given domains via Google Public DNS-over-HTTPS.
 * Returns TXT verification record presence, MX (Google?), SPF.
 */
export async function checkDomainsDns(domains: string[]): Promise<DnsCheckResult[]> {
  const concurrency = 8;
  const results: DnsCheckResult[] = [];

  let cursor = 0;
  async function worker() {
    while (cursor < domains.length) {
      const i = cursor++;
      const domain = domains[i]!;
      try {
        const [txtRes, mxRes] = await Promise.all([
          fetch(`https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=TXT`).then((r) => r.json()),
          fetch(`https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=MX`).then((r) => r.json()),
        ]);
        const txtAnswers: Array<{ data: string }> = (txtRes as { Answer?: Array<{ data: string }> }).Answer ?? [];
        const mxAnswers: Array<{ data: string }> = (mxRes as { Answer?: Array<{ data: string }> }).Answer ?? [];

        const txt = txtAnswers.map((a) => {
          const value = (a.data ?? "").replace(/^"|"$/g, "");
          return {
            value,
            isGoogleVerification: value.toLowerCase().startsWith("google-site-verification="),
          };
        });

        const mx = mxAnswers
          .map((a) => {
            const parts = (a.data ?? "").split(" ");
            return {
              preference: Number(parts[0] ?? 0),
              exchange: (parts[1] ?? "").replace(/\.$/, ""),
            };
          })
          .sort((a, b) => a.preference - b.preference);

        const hasGoogleMx = mx.some((r) =>
          /(\.|^)(google\.com|googlemail\.com|aspmx.*google.*|smtp\.google\.com)$/i.test(r.exchange),
        );

        const spfEntry = txt.find((t) => /^v=spf1/i.test(t.value));
        const spf = spfEntry?.value ?? null;
        const hasGoogleSpf = !!spf && /_spf\.google\.com/i.test(spf);

        results.push({
          domain,
          txt,
          mx,
          hasGoogleMx,
          spf,
          hasGoogleSpf,
          checkedAt: new Date().toISOString(),
        });
      } catch (err) {
        const e = err as { message?: string };
        logger.warn({ err, domain }, "DNS check failed");
        results.push({
          domain,
          txt: [],
          mx: [],
          hasGoogleMx: false,
          spf: null,
          hasGoogleSpf: false,
          error: e.message ?? "DNS query failed",
          checkedAt: new Date().toISOString(),
        });
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, domains.length) }, () => worker()),
  );

  return results;
}
