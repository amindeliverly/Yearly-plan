import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { DomainSearchResult, DomainVerifyStatus, OrderStatus } from "../api/types";

const ORDER_BADGE: Record<OrderStatus, string> = {
  pending: "bg-bg-muted text-text-secondary border-border-base",
  provisioning: "bg-info-bg text-status-pending-text border-info/20",
  active: "bg-success-bg text-status-active-text border-success/20",
  partially_active: "bg-warning-bg text-status-warning-text border-warning/20",
  cancelled: "bg-bg-muted text-text-muted border-border-base",
  expired: "bg-danger-bg text-status-failed-text border-danger/20",
  suspended: "bg-warning-bg text-status-warning-text border-warning/20",
  pending_delete: "bg-danger-bg text-status-failed-text border-danger/20",
  deleted: "bg-bg-muted text-text-muted border-border-base",
};

const VERIFY_BADGE: Record<DomainVerifyStatus, string> = {
  unverified: "bg-bg-muted text-text-secondary border-border-base",
  pending_dns: "bg-warning-bg text-status-warning-text border-warning/20",
  verifying: "bg-info-bg text-status-pending-text border-info/20",
  verified: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
};

export default function DomainSearch() {
  const [input, setInput] = useState("");
  const [results, setResults] = useState<DomainSearchResult[] | null>(null);

  const search = useMutation({
    mutationFn: (domains: string[]) => orders.search(domains),
    onSuccess: (data) => setResults(data),
  });

  const onSearch = () => {
    const domains = input
      .split(/[\n,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (domains.length === 0) return;
    search.mutate(domains);
  };

  const foundCount = results?.filter((r) => r.found).length ?? 0;
  const notFoundCount = results?.filter((r) => !r.found).length ?? 0;

  return (
    <div className="flex flex-col gap-lg max-w-5xl">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Domain Search
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Paste a list of domains (one per line, comma-separated, or space-separated). The system
          will show which order, client, and admin pool each one belongs to.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <label className="label">Domains</label>
        <textarea
          className="input font-mono"
          rows={6}
          placeholder="site1.com&#10;site2.com&#10;site3.com"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <div className="flex justify-end mt-md">
          <button
            className="btn-primary"
            onClick={onSearch}
            disabled={!input.trim() || search.isPending}
          >
            <span className={`material-symbols-outlined text-[18px] ${search.isPending ? "spinner" : ""}`}>
              search
            </span>
            {search.isPending ? "Searching..." : "Search"}
          </button>
        </div>
      </div>

      {results && (
        <>
          <div className="grid grid-cols-3 gap-md">
            <div className="bg-bg-surface border border-border-base rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-text-muted">
                Total searched
              </div>
              <div className="text-h2 font-display mt-2 text-text-primary">{results.length}</div>
            </div>
            <div className="bg-success-bg border border-success/20 rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-status-active-text flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px]">check_circle</span>
                Found
              </div>
              <div className="text-h2 font-display mt-2 text-status-active-text">{foundCount}</div>
            </div>
            <div className="bg-bg-muted border border-border-base rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-text-muted">Not found</div>
              <div className="text-h2 font-display mt-2 text-text-secondary">{notFoundCount}</div>
            </div>
          </div>

          <div className="flex flex-col gap-sm">
            {results.map((r) => (
              <div
                key={r.domain}
                className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg"
              >
                <div className="flex items-center gap-sm mb-sm flex-wrap">
                  <h3 className="font-mono font-semibold text-text-primary">{r.domain}</h3>
                  {!r.found && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-caption border bg-bg-muted text-text-muted border-border-base">
                      not found
                    </span>
                  )}
                </div>

                {r.found && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse dense-table">
                      <thead className="bg-bg-muted text-label text-text-secondary">
                        <tr>
                          <th className="px-md py-sm font-medium">Order</th>
                          <th className="px-md py-sm font-medium">Client</th>
                          <th className="px-md py-sm font-medium">Admin Pool</th>
                          <th className="px-md py-sm font-medium text-right">Seats</th>
                          <th className="px-md py-sm font-medium">Order Status</th>
                          <th className="px-md py-sm font-medium">DNS Verify</th>
                          <th className="px-md py-sm font-medium">Users</th>
                        </tr>
                      </thead>
                      <tbody className="text-body text-text-primary divide-y divide-border-base">
                        {r.matches.map((m) => (
                          <tr key={m.id}>
                            <td className="px-md py-sm">
                              <Link
                                to={`/orders/${m.order.id}`}
                                className="font-mono text-brand-primary hover:text-brand-primary-hover hover:underline"
                              >
                                {m.order.orderNumber}
                              </Link>
                            </td>
                            <td className="px-md py-sm">
                              <Link
                                to={`/clients/${m.order.client.id}`}
                                className="text-text-primary hover:text-brand-primary hover:underline font-medium"
                              >
                                {m.order.client.fullName}
                              </Link>
                              <div className="text-caption text-text-muted">
                                {m.order.client.email}
                              </div>
                            </td>
                            <td className="px-md py-sm text-caption">
                              {m.adminAccount?.displayName ?? "—"}
                              {m.adminAccount && (
                                <div className="text-text-muted font-mono">
                                  {m.adminAccount.domain}
                                </div>
                              )}
                            </td>
                            <td className="px-md py-sm text-right">{m.seatsRequested}</td>
                            <td className="px-md py-sm">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${ORDER_BADGE[m.order.status]}`}
                              >
                                {m.order.status}
                              </span>
                            </td>
                            <td className="px-md py-sm">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${VERIFY_BADGE[m.verificationStatus]}`}
                              >
                                {m.verificationStatus.replace("_", " ")}
                              </span>
                            </td>
                            <td className="px-md py-sm text-caption">
                              {m.users.length} user{m.users.length === 1 ? "" : "s"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
