import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { clients } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import type { Client } from "../api/types";
import CopyButton from "../components/CopyButton";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatMoney } from "../lib/format";

const STATUS_TONE: Record<Client["status"], DotTone> = {
  active: "success",
  pending_cancel: "warning",
  // amber like a suspended order or pool: one color per status across the console
  suspended: "warning",
  transferred: "ink",
  cancelled: "neutral",
};

function statusTone(status: string): DotTone {
  return STATUS_TONE[status as Client["status"]] ?? "neutral";
}

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function ClientList() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");
  const perm = usePermission();

  const list = useQuery({
    queryKey: ["clients", { search, status }],
    queryFn: () => clients.list({ search, ...(status && { status }), limit: 200 }),
  });

  return (
    <div>
      <PageHeader
        title="Clients"
        subtitle="Everyone with a current or past Google Workspace order"
        actions={
          perm.isSupport && (
            <Link to="/orders/new" className="btn-primary">
              New order
            </Link>
          )
        }
      />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border-base px-4 py-3">
          <div className="relative w-full max-w-md">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              className="input pl-9"
              placeholder="Search name, email, domain or company"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select
            className="input w-44 cursor-pointer"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="pending_cancel">Pending cancel</option>
            <option value="cancelled">Cancelled</option>
            <option value="transferred">Transferred</option>
            <option value="suspended">Suspended</option>
          </select>
          {list.data && (
            <span className="ml-auto text-caption tabular-nums text-text-muted">
              {list.data.total.toLocaleString("en-US")} {list.data.total === 1 ? "client" : "clients"}
            </span>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className={TH}>Client</th>
                <th className={TH}>Domain</th>
                <th className={`${TH} text-right`}>Active orders</th>
                <th className={`${TH} text-right`}>Accounts</th>
                <th className={`${TH} text-right`}>MRR</th>
                <th className={TH}>Alerts</th>
                <th className={TH}>Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {list.data?.items.map((c) => {
                const s = c.summary;
                return (
                  <tr
                    key={c.id}
                    className={`group transition-colors duration-150 ease-out hover:bg-bg-muted/60 ${c.status !== "active" && c.status !== "pending_cancel" ? "opacity-60" : ""}`}
                  >
                    <td className={TD}>
                      <Link
                        to={`/clients/${c.id}`}
                        className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                      >
                        {c.fullName}
                      </Link>
                      <div className="flex items-center gap-1 text-caption text-text-muted">
                        {c.companyName && <span className="truncate">{c.companyName} ·</span>}
                        <span className="font-mono">{c.email}</span>
                        <CopyButton value={c.email} label="Copy email" />
                      </div>
                    </td>
                    <td className={`${TD} whitespace-nowrap font-mono text-[13px] text-text-secondary`}>
                      {c.primaryDomain ? (
                        <span className="inline-flex items-center gap-1">
                          {c.primaryDomain}
                          <CopyButton value={c.primaryDomain} label="Copy domain" />
                        </span>
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                      {(s?.activeOrders ?? 0).toLocaleString("en-US")}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                      {(s?.activeAccounts ?? 0).toLocaleString("en-US")}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                      {s && s.mrr > 0 ? (
                        formatMoney(s.mrr, s.currency ?? "USD")
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </td>
                    <td className={`${TD} whitespace-nowrap`}>
                      <div className="flex items-center gap-3 tabular-nums text-text-secondary">
                        {s && s.pendingPayment > 0 && (
                          <StatusDot tone="warning" title={`${s.pendingPayment} pending payment`}>
                            {s.pendingPayment} pending
                          </StatusDot>
                        )}
                        {s && s.failedPayment > 0 && (
                          <StatusDot tone="danger" title={`${s.failedPayment} failed payment`}>
                            {s.failedPayment} failed
                          </StatusDot>
                        )}
                        {s && s.suspended > 0 && (
                          <StatusDot tone="warning" title={`${s.suspended} suspended`}>
                            {s.suspended} suspended
                          </StatusDot>
                        )}
                        {(!s ||
                          (s.pendingPayment === 0 &&
                            s.failedPayment === 0 &&
                            s.suspended === 0)) && (
                          <span className="text-text-muted">—</span>
                        )}
                      </div>
                    </td>
                    <td className={`${TD} whitespace-nowrap`}>
                      <StatusDot tone={statusTone(c.status)}>{humanize(c.status)}</StatusDot>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-12 text-center text-body text-text-muted">Loading clients…</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-12 text-center text-body text-text-muted">No clients found</div>
        )}
      </div>
    </div>
  );
}
