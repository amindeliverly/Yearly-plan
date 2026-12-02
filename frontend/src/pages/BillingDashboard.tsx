import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { billing } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import type { OrderRow, OrderStatus } from "../api/types";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatMoney } from "../lib/format";

type Tab = "pending-bills" | "failed-payments" | "suspended";

interface Props {
  tab: Tab;
}

const TAB_CONFIG: Record<
  Tab,
  {
    title: string;
    subtitle: string;
    empty: string;
    fetch: () => Promise<{ items: OrderRow[] }>;
    showActions: ("reactivate" | "suspend" | "delete" | "markPaid")[];
    countdownColumn: boolean;
    failureColumn: boolean;
  }
> = {
  "pending-bills": {
    title: "Pending bills",
    subtitle: "Orders with an unpaid invoice, from Stripe or paid by hand",
    empty: "No unpaid invoices",
    fetch: billing.pendingBills,
    showActions: ["markPaid"],
    countdownColumn: false,
    failureColumn: false,
  },
  "failed-payments": {
    title: "Failed payments",
    subtitle: "Stripe renewals that are past due or failed for good",
    empty: "No failed payments",
    fetch: billing.failedPayments,
    showActions: [],
    countdownColumn: true,
    failureColumn: true,
  },
  suspended: {
    title: "Suspended accounts",
    subtitle: "Stripe orders delete themselves when the countdown ends; manual ones wait for staff",
    empty: "No suspended orders",
    fetch: billing.suspended,
    showActions: ["reactivate", "delete"],
    countdownColumn: true,
    failureColumn: false,
  },
};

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

function humanize(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function timeUntil(iso: string | null): string {
  if (!iso) return "—";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms < 0) return "Overdue";
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  if (days >= 1) return `${days}d ${hours}h`;
  if (hours >= 1) return `${hours}h`;
  return "<1h";
}

const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";
const ACTION = "text-[13px] font-medium transition-colors duration-150 ease-out disabled:pointer-events-none disabled:opacity-50";

export default function BillingDashboard({ tab }: Props) {
  const cfg = TAB_CONFIG[tab];
  const qc = useQueryClient();
  const perm = usePermission();

  const list = useQuery({
    queryKey: ["billing-tab", tab],
    queryFn: () => cfg.fetch(),
    refetchInterval: 30_000,
  });

  const reactivate = useMutation({
    mutationFn: (orderId: string) => billing.reactivate(orderId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["billing-tab"] }),
  });
  const suspend = useMutation({
    mutationFn: (orderId: string) => billing.suspend(orderId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["billing-tab"] }),
  });
  const lifecycleDelete = useMutation({
    mutationFn: (orderId: string) => billing.lifecycleDelete(orderId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["billing-tab"] }),
  });
  const markPaid = useMutation({
    mutationFn: (orderId: string) => billing.markManuallyPaid(orderId, true),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["billing-tab"] }),
  });

  const items = useMemo(() => list.data?.items ?? [], [list.data]);

  return (
    <div>
      <PageHeader title={cfg.title} subtitle={cfg.subtitle} />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className={TH}>Order</th>
                <th className={TH}>Client</th>
                <th className={TH}>Method</th>
                <th className={`${TH} text-right`}>Amount</th>
                <th className={TH}>Status</th>
                {cfg.countdownColumn && (
                  <th className={TH}>Auto-delete in</th>
                )}
                {cfg.failureColumn && (
                  <th className={TH}>Failure</th>
                )}
                {(cfg.showActions.length > 0 || perm.isAdmin) && (
                  <th className={`${TH} text-right`}>Actions</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {items.map((o) => {
                const total = o.costPerSeat
                  ? Number(o.costPerSeat) * o.totalSeats
                  : null;
                return (
                  <tr key={o.id} className="align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                    <td className={`${TD} whitespace-nowrap`}>
                      <Link
                        to={`/orders/${o.id}`}
                        className="font-mono font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                      >
                        {o.orderNumber}
                      </Link>
                    </td>
                    <td className={TD}>
                      <Link
                        to={`/clients/${o.client.id}`}
                        className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                      >
                        {o.client.fullName}
                      </Link>
                      <div className="font-mono text-caption text-text-muted">{o.client.email}</div>
                    </td>
                    <td className={`${TD} whitespace-nowrap text-[13px] text-text-secondary`}>
                      {humanize(o.paymentMethod)}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-right tabular-nums`}>
                      {total !== null ? formatMoney(total, o.currency) : <span className="text-text-muted">—</span>}
                    </td>
                    <td className={`${TD} whitespace-nowrap`}>
                      <StatusDot tone={ORDER_TONE[o.status] ?? "neutral"}>{humanize(o.status)}</StatusDot>
                    </td>
                    {cfg.countdownColumn && (
                      <td className={`${TD} whitespace-nowrap`}>
                        {o.paymentMethod === "stripe" ? (
                          <span
                            className={`text-[13px] tabular-nums ${
                              o.scheduledDeleteAt &&
                              new Date(o.scheduledDeleteAt).getTime() - Date.now() <
                                86_400_000
                                ? "font-medium text-status-failed-text"
                                : "text-text-secondary"
                            }`}
                          >
                            {timeUntil(o.scheduledDeleteAt)}
                          </span>
                        ) : (
                          <span className="text-[13px] text-text-muted">Manual</span>
                        )}
                      </td>
                    )}
                    {cfg.failureColumn && (
                      <td className={`${TD} text-[13px] text-text-muted`}>
                        {/* stripePayment info not always on OrderRow — leave for future */}
                        —
                      </td>
                    )}
                    {(cfg.showActions.length > 0 || perm.isAdmin) && (
                      <td className={`${TD} whitespace-nowrap text-right`}>
                        <div className="inline-flex items-center gap-4">
                          {cfg.showActions.includes("markPaid") &&
                            o.paymentMethod === "manual" &&
                            perm.isSupport && (
                              <button
                                className={`${ACTION} text-text-primary hover:text-brand-primary`}
                                onClick={() => markPaid.mutate(o.id)}
                                disabled={markPaid.isPending}
                              >
                                Mark paid
                              </button>
                            )}
                          {cfg.showActions.includes("reactivate") && perm.isAdmin && (
                            <button
                              className={`${ACTION} text-text-primary hover:text-brand-primary`}
                              onClick={() => reactivate.mutate(o.id)}
                              disabled={reactivate.isPending}
                            >
                              Reactivate
                            </button>
                          )}
                          {cfg.showActions.includes("suspend") &&
                            o.paymentMethod === "manual" &&
                            perm.isAdmin && (
                              <button
                                className={`${ACTION} text-text-primary hover:text-brand-primary`}
                                onClick={() => suspend.mutate(o.id)}
                                disabled={suspend.isPending}
                              >
                                Suspend
                              </button>
                            )}
                          {cfg.showActions.includes("delete") && perm.isAdmin && (
                            <button
                              className={`${ACTION} text-status-failed-text hover:text-danger`}
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Delete order ${o.orderNumber} for good? Its users and domains are removed from Google.`,
                                  )
                                ) {
                                  lifecycleDelete.mutate(o.id);
                                }
                              }}
                              disabled={lifecycleDelete.isPending}
                            >
                              Delete now
                            </button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-12 text-center text-body text-text-muted">Loading orders…</div>
        )}
        {!list.isLoading && items.length === 0 && (
          <div className="flex items-center justify-center gap-2 py-12 text-body text-text-muted">
            <span className="material-symbols-outlined" aria-hidden>
              check_circle
            </span>
            {cfg.empty}
          </div>
        )}
      </div>
    </div>
  );
}
