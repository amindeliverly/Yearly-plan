import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { clients } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import Chip, { type ChipTone } from "../components/Chip";
import CopyButton from "../components/CopyButton";

function statusTone(status: string): ChipTone {
  if (status === "active") return "success";
  if (status === "pending_cancel") return "warning";
  if (status === "suspended") return "danger";
  if (status === "transferred") return "pending";
  return "dimmed";
}

export default function ClientList() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");
  const perm = usePermission();

  const list = useQuery({
    queryKey: ["clients", { search, status }],
    queryFn: () => clients.list({ search, ...(status && { status }), limit: 200 }),
  });

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex justify-between items-end">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">Clients</h1>
          <p className="text-body text-text-secondary mt-1">
            All clients with active or historical Google Workspace orders.
          </p>
        </div>
        {perm.isSupport && (
          <Link to="/orders/new" className="btn-primary">
            <span className="material-symbols-outlined text-[18px]">add</span>
            New Order / Client
          </Link>
        )}
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-md border-b border-border-base flex justify-between items-center gap-md">
          <div className="relative flex-1 max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
              search
            </span>
            <input
              className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
              placeholder="Search by name, email, domain, or company..."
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
            <option value="active">Active</option>
            <option value="pending_cancel">Pending cancel</option>
            <option value="cancelled">Cancelled</option>
            <option value="transferred">Transferred</option>
            <option value="suspended">Suspended</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Client</th>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium text-right">Active Orders</th>
                <th className="px-md py-sm font-medium text-right">Accounts</th>
                <th className="px-md py-sm font-medium text-right">MRR</th>
                <th className="px-md py-sm font-medium">Alerts</th>
                <th className="px-md py-sm font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((c) => {
                const s = c.summary;
                return (
                  <tr
                    key={c.id}
                    className={`group hover:bg-bg-app transition-colors ${c.status !== "active" && c.status !== "pending_cancel" ? "opacity-60" : ""}`}
                  >
                    <td className="px-md py-sm">
                      <Link
                        to={`/clients/${c.id}`}
                        className="font-medium text-brand-primary hover:text-brand-primary-hover hover:underline"
                      >
                        {c.fullName}
                      </Link>
                      <div className="text-caption text-text-muted font-mono inline-flex items-center gap-1">
                        {c.email}
                        <CopyButton value={c.email} label="Copy email" />
                      </div>
                      {c.companyName && (
                        <div className="text-caption text-text-muted">{c.companyName}</div>
                      )}
                    </td>
                    <td className="px-md py-sm whitespace-nowrap font-mono text-[13px] text-text-secondary">
                      {c.primaryDomain ? (
                        <span className="inline-flex items-center gap-1">
                          {c.primaryDomain}
                          <CopyButton value={c.primaryDomain} label="Copy domain" />
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-md py-sm whitespace-nowrap text-right">
                      <span className="font-medium">{s?.activeOrders ?? 0}</span>
                    </td>
                    <td className="px-md py-sm whitespace-nowrap text-right">
                      <span className="font-medium">{s?.activeAccounts ?? 0}</span>
                    </td>
                    <td className="px-md py-sm whitespace-nowrap text-right font-mono text-[13px]">
                      {s && s.mrr > 0 ? `${s.currency ?? "USD"} ${s.mrr.toFixed(2)}` : "—"}
                    </td>
                    <td className="px-md py-sm whitespace-nowrap">
                      <div className="flex items-center gap-1">
                        {s && s.pendingPayment > 0 && (
                          <span
                            title={`${s.pendingPayment} pending payment`}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] border bg-warning-bg text-status-warning-text border-warning/20"
                          >
                            <span className="material-symbols-outlined text-[12px]">schedule</span>
                            {s.pendingPayment}
                          </span>
                        )}
                        {s && s.failedPayment > 0 && (
                          <span
                            title={`${s.failedPayment} failed payment`}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] border bg-danger-bg text-status-failed-text border-danger/20"
                          >
                            <span className="material-symbols-outlined text-[12px]">credit_card_off</span>
                            {s.failedPayment}
                          </span>
                        )}
                        {s && s.suspended > 0 && (
                          <span
                            title={`${s.suspended} suspended`}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] border bg-danger-bg text-status-failed-text border-danger/20"
                          >
                            <span className="material-symbols-outlined text-[12px]">block</span>
                            {s.suspended}
                          </span>
                        )}
                        {(!s ||
                          (s.pendingPayment === 0 &&
                            s.failedPayment === 0 &&
                            s.suspended === 0)) && (
                          <span className="text-text-muted text-caption">—</span>
                        )}
                      </div>
                    </td>
                    <td className="px-md py-sm whitespace-nowrap">
                      <Chip tone={statusTone(c.status)}>{c.status}</Chip>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-xl text-center text-text-muted">No clients found.</div>
        )}
      </div>
    </div>
  );
}
