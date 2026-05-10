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

  // Build filter dropdowns from data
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

    // Order status filter — only applies to client_order rows; admin_pool rows pass through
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
    <div className="max-w-7xl">
      <div className="flex items-baseline justify-between mb-6">
        <div>
          <h1 className="text-2xl font-semibold">Domain Health</h1>
          <p className="text-sm text-slate-500 mt-1">
            All admin pool primary domains & client order domains in one place — with live DNS checks.
          </p>
        </div>
        <button
          className="btn-primary"
          onClick={checkVisibleDomains}
          disabled={checkAll.isPending || filtered.length === 0}
        >
          {checkAll.isPending ? "Checking..." : `Check DNS (${filtered.length})`}
        </button>
      </div>

      {/* Filters */}
      <div className="card mb-6">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <div>
            <label className="text-xs text-slate-500">Search</label>
            <input
              className="input"
              placeholder="Domain, client, admin, order..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div>
            <label className="text-xs text-slate-500">Type</label>
            <select className="input" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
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
            <label className="text-xs text-slate-500">Client</label>
            <select className="input" value={clientFilter} onChange={(e) => setClientFilter(e.target.value)}>
              <option value="">All clients</option>
              {uniqueClients.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500">Admin pool</label>
            <select className="input" value={adminFilter} onChange={(e) => setAdminFilter(e.target.value)}>
              <option value="">All admins</option>
              {uniqueAdmins.map(([id, name]) => (
                <option key={id} value={id}>{name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500">Order</label>
            <select className="input" value={orderFilter} onChange={(e) => setOrderFilter(e.target.value)}>
              <option value="">All orders</option>
              {uniqueOrders.map(([id, num]) => (
                <option key={id} value={id}>{num}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500">DNS Health</label>
            <select className="input" value={healthFilter} onChange={(e) => setHealthFilter(e.target.value as never)}>
              <option value="all">All</option>
              <option value="healthy">Healthy</option>
              <option value="issues">With issues</option>
              <option value="unchecked">Not yet checked</option>
            </select>
          </div>
          <div>
            <label className="text-xs text-slate-500">Order status (client domains only)</label>
            <select
              className="input"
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

      {/* Table */}
      <div className="card">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-2">Domain</th>
                <th>Type</th>
                <th>Owner</th>
                <th>Order</th>
                <th>Admin Pool</th>
                <th>Status</th>
                <th>TXT verify</th>
                <th>MX → Google</th>
                <th>SPF</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((d) => (
                <Row key={d.id} d={d} dns={dnsResults[d.domain]} />
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && <div className="py-8 text-center text-slate-500">Loading...</div>}
        {!list.isLoading && filtered.length === 0 && (
          <div className="py-8 text-center text-slate-500">No domains match the filters.</div>
        )}
      </div>
    </div>
  );
}

function Row({ d, dns }: { d: DomainHealthRow; dns?: DnsCheckResult }) {
  return (
    <tr className="border-b border-slate-100 hover:bg-slate-50 align-top">
      <td className="py-2 font-mono text-xs">{d.domain}</td>
      <td>
        <span className={`badge ${d.kind === "admin_pool" ? "bg-purple-100 text-purple-700" : "bg-blue-100 text-blue-700"}`}>
          {kindLabel(d.kind)}
        </span>
      </td>
      <td className="text-xs">
        {d.client ? (
          <Link to={`/clients/${d.client.id}`} className="text-blue-600 hover:underline">
            {d.client.fullName}
          </Link>
        ) : d.adminPool ? (
          <span className="text-slate-700">{d.adminPool.primaryEmail}</span>
        ) : (
          "—"
        )}
      </td>
      <td className="text-xs">
        {d.order ? (
          <div>
            <Link to={`/orders/${d.order.id}`} className="text-blue-600 hover:underline font-mono">
              {d.order.orderNumber}
            </Link>
            <div className="text-[10px] text-slate-500 mt-0.5">{d.order.status}</div>
          </div>
        ) : (
          "—"
        )}
      </td>
      <td className="text-xs">
        {d.adminPool ? (
          <Link to={`/admin-pools/${d.adminPool.id}`} className="text-slate-700 hover:underline">
            {d.adminPool.displayName}
          </Link>
        ) : (
          "—"
        )}
      </td>
      <td>
        <span className="badge bg-slate-100 text-slate-700">{d.status}</span>
      </td>
      <td>{check(dns?.txt.some((t) => t.isGoogleVerification))}</td>
      <td>{check(dns?.hasGoogleMx)}</td>
      <td>{check(dns?.hasGoogleSpf)}</td>
    </tr>
  );
}

function check(value: boolean | undefined) {
  if (value === undefined) return <span className="text-slate-400 text-xs">—</span>;
  return value ? (
    <span className="text-emerald-700 text-sm">✓</span>
  ) : (
    <span className="text-red-700 text-sm">✗</span>
  );
}

function kindLabel(k: DomainKind) {
  return k === "admin_pool" ? "admin" : "client";
}
