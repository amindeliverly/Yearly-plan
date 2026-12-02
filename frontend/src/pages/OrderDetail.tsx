import { useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { billing, orders } from "../api/endpoints";
import Chip from "../components/Chip";
import ConfirmModal from "../components/ConfirmModal";
import CopyButton from "../components/CopyButton";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { formatDate, formatDateTime, formatPrice, plural } from "../lib/format";
import type { DomainVerifyStatus, OrderDomainStatus, OrderStatus, OrderUserStatus } from "../api/types";
import type { OrderBilling } from "../api/endpoints";

// A status is a small dot and a plain word: [dot tone, label].
type StatusLook = [DotTone, string];

const ORDER_STATUS: Record<OrderStatus, StatusLook> = {
  pending: ["neutral", "Pending"],
  provisioning: ["brand", "Provisioning"],
  active: ["success", "Active"],
  partially_active: ["warning", "Partially active"],
  cancelled: ["neutral", "Cancelled"],
  expired: ["danger", "Expired"],
  suspended: ["warning", "Suspended"],
  pending_delete: ["danger", "Pending delete"],
  deleted: ["neutral", "Deleted"],
};

const DOMAIN_STATUS: Record<OrderDomainStatus, StatusLook> = {
  pending_provision: ["neutral", "Pending"],
  provisioning: ["brand", "Provisioning"],
  active: ["success", "Active"],
  failed: ["danger", "Failed"],
  cancelled: ["neutral", "Cancelled"],
};

const USER_STATUS: Record<OrderUserStatus, StatusLook> = {
  pending: ["neutral", "Pending"],
  active: ["success", "Active"],
  failed: ["danger", "Failed"],
  deleted: ["neutral", "Deleted"],
};

const VERIFY_STATUS: Record<DomainVerifyStatus, StatusLook> = {
  unverified: ["neutral", "Not verified"],
  pending_dns: ["warning", "Waiting for DNS"],
  verifying: ["brand", "Verifying"],
  verified: ["success", "Verified"],
  failed: ["danger", "Verification failed"],
};

type StripeStatus = NonNullable<OrderBilling["stripe"]>["status"];
const STRIPE_STATUS: Record<StripeStatus, StatusLook> = {
  pending: ["neutral", "Pending"],
  paid: ["success", "Paid"],
  past_due: ["danger", "Past due"],
  failed: ["danger", "Failed"],
  cancelled: ["neutral", "Cancelled"],
  refunded: ["neutral", "Refunded"],
};

const GATEWAY_LABEL: Record<NonNullable<OrderBilling["manualPaymentGateway"]>, string> = {
  bank: "Bank transfer",
  wise: "Wise",
  others: "Others",
};

function Status<K extends string>({ map, value }: { map: Record<K, StatusLook>; value: K }) {
  const [tone, label] = map[value] ?? (["neutral", String(value).replace(/_/g, " ")] as StatusLook);
  return <StatusDot tone={tone}>{label}</StatusDot>;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// Table cells: hairline header on the muted surface, edges aligned with the card padding.
const TH = "px-4 text-[12px] font-medium text-text-secondary first:pl-6 last:pr-6 whitespace-nowrap";
const TD = "px-4 first:pl-6 last:pr-6";
const PANEL = "overflow-hidden rounded-xl border border-border-base bg-bg-surface";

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

  if (order.isLoading) return <div className="text-body text-text-muted">Loading order…</div>;
  if (!order.data) return <div className="text-body text-text-muted">Order not found</div>;
  const o = order.data;

  return (
    <div>
      <PageHeader
        back={{ to: "/orders", label: "Orders" }}
        title={<span className="tabular-nums">{o.orderNumber}</span>}
        subtitle={
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link
              to={`/clients/${o.client.id}`}
              className="text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
            >
              {o.client.fullName}
            </Link>
            <span className="text-text-muted" aria-hidden>
              ·
            </span>
            <Status map={ORDER_STATUS} value={o.status} />
          </span>
        }
        actions={
          <>
            {perm.isAdmin && o.status === "partially_active" && (
              <button className="btn-secondary" onClick={() => retry.mutate()} disabled={retry.isPending}>
                {retry.isPending && (
                  <span className="material-symbols-outlined spinner text-text-secondary">progress_activity</span>
                )}
                {retry.isPending ? "Retrying…" : "Retry failed users"}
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
                Cancel order
              </button>
            )}
          </>
        }
      />

      <div className="flex flex-col gap-6">
        <section className="card">
          <h2 className="text-h3 text-text-primary">Order info</h2>
          <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-4">
            <Row k="Client">
              <Link
                to={`/clients/${o.client.id}`}
                className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
              >
                {o.client.fullName}
              </Link>
              <div className="truncate font-mono text-caption text-text-muted" title={o.client.email}>
                {o.client.email}
              </div>
            </Row>
            <Row k="Plan">{o.subscriptionType}</Row>
            <Row k="Total seats">
              <span className="tabular-nums">{o.totalSeats.toLocaleString()}</span>
            </Row>
            <Row k="Billing">{cap(o.billingCycle)}</Row>
            <Row k="Cost per seat">
              <span className="tabular-nums">
                {o.costPerSeat ? formatPrice(o.costPerSeat, o.currency, 4) : "—"}
              </span>
            </Row>
            <Row k="Created">{formatDateTime(o.createdAt)}</Row>
            <Row k="Start">{formatDate(o.startDate)}</Row>
            <Row k="Renewal">{formatDate(o.renewalDate)}</Row>
          </dl>
        </section>

        <BillingCard orderId={o.id} />

        <DnsRecordsBlock domains={o.domains} orderNumber={o.orderNumber} />

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-h3 text-text-primary">
              Domains and users
              <span className="ml-2 font-normal tabular-nums text-text-muted">{o.domains.length.toLocaleString()}</span>
            </h2>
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
              Download users CSV
            </button>
          </div>

          {perm.isAdmin && selectedDomainIds.size > 0 && (
            <div className="sticky top-4 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-primary/30 bg-brand-soft px-4 py-2.5">
              <span className="text-body font-medium tabular-nums text-text-primary">
                {plural(selectedDomainIds.size, "domain")} selected
              </span>
              <div className="flex items-center gap-2">
                <button className="btn-secondary" onClick={() => setSelectedDomainIds(new Set())}>
                  Clear
                </button>
                <button
                  className="btn-danger"
                  onClick={() => {
                    setCancelError(null);
                    setCancelKind({
                      kind: "domains-bulk",
                      ids: [...selectedDomainIds],
                      count: selectedDomainIds.size,
                    });
                  }}
                >
                  Cancel selected domains
                </button>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-4">
            {o.domains.map((d) => (
              <article key={d.id} className={PANEL}>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-6 py-4">
                  {perm.isAdmin && d.status !== "cancelled" && (
                    <input
                      type="checkbox"
                      className="h-4 w-4 cursor-pointer accent-brand-primary"
                      checked={selectedDomainIds.has(d.id)}
                      onChange={() => toggleDomain(d.id)}
                      title="Select for bulk cancel"
                      aria-label={`Select ${d.domain}`}
                    />
                  )}
                  <h3 className="font-mono text-h3 text-text-primary">{d.domain}</h3>
                  <Status map={DOMAIN_STATUS} value={d.status} />
                  <Status map={VERIFY_STATUS} value={d.verificationStatus} />
                  <span className="ml-auto text-caption tabular-nums text-text-muted">
                    {d.adminAccount?.displayName ?? "No admin pool"} · {plural(d.users.length, "user")}
                  </span>
                  {perm.isAdmin && d.status !== "cancelled" && (
                    <button
                      className="btn-danger"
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
                      Cancel domain
                    </button>
                  )}
                </div>

                {d.verificationStatus !== "verified" && d.verificationToken && (
                  <div className="mx-6 mb-4 rounded-lg border border-border-base bg-bg-app p-4">
                    <div className="text-label text-text-primary">DNS verification required</div>
                    <p className="mt-1 text-caption text-text-secondary">
                      Send this TXT record to the client. They must add it at their DNS provider for{" "}
                      <span className="font-mono text-text-primary">{d.domain}</span>.
                    </p>
                    <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md border border-border-base bg-bg-surface px-3 py-2.5 text-caption">
                      <dt className="text-text-muted">Host</dt>
                      <dd className="font-mono text-text-primary">@</dd>
                      <dt className="text-text-muted">Type</dt>
                      <dd className="font-mono text-text-primary">TXT</dd>
                      <dt className="text-text-muted">Value</dt>
                      <dd className="select-all break-all font-mono text-text-primary">{d.verificationToken}</dd>
                    </dl>
                    {d.verifyLastError && (
                      <p className="mt-2 text-caption text-status-failed-text">Last attempt: {d.verifyLastError}</p>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {perm.isSupport && (
                        <button
                          className="btn-secondary"
                          onClick={() => verify.mutate(d.id)}
                          disabled={verify.isPending}
                        >
                          {verify.isPending && (
                            <span className="material-symbols-outlined spinner text-text-secondary">
                              progress_activity
                            </span>
                          )}
                          {verify.isPending ? "Verifying…" : "Verify now"}
                        </button>
                      )}
                      {perm.isSupport && (
                        <button
                          className="btn-secondary"
                          onClick={() => regenerate.mutate(d.id)}
                          disabled={regenerate.isPending}
                        >
                          Regenerate token
                        </button>
                      )}
                      <button
                        className="btn-secondary"
                        onClick={() => navigator.clipboard.writeText(d.verificationToken!)}
                      >
                        Copy token
                      </button>
                    </div>
                  </div>
                )}

                <div className="relative overflow-x-auto">
                  {/* Fixed columns, so the tables of every domain line up under each other.
                      A password wider than its column wraps instead of being cut off, so the
                      whole password is always on screen. */}
                  <table className="dense-table w-full min-w-[1040px] table-fixed border-collapse text-left">
                    <colgroup>
                      <col className="w-[25%]" />
                      <col className="w-[12%]" />
                      <col className="w-[9%]" />
                      <col className="w-[10%]" />
                      <col className="w-[17%]" />
                      <col />
                      <col className="w-28" />
                    </colgroup>
                    <thead className="border-y border-border-base bg-bg-muted">
                      <tr>
                        <th className={TH}>Email</th>
                        <th className={TH}>Name</th>
                        <th className={TH}>Status</th>
                        <th className={TH}>Provisioned</th>
                        <th className={TH}>Temp password</th>
                        <th className={TH}>Error</th>
                        <th className={`${TH} text-right`}>
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-base text-[13px]">
                      {d.users.map((u) => (
                        <tr
                          key={u.id}
                          className="group h-10 transition-colors duration-150 ease-out hover:bg-bg-muted/60"
                        >
                          <td className={TD}>
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate font-mono text-text-primary" title={u.email}>
                                {u.email}
                              </span>
                              {u.isWorkspaceAdmin && (
                                <Chip
                                  tone="neutral"
                                  className="shrink-0"
                                  title="Google super-admin: this user manages the domain in admin.google.com"
                                >
                                  Admin
                                </Chip>
                              )}
                              <CopyButton value={u.email} label="Copy email" />
                            </div>
                          </td>
                          <td className={`${TD} truncate text-text-secondary`} title={u.fullName}>
                            {u.fullName}
                          </td>
                          <td className={TD}>
                            <Status map={USER_STATUS} value={u.status} />
                          </td>
                          <td className={`${TD} whitespace-nowrap tabular-nums text-text-secondary`}>
                            {u.provisionedAt ? formatDate(u.provisionedAt) : <span className="text-text-muted">—</span>}
                          </td>
                          <td className={TD}>
                            {u.tempPassword ? (
                              <div className="flex min-w-0 items-center gap-1">
                                <span className="select-all break-all font-mono text-text-primary">{u.tempPassword}</span>
                                <CopyButton value={u.tempPassword} label="Copy password" />
                              </div>
                            ) : (
                              <span className="text-text-muted">—</span>
                            )}
                          </td>
                          <td
                            className={`${TD} truncate text-caption text-status-failed-text`}
                            title={u.errorMessage ?? undefined}
                          >
                            {u.errorMessage ?? ""}
                          </td>
                          <td className={`${TD} text-right`}>
                            {perm.isSupport && (u.status === "active" || u.status === "failed") ? (
                              <button
                                className="btn-danger h-7 px-2.5 text-[13px]"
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
              </article>
            ))}
          </div>
        </section>
      </div>

      <ConfirmModal
        open={cancelKind?.kind === "order"}
        title={`Cancel order ${o.orderNumber}?`}
        message={
          <>
            <p>
              This will <span className="font-medium text-text-primary">delete every user</span> across all
              domains, free their licenses and remove every domain from its admin pool. This cannot be undone.
            </p>
            <p className="mt-2 tabular-nums">
              {plural(o.domains.length, "domain")} · {plural(o.totalSeats, "seat")}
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
              All{" "}
              <span className="font-medium text-text-primary">{plural(cancelKind.userCount, "active user")}</span>{" "}
              on this domain will be deleted from Google, their licenses freed, and the domain itself removed from
              the admin pool. This cannot be undone.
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
        title={cancelKind?.kind === "domains-bulk" ? `Cancel ${plural(cancelKind.count, "domain")}?` : ""}
        message={
          cancelKind?.kind === "domains-bulk" && (
            <p>
              All active users on the{" "}
              <span className="font-medium text-text-primary">
                {cancelKind.count.toLocaleString()} selected domain{cancelKind.count === 1 ? "" : "s"}
              </span>{" "}
              will be deleted from Google, their licenses freed, and each domain removed from its admin pool. This
              cannot be undone.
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
              <span className="font-medium text-text-primary">{cancelKind.email}</span> will be deleted from Google
              and their license freed. This cannot be undone.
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

/** One fact: a quiet label over its value. Used inside a <dl>. */
function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-caption text-text-secondary">{k}</dt>
      <dd className="mt-1 text-body text-text-primary">{children}</dd>
    </div>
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
    alert(`Copied ${records.length} TXT record${records.length === 1 ? "" : "s"} to the clipboard`);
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
    <section className={PANEL}>
      <div className="flex flex-wrap items-start justify-between gap-4 px-6 pb-4 pt-5">
        <div className="min-w-0">
          <h2 className="text-h3 text-text-primary">
            DNS verification records
            <span className="ml-2 font-normal tabular-nums text-text-muted">{records.length.toLocaleString()}</span>
          </h2>
          <p className="mt-1 max-w-3xl text-caption text-text-secondary">
            Send these TXT records to the client. They must add each one at the DNS provider for that domain. Once
            the record has propagated, click Verify now beside that domain below.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn-secondary" onClick={copy}>
            Copy all
          </button>
          <button type="button" className="btn-secondary" onClick={download}>
            Download CSV
          </button>
        </div>
      </div>
      <div className="relative overflow-x-auto">
        <table className="dense-table w-full border-collapse text-left">
          <thead className="border-y border-border-base bg-bg-muted">
            <tr>
              <th className={TH}>Domain</th>
              <th className={TH}>Host</th>
              <th className={TH}>Type</th>
              <th className={TH}>Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-base text-[13px]">
            {records.map((d) => (
              <tr key={d.domain} className="h-10 transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                <td className={`${TD} whitespace-nowrap font-mono text-text-primary`}>{d.domain}</td>
                <td className={`${TD} font-mono text-text-secondary`}>@</td>
                <td className={`${TD} font-mono text-text-secondary`}>TXT</td>
                <td className={`${TD} select-all break-all font-mono text-text-secondary`}>{d.verificationToken}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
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
      <section className="card">
        <div className="text-body text-text-muted">Loading billing…</div>
      </section>
    );
  }
  if (!q.data) return null;
  const b: OrderBilling = q.data;

  return (
    <section className="card flex flex-col gap-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-h3 text-text-primary">Billing</h2>
        <Chip tone="neutral">{b.paymentMethod === "stripe" ? "Stripe" : "Manual"}</Chip>
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-5 lg:grid-cols-5">
        <Row k="Total">
          <span className="font-display text-h2 tabular-nums">
            {b.totalAmount !== null ? formatPrice(b.totalAmount, b.currency) : "—"}
          </span>
        </Row>
        <Row k="Seats × cost">
          <span className="tabular-nums">
            {b.totalSeats.toLocaleString()} × {b.costPerSeat ? formatPrice(b.costPerSeat, b.currency, 4) : "—"}
          </span>
        </Row>
        <Row k="Cycle">{cap(b.billingCycle)}</Row>
        {b.paymentMethod === "manual" && (
          <>
            <Row k="Gateway">{b.manualPaymentGateway ? GATEWAY_LABEL[b.manualPaymentGateway] : "—"}</Row>
            <Row k="Status">
              <StatusDot tone={b.manuallyPaid ? "success" : "warning"}>{b.manuallyPaid ? "Paid" : "Unpaid"}</StatusDot>
            </Row>
          </>
        )}
      </dl>

      {error && (
        <div className="rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text">
          {error}
        </div>
      )}

      {b.paymentMethod === "stripe" && (
        <>
          {!b.stripeConfigured && (
            <div className="flex gap-2 rounded-lg border border-warning/30 bg-warning-bg px-4 py-3 text-body text-status-warning-text">
              <span className="material-symbols-outlined mt-px shrink-0">warning</span>
              <span>
                Stripe is not configured. Add <code className="font-mono">STRIPE_SECRET_KEY</code> and{" "}
                <code className="font-mono">STRIPE_WEBHOOK_SECRET</code> to the backend{" "}
                <code className="font-mono">.env</code> to generate payment links.
              </span>
            </div>
          )}

          {b.stripe?.stripePaymentLinkUrl ? (
            <div className="flex flex-col gap-2">
              <div className="text-caption text-text-secondary">Stripe payment link</div>
              <div className="flex flex-wrap gap-2">
                <input
                  className="input min-w-0 flex-1 font-mono"
                  readOnly
                  aria-label="Stripe payment link"
                  value={b.stripe.stripePaymentLinkUrl}
                  onClick={(e) => (e.target as HTMLInputElement).select()}
                />
                <button
                  className="btn-secondary"
                  onClick={() =>
                    navigator.clipboard.writeText(b.stripe!.stripePaymentLinkUrl!)
                  }
                >
                  Copy link
                </button>
                <a
                  href={b.stripe.stripePaymentLinkUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="btn-secondary"
                >
                  Open
                  <span className="material-symbols-outlined text-[16px] text-text-secondary">open_in_new</span>
                </a>
              </div>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-text-muted">
                <span>Status</span>
                <Status map={STRIPE_STATUS} value={b.stripe.status} />
                {b.stripe.lastPaidAt && <span>· last paid {formatDate(b.stripe.lastPaidAt)}</span>}
                {b.stripe.failureReason && (
                  <span className="text-status-failed-text">· {b.stripe.failureReason}</span>
                )}
              </div>
            </div>
          ) : (
            <p className="text-body text-text-secondary">No payment link yet</p>
          )}

          {perm.isSupport && b.stripeConfigured && (
            <div>
              <button
                className="btn-primary"
                onClick={() => createLink.mutate()}
                disabled={createLink.isPending}
              >
                {createLink.isPending && <span className="material-symbols-outlined spinner">progress_activity</span>}
                {createLink.isPending
                  ? "Generating…"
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
          {b.manualBillingInfo && (
            <div>
              <div className="mb-1.5 text-caption text-text-secondary">Billing info</div>
              <pre className="whitespace-pre-wrap rounded-lg border border-border-base bg-bg-app px-4 py-3 font-mono text-caption text-text-primary">
                {b.manualBillingInfo}
              </pre>
            </div>
          )}
          {perm.isSupport && (
            <div className="flex gap-2">
              {!b.manuallyPaid ? (
                <button
                  className="btn-primary"
                  onClick={() => markPaid.mutate(true)}
                  disabled={markPaid.isPending}
                >
                  Mark as paid
                </button>
              ) : (
                <button
                  className="btn-secondary"
                  onClick={() => markPaid.mutate(false)}
                  disabled={markPaid.isPending}
                >
                  Unmark paid
                </button>
              )}
            </div>
          )}
        </>
      )}

      {(b.scheduledSuspendAt || b.scheduledDeleteAt) && (
        <div className="rounded-lg border border-warning/30 bg-warning-bg px-4 py-3 text-body text-status-warning-text">
          <div className="flex items-center gap-1.5 font-medium">
            <span className="material-symbols-outlined text-[16px]">schedule</span>
            Lifecycle timers
          </div>
          {b.scheduledSuspendAt && (
            <div className="mt-1 text-caption">Auto-suspend at {formatDateTime(b.scheduledSuspendAt)}</div>
          )}
          {b.scheduledDeleteAt && (
            <div className="mt-0.5 text-caption">Auto-delete at {formatDateTime(b.scheduledDeleteAt)}</div>
          )}
        </div>
      )}
    </section>
  );
}
