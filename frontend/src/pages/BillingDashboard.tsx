import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { billing } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import type { OrderRow } from "../api/types";

type Tab = "pending-bills" | "failed-payments" | "suspended";

interface Props {
  tab: Tab;
}

const TAB_CONFIG: Record<
  Tab,
  {
    title: string;
    subtitle: string;
    icon: string;
    fetch: () => Promise<{ items: OrderRow[] }>;
    showActions: ("reactivate" | "suspend" | "delete" | "markPaid")[];
    countdownColumn: boolean;
    failureColumn: boolean;
  }
> = {
  "pending-bills": {
    title: "Pending Bills",
    subtitle: "Orders with unpaid invoices (both Stripe-unpaid and manual-unpaid).",
    icon: "schedule",
    fetch: billing.pendingBills,
    showActions: ["markPaid"],
    countdownColumn: false,
    failureColumn: false,
  },
  "failed-payments": {
    title: "Failed Payments",
    subtitle: "Stripe renewal failures — past-due or terminal failures.",
    icon: "credit_card_off",
    fetch: billing.failedPayments,
    showActions: [],
    countdownColumn: true,
    failureColumn: true,
  },
  suspended: {
    title: "Suspended Accounts",
    subtitle:
      "Orders currently suspended. Stripe ones show countdown to auto-delete; manual ones need staff action.",
    icon: "block",
    fetch: billing.suspended,
    showActions: ["reactivate", "delete"],
    countdownColumn: true,
    failureColumn: false,
  },
};

function timeUntil(iso: string | null): string {
  if (!iso) return "—";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms < 0) return "overdue";
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  if (days >= 1) return `${days}d ${hours}h`;
  if (hours >= 1) return `${hours}h`;
  return "<1h";
}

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
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight flex items-center gap-sm">
          <span className="material-symbols-outlined text-[28px]">{cfg.icon}</span>
          {cfg.title}
        </h1>
        <p className="text-body text-text-secondary mt-1">{cfg.subtitle}</p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Order #</th>
                <th className="px-md py-sm font-medium">Client</th>
                <th className="px-md py-sm font-medium">Method</th>
                <th className="px-md py-sm font-medium text-right">Amount</th>
                <th className="px-md py-sm font-medium">Status</th>
                {cfg.countdownColumn && (
                  <th className="px-md py-sm font-medium">Auto-delete in</th>
                )}
                {cfg.failureColumn && (
                  <th className="px-md py-sm font-medium">Failure</th>
                )}
                {(cfg.showActions.length > 0 || perm.isAdmin) && (
                  <th className="px-md py-sm font-medium text-right">Actions</th>
                )}
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {items.map((o) => {
                const total = o.costPerSeat
                  ? Number(o.costPerSeat) * o.totalSeats
                  : null;
                return (
                  <tr key={o.id} className="hover:bg-bg-app transition-colors align-top">
                    <td className="px-md py-sm whitespace-nowrap">
                      <Link
                        to={`/orders/${o.id}`}
                        className="font-mono text-brand-primary hover:text-brand-primary-hover hover:underline"
                      >
                        {o.orderNumber}
                      </Link>
                    </td>
                    <td className="px-md py-sm">
                      <Link
                        to={`/clients/${o.client.id}`}
                        className="font-medium text-text-primary hover:text-brand-primary hover:underline"
                      >
                        {o.client.fullName}
                      </Link>
                      <div className="text-caption text-text-muted">{o.client.email}</div>
                    </td>
                    <td className="px-md py-sm">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
                          o.paymentMethod === "stripe"
                            ? "bg-info-bg text-status-pending-text border-info/20"
                            : "bg-bg-muted text-text-secondary border-border-base"
                        }`}
                      >
                        {o.paymentMethod}
                      </span>
                    </td>
                    <td className="px-md py-sm whitespace-nowrap text-right">
                      {total !== null
                        ? `${o.currency} ${total.toFixed(2)}`
                        : "—"}
                    </td>
                    <td className="px-md py-sm">
                      <span className="inline-flex items-center px-2 py-0.5 rounded text-caption border bg-warning-bg text-status-warning-text border-warning/20">
                        {o.status}
                      </span>
                    </td>
                    {cfg.countdownColumn && (
                      <td className="px-md py-sm">
                        {o.paymentMethod === "stripe" ? (
                          <span
                            className={`text-caption ${
                              o.scheduledDeleteAt &&
                              new Date(o.scheduledDeleteAt).getTime() - Date.now() <
                                86_400_000
                                ? "text-status-failed-text font-medium"
                                : "text-text-muted"
                            }`}
                          >
                            {timeUntil(o.scheduledDeleteAt)}
                          </span>
                        ) : (
                          <span className="text-caption text-text-muted">manual</span>
                        )}
                      </td>
                    )}
                    {cfg.failureColumn && (
                      <td className="px-md py-sm text-caption text-status-failed-text">
                        {/* stripePayment info not always on OrderRow — leave for future */}
                        —
                      </td>
                    )}
                    {(cfg.showActions.length > 0 || perm.isAdmin) && (
                      <td className="px-md py-sm text-right">
                        <div className="inline-flex items-center gap-sm">
                          {cfg.showActions.includes("markPaid") &&
                            o.paymentMethod === "manual" &&
                            perm.isSupport && (
                              <button
                                className="text-caption text-brand-primary hover:text-brand-primary-hover hover:underline"
                                onClick={() => markPaid.mutate(o.id)}
                                disabled={markPaid.isPending}
                              >
                                Mark paid
                              </button>
                            )}
                          {cfg.showActions.includes("reactivate") && perm.isAdmin && (
                            <button
                              className="text-caption text-status-active-text hover:underline"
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
                                className="text-caption text-status-warning-text hover:underline"
                                onClick={() => suspend.mutate(o.id)}
                                disabled={suspend.isPending}
                              >
                                Suspend
                              </button>
                            )}
                          {cfg.showActions.includes("delete") && perm.isAdmin && (
                            <button
                              className="text-caption text-danger hover:underline"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    `Permanently delete order ${o.orderNumber}? Users + domains will be removed from Google.`,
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
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && items.length === 0 && (
          <div className="py-xl text-center text-text-muted">
            <span className="material-symbols-outlined text-[32px] block mb-2">check_circle</span>
            All clear — nothing in this list.
          </div>
        )}
      </div>
    </div>
  );
}
