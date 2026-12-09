import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { projects } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import BulkCancelOrders from "../components/BulkCancelOrders";
import Chip from "../components/Chip";
import ConfirmModal from "../components/ConfirmModal";
import PoolNotAvailableNotice, { cancelNotices, type CancelNotice } from "../components/PoolNotAvailableNotice";
import PageHeader from "../components/PageHeader";
import SeatSlots from "../components/SeatSlots";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { apiErrorMessage, isTimeoutError } from "../lib/apiError";
import { formatDate, plural } from "../lib/format";
import { POOL_TYPE_HINT, POOL_TYPE_LABEL, seatSplit } from "../lib/poolIdentity";
import type { AdminUsage, OrderDomainStatus, OrderStatus, PoolType } from "../api/types";

const POOL_STATUS: Record<AdminUsage["admin"]["status"], { tone: DotTone; label: string }> = {
  active: { tone: "success", label: "Active" },
  suspended: { tone: "warning", label: "Suspended" },
  decommissioned: { tone: "neutral", label: "Decommissioned" },
};

const DOMAIN_STATUS: Record<OrderDomainStatus, { tone: DotTone; label: string }> = {
  pending_provision: { tone: "neutral", label: "Pending" },
  provisioning: { tone: "brand", label: "Provisioning" },
  active: { tone: "success", label: "Active" },
  cancelling: { tone: "warning", label: "Cancelling" },
  failed: { tone: "danger", label: "Failed" },
  cancelled: { tone: "neutral", label: "Cancelled" },
};

const ORDER_STATUS: Record<OrderStatus, { tone: DotTone; label: string }> = {
  pending: { tone: "neutral", label: "Pending" },
  provisioning: { tone: "brand", label: "Provisioning" },
  active: { tone: "success", label: "Active" },
  partially_active: { tone: "warning", label: "Partially active" },
  suspended: { tone: "warning", label: "Suspended" },
  pending_delete: { tone: "danger", label: "Pending delete" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  deleted: { tone: "neutral", label: "Deleted" },
  expired: { tone: "danger", label: "Expired" },
};

const TH = "px-4 py-2.5 font-medium";
const TD = "whitespace-nowrap px-4 py-2.5";
const LINK = "transition-colors duration-150 ease-out hover:text-brand-primary";

export default function ProjectDetail() {
  const { name: raw } = useParams<{ name: string }>();
  const name = decodeURIComponent(raw ?? "");

  const project = useQuery({
    queryKey: ["project", name],
    queryFn: () => projects.get(name),
  });

  const qc = useQueryClient();
  const perm = usePermission();
  const [confirmCancel, setConfirmCancel] = useState(false);
  // a project chosen on New Order: Cancel project cancels its orders, one by one
  const [bulkOpen, setBulkOpen] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  // what a project cancel says beyond "done": a pool it emptied that is not offered to new
  // clients yet, a legacy domain Google did not remove, a domain without a pool
  const [notices, setNotices] = useState<CancelNotice[]>([]);
  // A refused project cancel (409) names each domain it could not cancel, and has
  // cancelled or queued the others, so the project is reloaded either way.
  const cancelMut = useMutation({
    mutationFn: () => projects.cancel(name),
    onMutate: () => {
      setCancelError(null);
      setNotices([]);
    },
    onSuccess: (r) => {
      setConfirmCancel(false);
      setNotices(cancelNotices("project", r));
    },
    onError: (err) =>
      setCancelError(
        isTimeoutError(err)
          ? "No answer in time. The cancel may still be running on the server, so this page reloads the project now. Check it again in a minute before you try again."
          : apiErrorMessage(err),
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: ["project", name] }),
  });

  if (project.isLoading) {
    return <div className="py-12 text-center text-body text-text-muted">Loading project…</div>;
  }
  if (!project.data) {
    return (
      <PageHeader
        back={{ to: "/projects", label: "Projects" }}
        title="Project not found"
        subtitle={name ? `No project named “${name}”` : undefined}
      />
    );
  }
  const p = project.data;
  // The orders placed in this project on New Order. When there are any, Cancel project
  // cancels those orders (never the pools by their tag); otherwise it is the pool cancel.
  const projectOrders = p.orders ?? [];
  const byOrders = projectOrders.length > 0 && !!p.projectId;
  const openOrders = projectOrders.filter((o) => o.status !== "cancelled" && o.status !== "deleted");
  const canCancel = byOrders ? openOrders.length > 0 : p.totals.activeDomains > 0;

  // Flatten every domain across the project's pools, tagging which pool it sits in.
  const allDomains = p.pools.flatMap((u) =>
    u.domains.map((d) => ({ ...d, poolDomain: u.admin.domain })),
  );

  const figures = [
    { label: "Admin pools", value: p.adminCount },
    { label: "Seats", value: p.totals.totalLicenses },
    { label: "Active domains", value: p.totals.activeDomains },
    { label: "Active users", value: p.totals.activeUsers },
    { label: "Clients", value: p.totals.uniqueClients },
    { label: "Orders", value: p.totals.uniqueOrders },
  ];

  return (
    <div>
      <PageHeader
        back={{ to: "/projects", label: "Projects" }}
        title={
          <>
            {p.projectName}
            {p.code && (
              <span
                title="Project order ID"
                className="ml-3 font-mono text-body font-normal text-text-muted"
              >
                {p.code}
              </span>
            )}
          </>
        }
        subtitle="Admin pools in this project and the client domains placed in them"
        actions={
          perm.isAdmin &&
          canCancel && (
            <button
              type="button"
              className="btn-danger"
              onClick={() => {
                if (byOrders) {
                  setBulkOpen(true);
                  return;
                }
                setCancelError(null);
                setConfirmCancel(true);
              }}
            >
              Cancel project
            </button>
          )
        }
      >
        {p.notes && <p className="mt-2 max-w-3xl text-[13px] text-text-muted">{p.notes}</p>}
      </PageHeader>

      {notices.length > 0 && (
        <div className="mb-6 flex flex-col gap-3">
          {notices.map((n, i) => (
            <PoolNotAvailableNotice
              key={`${i}-${n.title}`}
              title={n.title}
              messages={n.messages}
              onDismiss={() => setNotices((prev) => prev.filter((_, j) => j !== i))}
            />
          ))}
        </div>
      )}

      {byOrders && (
        <BulkCancelOrders
          open={bulkOpen}
          scope={{ projectId: p.projectId! }}
          title={`Cancel project ${p.code ?? p.projectName}?`}
          requireText={p.projectName}
          onClose={() => setBulkOpen(false)}
          onFinished={() => {
            qc.invalidateQueries({ queryKey: ["project", name] });
            qc.invalidateQueries({ queryKey: ["orders"] });
          }}
        />
      )}

      <ConfirmModal
        open={confirmCancel}
        title={`Cancel project ${p.code ?? p.projectName}?`}
        message={
          <>
            <p>
              This deletes{" "}
              <strong className="font-medium text-text-primary">
                every active client user and domain
              </strong>{" "}
              in all {plural(p.adminCount, "pool")} of this project (super admins are demoted
              first), frees their seats and returns the pools to the available stock. It can't be
              undone.
            </p>
            <p className="mt-2 tabular-nums">
              {plural(p.totals.activeDomains, "active domain")} ·{" "}
              {plural(p.totals.activeUsers, "active user")}
            </p>
          </>
        }
        confirmLabel="Cancel entire project"
        requireText={p.projectName}
        busy={cancelMut.isPending}
        errorMessage={cancelError}
        onConfirm={() => cancelMut.mutate()}
        onClose={() => setConfirmCancel(false)}
      />

      <div className="flex flex-col gap-8">
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border-base bg-border-base sm:grid-cols-3 xl:grid-cols-6">
          {figures.map((f) => (
            <div key={f.label} className="bg-bg-surface px-5 py-4">
              <dt className="text-[13px] leading-[18px] text-text-secondary">{f.label}</dt>
              <dd className="mt-1 font-display text-[20px] font-medium leading-7 tabular-nums text-text-primary">
                {f.value.toLocaleString()}
              </dd>
            </div>
          ))}
        </dl>

        {projectOrders.length > 0 && (
          <section>
            <h2 className="section-head">Orders</h2>
            <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
              <div className="overflow-x-auto">
                <table className="dense-table w-full border-collapse text-left">
                  <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
                    <tr>
                      <th className={TH}>Order</th>
                      <th className={TH}>External ID</th>
                      <th className={TH}>Client</th>
                      <th className={TH}>Status</th>
                      <th className={TH}>Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-base text-body text-text-primary">
                    {projectOrders.map((o) => {
                      const st = ORDER_STATUS[o.status] ?? { tone: "neutral" as const, label: o.status };
                      return (
                        <tr key={o.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                          <td className={TD}>
                            <Link to={`/orders/${o.id}`} className={`font-mono font-medium text-text-primary ${LINK}`}>
                              {o.orderNumber}
                            </Link>
                          </td>
                          <td className={`${TD} font-mono text-[13px] text-text-secondary`}>
                            {o.externalId ?? <span className="text-text-muted">—</span>}
                          </td>
                          <td className={TD}>
                            <Link to={`/clients/${o.client.id}`} className={`text-text-primary ${LINK}`}>
                              {o.client.fullName}
                            </Link>
                          </td>
                          <td className={TD}>
                            <StatusDot tone={st.tone}>{st.label}</StatusDot>
                          </td>
                          <td className={`${TD} text-[13px] tabular-nums text-text-muted`}>{formatDate(o.createdAt)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        )}

        <section>
          <h2 className="section-head">Admin pools</h2>
          <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
            <div className="overflow-x-auto">
              <table className="dense-table w-full border-collapse text-left">
                <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
                  <tr>
                    <th className={TH}>Name</th>
                    <th className={TH}>Domain</th>
                    <th className={TH}>Provider</th>
                    <th
                      className={TH}
                      title="Seats used and free, from the last license sync. Filled: client users, blue: our admin, hollow: free."
                    >
                      Seats
                    </th>
                    <th className={`${TH} text-right`}>Active domains</th>
                    <th className={`${TH} text-right`}>Active users</th>
                    <th
                      className={TH}
                      title="This pool in our system: Active, Suspended or Decommissioned. Not an order status."
                    >
                      Pool status
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-base text-body text-text-primary">
                  {p.pools.map((u) => {
                    const st = POOL_STATUS[u.admin.status] ?? {
                      tone: "neutral" as const,
                      label: u.admin.status,
                    };
                    return (
                      <tr
                        key={u.admin.id}
                        className="transition-colors duration-150 ease-out hover:bg-bg-muted/60"
                      >
                        <td className={TD}>
                          <span className="inline-flex items-center gap-2">
                            <Link
                              to={`/admin-pools/${u.admin.id}`}
                              className={`font-medium text-text-primary ${LINK}`}
                            >
                              {u.admin.displayName}
                            </Link>
                            {/* Only our own pools are marked, as on the Admin pools list. */}
                            {poolTypeOfUsage(u) === "ours" && (
                              <Chip title={POOL_TYPE_HINT.ours}>{POOL_TYPE_LABEL.ours}</Chip>
                            )}
                          </span>
                        </td>
                        <td className={`${TD} font-mono text-[13px] text-text-secondary`}>
                          {u.admin.domain}
                        </td>
                        <td className={`${TD} text-[13px] text-text-secondary`}>
                          {u.admin.provider || <span className="text-text-muted">—</span>}
                        </td>
                        <td className={TD}>
                          <PoolSeats u={u} />
                        </td>
                        <td className={`${TD} text-right tabular-nums`}>
                          {u.stats.activeDomains.toLocaleString()}
                        </td>
                        <td className={`${TD} text-right tabular-nums`}>
                          {u.stats.activeUsers.toLocaleString()}
                        </td>
                        <td className={TD}>
                          <StatusDot tone={st.tone}>
                            {st.label}
                          </StatusDot>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section>
          <h2 className="section-head">Domains, clients and orders</h2>
          <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
            <div className="overflow-x-auto">
              <table className="dense-table w-full border-collapse text-left">
                <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
                  <tr>
                    <th className={TH}>Domain</th>
                    <th className={TH}>Client</th>
                    <th className={TH}>Order</th>
                    <th className={`${TH} text-right`}>Seats</th>
                    <th className={TH}>Status</th>
                    <th className={TH}>Pool</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-base text-body text-text-primary">
                  {allDomains.map((d) => {
                    const st = DOMAIN_STATUS[d.status] ?? {
                      tone: "neutral" as const,
                      label: d.status,
                    };
                    return (
                      <tr
                        key={d.id}
                        className="transition-colors duration-150 ease-out hover:bg-bg-muted/60"
                      >
                        <td className={`${TD} font-mono font-medium`}>{d.domain}</td>
                        <td className={TD}>
                          <Link
                            to={`/clients/${d.order.client.id}`}
                            className={`text-text-primary ${LINK}`}
                          >
                            {d.order.client.fullName}
                          </Link>
                        </td>
                        <td className={TD}>
                          <Link
                            to={`/orders/${d.order.id}`}
                            className={`font-mono text-[13px] text-text-primary ${LINK}`}
                          >
                            {d.order.orderNumber}
                          </Link>
                        </td>
                        <td className={`${TD} text-right tabular-nums`}>
                          {d.seatsRequested.toLocaleString()}
                        </td>
                        <td className={TD}>
                          <StatusDot tone={st.tone}>
                            {st.label}
                          </StatusDot>
                        </td>
                        <td className={`${TD} font-mono text-[13px] text-text-muted`}>
                          {d.poolDomain}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {allDomains.length === 0 && (
              <div className="px-4 py-12 text-center text-body text-text-muted">
                No domains in this project yet
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * Whose workspace a project's pool is, when the API says so (see PoolType): a recycled pool
 * a client holds is ours; otherwise unknown here, and the seat facts are taken as they come.
 */
function poolTypeOfUsage(u: AdminUsage): PoolType | null {
  return u.admin.poolType ?? u.google?.poolType ?? (u.google?.runsAsClientAdmin ? "ours" : null);
}

/**
 * A pool's seats as Google counts them (the last license sync), the same numbers as
 * the Admin pools list: in a client's own workspace every user is the client's, its admin
 * included, and no seat is ours (seatSplit). An older API without them shows this
 * project's recorded users.
 */
function PoolSeats({ u }: { u: AdminUsage }) {
  const g = u.google;
  if (!g) {
    return (
      <span className="inline-flex items-center gap-3">
        <SeatSlots used={u.stats.activeUsers} total={u.admin.totalLicenses} />
        <span className="text-[13px] tabular-nums text-text-secondary">
          {u.admin.totalLicenses.toLocaleString()}
        </span>
      </span>
    );
  }
  const { clients, ours } = seatSplit(g.clientUsers, g.ourAdminSeat, poolTypeOfUsage(u));
  const title =
    g.usedLicenses == null
      ? `${plural(g.totalLicenses, "seat")}, usage unknown until a sync works`
      : `${g.usedLicenses.toLocaleString()} of ${plural(g.totalLicenses, "seat")} used${
          clients == null ? "" : ` (${plural(clients, "client user")}${ours === 1 ? " + our admin" : ""})`
        }`;
  return (
    <span className="inline-flex items-center gap-3">
      <SeatSlots used={g.usedLicenses} total={g.totalLicenses} ours={ours} />
      <span
        className={`text-[13px] tabular-nums ${g.freeLicenses == null ? "text-text-muted" : "text-text-secondary"}`}
        title={title}
      >
        {g.freeLicenses == null ? "—" : `${g.freeLicenses.toLocaleString()} free`}
      </span>
    </span>
  );
}
