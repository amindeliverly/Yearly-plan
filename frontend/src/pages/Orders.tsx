import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { OrderStatus } from "../api/types";

const STATUS_BADGE: Record<OrderStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  provisioning: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  partially_active: "bg-amber-100 text-amber-800",
  cancelled: "bg-slate-100 text-slate-500",
  expired: "bg-orange-100 text-orange-800",
};

export default function Orders() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");

  const list = useQuery({
    queryKey: ["orders", { search, status }],
    queryFn: () =>
      orders.list({ search, ...(status && { status }), limit: 200 }),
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
    <div>
      <div className="flex items-baseline justify-between mb-6">
        <h1 className="text-2xl font-semibold">Orders</h1>
        <Link to="/orders/new" className="btn-primary">
          + New Order
        </Link>
      </div>

      <div className="grid grid-cols-3 gap-4 mb-6">
        <button
          onClick={() => setStatus("")}
          className={`card text-left ${status === "" ? "ring-2 ring-blue-500" : ""}`}
        >
          <div className="text-xs uppercase text-slate-500">All orders</div>
          <div className="text-3xl font-semibold mt-1">{list.data?.total ?? "—"}</div>
        </button>
        <button
          onClick={() => setStatus("pending")}
          className={`card text-left ${status === "pending" ? "ring-2 ring-amber-500" : ""}`}
        >
          <div className="text-xs uppercase text-slate-500">Pending</div>
          <div className="text-3xl font-semibold mt-1 text-amber-700">
            {pendingCount.data?.total ?? "—"}
          </div>
        </button>
        <button
          onClick={() => setStatus("provisioning")}
          className={`card text-left ${status === "provisioning" ? "ring-2 ring-blue-500" : ""}`}
        >
          <div className="text-xs uppercase text-slate-500">Provisioning</div>
          <div className="text-3xl font-semibold mt-1 text-blue-700">
            {provisioningCount.data?.total ?? "—"}
          </div>
        </button>
      </div>

      <div className="card">
        <div className="flex gap-3 mb-4">
          <input
            className="input flex-1"
            placeholder="Search by order #, client, email, or domain..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input w-48"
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
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-2">Order #</th>
                <th>Client</th>
                <th>Domains</th>
                <th>Seats</th>
                <th>Plan</th>
                <th>Status</th>
                <th>Created</th>
                <th>Renewal</th>
              </tr>
            </thead>
            <tbody>
              {list.data?.items.map((o) => (
                <tr key={o.id} className="border-b border-slate-100 hover:bg-slate-50 align-top">
                  <td className="py-2 font-medium">
                    <Link to={`/orders/${o.id}`} className="text-blue-600 hover:underline font-mono">
                      {o.orderNumber}
                    </Link>
                  </td>
                  <td>
                    <Link to={`/clients/${o.client.id}`} className="text-slate-900 hover:underline">
                      {o.client.fullName}
                    </Link>
                    <div className="text-xs text-slate-500">{o.client.email}</div>
                  </td>
                  <td className="text-xs">
                    {o.domains.slice(0, 3).map((d) => d.domain).join(", ")}
                    {o.domains.length > 3 && ` +${o.domains.length - 3}`}
                  </td>
                  <td>{o.totalSeats}</td>
                  <td className="text-xs">{o.subscriptionType}</td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[o.status]}`}>{o.status}</span>
                  </td>
                  <td className="text-xs text-slate-500">
                    {new Date(o.createdAt).toLocaleDateString()}
                  </td>
                  <td className="text-xs text-slate-500">
                    {new Date(o.renewalDate).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && <div className="py-8 text-center text-slate-500">Loading...</div>}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-8 text-center text-slate-500">No orders.</div>
        )}
      </div>
    </div>
  );
}
