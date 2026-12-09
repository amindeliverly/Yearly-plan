import { Fragment, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { OrderStatus } from "../api/types";
import BulkCancelOrders from "../components/BulkCancelOrders";
import CopyButton from "../components/CopyButton";
import PageHeader from "../components/PageHeader";
import StatCard from "../components/StatCard";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { formatCountOrDash, formatDateOrDash } from "../lib/format";

const INACTIVE_ORDER = ["cancelled", "expired", "deleted", "pending_delete"];
// an order that can still be cancelled (ticked for a bulk cancel)
const CLOSED_ORDER = ["cancelled", "deleted"];

const STATUS: Record<OrderStatus, { tone: DotTone; label: string }> = {
  pending: { tone: "neutral", label: "Pending" },
  provisioning: { tone: "brand", label: "Provisioning" },
  active: { tone: "success", label: "Active" },
  partially_active: { tone: "warning", label: "Partially active" },
  suspended: { tone: "warning", label: "Suspended" },
  pending_delete: { tone: "danger", label: "Pending delete" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  deleted: { tone: "neutral", label: "Deleted" },
  expired: { tone: "danger", label: "Expired" },
};

// Every plan sold here is a Google Workspace plan, so the table shows only the
// edition ("Business Starter"); the full name stays in the cell's tooltip.
function planLabel(plan: string): string {
  return plan.replace(/^Google Workspace\s+/i, "") || plan;
}

export default function Orders() {
  const perm = usePermission();
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");
  // orders ticked for a bulk cancel (admins); cleared when the filters change
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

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

  const items = list.data?.items ?? [];
  const selectable = perm.isAdmin ? items.filter((o) => !CLOSED_ORDER.includes(o.status)) : [];
  const ticked = selectable.filter((o) => selected.has(o.id));
  const allTicked = selectable.length > 0 && ticked.length === selectable.length;

  return (
    <div>
      <PageHeader
        title="Orders"
        subtitle="Client subscriptions and where each one is in provisioning"
        actions={
          <Link to="/orders/new" className="btn-primary">
            <span className="material-symbols-outlined">add</span>
            New order
          </Link>
        }
      />

      <div className="mb-6 grid grid-cols-3 gap-4 sm:max-w-2xl">
        <StatCard
          label="All orders"
          value={formatCountOrDash(list.data?.total)}
          active={status === ""}
          onClick={() => setStatus("")}
        />
        <StatCard
          label="Pending"
          value={formatCountOrDash(pendingCount.data?.total)}
          active={status === "pending"}
          onClick={() => setStatus("pending")}
        />
        <StatCard
          label="Provisioning"
          value={formatCountOrDash(provisioningCount.data?.total)}
          active={status === "provisioning"}
          onClick={() => setStatus("provisioning")}
        />
      </div>

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border-base px-4 py-3">
          <div className="relative w-full max-w-sm">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              className="input pl-10"
              placeholder="Search orders, external IDs, clients or domains"
              aria-label="Search by order number, external ID, client, email or domain"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setSelected(new Set());
              }}
            />
          </div>
          {ticked.length > 0 && (
            <div className="flex items-center gap-3">
              <span className="text-body tabular-nums text-text-secondary">{ticked.length} selected</span>
              <button className="btn-danger" onClick={() => setBulkOpen(true)}>
                Cancel selected
              </button>
              <button className="btn-secondary" onClick={() => setSelected(new Set())}>
                Clear
              </button>
            </div>
          )}
          <select
            className="input ml-auto w-auto cursor-pointer pr-8"
            aria-label="Status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setSelected(new Set());
            }}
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
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                {perm.isAdmin && (
                  <th className="w-10 py-2.5 pl-4 pr-0">
                    <input
                      type="checkbox"
                      className="h-4 w-4 cursor-pointer accent-brand-primary align-middle"
                      checked={allTicked}
                      disabled={selectable.length === 0}
                      onChange={() => setSelected(allTicked ? new Set() : new Set(selectable.map((o) => o.id)))}
                      title="Select every order shown that can be cancelled"
                      aria-label="Select all orders that can be cancelled"
                    />
                  </th>
                )}
                <th className="px-4 py-2.5 font-medium">Order</th>
                <th className="px-4 py-2.5 font-medium">External ID</th>
                <th className="px-4 py-2.5 font-medium">Client</th>
                <th className="px-4 py-2.5 font-medium">Domains</th>
                <th className="px-4 py-2.5 text-right font-medium">Seats</th>
                <th className="px-4 py-2.5 font-medium">Plan</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Created</th>
                <th className="px-4 py-2.5 font-medium">Renewal</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {items.map((o) => {
                const st = STATUS[o.status] ?? { tone: "neutral" as const, label: o.status };
                return (
                  <tr
                    key={o.id}
                    className={`group align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60 ${
                      INACTIVE_ORDER.includes(o.status) ? "opacity-60" : ""
                    }`}
                  >
                    {perm.isAdmin && (
                      <td className="w-10 py-2.5 pl-4 pr-0">
                        {!CLOSED_ORDER.includes(o.status) && (
                          <input
                            type="checkbox"
                            className="h-4 w-4 cursor-pointer accent-brand-primary align-middle"
                            checked={selected.has(o.id)}
                            onChange={() => toggle(o.id)}
                            title="Select for bulk cancel"
                            aria-label={`Select ${o.orderNumber}`}
                          />
                        )}
                      </td>
                    )}
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="inline-flex items-center gap-1">
                        <Link
                          to={`/orders/${o.id}`}
                          className="font-mono font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                        >
                          {o.orderNumber}
                        </Link>
                        <CopyButton value={o.orderNumber} label="Copy order number" />
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      {o.externalId ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[13px] text-text-secondary">
                          {o.externalId}
                          <CopyButton value={o.externalId} label="Copy external ID" />
                        </span>
                      ) : (
                        <span className="text-text-muted" aria-label="None">
                          —
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      <Link
                        to={`/clients/${o.client.id}`}
                        className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                      >
                        {o.client.fullName}
                      </Link>
                      <div className="flex items-center gap-1 text-caption text-text-muted">
                        {o.client.email}
                        <CopyButton value={o.client.email} label="Copy email" />
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[13px] text-text-secondary">
                      {o.domains.length > 0 ? (
                        <span className="inline-flex items-center gap-1">
                          <span>
                            {/* wrap between domains, never inside one at a hyphen */}
                            {o.domains.slice(0, 3).map((d, i, shown) => (
                              <Fragment key={d.id}>
                                {i > 0 && " "}
                                <span className="whitespace-nowrap">
                                  {d.domain}
                                  {i < shown.length - 1 && ","}
                                </span>
                              </Fragment>
                            ))}
                            {o.domains.length > 3 && (
                              <>
                                {" "}
                                <span className="whitespace-nowrap text-text-muted">
                                  +{o.domains.length - 3}
                                </span>
                              </>
                            )}
                          </span>
                          <CopyButton
                            value={o.domains.map((d) => d.domain).join(", ")}
                            label="Copy domains"
                          />
                        </span>
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                      {o.totalSeats.toLocaleString()}
                    </td>
                    <td
                      className="whitespace-nowrap px-4 py-2.5 text-[13px] text-text-secondary"
                      title={o.subscriptionType || undefined}
                    >
                      {o.subscriptionType ? (
                        planLabel(o.subscriptionType)
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <StatusDot tone={st.tone}>
                        {st.label}
                      </StatusDot>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[13px] tabular-nums text-text-secondary">
                      {formatDateOrDash(o.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[13px] tabular-nums text-text-secondary">
                      {formatDateOrDash(o.renewalDate)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="px-4 py-12 text-center text-body text-text-muted">Loading orders…</div>
        )}
        {!list.isLoading && items.length === 0 && (
          <div className="px-4 py-12 text-center text-body text-text-muted">
            {search || status ? "No orders match these filters" : "No orders yet"}
          </div>
        )}
      </div>

      <BulkCancelOrders
        open={bulkOpen}
        scope={{ orderIds: ticked.map((o) => o.id) }}
        title={`Cancel ${ticked.length === 1 ? "1 order" : `${ticked.length} orders`}?`}
        requireText="CANCEL"
        onClose={() => setBulkOpen(false)}
        onFinished={() => {
          setSelected(new Set());
          qc.invalidateQueries({ queryKey: ["orders"] });
        }}
      />
    </div>
  );
}
