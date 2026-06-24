import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { OrderStatus } from "../api/types";
import Chip, { type ChipTone } from "../components/Chip";
import CopyButton from "../components/CopyButton";

const INACTIVE_ORDER = ["cancelled", "expired", "deleted", "pending_delete"];

function statusTone(status: OrderStatus): ChipTone {
  switch (status) {
    case "active":
      return "success";
    case "provisioning":
      return "pending";
    case "partially_active":
    case "suspended":
      return "warning";
    case "expired":
    case "pending_delete":
      return "danger";
    case "cancelled":
    case "deleted":
      return "dimmed";
    default:
      return "neutral"; // pending
  }
}

export default function Orders() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");

  const list = useQuery({
    queryKey: ["orders", { search, status }],
    queryFn: () => orders.list({ search, ...(status && { status }), limit: 200 }),
    refetchInterval: status === "provisioning" || status === "pending" ? 5000 : false,
  });

  const pendingCount = useQuery({
    queryKey: ["orders", "pending-count"],
    queryFn: () => orders.list({ status: "pending", limit: 1 }),
    refetchInterval: 30000,
  });
  const provisioningCount = useQuery({
    queryKey: ["orders", "provisioning-count"],
    queryFn: () => orders.list({ status: "provisioning", limit: 1 }),
    refetchInterval: 10000,
  });

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex justify-between items-end">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">Orders</h1>
          <p className="text-body text-text-secondary mt-1">
            Subscriptions and provisioning jobs across all clients.
          </p>
        </div>
        <Link to="/orders/new" className="btn-primary">
          <span className="material-symbols-outlined text-[18px]">add</span>
          New Order
        </Link>
      </div>

      <div className="grid grid-cols-3 gap-md">
        <button
          onClick={() => setStatus("")}
          className={`bg-bg-surface border rounded-lg p-md shadow-sm text-left transition-all ${
            status === ""
              ? "border-brand-primary ring-2 ring-brand-primary/20"
              : "border-border-base hover:border-text-muted"
          }`}
        >
          <div className="text-caption uppercase tracking-wider text-text-muted">All orders</div>
          <div className="text-h2 font-display mt-2 text-text-primary">
            {list.data?.total ?? "—"}
          </div>
        </button>
        <button
          onClick={() => setStatus("pending")}
          className={`bg-warning-bg border rounded-lg p-md shadow-sm text-left transition-all ${
            status === "pending"
              ? "border-warning ring-2 ring-warning/20"
              : "border-warning/20 hover:border-warning"
          }`}
        >
          <div className="text-caption uppercase tracking-wider text-status-warning-text flex items-center gap-1">
            <span className="material-symbols-outlined text-[14px]">schedule</span>
            Pending
          </div>
          <div className="text-h2 font-display mt-2 text-status-warning-text">
            {pendingCount.data?.total ?? "—"}
          </div>
        </button>
        <button
          onClick={() => setStatus("provisioning")}
          className={`bg-info-bg border rounded-lg p-md shadow-sm text-left transition-all ${
            status === "provisioning"
              ? "border-info ring-2 ring-info/20"
              : "border-info/20 hover:border-info"
          }`}
        >
          <div className="text-caption uppercase tracking-wider text-status-pending-text flex items-center gap-1">
            <span className="material-symbols-outlined text-[14px] spinner">sync</span>
            Provisioning
          </div>
          <div className="text-h2 font-display mt-2 text-status-pending-text">
            {provisioningCount.data?.total ?? "—"}
          </div>
        </button>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-md border-b border-border-base flex justify-between items-center gap-md">
          <div className="relative flex-1 max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
              search
            </span>
            <input
              className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
              placeholder="Search by order #, client, email, or domain..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select
            className="bg-bg-surface border border-border-base rounded py-1.5 pl-3 pr-8 text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary cursor-pointer"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="pending">Pending</option>
            <option value="provisioning">Provisioning</option>
            <option value="active">Active</option>
            <option value="partially_active">Partially active</option>
            <option value="cancelled">Cancelled</option>
            <option value="expired">Expired</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Order #</th>
                <th className="px-md py-sm font-medium">Client</th>
                <th className="px-md py-sm font-medium">Domains</th>
                <th className="px-md py-sm font-medium text-right">Seats</th>
                <th className="px-md py-sm font-medium">Plan</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Created</th>
                <th className="px-md py-sm font-medium">Renewal</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((o) => (
                <tr
                  key={o.id}
                  className={`group hover:bg-bg-app transition-colors align-top ${INACTIVE_ORDER.includes(o.status) ? "opacity-60" : ""}`}
                >
                  <td className="px-md py-sm whitespace-nowrap">
                    <span className="inline-flex items-center gap-1">
                      <Link
                        to={`/orders/${o.id}`}
                        className="font-mono text-brand-primary hover:text-brand-primary-hover hover:underline"
                      >
                        {o.orderNumber}
                      </Link>
                      <CopyButton value={o.orderNumber} label="Copy order #" />
                    </span>
                  </td>
                  <td className="px-md py-sm">
                    <Link
                      to={`/clients/${o.client.id}`}
                      className="text-text-primary hover:text-brand-primary hover:underline font-medium"
                    >
                      {o.client.fullName}
                    </Link>
                    <div className="text-caption text-text-muted inline-flex items-center gap-1">
                      {o.client.email}
                      <CopyButton value={o.client.email} label="Copy email" />
                    </div>
                  </td>
                  <td className="px-md py-sm font-mono text-[13px] text-text-secondary">
                    <span className="inline-flex items-center gap-1">
                      <span>
                        {o.domains.slice(0, 3).map((d) => d.domain).join(", ")}
                        {o.domains.length > 3 && (
                          <span className="text-text-muted"> +{o.domains.length - 3}</span>
                        )}
                      </span>
                      {o.domains.length > 0 && (
                        <CopyButton
                          value={o.domains.map((d) => d.domain).join(", ")}
                          label="Copy domains"
                        />
                      )}
                    </span>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{o.totalSeats}</td>
                  <td className="px-md py-sm whitespace-nowrap">
                    {o.subscriptionType ? (
                      <Chip tone="neutral">{o.subscriptionType}</Chip>
                    ) : (
                      <span className="text-text-muted text-caption">—</span>
                    )}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <Chip tone={statusTone(o.status)}>{o.status}</Chip>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-caption text-text-muted">
                    {new Date(o.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-caption text-text-muted">
                    {new Date(o.renewalDate).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-xl text-center text-text-muted">No orders.</div>
        )}
      </div>
    </div>
  );
}
