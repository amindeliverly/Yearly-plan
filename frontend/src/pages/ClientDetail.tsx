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
  suspended: "bg-warning-bg text-status-warning-text border-warning/20",
  pending_delete: "bg-danger-bg text-status-failed-text border-danger/20",
  deleted: "bg-bg-muted text-text-muted border-border-base",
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
  const summary = useQuery({
    queryKey: ["client-summary", id],
    queryFn: () => clients.summary(id!),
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

      {summary.data && (
        <>
          <div className="grid grid-cols-4 gap-md">
            <div className="bg-bg-surface border border-border-base rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-text-muted">
                Active Orders
              </div>
              <div className="text-h2 font-display mt-1 text-text-primary">
                {summary.data.totals.activeOrders}
                <span className="text-caption text-text-muted ml-1">
                  / {summary.data.totals.totalOrders} total
                </span>
              </div>
            </div>
            <div className="bg-bg-surface border border-border-base rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-text-muted">
                Active Accounts
              </div>
              <div className="text-h2 font-display mt-1 text-text-primary">
                {summary.data.totals.activeAccounts}
              </div>
            </div>
            <div className="bg-success-bg border border-success/20 rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-status-active-text flex items-center gap-1">
                <span className="material-symbols-outlined text-[14px]">attach_money</span>
                MRR
              </div>
              <div className="text-h2 font-display mt-1 text-status-active-text">
                {summary.data.totals.currency} {summary.data.totals.mrr.toFixed(2)}
              </div>
            </div>
            <div className="bg-bg-surface border border-border-base rounded-lg p-md shadow-sm">
              <div className="text-caption uppercase tracking-wider text-text-muted">Currency</div>
              <div className="text-h2 font-display mt-1 text-text-primary">
                {summary.data.totals.currency}
              </div>
            </div>
          </div>

          {(summary.data.alerts.pendingPayment > 0 ||
            summary.data.alerts.failedPayment > 0 ||
            summary.data.alerts.suspended > 0) && (
            <div className="bg-warning-bg border border-warning/20 rounded-xl shadow-sm p-md flex flex-wrap items-center gap-md">
              <span className="material-symbols-outlined text-[24px] text-status-warning-text">
                warning
              </span>
              <div className="flex flex-wrap gap-md text-body">
                {summary.data.alerts.pendingPayment > 0 && (
                  <div className="flex items-center gap-1">
                    <span className="font-semibold text-status-warning-text">
                      {summary.data.alerts.pendingPayment}
                    </span>
                    <span className="text-text-secondary">pending payment</span>
                  </div>
                )}
                {summary.data.alerts.failedPayment > 0 && (
                  <div className="flex items-center gap-1">
                    <span className="font-semibold text-status-failed-text">
                      {summary.data.alerts.failedPayment}
                    </span>
                    <span className="text-text-secondary">failed payment</span>
                  </div>
                )}
                {summary.data.alerts.suspended > 0 && (
                  <div className="flex items-center gap-1">
                    <span className="font-semibold text-status-failed-text">
                      {summary.data.alerts.suspended}
                    </span>
                    <span className="text-text-secondary">suspended</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}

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
          <table className="w-full text-left border-collapse dense-table">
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
