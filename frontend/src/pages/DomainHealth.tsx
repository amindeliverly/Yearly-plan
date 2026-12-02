import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { domains } from "../api/endpoints";
import type { DnsCheckResult, DomainHealthRow, DomainKind } from "../api/types";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatCountEnUS } from "../lib/format";

type Filter = "all" | "admin_pool" | "client_order";
type OrderStatusFilter =
  | "active_only"
  | "all"
  | "cancelled_only"
  | "pending"
  | "provisioning"
  | "active"
  | "partially_active"
  | "cancelled"
  | "expired";

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Pool and order-domain statuses share one dot language. */
function statusTone(status: string): DotTone {
  if (status === "active" || status === "verified") return "success";
  if (status === "provisioning" || status === "verifying") return "brand";
  if (status === "suspended" || status === "partially_active" || status === "pending_dns") return "warning";
  if (status === "failed" || status === "expired") return "danger";
  return "neutral";
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function DomainHealth() {
  const [filter, setFilter] = useState<Filter>("all");
  const [orderStatusFilter, setOrderStatusFilter] = useState<OrderStatusFilter>("active_only");
  const [clientFilter, setClientFilter] = useState<string>("");
  const [adminFilter, setAdminFilter] = useState<string>("");
  const [orderFilter, setOrderFilter] = useState<string>("");
  const [healthFilter, setHealthFilter] = useState<"all" | "healthy" | "issues" | "unchecked">("all");
  const [search, setSearch] = useState("");
  const [dnsResults, setDnsResults] = useState<Record<string, DnsCheckResult>>({});

  const list = useQuery({ queryKey: ["domain-health"], queryFn: domains.listAll });

  const checkAll = useMutation({
    mutationFn: (domainList: string[]) => domains.checkDns(domainList),
    onSuccess: (data) => {
      setDnsResults((prev) => {
        const next = { ...prev };
        for (const r of data.results) next[r.domain] = r;
        return next;
      });
    },
  });

  const items = list.data?.items ?? [];

  const uniqueClients = useMemo(() => {
    const m = new Map<string, string>();
    items.forEach((i) => i.client && m.set(i.client.id, i.client.fullName));
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);
  const uniqueAdmins = useMemo(() => {
    const m = new Map<string, string>();
    items.forEach((i) => i.adminPool && m.set(i.adminPool.id, i.adminPool.displayName));
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);
  const uniqueOrders = useMemo(() => {
    const m = new Map<string, string>();
    items.forEach((i) => i.order && m.set(i.order.id, i.order.orderNumber));
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);

  const filtered = useMemo(() => {
    let out = items;
    if (filter !== "all") out = out.filter((i) => i.kind === filter);

    if (orderStatusFilter !== "all") {
      out = out.filter((i) => {
        if (i.kind === "admin_pool") return true;
        const s = i.order?.status ?? "";
        if (orderStatusFilter === "active_only") return s !== "cancelled" && s !== "expired";
        if (orderStatusFilter === "cancelled_only") return s === "cancelled" || s === "expired";
        return s === orderStatusFilter;
      });
    }

    if (clientFilter) out = out.filter((i) => i.client?.id === clientFilter);
    if (adminFilter) out = out.filter((i) => i.adminPool?.id === adminFilter);
    if (orderFilter) out = out.filter((i) => i.order?.id === orderFilter);
    if (search) {
      const s = search.toLowerCase();
      out = out.filter(
        (i) =>
          i.domain.toLowerCase().includes(s) ||
          (i.client?.fullName ?? "").toLowerCase().includes(s) ||
          (i.adminPool?.displayName ?? "").toLowerCase().includes(s) ||
          (i.order?.orderNumber ?? "").toLowerCase().includes(s),
      );
    }
    if (healthFilter !== "all") {
      out = out.filter((i) => {
        const r = dnsResults[i.domain];
        if (!r) return healthFilter === "unchecked";
        const healthy = (r.txt.some((t) => t.isGoogleVerification) || r.hasGoogleMx) && !r.error;
        return healthFilter === "healthy" ? healthy : !healthy;
      });
    }
    return out;
  }, [items, filter, orderStatusFilter, clientFilter, adminFilter, orderFilter, healthFilter, search, dnsResults]);

  const checkVisibleDomains = () => {
    const list = filtered.map((d) => d.domain);
    if (list.length === 0) return;
    checkAll.mutate(list);
  };

  return (
    <div>
      <PageHeader
        title="Domain health"
        subtitle="Admin pool primary domains and client order domains, with live DNS checks"
        actions={
          <button
            className="btn-primary"
            onClick={checkVisibleDomains}
            disabled={checkAll.isPending || filtered.length === 0}
          >
            {checkAll.isPending && (
              <span className="material-symbols-outlined spinner" aria-hidden>
                progress_activity
              </span>
            )}
            {checkAll.isPending ? "Checking…" : "Check DNS"}
            <span className="tabular-nums text-white/70">{formatCountEnUS(filtered.length)}</span>
          </button>
        }
      />

      <div className="flex flex-col gap-6">
        <section className="grid grid-cols-1 gap-4 rounded-xl border border-border-base bg-bg-surface p-5 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className="label" htmlFor="dh-search">Search</label>
            <div className="relative">
              <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
                search
              </span>
              <input
                id="dh-search"
                className="input pl-9"
                placeholder="Domain, client, pool or order"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
          <div>
            <label className="label" htmlFor="dh-type">Type</label>
            <select
              id="dh-type"
              className="input"
              value={filter}
              onChange={(e) => setFilter(e.target.value as Filter)}
            >
              <option value="all">All types ({formatCountEnUS(items.length)})</option>
              <option value="admin_pool">
                Admin pool primary ({formatCountEnUS(items.filter((i) => i.kind === "admin_pool").length)})
              </option>
              <option value="client_order">
                Client order ({formatCountEnUS(items.filter((i) => i.kind === "client_order").length)})
              </option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="dh-health">DNS health</label>
            <select
              id="dh-health"
              className="input"
              value={healthFilter}
              onChange={(e) => setHealthFilter(e.target.value as never)}
            >
              <option value="all">All</option>
              <option value="healthy">Healthy</option>
              <option value="issues">With issues</option>
              <option value="unchecked">Not checked yet</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="dh-order-status">Order status, client domains</label>
            <select
              id="dh-order-status"
              className="input"
              value={orderStatusFilter}
              onChange={(e) => setOrderStatusFilter(e.target.value as OrderStatusFilter)}
            >
              <option value="active_only">Active orders only</option>
              <option value="all">All statuses</option>
              <option value="cancelled_only">Cancelled or expired only</option>
              <option value="pending">Pending</option>
              <option value="provisioning">Provisioning</option>
              <option value="active">Active</option>
              <option value="partially_active">Partially active</option>
              <option value="cancelled">Cancelled</option>
              <option value="expired">Expired</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="dh-client">Client</label>
            <select
              id="dh-client"
              className="input"
              value={clientFilter}
              onChange={(e) => setClientFilter(e.target.value)}
            >
              <option value="">All clients</option>
              {uniqueClients.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="dh-admin">Admin pool</label>
            <select
              id="dh-admin"
              className="input"
              value={adminFilter}
              onChange={(e) => setAdminFilter(e.target.value)}
            >
              <option value="">All pools</option>
              {uniqueAdmins.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="dh-order">Order</label>
            <select
              id="dh-order"
              className="input"
              value={orderFilter}
              onChange={(e) => setOrderFilter(e.target.value)}
            >
              <option value="">All orders</option>
              {uniqueOrders.map(([id, num]) => (
                <option key={id} value={id}>{num}</option>
              ))}
            </select>
          </div>
        </section>

        <section className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
          <div className="overflow-x-auto">
            <table className="dense-table w-full border-collapse text-left">
              <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
                <tr>
                  <th className={TH}>Domain</th>
                  <th className={TH}>Type</th>
                  <th className={TH}>Owner</th>
                  <th className={TH}>Order</th>
                  <th className={TH}>Admin pool</th>
                  <th className={TH}>Status</th>
                  <th className={TH} title="Google verification TXT record found">TXT</th>
                  <th className={TH} title="MX records point to Google">MX</th>
                  <th className={TH} title="SPF record includes Google">SPF</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-base text-[13px] text-text-primary">
                {filtered.map((d) => (
                  <Row key={d.id} d={d} dns={dnsResults[d.domain]} />
                ))}
              </tbody>
            </table>
          </div>
          {list.isLoading && (
            <div className="py-12 text-center text-body text-text-muted">Loading domains…</div>
          )}
          {!list.isLoading && filtered.length === 0 && (
            <div className="py-12 text-center text-body text-text-muted">No domains match these filters</div>
          )}
        </section>
      </div>
    </div>
  );
}

function Row({ d, dns }: { d: DomainHealthRow; dns?: DnsCheckResult }) {
  return (
    <tr className="align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60">
      <td className={`${TD} whitespace-nowrap font-mono font-medium`}>{d.domain}</td>
      <td className={`${TD} whitespace-nowrap text-text-secondary`}>{kindLabel(d.kind)}</td>
      <td className={TD}>
        {d.client ? (
          <Link
            to={`/clients/${d.client.id}`}
            className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
          >
            {d.client.fullName}
          </Link>
        ) : d.adminPool ? (
          <span className="font-mono text-text-secondary">{d.adminPool.primaryEmail}</span>
        ) : (
          <span className="text-text-muted">—</span>
        )}
      </td>
      <td className={`${TD} whitespace-nowrap`}>
        {d.order ? (
          <div>
            <Link
              to={`/orders/${d.order.id}`}
              className="font-mono font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
            >
              {d.order.orderNumber}
            </Link>
            <div className="text-caption text-text-muted">{humanize(d.order.status)}</div>
          </div>
        ) : (
          <span className="text-text-muted">—</span>
        )}
      </td>
      <td className={`${TD} whitespace-nowrap`}>
        {d.adminPool ? (
          <Link
            to={`/admin-pools/${d.adminPool.id}`}
            className="text-text-secondary transition-colors duration-150 ease-out hover:text-brand-primary"
          >
            {d.adminPool.displayName}
          </Link>
        ) : (
          <span className="text-text-muted">—</span>
        )}
      </td>
      <td className={`${TD} whitespace-nowrap`}>
        <StatusDot tone={statusTone(d.status)}>{humanize(d.status)}</StatusDot>
      </td>
      <td className={`${TD} whitespace-nowrap`}>{check(dns?.txt.some((t) => t.isGoogleVerification))}</td>
      <td className={`${TD} whitespace-nowrap`}>{check(dns?.hasGoogleMx)}</td>
      <td className={`${TD} whitespace-nowrap`}>{check(dns?.hasGoogleSpf)}</td>
    </tr>
  );
}

function check(value: boolean | undefined) {
  if (value === undefined) return <span className="text-text-muted">—</span>;
  return value ? (
    <StatusDot tone="success" className="text-text-secondary">Yes</StatusDot>
  ) : (
    <StatusDot tone="danger" className="text-status-failed-text">No</StatusDot>
  );
}

function kindLabel(k: DomainKind) {
  return k === "admin_pool" ? "Pool primary" : "Client order";
}
