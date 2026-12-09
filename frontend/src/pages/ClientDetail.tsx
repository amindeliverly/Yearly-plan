import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { clientMutations, clients, orders } from "../api/endpoints";
import BulkCancelOrders from "../components/BulkCancelOrders";
import ConfirmModal from "../components/ConfirmModal";
import PageHeader from "../components/PageHeader";
import StatCard from "../components/StatCard";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { formatDate, formatMoney } from "../lib/format";
import type { Client, OrderStatus } from "../api/types";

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

const CLIENT_TONE: Record<Client["status"], DotTone> = {
  active: "success",
  pending_cancel: "warning",
  // amber like a suspended order or pool: one color per status across the console
  suspended: "warning",
  transferred: "ink",
  cancelled: "neutral",
};

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

export default function ClientDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const perm = usePermission();
  const [showDelete, setShowDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [cancelAll, setCancelAll] = useState(false);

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
    return <div className="text-body text-text-muted">Loading client…</div>;
  }
  if (!client.data) {
    return <div className="text-body text-text-muted">Client not found</div>;
  }
  const c = client.data;
  // orders that can still be cancelled (Cancel all orders)
  const openOrders = (ordersQuery.data?.items ?? []).filter((o) => o.status !== "cancelled" && o.status !== "deleted");

  return (
    <div>
      <PageHeader
        back={{ to: "/clients", label: "Clients" }}
        title={c.fullName}
        subtitle={<span className="font-mono">{c.email}</span>}
        actions={
          perm.isAdmin && (
            <>
              {openOrders.length > 0 && (
                <button
                  className="btn-danger"
                  onClick={() => setCancelAll(true)}
                  title="Cancel every order of this client in Google: each pool comes back to us"
                >
                  Cancel all orders
                </button>
              )}
              {c.status !== "cancelled" && (
                <button
                  className="btn-danger"
                  onClick={() => {
                    setDeleteError(null);
                    setShowDelete(true);
                  }}
                >
                  Delete client
                </button>
              )}
            </>
          )
        }
      />

      <div className="flex flex-col gap-6">
        {summary.data && (
          <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <StatCard
                label="Active orders"
                value={summary.data.totals.activeOrders.toLocaleString("en-US")}
                hint={`of ${summary.data.totals.totalOrders.toLocaleString("en-US")} in total`}
              />
              <StatCard
                label="Active accounts"
                value={summary.data.totals.activeAccounts.toLocaleString("en-US")}
              />
              <StatCard
                label="MRR"
                value={formatMoney(summary.data.totals.mrr, summary.data.totals.currency)}
                hint={`Monthly, billed in ${summary.data.totals.currency}`}
              />
            </div>

            {(summary.data.alerts.pendingPayment > 0 ||
              summary.data.alerts.failedPayment > 0 ||
              summary.data.alerts.suspended > 0) && (
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-border-base bg-bg-surface px-5 py-3">
                <span className="text-label text-text-primary">Needs attention</span>
                {summary.data.alerts.pendingPayment > 0 && (
                  <StatusDot tone="warning" className="tabular-nums text-text-secondary">
                    {summary.data.alerts.pendingPayment} pending payment
                  </StatusDot>
                )}
                {summary.data.alerts.failedPayment > 0 && (
                  <StatusDot tone="danger" className="tabular-nums text-text-secondary">
                    {summary.data.alerts.failedPayment} failed payment
                  </StatusDot>
                )}
                {summary.data.alerts.suspended > 0 && (
                  <StatusDot tone="warning" className="tabular-nums text-text-secondary">
                    {summary.data.alerts.suspended} suspended
                  </StatusDot>
                )}
              </div>
            )}
          </>
        )}

        <section className="rounded-xl border border-border-base bg-bg-surface p-6">
          <h2 className="mb-4 text-h3 text-text-primary">Client info</h2>
          <dl className="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Email" value={<span className="font-mono">{c.email}</span>} />
            <Field label="Company" value={c.companyName ?? "—"} />
            <Field label="Phone" value={c.phone ?? "—"} />
            <Field
              label="Status"
              value={
                <span className="inline-flex items-center gap-1.5 align-top">
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[CLIENT_TONE[c.status] ?? "neutral"]}`} aria-hidden />
                  {humanize(c.status)}
                </span>
              }
            />
          </dl>
        </section>

        <section className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
          <div className="flex items-center justify-between gap-4 border-b border-border-base px-5 py-3">
            <h2 className="flex items-baseline gap-2 text-h3 text-text-primary">
              Orders
              <span className="text-body tabular-nums text-text-muted">
                {(ordersQuery.data?.total ?? 0).toLocaleString("en-US")}
              </span>
            </h2>
            {perm.isSupport && (
              <Link to="/orders/new" className="btn-secondary">
                New order
              </Link>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="dense-table w-full border-collapse text-left">
              <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
                <tr>
                  <th className={TH}>Order</th>
                  <th className={TH}>Plan</th>
                  <th className={`${TH} text-right`}>Domains</th>
                  <th className={`${TH} text-right`}>Seats</th>
                  <th className={TH}>Status</th>
                  <th className={TH}>Created</th>
                  <th className={TH}>Renewal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-base text-body text-text-primary">
                {ordersQuery.data?.items.map((o) => (
                  <tr key={o.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                    <td className={`${TD} whitespace-nowrap`}>
                      <Link
                        to={`/orders/${o.id}`}
                        className="font-mono font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                      >
                        {o.orderNumber}
                      </Link>
                    </td>
                    <td className={`${TD} whitespace-nowrap text-[13px] text-text-secondary`}>
                      {o.subscriptionType}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                      {o.domains.length.toLocaleString("en-US")}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                      {o.totalSeats.toLocaleString("en-US")}
                    </td>
                    <td className={`${TD} whitespace-nowrap`}>
                      <StatusDot tone={ORDER_TONE[o.status] ?? "neutral"}>{humanize(o.status)}</StatusDot>
                    </td>
                    <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                      {formatDate(o.createdAt)}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                      {formatDate(o.renewalDate)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(ordersQuery.data?.items.length ?? 0) === 0 && !ordersQuery.isLoading && (
            <div className="py-12 text-center text-body text-text-muted">No orders for this client yet</div>
          )}
        </section>
      </div>

      <BulkCancelOrders
        open={cancelAll}
        scope={{ clientId: c.id }}
        title={`Cancel every order of ${c.fullName}?`}
        requireText={c.email}
        onClose={() => setCancelAll(false)}
        onFinished={() => {
          qc.invalidateQueries({ queryKey: ["orders"] });
          qc.invalidateQueries({ queryKey: ["client", id] });
          qc.invalidateQueries({ queryKey: ["client-summary", id] });
        }}
      />

      <ConfirmModal
        open={showDelete}
        title={`Delete client ${c.fullName}?`}
        message={
          <>
            <p>
              The client is marked cancelled in this console. Their Google users and domains stay in
              Google until their orders are cancelled (Cancel all orders, or each order's page).
            </p>
            <p className="mt-2 text-caption text-text-muted">
              A client with active orders can't be deleted. Cancel those orders first.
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

function Field({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-caption text-text-muted">{label}</dt>
      <dd className="mt-1 truncate text-body text-text-primary">{value}</dd>
    </div>
  );
}
