import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { clientMutations, clients, orders } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import { usePermission } from "../hooks/usePermission";
import type { OrderStatus } from "../api/types";

const ORDER_BADGE: Record<OrderStatus, string> = {
  pending: "bg-bg-muted text-text-secondary border-border-base",
  provisioning: "bg-info-bg text-status-pending-text border-info/20",
  active: "bg-success-bg text-status-active-text border-success/20",
  partially_active: "bg-warning-bg text-status-warning-text border-warning/20",
  cancelled: "bg-bg-muted text-text-muted border-border-base",
  expired: "bg-danger-bg text-status-failed-text border-danger/20",
};

export default function ClientDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const perm = usePermission();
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

  if (client.isLoading) {
    return <div className="text-text-muted">Loading...</div>;
  }
  if (!client.data) {
    return <div className="text-text-muted">Not found</div>;
  }
  const c = client.data;

  return (
    <div className="flex flex-col gap-lg max-w-4xl">
      <Link
        to="/clients"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to clients
      </Link>

      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">
            {c.fullName}
          </h1>
          <p className="text-body text-text-secondary mt-1">{c.email}</p>
        </div>
        {perm.isAdmin && c.status !== "cancelled" && (
          <button
            className="btn-danger"
            onClick={() => {
              setDeleteError(null);
              setShowDelete(true);
            }}
          >
            <span className="material-symbols-outlined text-[18px]">delete</span>
            Delete client
          </button>
        )}
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <h2 className="text-h3 font-h3 text-text-primary mb-md">Client Info</h2>
        <dl className="grid grid-cols-2 gap-y-sm gap-x-lg">
          <Field label="Email" value={c.email} />
          <Field label="Company" value={c.companyName ?? "—"} />
          <Field label="Phone" value={c.phone ?? "—"} />
          <Field label="Status" value={c.status} />
        </dl>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="px-lg py-md border-b border-border-base flex items-center justify-between">
          <h2 className="text-h3 font-h3 text-text-primary">
            Orders ({ordersQuery.data?.total ?? 0})
          </h2>
          {perm.isSupport && (
            <Link
              to="/orders/new"
              className="text-label text-brand-primary hover:text-brand-primary-hover inline-flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-[16px]">add</span>
              New order
            </Link>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Order #</th>
                <th className="px-md py-sm font-medium">Plan</th>
                <th className="px-md py-sm font-medium text-right">Domains</th>
                <th className="px-md py-sm font-medium text-right">Seats</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Created</th>
                <th className="px-md py-sm font-medium">Renewal</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {ordersQuery.data?.items.map((o) => (
                <tr key={o.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm whitespace-nowrap">
                    <Link
                      to={`/orders/${o.id}`}
                      className="font-mono text-brand-primary hover:text-brand-primary-hover hover:underline"
                    >
                      {o.orderNumber}
                    </Link>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-caption text-text-muted">
                    {o.subscriptionType}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{o.domains.length}</td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{o.totalSeats}</td>
                  <td className="px-md py-sm whitespace-nowrap">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${ORDER_BADGE[o.status]}`}>
                      {o.status}
                    </span>
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-caption text-text-muted">
                    {new Date(o.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-caption text-text-muted">
                    {new Date(o.renewalDate).toLocaleDateString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {(ordersQuery.data?.items.length ?? 0) === 0 && !ordersQuery.isLoading && (
          <div className="py-xl text-center text-text-muted">No orders yet for this client.</div>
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
            <p className="mt-2 text-caption text-text-muted">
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
      <dt className="text-caption text-text-muted uppercase tracking-wider">{label}</dt>
      <dd className="text-body text-text-primary font-medium">{value}</dd>
    </>
  );
}
