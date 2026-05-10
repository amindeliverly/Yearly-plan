import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { clients } from "../api/endpoints";

const STATUS_BADGE: Record<string, string> = {
  active: "bg-emerald-100 text-emerald-700",
  cancelled: "bg-slate-100 text-slate-700",
  pending_cancel: "bg-amber-100 text-amber-800",
  suspended: "bg-red-100 text-red-700",
  transferred: "bg-blue-100 text-blue-700",
};

export default function ClientList() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");

  const list = useQuery({
    queryKey: ["clients", { search, status }],
    queryFn: () => clients.list({ search, ...(status && { status }), limit: 200 }),
  });

  return (
    <div>
      <div className="flex items-baseline justify-between mb-6">
        <h1 className="text-2xl font-semibold">Clients</h1>
        <Link to="/orders/new" className="btn-primary">+ New Order / Client</Link>
      </div>
      <div className="card">
        <div className="flex gap-3 mb-4">
          <input
            className="input flex-1"
            placeholder="Search by name, email, domain, or company..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input w-48"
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
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-2">Client</th>
                <th>Email</th>
                <th>Domain</th>
                <th>Admin Pool</th>
                <th>Status</th>
                <th>Provisioned</th>
              </tr>
            </thead>
            <tbody>
              {list.data?.items.map((c) => (
                <tr key={c.id} className="border-b border-slate-100 hover:bg-slate-50">
                  <td className="py-2 font-medium">
                    <Link to={`/clients/${c.id}`} className="text-blue-600 hover:underline">
                      {c.fullName}
                    </Link>
                    {c.companyName && (
                      <div className="text-xs text-slate-500">{c.companyName}</div>
                    )}
                  </td>
                  <td>{c.email}</td>
                  <td>{c.primaryDomain}</td>
                  <td className="text-xs">{c.assignedAdmin?.displayName ?? "—"}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[c.status] ?? "bg-slate-100"}`}>
                      {c.status}
                    </span>
                  </td>
                  <td className="text-xs text-slate-500">
                    {c.provisionedAt ? new Date(c.provisionedAt).toLocaleDateString() : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && <div className="py-8 text-center text-slate-500">Loading...</div>}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-8 text-center text-slate-500">No clients found.</div>
        )}
      </div>
    </div>
  );
}
