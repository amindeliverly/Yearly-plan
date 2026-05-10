import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { admins, licenses } from "../api/endpoints";

function StatPill({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="card flex-1">
      <div className="text-xs uppercase text-slate-500">{label}</div>
      <div className={`text-3xl font-semibold mt-1 ${tone ?? ""}`}>{value}</div>
    </div>
  );
}

function freeColor(free: number | null): string {
  if (free === null) return "bg-slate-100 text-slate-700";
  if (free <= 2) return "bg-red-100 text-red-700";
  if (free <= 5) return "bg-amber-100 text-amber-800";
  return "bg-emerald-100 text-emerald-700";
}

export default function LicenseInventory() {
  const [search, setSearch] = useState("");
  const [order, setOrder] = useState<"free_licenses_asc" | "free_licenses_desc" | "name">("free_licenses_asc");
  const qc = useQueryClient();

  const summary = useQuery({ queryKey: ["license-summary"], queryFn: licenses.summary });
  const list = useQuery({
    queryKey: ["admins", { search, order }],
    queryFn: () => admins.list({ search, orderBy: order, limit: 200 }),
  });

  const syncAll = useMutation({
    mutationFn: licenses.syncAll,
    onSuccess: () => {
      setTimeout(() => {
        qc.invalidateQueries({ queryKey: ["admins"] });
        qc.invalidateQueries({ queryKey: ["license-summary"] });
      }, 5_000);
    },
  });

  const syncOne = useMutation({
    mutationFn: licenses.syncOne,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admins"] });
      qc.invalidateQueries({ queryKey: ["license-summary"] });
    },
  });

  return (
    <div>
      <div className="flex items-baseline justify-between mb-6">
        <h1 className="text-2xl font-semibold">License Inventory</h1>
        <button
          className="btn-secondary"
          onClick={() => syncAll.mutate()}
          disabled={syncAll.isPending}
        >
          {syncAll.isPending ? "Triggering..." : "Sync All Now"}
        </button>
      </div>

      {summary.data && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
          <StatPill label="Active Admins" value={summary.data.totalAdmins} />
          <StatPill label="Total Capacity" value={summary.data.totalCapacity} />
          <StatPill label="In Use" value={summary.data.totalUsed} />
          <StatPill label="Free Licenses" value={summary.data.totalFree} tone="text-emerald-700" />
          <StatPill label="Critical (≤2 free)" value={summary.data.critical} tone="text-red-700" />
          <StatPill label="Low (3-5 free)" value={summary.data.low} tone="text-amber-700" />
          <StatPill label="Healthy (≥6 free)" value={summary.data.healthy} tone="text-emerald-700" />
        </div>
      )}

      <div className="card">
        <div className="flex gap-3 mb-4">
          <input
            className="input flex-1"
            placeholder="Search by name, domain, or email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            className="input w-56"
            value={order}
            onChange={(e) => setOrder(e.target.value as never)}
          >
            <option value="free_licenses_asc">Lowest free first</option>
            <option value="free_licenses_desc">Highest free first</option>
            <option value="name">Name A→Z</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-2">Name</th>
                <th>Domain</th>
                <th>Total</th>
                <th>Used</th>
                <th>Free</th>
                <th>Last Sync</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.data?.items.map((a) => (
                <tr key={a.id} className="border-b border-slate-100 hover:bg-slate-50">
                  <td className="py-2 font-medium">{a.display_name}</td>
                  <td>{a.domain}</td>
                  <td>{a.total_licenses}</td>
                  <td>{a.used_licenses ?? "—"}</td>
                  <td>
                    <span className={`badge ${freeColor(a.free_licenses)}`}>
                      {a.free_licenses ?? "—"}
                    </span>
                  </td>
                  <td className="text-xs text-slate-500">
                    {a.license_synced_at ? new Date(a.license_synced_at).toLocaleString() : "never"}
                  </td>
                  <td>
                    <span className={`badge ${a.status === "active" ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-700"}`}>
                      {a.status}
                    </span>
                  </td>
                  <td>
                    <button
                      onClick={() => syncOne.mutate(a.id)}
                      className="text-blue-600 hover:underline text-xs"
                      disabled={syncOne.isPending}
                    >
                      Sync
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && <div className="py-8 text-center text-slate-500">Loading...</div>}
      </div>
    </div>
  );
}
