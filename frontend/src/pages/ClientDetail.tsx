import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { clientMutations, clients, orders } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import type { OrderStatus } from "../api/types";

const ORDER_BADGE: Record<OrderStatus, string> = {
  pending: "bg-slate-100 text-slate-700",
  provisioning: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  partially_active: "bg-amber-100 text-amber-800",
  cancelled: "bg-slate-100 text-slate-500",
  expired: "bg-orange-100 text-orange-800",
};

export default function ClientDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [showDelete, setShowDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const client = useQuery({
    queryKey: ["client", id],
    queryFn: () => clients.get(id!),
  });
  const ordersQuery = useQuery({
    queryKey: ["orders", "by-client", id],
    queryFn: () => orders.list({ clientId: id!, limit: 100 }),
  });

  const deleteClient = useMutation({
    mutationFn: () => clientMutations.softDelete(id!),
    onSuccess: () => {
      setShowDelete(false);
      qc.invalidateQueries({ queryKey: ["clients"] });
      navigate("/clients");
    },
    onError: (err: { response?: { status?: number; data?: { message?: string } }; message: string }) => {
      setDeleteError(err.response?.data?.message ?? err.message);
    },
  });

  if (client.isLoading) return <div>Loading...</div>;
  if (!client.data) return <div>Not found</div>;
  const c = client.data;

  return (
    <div className="max-w-4xl">
      <Link to="/clients" className="text-blue-600 text-sm hover:underline">← Back to clients</Link>
      <div className="flex items-baseline justify-between mt-2 mb-6">
        <h1 className="text-2xl font-semibold">{c.fullName}</h1>
        {c.status !== "cancelled" && (
          <button
            className="btn-danger text-sm"
            onClick={() => {
              setDeleteError(null);
              setShowDelete(true);
            }}
          >
            Delete client
          </button>
        )}
      </div>

      <div className="card mb-6">
        <h2 className="text-lg font-semibold mb-3">Client Info</h2>
        <dl className="grid grid-cols-2 gap-y-2 gap-x-6 text-sm">
          <Field label="Email" value={c.email} />
          <Field label="Company" value={c.companyName ?? "—"} />
          <Field label="Phone" value={c.phone ?? "—"} />
          <Field label="Status" value={c.status} />
        </dl>
      </div>

      <div className="card">
        <div className="flex items-baseline justify-between mb-3">
          <h2 className="text-lg font-semibold">
            Orders ({ordersQuery.data?.total ?? 0})
          </h2>
          <Link to="/orders/new" className="text-blue-600 text-sm hover:underline">+ New order</Link>
        </div>
        <table className="w-full text-sm">
          <thead className="text-left text-slate-500 border-b border-slate-200">
            <tr>
              <th className="py-2">Order #</th>
              <th>Plan</th>
              <th>Domains</th>
              <th>Seats</th>
              <th>Status</th>
              <th>Created</th>
              <th>Renewal</th>
            </tr>
          </thead>
          <tbody>
            {ordersQuery.data?.items.map((o) => (
              <tr key={o.id} className="border-b border-slate-100 hover:bg-slate-50">
                <td className="py-2 font-mono">
                  <Link to={`/orders/${o.id}`} className="text-blue-600 hover:underline">
                    {o.orderNumber}
                  </Link>
                </td>
                <td className="text-xs">{o.subscriptionType}</td>
                <td className="text-xs">{o.domains.length}</td>
                <td>{o.totalSeats}</td>
                <td>
                  <span className={`badge ${ORDER_BADGE[o.status]}`}>{o.status}</span>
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
        {(ordersQuery.data?.items.length ?? 0) === 0 && !ordersQuery.isLoading && (
          <div className="py-8 text-center text-slate-500">No orders yet for this client.</div>
        )}
      </div>

      <ConfirmModal
        open={showDelete}
        title={`Delete client "${c.fullName}"?`}
        message={
          <>
            <p>
              The client will be marked <strong>cancelled</strong> in our system. This does NOT delete
              their existing Google users or domains — those must be cancelled separately at the order level.
            </p>
            <p className="mt-2 text-xs text-slate-500">
              If the client has active orders, the request will be rejected — cancel the orders first.
            </p>
          </>
        }
        confirmLabel="Delete client"
        busy={deleteClient.isPending}
        errorMessage={deleteError}
        onConfirm={() => deleteClient.mutate()}
        onClose={() => setShowDelete(false)}
      />
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-slate-500">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </>
  );
}
