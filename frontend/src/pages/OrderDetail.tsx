import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { billing, orders } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import { usePermission } from "../hooks/usePermission";
import type { DomainVerifyStatus, OrderDomainStatus, OrderStatus, OrderUserStatus } from "../api/types";
import type { OrderBilling } from "../api/endpoints";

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

const DOMAIN_BADGE: Record<OrderDomainStatus, string> = {
  pending_provision: "bg-bg-muted text-text-secondary border-border-base",
  provisioning: "bg-info-bg text-status-pending-text border-info/20",
  active: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
  cancelled: "bg-bg-muted text-text-muted border-border-base",
};

const USER_BADGE: Record<OrderUserStatus, string> = {
  pending: "bg-bg-muted text-text-secondary border-border-base",
  active: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
  deleted: "bg-bg-muted text-text-muted border-border-base",
};

const VERIFY_BADGE: Record<DomainVerifyStatus, string> = {
  unverified: "bg-bg-muted text-text-secondary border-border-base",
  pending_dns: "bg-warning-bg text-status-warning-text border-warning/20",
  verifying: "bg-info-bg text-status-pending-text border-info/20",
  verified: "bg-success-bg text-status-active-text border-success/20",
  failed: "bg-danger-bg text-status-failed-text border-danger/20",
};

export default function OrderDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const perm = usePermission();

  const order = useQuery({
    queryKey: ["order", id],
    queryFn: () => orders.get(id!),
    refetchInterval: (q) => {
      const status = (q.state.data as { status?: string } | undefined)?.status;
      return status === "provisioning" ? 3000 : false;
    },
  });

  const verify = useMutation({
    mutationFn: (domainId: string) => orders.verifyDomain(domainId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  const regenerate = useMutation({
    mutationFn: (domainId: string) => orders.regenerateToken(domainId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  const retry = useMutation({
    mutationFn: () => orders.retry(id!),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  const [cancelKind, setCancelKind] = useState<
    | { kind: "order" }
    | { kind: "domain"; id: string; domain: string; userCount: number }
    | { kind: "domains-bulk"; ids: string[]; count: number }
    | { kind: "user"; id: string; email: string }
    | null
  >(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [selectedDomainIds, setSelectedDomainIds] = useState<Set<string>>(new Set());
  const toggleDomain = (domainId: string) =>
    setSelectedDomainIds((prev) => {
      const next = new Set(prev);
      if (next.has(domainId)) next.delete(domainId);
      else next.add(domainId);
      return next;
    });

  const cancelOrder = useMutation({
    mutationFn: () => orders.cancelOrder(id!),
    onSuccess: () => {
      setCancelKind(null);
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });
  const cancelDomain = useMutation({
    mutationFn: (domainId: string) => orders.cancelDomain(domainId),
    onSuccess: () => {
      setCancelKind(null);
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });
  const cancelSelectedDomains = useMutation({
    mutationFn: async (ids: string[]) => {
      const results = await Promise.allSettled(ids.map((did) => orders.cancelDomain(did)));
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed > 0) throw new Error(`${failed} of ${ids.length} domain(s) failed to cancel.`);
    },
    onSuccess: () => {
      setCancelKind(null);
      setSelectedDomainIds(new Set());
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });
  const cancelUser = useMutation({
    mutationFn: (userId: string) => orders.cancelUser(userId),
    onSuccess: () => {
      setCancelKind(null);
      qc.invalidateQueries({ queryKey: ["order", id] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setCancelError(err.response?.data?.message ?? err.message),
  });

  if (order.isLoading) return <div className="text-text-muted">Loading...</div>;
  if (!order.data) return <div className="text-text-muted">Not found</div>;
  const o = order.data;

  return (
    <div className="flex flex-col gap-lg">
      <Link
        to="/orders"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to orders
      </Link>

      <div className="flex items-end justify-between">
        <div className="flex items-center gap-md">
          <h1 className="text-display font-display font-mono text-text-primary tracking-tight">
            {o.orderNumber}
          </h1>
          <span className={`inline-flex items-center px-3 py-1 rounded text-label border ${ORDER_BADGE[o.status]}`}>
            {o.status}
          </span>
        </div>
        <div className="flex gap-sm">
          {perm.isAdmin && o.status === "partially_active" && (
            <button
              className="btn-secondary"
              onClick={() => retry.mutate()}
              disabled={retry.isPending}
            >
              <span className={`material-symbols-outlined text-[18px] ${retry.isPending ? "spinner" : ""}`}>
                refresh
              </span>
              {retry.isPending ? "Retrying..." : "Retry failed users"}
            </button>
          )}
          {perm.isAdmin && o.status !== "cancelled" && (
            <button
              className="btn-danger"
              onClick={() => {
                setCancelError(null);
                setCancelKind({ kind: "order" });
              }}
            >
              <span className="material-symbols-outlined text-[18px]">cancel</span>
              Cancel Order
            </button>
          )}
        </div>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <h2 className="text-h3 font-h3 text-text-primary mb-md">Order Info</h2>
        <dl className="grid grid-cols-2 gap-y-sm gap-x-lg">
          <Row k="Client">
            <Link
              to={`/clients/${o.client.id}`}
              className="text-brand-primary hover:text-brand-primary-hover hover:underline"
            >
              {o.client.fullName}
            </Link>
            <span className="text-text-muted"> ({o.client.email})</span>
          </Row>
          <Row k="Plan">{o.subscriptionType}</Row>
          <Row k="Total seats">{o.totalSeats}</Row>
          <Row k="Billing">{o.billingCycle}</Row>
          <Row k="Cost / seat">{o.costPerSeat ? `${o.currency} ${o.costPerSeat}` : "—"}</Row>
          <Row k="Created">{new Date(o.createdAt).toLocaleString()}</Row>
          <Row k="Start">{new Date(o.startDate).toLocaleDateString()}</Row>
          <Row k="Renewal">{new Date(o.renewalDate).toLocaleDateString()}</Row>
        </dl>
      </div>

      <BillingCard orderId={o.id} />

      <DnsRecordsBlock domains={o.domains} orderNumber={o.orderNumber} />

      <div className="flex items-center justify-between">
        <h2 className="text-h3 font-h3 text-text-primary">Domains & Users</h2>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => downloadOrderUsersCsv(o)}
          disabled={
            !o.domains.some((d) =>
              d.users.some((u) => u.status !== "deleted"),
            )
          }
        >
          <span className="material-symbols-outlined text-[18px]">download</span>
          Download users CSV
        </button>
      </div>
      {perm.isAdmin && selectedDomainIds.size > 0 && (
        <div className="sticky top-2 z-10 flex items-center justify-between gap-md bg-brand-primary/10 border border-brand-primary/30 rounded-lg px-md py-sm shadow-sm">
          <span className="text-body text-text-primary font-medium">
            {selectedDomainIds.size} domain{selectedDomainIds.size === 1 ? "" : "s"} selected
          </span>
          <div className="flex items-center gap-sm">
            <button className="btn-secondary text-caption" onClick={() => setSelectedDomainIds(new Set())}>
              Clear
            </button>
            <button
              className="btn-danger text-caption"
              onClick={() => {
                setCancelError(null);
                setCancelKind({
                  kind: "domains-bulk",
                  ids: [...selectedDomainIds],
                  count: selectedDomainIds.size,
                });
              }}
            >
              <span className="material-symbols-outlined text-[16px]">cancel</span>
              Cancel selected domains
            </button>
          </div>
        </div>
      )}
      <div className="flex flex-col gap-md">
        {o.domains.map((d) => (
          <div key={d.id} className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
            <div className="flex items-center gap-sm flex-wrap">
              {perm.isAdmin && d.status !== "cancelled" && (
                <input
                  type="checkbox"
                  className="w-4 h-4 accent-brand-primary cursor-pointer"
                  checked={selectedDomainIds.has(d.id)}
                  onChange={() => toggleDomain(d.id)}
                  title="Select for bulk cancel"
                />
              )}
              <h3 className="font-mono font-semibold text-text-primary">{d.domain}</h3>
              <span className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${DOMAIN_BADGE[d.status]}`}>
                {d.status}
              </span>
              <span className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${VERIFY_BADGE[d.verificationStatus]}`}>
                {d.verificationStatus.replace("_", " ")}
              </span>
              <span className="text-caption text-text-muted ml-auto">
                {d.adminAccount?.displayName ?? "(no admin)"} · {d.users.length} user{d.users.length === 1 ? "" : "s"}
              </span>
              {perm.isAdmin && d.status !== "cancelled" && (
                <button
                  className="text-caption text-danger hover:underline inline-flex items-center gap-1"
                  onClick={() => {
                    setCancelError(null);
                    setCancelKind({
                      kind: "domain",
                      id: d.id,
                      domain: d.domain,
                      userCount: d.users.filter((u) => u.status !== "deleted").length,
                    });
                  }}
                >
                  <span className="material-symbols-outlined text-[14px]">cancel</span>
                  Cancel domain
                </button>
              )}
            </div>

            {d.verificationStatus !== "verified" && d.verificationToken && (
              <div className="bg-warning-bg border border-warning/20 rounded-lg p-md mt-md text-body">
                <div className="text-label font-medium text-status-warning-text mb-1 flex items-center gap-1">
                  <span className="material-symbols-outlined text-[16px]">warning</span>
                  DNS verification required
                </div>
                <p className="text-status-warning-text mb-sm text-caption">
                  Send this TXT record to the client. They must add it at their DNS provider for <code className="font-mono">{d.domain}</code>:
                </p>
                <div className="bg-bg-surface border border-warning/30 rounded p-sm font-mono text-caption space-y-1">
                  <div><span className="text-text-muted">Host:</span> @ &nbsp; <span className="text-text-muted">Type:</span> TXT</div>
                  <div><span className="text-text-muted">Value:</span> <span className="select-all break-all">{d.verificationToken}</span></div>
                </div>
                {d.verifyLastError && (
                  <div className="text-status-failed-text text-caption mt-sm">
                    Last attempt: {d.verifyLastError}
                  </div>
                )}
                <div className="flex gap-sm mt-sm">
                  {perm.isSupport && (
                    <button
                      className="btn-primary"
                      onClick={() => verify.mutate(d.id)}
                      disabled={verify.isPending}
                    >
                      <span className={`material-symbols-outlined text-[16px] ${verify.isPending ? "spinner" : ""}`}>
                        {verify.isPending ? "sync" : "verified"}
                      </span>
                      {verify.isPending ? "Verifying..." : "Verify Now"}
                    </button>
                  )}
                  {perm.isSupport && (
                    <button
                      className="btn-secondary"
                      onClick={() => regenerate.mutate(d.id)}
                      disabled={regenerate.isPending}
                    >
                      <span className="material-symbols-outlined text-[16px]">refresh</span>
                      Regenerate token
                    </button>
                  )}
                  <button
                    className="btn-secondary"
                    onClick={() => navigator.clipboard.writeText(d.verificationToken!)}
                  >
                    <span className="material-symbols-outlined text-[16px]">content_copy</span>
                    Copy token
                  </button>
                </div>
              </div>
            )}

            <div className="mt-md overflow-x-auto">
              <table className="w-full text-left border-collapse dense-table">
                <thead className="bg-bg-muted text-label text-text-secondary">
                  <tr>
                    <th className="px-sm py-sm font-medium">Email</th>
                    <th className="px-sm py-sm font-medium">Name</th>
                    <th className="px-sm py-sm font-medium">Status</th>
                    <th className="px-sm py-sm font-medium">Provisioned</th>
                    <th className="px-sm py-sm font-medium">Temp Password</th>
                    <th className="px-sm py-sm font-medium">Error</th>
                    <th className="px-sm py-sm font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="text-body text-text-primary divide-y divide-border-base">
                  {d.users.map((u) => (
                    <tr key={u.id} className="hover:bg-bg-app transition-colors">
                      <td className="px-sm py-sm font-mono text-caption">
                        {u.email}
                        {u.isWorkspaceAdmin && (
                          <span
                            title="Google super-admin — this user manages the domain in admin.google.com"
                            className="ml-2 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold border bg-brand-primary/10 text-brand-primary border-brand-primary/20 align-middle"
                          >
                            <span className="material-symbols-outlined text-[12px]">shield_person</span>
                            Admin
                          </span>
                        )}
                      </td>
                      <td className="px-sm py-sm text-caption">{u.fullName}</td>
                      <td className="px-sm py-sm">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${USER_BADGE[u.status]}`}>
                          {u.status}
                        </span>
                      </td>
                      <td className="px-sm py-sm text-caption text-text-muted">
                        {u.provisionedAt ? new Date(u.provisionedAt).toLocaleDateString() : "—"}
                      </td>
                      <td className="px-sm py-sm text-caption">
                        {u.tempPassword ? (
                          <span className="select-all font-mono">{u.tempPassword}</span>
                        ) : (
                          <span className="text-text-muted">—</span>
                        )}
                      </td>
                      <td className="px-sm py-sm text-caption text-status-failed-text truncate max-w-xs">
                        {u.errorMessage ?? ""}
                      </td>
                      <td className="px-sm py-sm text-right">
                        {perm.isSupport && (u.status === "active" || u.status === "failed") ? (
                          <button
                            className="text-caption text-danger hover:underline inline-flex items-center gap-1"
                            onClick={() => {
                              setCancelError(null);
                              setCancelKind({ kind: "user", id: u.id, email: u.email });
                            }}
                          >
                            Cancel
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>

      <ConfirmModal
        open={cancelKind?.kind === "order"}
        title={`Cancel order ${o.orderNumber}?`}
        message={
          <>
            <p>This will <strong>delete every user</strong> across all domains, free their licenses, and remove every domain from each admin pool. This cannot be undone.</p>
            <p className="mt-2">
              {o.domains.length} domain{o.domains.length === 1 ? "" : "s"} ·{" "}
              {o.totalSeats} seat{o.totalSeats === 1 ? "" : "s"}
            </p>
          </>
        }
        confirmLabel="Cancel entire order"
        requireText={o.orderNumber}
        busy={cancelOrder.isPending}
        errorMessage={cancelError}
        onConfirm={() => cancelOrder.mutate()}
        onClose={() => setCancelKind(null)}
      />

      <ConfirmModal
        open={cancelKind?.kind === "domain"}
        title={cancelKind?.kind === "domain" ? `Cancel domain ${cancelKind.domain}?` : ""}
        message={
          cancelKind?.kind === "domain" && (
            <p>
              All <strong>{cancelKind.userCount} active user{cancelKind.userCount === 1 ? "" : "s"}</strong> on this
              domain will be deleted from Google, their licenses freed, and the domain itself
              removed from the admin pool. Cannot be undone.
            </p>
          )
        }
        confirmLabel="Cancel domain"
        requireText={cancelKind?.kind === "domain" ? cancelKind.domain : undefined}
        busy={cancelDomain.isPending}
        errorMessage={cancelError}
        onConfirm={() => {
          if (cancelKind?.kind === "domain") cancelDomain.mutate(cancelKind.id);
        }}
        onClose={() => setCancelKind(null)}
      />

      <ConfirmModal
        open={cancelKind?.kind === "domains-bulk"}
        title={
          cancelKind?.kind === "domains-bulk"
            ? `Cancel ${cancelKind.count} domain${cancelKind.count === 1 ? "" : "s"}?`
            : ""
        }
        message={
          cancelKind?.kind === "domains-bulk" && (
            <p>
              All active users on the{" "}
              <strong>
                {cancelKind.count} selected domain{cancelKind.count === 1 ? "" : "s"}
              </strong>{" "}
              will be deleted from Google, their licenses freed, and each domain removed from its
              admin pool. Cannot be undone.
            </p>
          )
        }
        confirmLabel="Cancel selected domains"
        busy={cancelSelectedDomains.isPending}
        errorMessage={cancelError}
        onConfirm={() => {
          if (cancelKind?.kind === "domains-bulk") cancelSelectedDomains.mutate(cancelKind.ids);
        }}
        onClose={() => setCancelKind(null)}
      />

      <ConfirmModal
        open={cancelKind?.kind === "user"}
        title="Cancel this user?"
        message={
          cancelKind?.kind === "user" && (
            <p>
              <strong>{cancelKind.email}</strong> will be deleted from Google and their license freed.
              Cannot be undone.
            </p>
          )
        }
        confirmLabel="Cancel user"
        busy={cancelUser.isPending}
        errorMessage={cancelError}
        onConfirm={() => {
          if (cancelKind?.kind === "user") cancelUser.mutate(cancelKind.id);
        }}
        onClose={() => setCancelKind(null)}
      />
    </div>
  );
}

function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

interface DownloadableOrder {
  orderNumber: string;
  domains: Array<{
    domain: string;
    users: Array<{
      email: string;
      fullName: string;
      status: OrderUserStatus;
      tempPassword: string | null;
      provisionedAt: string | null;
    }>;
  }>;
}

function downloadOrderUsersCsv(o: DownloadableOrder) {
  const header = "domain,email,full_name,password,status,provisioned_at";
  const rows = o.domains
    .flatMap((d) =>
      d.users
        .filter((u) => u.status !== "deleted")
        .map((u) =>
          [
            d.domain,
            u.email,
            u.fullName,
            u.tempPassword ?? "",
            u.status,
            u.provisionedAt ?? "",
          ]
            .map(csvEscape)
            .join(","),
        ),
    )
    .join("\n");

  const blob = new Blob([header + "\n" + rows + "\n"], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${o.orderNumber}-users.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-caption text-text-muted uppercase tracking-wider">{k}</dt>
      <dd className="text-body text-text-primary">{children}</dd>
    </>
  );
}

interface DomainWithToken {
  domain: string;
  verificationToken: string | null;
  verificationStatus: string;
}

function DnsRecordsBlock({
  domains,
  orderNumber,
}: {
  domains: DomainWithToken[];
  orderNumber: string;
}) {
  const records = domains.filter(
    (d) => d.verificationToken && d.verificationStatus !== "verified",
  );
  if (records.length === 0) return null;

  const text = records
    .map(
      (d) =>
        `Domain: ${d.domain}\n  Host: @\n  Type: TXT\n  Value: ${d.verificationToken}\n`,
    )
    .join("\n");

  const csv =
    "domain,host,type,value\n" +
    records
      .map((d) => `${d.domain},@,TXT,"${d.verificationToken}"`)
      .join("\n");

  const copy = async () => {
    await navigator.clipboard.writeText(text);
    alert(`Copied ${records.length} TXT record${records.length === 1 ? "" : "s"} to clipboard.`);
  };

  const download = () => {
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${orderNumber}-dns-verification.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="bg-warning-bg border border-warning/20 rounded-xl shadow-sm p-lg">
      <div className="flex items-baseline justify-between mb-md">
        <h2 className="text-h3 font-h3 text-status-warning-text flex items-center gap-1">
          <span className="material-symbols-outlined text-[20px]">warning</span>
          DNS verification records ({records.length})
        </h2>
        <div className="flex gap-sm">
          <button type="button" className="btn-secondary" onClick={copy}>
            <span className="material-symbols-outlined text-[16px]">content_copy</span>
            Copy all
          </button>
          <button type="button" className="btn-secondary" onClick={download}>
            <span className="material-symbols-outlined text-[16px]">download</span>
            Download CSV
          </button>
        </div>
      </div>
      <p className="text-caption text-status-warning-text mb-md">
        Send these TXT records to the client. They must add each one at the DNS provider for that
        domain. Once propagated, click "Verify Now" beside each domain below.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse dense-table">
          <thead className="bg-warning-bg/50 text-label text-status-warning-text">
            <tr>
              <th className="px-sm py-sm font-medium">Domain</th>
              <th className="px-sm py-sm font-medium">Host</th>
              <th className="px-sm py-sm font-medium">Type</th>
              <th className="px-sm py-sm font-medium">Value</th>
            </tr>
          </thead>
          <tbody className="text-caption divide-y divide-warning/20">
            {records.map((d) => (
              <tr key={d.domain}>
                <td className="px-sm py-sm font-mono">{d.domain}</td>
                <td className="px-sm py-sm font-mono">@</td>
                <td className="px-sm py-sm font-mono">TXT</td>
                <td className="px-sm py-sm font-mono select-all break-all">{d.verificationToken}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BillingCard({ orderId }: { orderId: string }) {
  const qc = useQueryClient();
  const perm = usePermission();
  const [error, setError] = useState<string | null>(null);

  const q = useQuery({
    queryKey: ["billing", orderId],
    queryFn: () => billing.get(orderId),
  });

  const createLink = useMutation({
    mutationFn: () => billing.createStripeLink(orderId),
    onSuccess: () => {
      setError(null);
      qc.invalidateQueries({ queryKey: ["billing", orderId] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setError(err.response?.data?.message ?? err.message),
  });

  const markPaid = useMutation({
    mutationFn: (paid: boolean) => billing.markManuallyPaid(orderId, paid),
    onSuccess: () => {
      setError(null);
      qc.invalidateQueries({ queryKey: ["billing", orderId] });
      qc.invalidateQueries({ queryKey: ["order", orderId] });
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setError(err.response?.data?.message ?? err.message),
  });

  if (q.isLoading) {
    return (
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <div className="text-text-muted">Loading billing...</div>
      </div>
    );
  }
  if (!q.data) return null;
  const b: OrderBilling = q.data;

  return (
    <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
      <div className="flex items-center justify-between">
        <h2 className="text-h3 font-h3 text-text-primary">Billing</h2>
        <span
          className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
            b.paymentMethod === "stripe"
              ? "bg-info-bg text-status-pending-text border-info/20"
              : "bg-bg-muted text-text-secondary border-border-base"
          }`}
        >
          <span className="material-symbols-outlined text-[14px] mr-1">
            {b.paymentMethod === "stripe" ? "credit_card" : "account_balance"}
          </span>
          {b.paymentMethod}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-md">
        <Stat
          label="Total"
          value={
            b.totalAmount !== null
              ? `${b.currency} ${b.totalAmount.toFixed(2)}`
              : "—"
          }
        />
        <Stat label="Seats × cost" value={`${b.totalSeats} × ${b.costPerSeat ?? "—"}`} />
        <Stat label="Cycle" value={b.billingCycle} />
      </div>

      {error && (
        <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
          {error}
        </div>
      )}

      {b.paymentMethod === "stripe" && (
        <>
          {!b.stripeConfigured && (
            <div className="bg-warning-bg border border-warning/20 text-status-warning-text text-body p-md rounded-lg flex gap-sm">
              <span className="material-symbols-outlined text-[18px]">warning</span>
              <span>
                Stripe is not configured. Add <code className="font-mono">STRIPE_SECRET_KEY</code>{" "}
                and <code className="font-mono">STRIPE_WEBHOOK_SECRET</code> to backend{" "}
                <code className="font-mono">.env</code> to enable payment-link generation.
              </span>
            </div>
          )}

          {b.stripe?.stripePaymentLinkUrl ? (
            <div className="flex flex-col gap-sm">
              <div className="text-caption text-text-muted uppercase tracking-wider">
                Stripe payment link
              </div>
              <div className="flex gap-sm">
                <input
                  className="input font-mono text-caption flex-1"
                  readOnly
                  value={b.stripe.stripePaymentLinkUrl}
                  onClick={(e) => (e.target as HTMLInputElement).select()}
                />
                <button
                  className="btn-secondary"
                  onClick={() =>
                    navigator.clipboard.writeText(b.stripe!.stripePaymentLinkUrl!)
                  }
                >
                  <span className="material-symbols-outlined text-[18px]">content_copy</span>
                  Copy link
                </button>
                <a
                  href={b.stripe.stripePaymentLinkUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-secondary"
                >
                  <span className="material-symbols-outlined text-[18px]">open_in_new</span>
                  Open
                </a>
              </div>
              <div className="flex items-center gap-sm text-caption text-text-muted">
                <span>Status:</span>
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded border ${
                    b.stripe.status === "paid"
                      ? "bg-success-bg text-status-active-text border-success/20"
                      : b.stripe.status === "past_due" || b.stripe.status === "failed"
                        ? "bg-danger-bg text-status-failed-text border-danger/20"
                        : "bg-bg-muted text-text-secondary border-border-base"
                  }`}
                >
                  {b.stripe.status}
                </span>
                {b.stripe.lastPaidAt && (
                  <span>· last paid {new Date(b.stripe.lastPaidAt).toLocaleDateString()}</span>
                )}
                {b.stripe.failureReason && (
                  <span className="text-status-failed-text">· {b.stripe.failureReason}</span>
                )}
              </div>
            </div>
          ) : (
            <div className="text-body text-text-secondary">No payment link yet.</div>
          )}

          {perm.isSupport && b.stripeConfigured && (
            <div>
              <button
                className="btn-primary"
                onClick={() => createLink.mutate()}
                disabled={createLink.isPending}
              >
                <span
                  className={`material-symbols-outlined text-[18px] ${createLink.isPending ? "spinner" : ""}`}
                >
                  link
                </span>
                {createLink.isPending
                  ? "Generating..."
                  : b.stripe?.stripePaymentLinkUrl
                    ? "Refresh payment link"
                    : "Generate payment link"}
              </button>
            </div>
          )}
        </>
      )}

      {b.paymentMethod === "manual" && (
        <>
          <div className="grid grid-cols-2 gap-md">
            <Stat label="Gateway" value={b.manualPaymentGateway ?? "—"} />
            <Stat
              label="Status"
              value={
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
                    b.manuallyPaid
                      ? "bg-success-bg text-status-active-text border-success/20"
                      : "bg-warning-bg text-status-warning-text border-warning/20"
                  }`}
                >
                  {b.manuallyPaid ? "Paid" : "Unpaid"}
                </span>
              }
            />
          </div>
          {b.manualBillingInfo && (
            <div>
              <div className="text-caption text-text-muted uppercase tracking-wider mb-1">
                Billing info
              </div>
              <pre className="bg-bg-app border border-border-base text-caption font-mono p-md rounded-lg whitespace-pre-wrap">
                {b.manualBillingInfo}
              </pre>
            </div>
          )}
          {perm.isSupport && (
            <div className="flex gap-sm">
              {!b.manuallyPaid ? (
                <button
                  className="btn-primary"
                  onClick={() => markPaid.mutate(true)}
                  disabled={markPaid.isPending}
                >
                  <span className="material-symbols-outlined text-[18px]">paid</span>
                  Mark as paid
                </button>
              ) : (
                <button
                  className="btn-secondary"
                  onClick={() => markPaid.mutate(false)}
                  disabled={markPaid.isPending}
                >
                  <span className="material-symbols-outlined text-[18px]">undo</span>
                  Unmark paid
                </button>
              )}
            </div>
          )}
        </>
      )}

      {(b.scheduledSuspendAt || b.scheduledDeleteAt) && (
        <div className="bg-warning-bg border border-warning/20 text-status-warning-text text-body p-md rounded-lg">
          <div className="flex items-center gap-1 font-medium mb-1">
            <span className="material-symbols-outlined text-[16px]">schedule</span>
            Lifecycle timers
          </div>
          {b.scheduledSuspendAt && (
            <div className="text-caption">
              Auto-suspend at {new Date(b.scheduledSuspendAt).toLocaleString()}
            </div>
          )}
          {b.scheduledDeleteAt && (
            <div className="text-caption">
              Auto-delete at {new Date(b.scheduledDeleteAt).toLocaleString()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="text-caption uppercase tracking-wider text-text-muted">{label}</div>
      <div className="text-body text-text-primary mt-0.5">{value}</div>
    </div>
  );
}
