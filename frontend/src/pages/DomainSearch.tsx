import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { DomainSearchResult, DomainVerifyStatus, OrderStatus } from "../api/types";

const ORDER_BADGE: Record<OrderStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  provisioning: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  partially_active: "bg-amber-100 text-amber-800",
  cancelled: "bg-slate-100 text-slate-500",
  expired: "bg-orange-100 text-orange-800",
};

const VERIFY_BADGE: Record<DomainVerifyStatus, string> = {
  unverified: "bg-slate-100 text-slate-700",
  pending_dns: "bg-amber-100 text-amber-800",
  verifying: "bg-blue-100 text-blue-700",
  verified: "bg-emerald-100 text-emerald-700",
  failed: "bg-red-100 text-red-700",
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
    <div className="max-w-5xl">
      <h1 className="text-2xl font-semibold mb-2">Domain Search</h1>
      <p className="text-sm text-slate-600 mb-6">
        Paste a list of domains (one per line, comma-separated, or space-separated). The system
        will show which order, client, and admin pool each one belongs to.
      </p>

      <div className="card mb-6">
        <label className="label">Domains</label>
        <textarea
          className="input font-mono text-sm"
          rows={6}
          placeholder="site1.com&#10;site2.com&#10;site3.com"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <div className="flex justify-end mt-3">
          <button
            className="btn-primary"
            onClick={onSearch}
            disabled={!input.trim() || search.isPending}
          >
            {search.isPending ? "Searching..." : "Search"}
          </button>
        </div>
      </div>

      {results && (
        <>
          <div className="grid grid-cols-3 gap-4 mb-4 text-sm">
            <div className="card">
              <div className="text-xs uppercase text-slate-500">Total searched</div>
              <div className="text-2xl font-semibold">{results.length}</div>
            </div>
            <div className="card">
              <div className="text-xs uppercase text-slate-500">Found</div>
              <div className="text-2xl font-semibold text-emerald-700">{foundCount}</div>
            </div>
            <div className="card">
              <div className="text-xs uppercase text-slate-500">Not found</div>
              <div className="text-2xl font-semibold text-slate-700">{notFoundCount}</div>
            </div>
          </div>

          <div className="space-y-3">
            {results.map((r) => (
              <div key={r.domain} className="card">
                <div className="flex items-center gap-3 mb-2 flex-wrap">
                  <h3 className="font-mono font-semibold">{r.domain}</h3>
                  {!r.found && <span className="badge bg-slate-100 text-slate-700">not found</span>}
                </div>

                {r.found && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="text-left text-slate-500 border-b border-slate-200">
                        <tr>
                          <th className="py-2">Order</th>
                          <th>Client</th>
                          <th>Admin Pool</th>
                          <th>Seats</th>
                          <th>Order Status</th>
                          <th>DNS Verify</th>
                          <th>Users</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.matches.map((m) => (
                          <tr key={m.id} className="border-b border-slate-100">
                            <td className="py-2">
                              <Link
                                to={`/orders/${m.order.id}`}
                                className="text-blue-600 hover:underline font-mono"
                              >
                                {m.order.orderNumber}
                              </Link>
                            </td>
                            <td>
                              <Link
                                to={`/clients/${m.order.client.id}`}
                                className="text-slate-900 hover:underline"
                              >
                                {m.order.client.fullName}
                              </Link>
                              <div className="text-xs text-slate-500">
                                {m.order.client.email}
                              </div>
                            </td>
                            <td className="text-xs">
                              {m.adminAccount?.displayName ?? "—"}
                              {m.adminAccount && (
                                <div className="text-slate-500">{m.adminAccount.domain}</div>
                              )}
                            </td>
                            <td>{m.seatsRequested}</td>
                            <td>
                              <span className={`badge ${ORDER_BADGE[m.order.status]}`}>
                                {m.order.status}
                              </span>
                            </td>
                            <td>
                              <span className={`badge ${VERIFY_BADGE[m.verificationStatus]}`}>
                                {m.verificationStatus.replace("_", " ")}
                              </span>
                            </td>
                            <td className="text-xs">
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
