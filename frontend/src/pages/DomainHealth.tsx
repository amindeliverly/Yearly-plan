import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { domains } from "../api/endpoints";
import type { DnsCheckResult, DomainHealthRow, DomainKind } from "../api/types";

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
    <div className="flex flex-col gap-lg max-w-7xl">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">
            Domain Health
          </h1>
          <p className="text-body text-text-secondary mt-1">
            All admin pool primary domains & client order domains in one place — with live DNS checks.
          </p>
        </div>
        <button
          className="btn-primary"
          onClick={checkVisibleDomains}
          disabled={checkAll.isPending || filtered.length === 0}
        >
          <span className={`material-symbols-outlined text-[18px] ${checkAll.isPending ? "spinner" : ""}`}>
            monitor_heart
          </span>
          {checkAll.isPending ? "Checking..." : `Check DNS (${filtered.length})`}
        </button>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-md">
          <div>
            <label className="text-caption text-text-muted uppercase tracking-wider">Search</label>
            <input
              className="input mt-1"
              placeholder="Domain, client, admin, order..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div>
            <label className="text-caption text-text-muted uppercase tracking-wider">Type</label>
            <select
              className="input mt-1"
              value={filter}
              onChange={(e) => setFilter(e.target.value as Filter)}
            >
              <option value="all">All ({items.length})</option>
              <option value="admin_pool">
                Admin pool primary ({items.filter((i) => i.kind === "admin_pool").length})
              </option>
              <option value="client_order">
                Client order ({items.filter((i) => i.kind === "client_order").length})
              </option>
            </select>
          </div>
          <div>
            <label className="text-caption text-text-muted uppercase tracking-wider">Client</label>
            <select
              className="input mt-1"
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
            <label className="text-caption text-text-muted uppercase tracking-wider">Admin pool</label>
            <select
              className="input mt-1"
              value={adminFilter}
              onChange={(e) => setAdminFilter(e.target.value)}
            >
              <option value="">All admins</option>
              {uniqueAdmins.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-caption text-text-muted uppercase tracking-wider">Order</label>
            <select
              className="input mt-1"
              value={orderFilter}
              onChange={(e) => setOrderFilter(e.target.value)}
            >
              <option value="">All orders</option>
              {uniqueOrders.map(([id, num]) => (
                <option key={id} value={id}>{num}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-caption text-text-muted uppercase tracking-wider">DNS Health</label>
            <select
              className="input mt-1"
              value={healthFilter}
              onChange={(e) => setHealthFilter(e.target.value as never)}
            >
              <option value="all">All</option>
              <option value="healthy">Healthy</option>
              <option value="issues">With issues</option>
              <option value="unchecked">Not yet checked</option>
            </select>
          </div>
          <div className="md:col-span-3">
            <label className="text-caption text-text-muted uppercase tracking-wider">
              Order status (client domains only)
            </label>
            <select
              className="input mt-1"
              value={orderStatusFilter}
              onChange={(e) => setOrderStatusFilter(e.target.value as OrderStatusFilter)}
            >
              <option value="active_only">Active orders only (default — hide cancelled)</option>
              <option value="all">All statuses</option>
              <option value="cancelled_only">Cancelled / expired only</option>
              <option value="pending">Pending</option>
              <option value="provisioning">Provisioning</option>
              <option value="active">Active</option>
              <option value="partially_active">Partially active</option>
              <option value="cancelled">Cancelled</option>
              <option value="expired">Expired</option>
            </select>
          </div>
        </div>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium">Type</th>
                <th className="px-md py-sm font-medium">Owner</th>
                <th className="px-md py-sm font-medium">Order</th>
                <th className="px-md py-sm font-medium">Admin Pool</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">TXT verify</th>
                <th className="px-md py-sm font-medium">MX → Google</th>
                <th className="px-md py-sm font-medium">SPF</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {filtered.map((d) => (
                <Row key={d.id} d={d} dns={dnsResults[d.domain]} />
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && filtered.length === 0 && (
          <div className="py-xl text-center text-text-muted">No domains match the filters.</div>
        )}
      </div>
    </div>
  );
}

function Row({ d, dns }: { d: DomainHealthRow; dns?: DnsCheckResult }) {
  return (
    <tr className="hover:bg-bg-app transition-colors align-top">
      <td className="px-md py-sm font-mono text-caption">{d.domain}</td>
      <td className="px-md py-sm">
        <span
          className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
            d.kind === "admin_pool"
              ? "bg-info-bg text-status-pending-text border-info/20"
              : "bg-success-bg text-status-active-text border-success/20"
          }`}
        >
          {kindLabel(d.kind)}
        </span>
      </td>
      <td className="px-md py-sm text-caption">
        {d.client ? (
          <Link
            to={`/clients/${d.client.id}`}
            className="text-brand-primary hover:text-brand-primary-hover hover:underline"
          >
            {d.client.fullName}
          </Link>
        ) : d.adminPool ? (
          <span className="text-text-secondary">{d.adminPool.primaryEmail}</span>
        ) : (
          "—"
        )}
      </td>
      <td className="px-md py-sm text-caption">
        {d.order ? (
          <div>
            <Link
              to={`/orders/${d.order.id}`}
              className="font-mono text-brand-primary hover:text-brand-primary-hover hover:underline"
            >
              {d.order.orderNumber}
            </Link>
            <div className="text-[10px] text-text-muted mt-0.5">{d.order.status}</div>
          </div>
        ) : (
          "—"
        )}
      </td>
      <td className="px-md py-sm text-caption">
        {d.adminPool ? (
          <Link
            to={`/admin-pools/${d.adminPool.id}`}
            className="text-text-secondary hover:text-brand-primary hover:underline"
          >
            {d.adminPool.displayName}
          </Link>
        ) : (
          "—"
        )}
      </td>
      <td className="px-md py-sm">
        <span className="inline-flex items-center px-2 py-0.5 rounded text-caption border bg-bg-muted text-text-secondary border-border-base">
          {d.status}
        </span>
      </td>
      <td className="px-md py-sm">{check(dns?.txt.some((t) => t.isGoogleVerification))}</td>
      <td className="px-md py-sm">{check(dns?.hasGoogleMx)}</td>
      <td className="px-md py-sm">{check(dns?.hasGoogleSpf)}</td>
    </tr>
  );
}

function check(value: boolean | undefined) {
  if (value === undefined) return <span className="text-text-muted text-caption">—</span>;
  return value ? (
    <span className="material-symbols-outlined text-status-active-text text-[18px]">check_circle</span>
  ) : (
    <span className="material-symbols-outlined text-status-failed-text text-[18px]">cancel</span>
  );
}

function kindLabel(k: DomainKind) {
  return k === "admin_pool" ? "admin" : "client";
}
