import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { DomainSearchResult, DomainVerifyStatus, OrderStatus } from "../api/types";
import PageHeader from "../components/PageHeader";
import StatCard from "../components/StatCard";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatCountEnUS } from "../lib/format";

const ORDER_TONE: Record<OrderStatus, DotTone> = {
  pending: "neutral",
  provisioning: "brand",
  active: "success",
  partially_active: "warning",
  cancelled: "neutral",
  expired: "danger",
  suspended: "warning",
  pending_delete: "danger",
  deleted: "neutral",
};

const VERIFY_TONE: Record<DomainVerifyStatus, DotTone> = {
  unverified: "neutral",
  pending_dns: "warning",
  verifying: "brand",
  verified: "success",
  failed: "danger",
};

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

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
    <div>
      <PageHeader
        title="Domain search"
        subtitle="Paste domains to see the order, client and admin pool each one belongs to"
      />

      <div className="flex flex-col gap-6">
        <section className="rounded-xl border border-border-base bg-bg-surface p-6">
          <label className="label" htmlFor="domain-search-input">
            Domains
          </label>
          <textarea
            id="domain-search-input"
            className="input font-mono"
            rows={6}
            placeholder="site1.com&#10;site2.com&#10;site3.com"
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          <div className="mt-4 flex items-center justify-between gap-4">
            <span className="text-caption text-text-muted">One per line, or separated by commas or spaces</span>
            <button
              className="btn-primary"
              onClick={onSearch}
              disabled={!input.trim() || search.isPending}
            >
              {search.isPending && (
                <span className="material-symbols-outlined spinner" aria-hidden>
                  progress_activity
                </span>
              )}
              {search.isPending ? "Searching…" : "Search"}
            </button>
          </div>
        </section>

        {results && (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <StatCard label="Searched" value={formatCountEnUS(results.length)} />
              <StatCard label="Found" value={formatCountEnUS(foundCount)} />
              <StatCard label="Not found" value={formatCountEnUS(notFoundCount)} />
            </div>

            <div className="flex flex-col gap-4">
              {results.map((r) => (
                <section
                  key={r.domain}
                  className="overflow-hidden rounded-xl border border-border-base bg-bg-surface"
                >
                  <div className={`flex flex-wrap items-center gap-3 px-5 py-3 ${r.found ? "border-b border-border-base" : ""}`}>
                    <h3 className="font-mono text-h3 text-text-primary">{r.domain}</h3>
                    {r.found ? (
                      <span className="text-caption tabular-nums text-text-muted">
                        {formatCountEnUS(r.matches.length)} {r.matches.length === 1 ? "match" : "matches"}
                      </span>
                    ) : (
                      <StatusDot tone="neutral" className="text-text-muted">
                        Not found
                      </StatusDot>
                    )}
                  </div>

                  {r.found && (
                    <div className="overflow-x-auto">
                      {/* fixed columns so every result table lines up with the one above it */}
                      <table className="dense-table w-full min-w-[880px] table-fixed border-collapse text-left">
                        <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
                          <tr>
                            <th className={`${TH} w-40`}>Order</th>
                            <th className={TH}>Client</th>
                            <th className={`${TH} w-56`}>Admin pool</th>
                            <th className={`${TH} w-20 text-right`}>Seats</th>
                            <th className={`${TH} w-36`}>Order status</th>
                            <th className={`${TH} w-36`}>DNS verify</th>
                            <th className={`${TH} w-20 text-right`}>Users</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-base text-body text-text-primary">
                          {r.matches.map((m) => (
                            <tr key={m.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                              <td className={`${TD} whitespace-nowrap`}>
                                <Link
                                  to={`/orders/${m.order.id}`}
                                  className="font-mono font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                                >
                                  {m.order.orderNumber}
                                </Link>
                              </td>
                              <td className={TD}>
                                <Link
                                  to={`/clients/${m.order.client.id}`}
                                  className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                                >
                                  {m.order.client.fullName}
                                </Link>
                                <div className="truncate font-mono text-caption text-text-muted" title={m.order.client.email}>
                                  {m.order.client.email}
                                </div>
                              </td>
                              <td className={`${TD} text-[13px]`}>
                                <div className="truncate" title={m.adminAccount?.displayName}>
                                  {m.adminAccount?.displayName ?? <span className="text-text-muted">—</span>}
                                </div>
                                {m.adminAccount && (
                                  <div className="truncate font-mono text-caption text-text-muted" title={m.adminAccount.domain}>
                                    {m.adminAccount.domain}
                                  </div>
                                )}
                              </td>
                              <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                                {formatCountEnUS(m.seatsRequested)}
                              </td>
                              <td className={`${TD} whitespace-nowrap`}>
                                <StatusDot tone={ORDER_TONE[m.order.status] ?? "neutral"}>
                                  {humanize(m.order.status)}
                                </StatusDot>
                              </td>
                              <td className={`${TD} whitespace-nowrap`}>
                                <StatusDot tone={VERIFY_TONE[m.verificationStatus] ?? "neutral"}>
                                  {humanize(m.verificationStatus)}
                                </StatusDot>
                              </td>
                              <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                                {formatCountEnUS(m.users.length)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
