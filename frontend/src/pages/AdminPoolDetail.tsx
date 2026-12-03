import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { admins, poolAudit } from "../api/endpoints";
import { usePermission } from "../hooks/usePermission";
import { apiErrorMessage, isTimeoutError } from "../lib/apiError";
import { formatCount, formatDate, formatDateTime, formatTimeAgo, plural } from "../lib/format";
import { eventLabel } from "../lib/poolEvents";
import {
  isRunAsEmail,
  operatorSeatForSale,
  poolTypeOf,
  POOL_TYPE_HINT,
  POOL_TYPE_LABEL,
  seatSplit,
} from "../lib/poolIdentity";
import Chip from "../components/Chip";
import ConfirmModal from "../components/ConfirmModal";
import PageHeader from "../components/PageHeader";
import SeatSlots from "../components/SeatSlots";
import StatCard from "../components/StatCard";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import type {
  AccessStatus,
  AdminUsage,
  DomainVerifyStatus,
  OrderDomainStatus,
  OrderUserStatus,
  PoolCandidate,
  PoolGoogleFacts,
  PoolType,
  PoolWorkspace,
  PoolWorkspaceUserRow,
  SaveLiveReport,
  WorkspaceUser,
} from "../api/types";

type StatusView = { label: string; tone: DotTone };

const DOMAIN_STATUS: Record<OrderDomainStatus, StatusView> = {
  pending_provision: { label: "Pending provision", tone: "neutral" },
  provisioning: { label: "Provisioning", tone: "brand" },
  active: { label: "Active", tone: "success" },
  cancelling: { label: "Cancelling", tone: "warning" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};
const USER_STATUS: Record<OrderUserStatus, StatusView> = {
  pending: { label: "Pending", tone: "neutral" },
  active: { label: "Active", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  deleted: { label: "Deleted", tone: "neutral" },
};
const VERIFY_STATUS: Record<DomainVerifyStatus, StatusView> = {
  unverified: { label: "Unverified", tone: "neutral" },
  pending_dns: { label: "Pending DNS", tone: "warning" },
  verifying: { label: "Verifying", tone: "brand" },
  verified: { label: "Verified", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
};

function statusView(map: Record<string, StatusView>, value: string): StatusView {
  return map[value] ?? { label: value, tone: "neutral" };
}

/**
 * Label, dot and one-line meaning per access status ("unchecked" = null). The dots
 * match the "Pool access" bar on the pools list: working in ink, no access in red.
 */
const ACCESS: Record<AccessStatus | "unchecked", { label: string; tone: DotTone; meaning: string }> = {
  ok: {
    label: "Working",
    tone: "ink",
    meaning: "The stored admin works, so the system can get into this workspace",
  },
  admin_missing: {
    label: "Admin not found",
    tone: "danger",
    meaning:
      "Google has no user with the stored admin email (deleted, renamed, or the workspace is gone), so the system can't get in",
  },
  dwd_missing: {
    label: "No API access",
    tone: "danger",
    meaning:
      "Google knows the admin, but this workspace hasn't given our service account API access (domain-wide delegation)",
  },
  not_admin: {
    label: "Not an admin",
    tone: "danger",
    meaning: "The stored account exists but is not an admin",
  },
  suspended: {
    label: "Suspended",
    tone: "danger",
    meaning: "The stored admin or the whole workspace is suspended",
  },
  error: {
    label: "Check failed",
    tone: "warning",
    meaning: "The check failed for another reason, such as network or quota. Try again.",
  },
  unchecked: {
    label: "Not checked",
    tone: "neutral",
    meaning: "This pool has not been checked yet",
  },
};

/** Query key of a pool's stored audit. The Sync button refreshes it too (a sync re-checks access). */
const auditKey = (poolId: string | undefined) => ["pool-audit", "pool", poolId] as const;

/**
 * Queries an audit of one pool can change: its stored audit, the pool lists (access
 * status, client users) and the audit summaries. The pool's own usage is refreshed
 * separately (its counts, domains and the "not in our records" notice).
 */
const touchedByAudit = ({ queryKey: [root] }: { queryKey: readonly unknown[] }) =>
  root === "admin-pools" || root === "admins" || (typeof root === "string" && root.startsWith("pool-audit"));

// Table cells line up with the card's 20px edge on the first and last column.
const TH = "whitespace-nowrap px-4 py-2.5 font-medium first:pl-5 last:pr-5";
const TD = "px-4 py-2.5 first:pl-5 last:pr-5";
const ROW = "transition-colors duration-150 ease-out hover:bg-bg-muted/60";
const THEAD = "bg-bg-muted text-[12px] text-text-secondary";
const NAME_LINK =
  "font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary";
const ID_LINK =
  "font-mono text-[13px] text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary";

type Tab = "active" | "cancelled" | "all";
type View = "domains" | "users" | "workspace";
/** Where "save Google's data as our records" was started, for the button's spinner. */
type SaveLiveFrom = "notice" | "users" | "live";

export default function AdminPoolDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const [tab, setTab] = useState<Tab>("active");
  const [view, setView] = useState<View>("domains");

  const usage = useQuery({
    queryKey: ["admin-usage", id],
    queryFn: () => admins.usage(id!),
  });
  // The stored pool record (same key as the edit page): its pool type (ours, or a client's
  // own workspace), whether it is a recycled pool and whether it is idle decide the seat
  // line's words and whose admin the page names.
  const record = useQuery({
    queryKey: ["admin-pool", id],
    queryFn: () => admins.get(id!),
  });
  // Real Google Workspace users — fetched lazily only when that tab is opened.
  const workspace = useQuery({
    queryKey: ["admin-workspace-users", id],
    queryFn: () => admins.workspaceUsers(id!),
    enabled: view === "workspace",
    retry: false,
  });
  const sync = useMutation({
    mutationFn: () => admins.verifyAndSync(id!),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-usage", id] });
      qc.invalidateQueries({ queryKey: ["admin-pool", id] });
    },
    // A sync also records whether the stored admin still works (pass or fail).
    onSettled: () => qc.invalidateQueries({ queryKey: auditKey(id) }),
  });

  // Password reveal — admin + super_admin only (backend also enforces this).
  const perm = usePermission();
  const [revealed, setRevealed] = useState<string | null>(null);
  const reveal = useMutation({
    mutationFn: () => admins.revealPassword(id!),
    onSuccess: (data) => setRevealed(data.password ?? "(no password saved)"),
  });

  const events = useQuery({
    queryKey: ["admin-events", id],
    queryFn: () => admins.events(id!),
  });
  // No "Reset to available" here any more: only pools of ours on our own sub-domain take
  // new clients, and those become available by themselves when their client is cancelled
  // (the backend refuses a reset of any pool).

  // Save what Google holds now as our records: a dry run first (the plan shown in
  // the dialog), then the real run. Started from the "not in our records" notice,
  // the empty Users tab or the live tab.
  const [saveLiveOpen, setSaveLiveOpen] = useState(false);
  const [saveLiveFrom, setSaveLiveFrom] = useState<SaveLiveFrom>("live");
  // Both runs take the pool id as their variable: the real run goes to the pool the
  // plan was made for, even if this page has moved to another pool since.
  const saveLivePlan = useMutation({
    mutationFn: (poolId: string) => poolAudit.saveLive(poolId, true),
    // Planning re-reads the workspace (an audit), which refreshes the stored audit,
    // the counts and the access status.
    onSettled: (_data, _error, poolId) => {
      qc.invalidateQueries({ queryKey: ["admin-usage", poolId] });
      qc.invalidateQueries({ predicate: touchedByAudit });
    },
  });
  const saveLiveApply = useMutation({
    mutationFn: (poolId: string) => poolAudit.saveLive(poolId, false),
    // Records, seats (and so bills), the journal and the pool lists changed, and an
    // import adds a client and an order: refresh everything except the live Google
    // read, which saving doesn't change.
    onSuccess: () =>
      qc.invalidateQueries({ predicate: ({ queryKey: [root] }) => root !== "admin-workspace-users" }),
  });
  const startSaveLive = (from: SaveLiveFrom) => {
    setSaveLiveFrom(from);
    saveLiveApply.reset();
    // The dialog opens from this call's callback, which a reset (below) cancels, so
    // a plan still running when the page moves to another pool never shows there.
    saveLivePlan.mutate(id!, { onSettled: () => setSaveLiveOpen(true) });
  };
  const applySaveLive = () => {
    if (saveLivePlan.variables) saveLiveApply.mutate(saveLivePlan.variables);
  };
  const closeSaveLive = () => {
    setSaveLiveOpen(false);
    saveLivePlan.reset();
    saveLiveApply.reset();
  };
  // A plan, an action's outcome and a revealed password belong to one pool: drop them when
  // this page moves to another pool (the route keeps the page mounted). reset is stable,
  // so only the id matters.
  useEffect(() => {
    setSaveLiveOpen(false);
    saveLivePlan.reset();
    saveLiveApply.reset();
    sync.reset();
    reveal.reset();
    setRevealed(null);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (usage.isLoading) {
    return <div className="py-12 text-center text-body text-text-muted">Loading pool…</div>;
  }
  if (!usage.data) return <div className="py-12 text-center text-body text-text-muted">Pool not found</div>;
  const u = usage.data;

  const filteredDomains =
    tab === "active"
      ? u.domains.filter((d) => d.status !== "cancelled")
      : tab === "cancelled"
        ? u.domains.filter((d) => d.status === "cancelled")
        : u.domains;

  const filteredUsers =
    tab === "active"
      ? u.users.filter((x) => x.status !== "deleted")
      : tab === "cancelled"
        ? u.users.filter((x) => x.status === "deleted")
        : u.users;

  // Seats come from Google (the last license sync), as on the Admin pools list; the
  // domain and user tables below are our own records.
  const g = u.google;
  // Whose workspace this is (lib/poolIdentity.ts): the pool record's answer, else the
  // usage's while the record loads (a recycled pool a client holds is ours either way).
  const poolType: PoolType | null = record.data
    ? poolTypeOf(record.data)
    : (u.admin.poolType ?? g?.poolType ?? (g?.runsAsClientAdmin ? "ours" : null));
  const clientPool = poolType === "client";
  // A client's own workspace added before pool types existed: its data stays as it is.
  const legacyPool = clientPool && (record.data?.legacyPool ?? g?.legacyPool) === true;
  const runsAsClient = g?.runsAsClientAdmin === true;
  // The account the system runs as is the client's admin in a client's own workspace
  // ("Client A") and in a recycled pool a client holds. That admin is one of the client's
  // users: the page names it the client's admin, never "our admin", and counts it, and
  // its seat, with the client's.
  const clientAdminRuns = clientPool || runsAsClient;
  // The account the system runs as: the stored admin, or the one it signs in with.
  const isRunAs = (email: string) =>
    record.data
      ? isRunAsEmail(record.data, email)
      : email.trim().toLowerCase() === u.admin.impersonationEmail.toLowerCase();
  // A recycled pool: one of ours (it has a permanent system sub-domain, or a client's admin
  // runs it).
  const recycled = runsAsClient || poolType === "ours";
  // An idle recycled pool counts our admin's seat as free (see SeatLine).
  const seatForSale = record.data ? operatorSeatForSale(record.data) : false;
  // The client's users in Google and our admin's seat (seatSplit): in a client's own
  // workspace every user, its admin included, and no seat of ours.
  const seats = seatSplit(g?.clientUsers, g?.ourAdminSeat, poolType);
  const primaryDomain = g?.primaryDomain ?? null;
  const isPrimary = (domain: string) =>
    primaryDomain !== null && domain.toLowerCase() === primaryDomain.toLowerCase();
  // The workspace's primary domain gets a row of its own when no record shows it (e.g. an
  // empty recycled pool), except under "Cancelled".
  const primaryRow =
    primaryDomain !== null && tab !== "cancelled" && !filteredDomains.some((d) => isPrimary(d.domain))
      ? (g?.workspaceDomains.find((d) => isPrimary(d.domain)) ?? {
          domain: primaryDomain,
          isPrimary: true,
          verified: true,
        })
      : null;
  // No live record names the client's admin the system works through (a workspace
  // recorded before the client's admin counted as a client user).
  const adminNotRecorded = clientAdminRuns && !u.users.some((x) => x.status !== "deleted" && isRunAs(x.email));
  // The client's users in Google (in a client's own workspace its admin too) that no
  // record of ours has. An old-style pool's records stay as they are (its admin was never
  // recorded there, and an import leaves it out too), so its admin is not counted here.
  const unrecorded =
    seats.clients != null
      ? Math.max(0, seats.clients - u.stats.activeUsers - (legacyPool && adminNotRecorded ? 1 : 0))
      : 0;
  // The client's admin is one of them when no live record names it.
  const adminUnrecorded = unrecorded > 0 && adminNotRecorded && !legacyPool;

  /** "Import them": plan saving Google's users as our records (admins only). */
  const importButton = (from: SaveLiveFrom) => {
    const pending = saveLivePlan.isPending && saveLiveFrom === from;
    return (
      <button
        type="button"
        className="btn-secondary h-8 px-3"
        onClick={() => startSaveLive(from)}
        disabled={saveLivePlan.isPending || saveLiveApply.isPending}
      >
        {pending && (
          <span className="material-symbols-outlined spinner text-text-muted" aria-hidden>
            progress_activity
          </span>
        )}
        {pending ? "Reading Google…" : "Import them"}
      </button>
    );
  };

  return (
    <div>
      <PageHeader
        back={{ to: "/admin-pools", label: "Admin pools" }}
        title={u.admin.displayName}
        subtitle={
          <span className="text-text-muted">
            <span className="font-mono">{u.admin.domain}</span>
            {u.admin.provider && <> · {u.admin.provider}</>}
            {poolType && (
              <>
                {" · "}
                <span className="cursor-help" title={POOL_TYPE_HINT[poolType]}>
                  {POOL_TYPE_LABEL[poolType]}
                </span>
                {legacyPool && (
                  <>
                    {" · "}
                    <span className="cursor-help" title={LEGACY_POOL_HINT}>
                      old-style pool
                    </span>
                  </>
                )}
              </>
            )}
          </span>
        }
        actions={
          <>
            <button type="button" className="btn-secondary" onClick={() => sync.mutate()} disabled={sync.isPending}>
              <span
                className={`material-symbols-outlined text-text-secondary ${sync.isPending ? "spinner" : ""}`}
                aria-hidden
              >
                sync
              </span>
              {sync.isPending ? "Syncing…" : "Sync now"}
            </button>
            <Link to={`/admin-pools/${u.admin.id}/edit`} className="btn-secondary">
              <span className="material-symbols-outlined text-text-secondary" aria-hidden>
                edit
              </span>
              Edit
            </Link>
          </>
        }
      >
        <SeatLine
          g={g}
          total={g?.totalLicenses ?? u.admin.totalLicenses}
          recycled={recycled}
          seatForSale={seatForSale}
          poolType={poolType}
        />
        <dl className="mt-2 flex flex-wrap items-baseline gap-x-6 gap-y-1 text-[13px]">
          {clientAdminRuns ? (
            <Meta label="Runs as" title={clientPool ? RUNS_AS_CLIENT_POOL : RUNS_AS_CLIENT_ADMIN}>
              <span className="font-mono">{g?.runsAs ?? u.admin.impersonationEmail}</span> <Dot /> client's admin
            </Meta>
          ) : poolType === "ours" ? (
            <Meta label="Runs as" title={RUNS_AS_OUR_ADMIN}>
              <span className="font-mono">{g?.runsAs ?? u.admin.impersonationEmail}</span> <Dot /> our admin
            </Meta>
          ) : (
            <Meta label="Admin">
              <span className="font-mono">{u.admin.primaryEmail}</span>
            </Meta>
          )}
          {u.admin.skuId && (
            <Meta label="SKU">
              <span className="font-mono">{u.admin.skuId}</span>
            </Meta>
          )}
          {u.admin.projectName && <Meta label="Project">{u.admin.projectName}</Meta>}
          {u.admin.projectSheet && (
            <div>
              <a
                href={u.admin.projectSheet}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-text-secondary transition-colors duration-150 ease-out hover:text-brand-primary"
              >
                Project sheet
                <span className="material-symbols-outlined text-[14px] text-text-muted" aria-hidden>
                  open_in_new
                </span>
              </a>
            </div>
          )}
          {u.admin.adminCreatedAt && <Meta label="Created">{formatDate(u.admin.adminCreatedAt)}</Meta>}
          {perm.isAdmin && (
            <Meta label="Password">
              {revealed !== null ? (
                <code className="select-all rounded-md bg-bg-muted px-1.5 py-0.5 font-mono text-text-primary">
                  {revealed}
                </code>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => reveal.mutate()}
                    disabled={reveal.isPending}
                    className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary disabled:opacity-50"
                  >
                    {reveal.isPending ? "Revealing…" : "Reveal"}
                  </button>
                  {reveal.isError && (
                    <span role="alert" className="ml-2 text-status-failed-text">
                      {apiErrorMessage(reveal.error)}
                    </span>
                  )}
                </>
              )}
            </Meta>
          )}
        </dl>
      </PageHeader>

      <div className="flex flex-col gap-6">
        {sync.isError && (
          <div
            role="alert"
            className="rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text"
          >
            Sync did not finish: {apiErrorMessage(sync.error)}
          </div>
        )}

        {unrecorded > 0 && (
          <div
            role="status"
            className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-border-base bg-bg-surface px-4 py-3"
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span className="flex h-5 shrink-0 items-center" aria-hidden>
                <span className={`h-1.5 w-1.5 rounded-full ${DOT_CLASS.warning}`} />
              </span>
              <div className="min-w-0">
                <div className="text-body text-text-primary">
                  Google has {plural(unrecorded, "client user")} that {unrecorded === 1 ? "isn't" : "aren't"} in
                  our records
                </div>
                <div className="text-caption text-text-muted">
                  They were in the workspace before it was added here, or were added in Google directly
                  {adminUnrecorded && ". The client's admin, whom the system works through, is one of them"}
                </div>
              </div>
            </div>
            {perm.isAdmin && importButton("notice")}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard
            label="Recorded domains"
            value={formatCount(u.stats.activeDomains)}
            hint={`${formatCount(u.stats.cancelledDomains)} cancelled`}
          />
          <StatCard
            label="Recorded users"
            value={formatCount(u.stats.activeUsers)}
            hint={`${formatCount(u.stats.cancelledUsers)} cancelled`}
          />
          <StatCard
            label="Clients"
            value={formatCount(u.stats.uniqueClientsActive)}
            hint="One pool holds one client"
          />
        </div>

        {/* Stored result of the last Google Workspace audit (the "Workspace users
            (live)" tab below reads Google directly instead). */}
        <PoolAuditCard
          poolId={u.admin.id}
          canRun={perm.isSupport}
          pool={{ active: u.admin.status === "active", activeDomains: u.stats.activeDomains }}
          poolType={poolType}
          clientAdminRuns={clientAdminRuns}
          isRunAs={isRunAs}
          clientUsers={seats.clients}
        />

        {/* Life journey — the pool's timeline: clients placed and cancelled, hand-overs
            to the client's admin and back, resets, access changes. */}
        <section
          className="rounded-xl border border-border-base bg-bg-surface"
          aria-labelledby="journey-title"
        >
          <div className="border-b border-border-base px-5 py-4">
            <h2 id="journey-title" className="text-h3 text-text-primary">
              Life journey
            </h2>
            <p className="text-[13px] text-text-secondary">
              Clients placed and cancelled, hand-overs to the client's admin and back, and access changes
            </p>
          </div>
          <div className="px-5 py-4">
            {(events.data?.items.length ?? 0) === 0 ? (
              <p className="text-[13px] text-text-muted">No lifecycle events recorded yet</p>
            ) : (
              <ol className="relative ml-1 border-l border-border-base">
                {events.data!.items.map((ev) => (
                  <li key={ev.id} className="relative pb-4 pl-5 last:pb-0">
                    <span
                      className="absolute -left-[4.5px] top-1.5 h-2 w-2 rounded-full bg-text-primary/70 ring-4 ring-bg-surface"
                      aria-hidden
                    />
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="text-body font-medium text-text-primary">{eventLabel(ev.eventType)}</span>
                      {ev.clientLabel && (
                        <span className="text-[13px] text-text-secondary">{ev.clientLabel}</span>
                      )}
                      <span className="text-caption tabular-nums text-text-muted">
                        {formatDateTime(ev.createdAt)}
                      </span>
                    </div>
                    {ev.adminEmail && (
                      <div className="text-caption text-text-muted">
                        Admin <span className="font-mono text-text-secondary">{ev.adminEmail}</span>
                      </div>
                    )}
                    {ev.detail && <div className="mt-0.5 text-[13px] text-text-secondary">{ev.detail}</div>}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>

        <section className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
          <div className="flex flex-wrap items-end justify-between gap-x-6 border-b border-border-base px-5">
            <div role="tablist" aria-label="Pool records" className="flex gap-6">
              <TabBtn
                label="Domains"
                count={filteredDomains.length + (primaryRow ? 1 : 0)}
                active={view === "domains"}
                onClick={() => setView("domains")}
              />
              <TabBtn
                label="Users"
                count={filteredUsers.length}
                active={view === "users"}
                onClick={() => setView("users")}
              />
              <TabBtn
                label="Workspace users (live)"
                active={view === "workspace"}
                onClick={() => setView("workspace")}
              />
            </div>
            {view !== "workspace" && (
              <div
                role="group"
                aria-label="Show records"
                className="inline-flex self-center rounded-lg border border-border-base bg-bg-muted p-0.5"
              >
                <SegmentBtn label="Active" active={tab === "active"} onClick={() => setTab("active")} />
                <SegmentBtn label="Cancelled" active={tab === "cancelled"} onClick={() => setTab("cancelled")} />
                <SegmentBtn label="All" active={tab === "all"} onClick={() => setTab("all")} />
              </div>
            )}
          </div>

          {view === "domains" ? (
            <DomainsTable rows={filteredDomains} />
          ) : view === "users" ? (
            <UsersTable rows={filteredUsers} />
          ) : (
            <WorkspaceLive />
          )}
        </section>
      </div>

      <SaveLiveModal
        open={saveLiveOpen}
        plan={saveLivePlan.data}
        planError={saveLivePlan.error}
        result={saveLiveApply.data}
        applying={saveLiveApply.isPending}
        applyError={saveLiveApply.error}
        primaryDomain={primaryDomain}
        onApply={applySaveLive}
        onClose={closeSaveLive}
      />
    </div>
  );

  function DomainsTable({ rows }: { rows: AdminUsage["domains"] }) {
    if (rows.length === 0 && !primaryRow) {
      return <div className="py-12 text-center text-body text-text-muted">No domains</div>;
    }
    return (
      <div className="overflow-x-auto">
        <table className="dense-table w-full border-collapse text-left">
          <thead className={THEAD}>
            <tr>
              <th className={TH}>Domain</th>
              <th className={TH}>Client</th>
              <th className={TH}>Order</th>
              <th className={`${TH} text-right`} title="Active users of all users on the domain">
                Users
              </th>
              <th className={TH}>Status</th>
              <th className={TH}>Verification</th>
              <th className={TH}>Added</th>
              <th className={TH}>Removed</th>
              <th className={`${TH} text-right`}>Duration</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-base text-body text-text-primary">
            {primaryRow && (
              <tr
                className="bg-bg-muted/40"
                title="This workspace's primary domain in Google. No order of ours records it."
              >
                <td className={TD}>
                  <span className="inline-flex items-center gap-2">
                    <span className="font-mono text-[13px] text-text-secondary">{primaryRow.domain}</span>
                    <Chip>Primary</Chip>
                  </span>
                </td>
                <td className={`${TD} text-[13px] text-text-muted`}>Workspace primary domain</td>
                <td className={`${TD} text-text-muted`}>—</td>
                <td className={`${TD} text-right text-text-muted`}>—</td>
                <td className={`${TD} text-text-muted`}>—</td>
                <td className={TD}>
                  <StatusDot tone={primaryRow.verified ? "success" : "warning"} className="text-text-secondary">
                    {primaryRow.verified ? "Verified" : "Not verified"}
                  </StatusDot>
                </td>
                <td className={`${TD} text-caption text-text-muted`}>—</td>
                <td className={`${TD} text-caption text-text-muted`}>—</td>
                <td className={`${TD} text-right text-text-muted`}>—</td>
              </tr>
            )}
            {rows.map((d) => {
              const status = statusView(DOMAIN_STATUS, d.status);
              const verify = statusView(VERIFY_STATUS, d.verificationStatus);
              return (
                <tr key={d.id} className={ROW}>
                  <td className={TD}>
                    <span className="inline-flex items-center gap-2">
                      <span className="font-mono text-[13px]">{d.domain}</span>
                      {isPrimary(d.domain) && (
                        <Chip title="The workspace's primary domain in Google">Primary</Chip>
                      )}
                    </span>
                  </td>
                  <td className={TD}>
                    <Link to={`/clients/${d.order.client.id}`} className={NAME_LINK}>
                      {d.order.client.fullName}
                    </Link>
                    <div className="text-caption text-text-muted">{d.order.client.email}</div>
                  </td>
                  <td className={TD}>
                    <Link to={`/orders/${d.order.id}`} className={ID_LINK}>
                      {d.order.orderNumber}
                    </Link>
                  </td>
                  <td className={`${TD} text-right tabular-nums`}>
                    {d.activeUserCount}/{d.userCount}
                  </td>
                  <td className={TD}>
                    <StatusDot tone={status.tone}>{status.label}</StatusDot>
                  </td>
                  <td className={TD}>
                    <StatusDot tone={verify.tone}>{verify.label}</StatusDot>
                  </td>
                  <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                    {d.addedAt ? formatDate(d.addedAt) : "—"}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                    {d.removedAt ? formatDate(d.removedAt) : "—"}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-right text-[13px] tabular-nums text-text-secondary`}>
                    {d.durationDays !== null ? durationText(d.durationDays) : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  function UsersTable({ rows }: { rows: typeof u.users }) {
    if (rows.length === 0 && tab !== "cancelled" && unrecorded > 0) {
      // Not "No users": Google has users here that were never recorded.
      return (
        <div className="flex flex-col items-center gap-1 px-5 py-12 text-center">
          <div className="text-body text-text-secondary">No users in our records yet</div>
          <p className="max-w-xl text-caption text-text-muted">
            Google has {plural(unrecorded, "client user")} in this workspace that{" "}
            {unrecorded === 1 ? "isn't" : "aren't"} recorded here. Workspace users (live) shows{" "}
            {unrecorded === 1 ? "it" : "them"}.
          </p>
          {perm.isAdmin && <div className="mt-3">{importButton("users")}</div>}
        </div>
      );
    }
    if (rows.length === 0) {
      return <div className="py-12 text-center text-body text-text-muted">No users</div>;
    }
    return (
      <div className="overflow-x-auto">
        <table className="dense-table w-full border-collapse text-left">
          <thead className={THEAD}>
            <tr>
              <th className={TH}>Email</th>
              <th className={TH}>Name</th>
              <th className={TH}>Domain</th>
              <th className={TH}>Client</th>
              <th className={TH}>Order</th>
              <th className={TH}>Status</th>
              <th className={TH}>Provisioned</th>
              <th className={TH}>Deleted</th>
              <th className={`${TH} text-right`}>Duration</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-base text-body text-text-primary">
            {rows.map((x) => {
              const status = statusView(USER_STATUS, x.status);
              return (
                <tr key={x.id} className={ROW}>
                  <td className={TD}>
                    <span className="inline-flex items-center gap-2">
                      <span className="font-mono text-[13px]">{x.email}</span>
                      {/* the live account the system works through, when it is the client's;
                          else a domain's admin (its first user, made super admin) */}
                      {(x.isRunAs ?? (clientAdminRuns && x.status !== "deleted" && isRunAs(x.email))) ? (
                        <Chip title={CLIENT_ADMIN_CHIP}>Client's admin</Chip>
                      ) : (
                        x.isWorkspaceAdmin && <Chip title={DOMAIN_ADMIN_CHIP}>Admin</Chip>
                      )}
                    </span>
                  </td>
                  <td className={TD}>{x.fullName}</td>
                  <td className={`${TD} font-mono text-[13px] text-text-secondary`}>{x.domain}</td>
                  <td className={TD}>
                    <Link to={`/clients/${x.order.client.id}`} className={NAME_LINK}>
                      {x.order.client.fullName}
                    </Link>
                  </td>
                  <td className={TD}>
                    <Link to={`/orders/${x.order.id}`} className={ID_LINK}>
                      {x.order.orderNumber}
                    </Link>
                  </td>
                  <td className={TD}>
                    <StatusDot tone={status.tone}>{status.label}</StatusDot>
                  </td>
                  <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                    {x.provisionedAt ? formatDate(x.provisionedAt) : "—"}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                    {x.deletedAt ? formatDate(x.deletedAt) : "—"}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-right text-[13px] tabular-nums text-text-secondary`}>
                    {x.durationDays !== null ? durationText(x.durationDays) : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  function WorkspaceLive() {
    if (workspace.isLoading) {
      return (
        <div className="py-8 text-center text-body text-text-muted">Loading live users from Google…</div>
      );
    }
    if (workspace.error) {
      const data = (workspace.error as { response?: { data?: { error?: string; hint?: string } } })
        .response?.data;
      return (
        <div className="m-5 rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-status-failed-text">
          <div className="text-body font-medium">{data?.error ?? "Could not fetch Workspace users"}</div>
          {data?.hint && <div className="mt-1 text-caption opacity-80">{data.hint}</div>}
        </div>
      );
    }
    const d = workspace.data;
    if (!d) return null;
    // Counted the way the header counts: client users, plus our admin's seat when it is
    // counted (an idle recycled pool counts it as free, although Google still counts it).
    // The API marks our own accounts (operator, console login, a legacy placeholder
    // admin) and counts the used seats like the license sync; an older API doesn't,
    // so fall back to the stored admin email and the last sync's split. Where the system
    // works through the client's admin, that admin is a client user whatever an older
    // API marked: only another account it marks is ours (a legacy placeholder admin).
    const runsThrough = (x: WorkspaceUser) => x.isRunAs ?? isRunAs(x.primaryEmail);
    const isOurs = (x: WorkspaceUser) =>
      clientAdminRuns ? x.isOurAdmin === true && !runsThrough(x) : (x.isOurAdmin ?? runsThrough(x));
    const isClientAdmin = (x: WorkspaceUser) => clientAdminRuns && runsThrough(x);
    const clientsLive = d.users.filter((x) => !isOurs(x)).length;
    // An account of ours that the used seats leave out: an idle recycled pool's admin, or a
    // legacy placeholder admin in a client's own workspace (no seat of ours is counted there).
    const usedLive =
      d.used ??
      clientsLive + (clientsLive < d.users.length && !clientPool ? (g?.ourAdminSeat ?? 1) : 0);
    const oursLive: 0 | 1 = clientPool ? 0 : usedLive - clientsLive >= 1 ? 1 : 0;
    const savePending = saveLivePlan.isPending && saveLiveFrom === "live";
    return (
      <div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border-base px-5 py-3 text-[13px]">
          <SeatCounts
            used={usedLive}
            total={d.totalLicenses}
            clients={clientsLive}
            ours={oursLive}
            free={Math.max(0, d.totalLicenses - usedLive)}
            poolType={poolType}
            recycled={recycled}
            runsAsClientAdmin={runsAsClient}
            seatForSale={!clientPool && oursLive === 0 && clientsLive < d.users.length}
          />
          <Dot />
          <span className="text-text-muted">Live from Google, not saved</span>
          {perm.isAdmin && (
            <button
              type="button"
              className="btn-secondary ml-auto h-8 px-3"
              title="Save these users and the workspace's domains as our records"
              onClick={() => startSaveLive("live")}
              disabled={saveLivePlan.isPending || saveLiveApply.isPending}
            >
              {savePending && (
                <span className="material-symbols-outlined spinner text-text-muted" aria-hidden>
                  progress_activity
                </span>
              )}
              {savePending ? "Reading Google…" : "Save as our records"}
            </button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className={THEAD}>
              <tr>
                <th className={TH}>Email</th>
                <th className={TH}>Name</th>
                <th className={TH}>Role</th>
                <th className={TH}>Status</th>
                <th className={TH}>Last login</th>
                <th className={TH}>Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {d.users.map((wu) => (
                <tr
                  key={wu.primaryEmail}
                  className={
                    isOurs(wu) || isClientAdmin(wu) ? "bg-bg-muted/50 transition-colors duration-150 ease-out" : ROW
                  }
                >
                  <td className={`${TD} font-mono text-[13px]`}>{wu.primaryEmail}</td>
                  <td className={TD}>{wu.fullName ?? <span className="text-text-muted">—</span>}</td>
                  <td className={TD}>
                    <div className="flex flex-wrap gap-1">
                      {isClientAdmin(wu) ? (
                        <Chip title={CLIENT_ADMIN_CHIP}>Client's admin</Chip>
                      ) : (
                        isOurs(wu) && <Chip>Our admin</Chip>
                      )}
                      {wu.isAdmin && <Chip>Super admin</Chip>}
                      {!isOurs(wu) && !isClientAdmin(wu) && !wu.isAdmin && <span className="text-text-muted">—</span>}
                    </div>
                  </td>
                  <td className={TD}>
                    {wu.suspended ? (
                      <StatusDot tone="warning">Suspended</StatusDot>
                    ) : (
                      <StatusDot tone="success">Active</StatusDot>
                    )}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                    {wu.lastLoginTime && !wu.lastLoginTime.startsWith("1970")
                      ? formatDate(wu.lastLoginTime)
                      : "Never"}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                    {wu.creationTime ? formatDate(wu.creationTime) : "—"}
                  </td>
                </tr>
              ))}
              {d.users.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-5 py-8 text-center text-text-muted">
                    No users in this workspace
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }
}

function durationText(n: number): string {
  return `${formatCount(n)} ${n === 1 ? "day" : "days"}`;
}

/** One label and value in the header's meta line; `title` explains it on hover. */
function Meta({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className={`flex items-baseline gap-1.5 ${title ? "cursor-help" : ""}`} title={title}>
      <dt className="text-text-muted">{label}</dt>
      <dd className="text-text-secondary">{children}</dd>
    </div>
  );
}

const RUNS_AS_CLIENT_ADMIN =
  "While a client holds this pool, our own admin is removed and the system works through the client's super admin. Cancelling the client brings our admin back on the sub-domain.";

/** A client's own workspace added before pool types existed. */
const LEGACY_POOL_HINT =
  "Added before pool types existed, so its data stays as it is: the system never recycles, imports or cleans it up, and it never takes a new client.";

/** A client's own workspace ("Client A"): the stored admin is the client's. */
const RUNS_AS_CLIENT_POOL =
  "This workspace was bought on the client's own domain, so its admin is the client's: one of the client's users, whom the system works through. When the client cancels, our admin takes over on our sub-domain and this admin is deleted with the client's other users.";

/** One of our pools that our own admin runs: it is idle, or a client is being placed. */
const RUNS_AS_OUR_ADMIN =
  "Our admin, on our own sub-domain. When a client is placed here, the client's admin takes over and our admin is deleted, which frees its seat for the client.";

/** A recorded domain admin's chip, as on the order page. */
const DOMAIN_ADMIN_CHIP = "Google super-admin: this user manages the domain in admin.google.com";

/** The role chip of the client's admin the system works through, in the pool's user lists. */
const CLIENT_ADMIN_CHIP = "The client's admin: one of the client's users, whom the system works through. It is not ours.";

/** The hover on the client users of a client's own workspace. */
const CLIENT_POOL_USERS =
  "Every user in this workspace is the client's, its admin included: the system works through that admin, and no account of ours holds a seat here.";

const OUR_ADMIN_REMOVED =
  "Our admin is removed while a client holds this pool, so every used seat is the client's";

/** A recycled pool whose own admin is still in the workspace (a client is being placed). */
const OUR_ADMIN_HOLDS_SEAT =
  "Our admin holds one of these seats while it is in the workspace. Once the pool is handed to the client's admin, our admin is removed and that seat goes to the client.";

/** Handed over, but our admin could not be removed yet. */
const OUR_ADMIN_LEFT_BEHIND =
  "The pool is handed to the client's admin, but our admin is still in the workspace and holds one of these seats. The system keeps trying to remove it, which frees that seat.";

/**
 * Why an idle recycled pool shows our admin's seat as free. Google still counts it (automatic
 * licensing gives every account a seat); it is freed when the next client is handed the pool.
 * A 1-seat pool can't be handed over: the client's admin needs a seat before ours is removed.
 */
const OUR_ADMIN_SEAT_FOR_SALE =
  "Our admin still holds one of these seats in Google. It is counted as free here because our admin is removed when the next client is handed this pool, which frees that seat.";
const OUR_ADMIN_ONLY_SEAT =
  "Our admin holds this pool's only seat in Google, so no client can be placed here: the client's admin needs a seat of its own before our admin can be removed. Add a seat in Google first.";

/**
 * The hover on "N client users": in a client's own workspace, that every user is the
 * client's; in our pools, where our admin's seat is (held, removed, or counted as free).
 * A pool of neither known type (its record still loading) gets none.
 */
function seatHover({
  ours,
  total,
  recycled,
  runsAsClientAdmin,
  seatForSale,
  poolType,
}: {
  /** our admin's seat among the used ones (0 or 1), null when unknown */
  ours: number | null;
  total: number;
  recycled: boolean;
  runsAsClientAdmin: boolean;
  /** an idle recycled pool: our admin's seat is counted as free */
  seatForSale: boolean;
  poolType: PoolType | null;
}): string | undefined {
  if (poolType === "client") return CLIENT_POOL_USERS;
  if (runsAsClientAdmin) return ours === 1 ? OUR_ADMIN_LEFT_BEHIND : ours === 0 ? OUR_ADMIN_REMOVED : undefined;
  if (!recycled && !seatForSale) return undefined;
  // our admin runs this recycled pool: it is idle, or a client is being placed
  if (total < 2) return OUR_ADMIN_ONLY_SEAT;
  if (ours === 1) return OUR_ADMIN_HOLDS_SEAT;
  if (ours === 0 && seatForSale) return OUR_ADMIN_SEAT_FOR_SALE;
  return undefined;
}

/** The "·" between the parts of a line. */
function Dot() {
  return (
    <span className="text-text-muted" aria-hidden>
      ·
    </span>
  );
}

/**
 * A pool's seats as slots and words, shared by the header and the live users tab: used,
 * the client's users (plus our admin when it holds a counted seat), free. Filled slots are
 * client users, the blue slot is our admin, hollow slots are free. In a client's own
 * workspace every user is the client's, its admin included, and no seat is ours: "3 of 3
 * seats used · 3 client users · 0 free". In an idle pool of ours, our admin's seat is
 * counted as free, since our admin is deleted when the next client comes: "0 client users
 * · 3 free for a new client · our admin's seat is freed when the client comes".
 */
function SeatCounts({
  used,
  total,
  clients,
  ours,
  free,
  poolType,
  recycled,
  runsAsClientAdmin,
  seatForSale,
}: {
  used: number;
  total: number;
  /** the client's users in Google, null when unknown */
  clients: number | null;
  /** our admin's seat among the used ones (0 or 1), null when unknown */
  ours: 0 | 1 | null;
  free: number;
  poolType: PoolType | null;
  recycled: boolean;
  runsAsClientAdmin: boolean;
  /** our admin is in the workspace, but its seat is counted as free (an idle recycled pool) */
  seatForSale: boolean;
}) {
  const forNewClient = poolType !== "client" && !runsAsClientAdmin && seatForSale && ours === 0;
  return (
    <>
      <SeatSlots used={used} total={total} ours={ours} />
      <span className="tabular-nums text-text-primary">
        {formatCount(used)} of {plural(total, "seat")} used
      </span>
      {clients !== null && (
        <>
          <Dot />
          <span
            className="tabular-nums text-text-secondary"
            title={seatHover({ ours, total, recycled, runsAsClientAdmin, seatForSale, poolType })}
          >
            {plural(clients, "client user")}
            {ours === 1 && " + our admin"}
          </span>
        </>
      )}
      <Dot />
      <span className="tabular-nums text-text-secondary">
        {formatCount(free)} free{forNewClient && " for a new client"}
      </span>
      {forNewClient && (
        <>
          <Dot />
          <span className="text-text-muted" title={OUR_ADMIN_SEAT_FOR_SALE}>
            our admin's seat is freed when the client comes
          </span>
        </>
      )}
      {used > total && (
        <>
          <Dot />
          <span className="tabular-nums text-status-warning-text">{formatCount(used - total)} over</span>
        </>
      )}
    </>
  );
}

/**
 * The header's seat line, from Google's count at the last license sync: the same
 * numbers as the Admin pools list (see SeatCounts). On a recycled pool a hover on the
 * client users says where our admin's seat is: held while our admin is in the workspace,
 * gone with it once a client holds the pool, or counted as free while the pool is idle
 * (`seatForSale`). In a client's own workspace the client's admin is one of the client
 * users (seatSplit folds back an older API's seat of "our admin").
 */
function SeatLine({
  g,
  total,
  recycled,
  seatForSale,
  poolType,
}: {
  g: PoolGoogleFacts | undefined;
  total: number;
  recycled: boolean;
  seatForSale: boolean;
  poolType: PoolType | null;
}) {
  const used = g?.usedLicenses ?? null;
  if (used === null) {
    // Why nothing is counted: the system can't get in, or no sync has run yet.
    const access = g?.accessStatus ?? null;
    const why =
      access === null || access === "ok"
        ? null
        : access === "error"
          ? "the last check failed"
          : `the system can't get into this workspace (${ACCESS[access]?.label ?? access})`;
    return (
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-body">
        <SeatSlots used={null} total={total} />
        <span className="text-text-secondary">{why ? `Seats not counted: ${why}` : "Seats not counted yet"}</span>
        <Dot />
        <span className="tabular-nums text-text-muted">{plural(total, "seat")} purchased</span>
      </div>
    );
  }
  const { clients, ours } = seatSplit(g?.clientUsers, g?.ourAdminSeat, poolType);
  const free = g?.freeLicenses ?? Math.max(0, total - used);
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-body">
      <SeatCounts
        used={used}
        total={total}
        clients={clients}
        ours={ours}
        free={free}
        poolType={poolType}
        recycled={recycled}
        runsAsClientAdmin={g?.runsAsClientAdmin === true}
        seatForSale={seatForSale}
      />
      {g?.syncedAt && (
        <>
          <Dot />
          <span className="text-caption text-text-muted" title={`Last license sync ${formatDateTime(g.syncedAt)}`}>
            Counted in Google {formatTimeAgo(g.syncedAt)}
          </span>
        </>
      )}
    </div>
  );
}

// ── Save Google's data as our records ────────────────────────────────────────

const SAVE_LIVE_TITLE: Record<SaveLiveReport["mode"], string> = {
  import: "Import from Google",
  update: "Save Google's data as our records",
  nothing: "Nothing to save",
  busy: "Try again in a moment",
  no_access: "Can't read this workspace",
};

function changeCount(r: SaveLiveReport): number {
  return r.added.length + r.renamed.length + r.removed.length + r.newDomains.length + r.seatChanges.length;
}

/**
 * The plan of a dry run, then the result of the real run. Import and update plans
 * can be applied; "nothing", "busy" and "no_access" only say why there is nothing to do.
 */
function SaveLiveModal({
  open,
  plan,
  planError,
  result,
  applying,
  applyError,
  primaryDomain,
  onApply,
  onClose,
}: {
  open: boolean;
  plan: SaveLiveReport | undefined;
  planError: unknown;
  result: SaveLiveReport | undefined;
  applying: boolean;
  applyError: unknown;
  primaryDomain: string | null;
  onApply: () => void;
  onClose: () => void;
}) {
  if (!open) return null;
  if (!plan) {
    return (
      <ConfirmModal
        open
        title="Couldn't read Google"
        message={
          planError && isTimeoutError(planError)
            ? "Google is taking longer than usual to answer. Try again in a minute."
            : planError
              ? apiErrorMessage(planError)
              : "No answer from the server. Try again."
        }
        hideConfirm
        onConfirm={onClose}
        onClose={onClose}
      />
    );
  }
  const done = result !== undefined;
  const canApply = !done && (plan.mode === "import" || (plan.mode === "update" && changeCount(plan) > 0));
  // The real run can still find nothing to do, or the pool busy, if things changed since
  // the plan (or an import failed); its message says why.
  const title = !done
    ? SAVE_LIVE_TITLE[plan.mode]
    : result.mode === "import"
      ? "Imported into our records"
      : result.mode === "update"
        ? "Saved to our records"
        : result.mode === "nothing"
          ? "Nothing was saved"
          : SAVE_LIVE_TITLE[result.mode];
  const confirmLabel =
    plan.mode === "import"
      ? plan.added.length > 0
        ? `Import ${plural(plan.added.length, "user")}`
        : "Import"
      : "Save changes";
  return (
    <ConfirmModal
      open
      title={title}
      message={<SaveLiveSummary report={result ?? plan} done={done} primaryDomain={primaryDomain} />}
      confirmLabel={confirmLabel}
      confirmTone="primary"
      hideConfirm={!canApply}
      busy={applying}
      errorMessage={
        applyError
          ? isTimeoutError(applyError)
            ? "This is taking longer than usual and may still finish. Close this and reload the page in a minute."
            : `Could not save: ${apiErrorMessage(applyError)}`
          : null
      }
      onConfirm={onApply}
      onClose={onClose}
    />
  );
}

function SaveLiveSummary({
  report,
  done,
  primaryDomain,
}: {
  report: SaveLiveReport;
  done: boolean;
  primaryDomain: string | null;
}) {
  const client = report.mode === "import" ? report.adopt?.plan[0] : undefined;
  // Pools an import left out; a "nothing" answer already gives the reason in its message.
  const notImported = report.mode === "import" ? (report.adopt?.skipped ?? []) : [];
  const mono = "font-mono text-[13px] text-text-primary";
  const sections: Array<{ key: string; title: string; note?: string; rows: ReactNode[] }> = [
    {
      key: "added",
      title: done ? "Added" : "To add",
      rows: report.added.map((x) => (
        <>
          <span className={mono}>{x.email}</span>
          {x.fullName && <span className="text-caption text-text-muted">{x.fullName}</span>}
        </>
      )),
    },
    {
      key: "renamed",
      title: done ? "Renamed" : "To rename",
      note: "Renamed in Google",
      rows: report.renamed.map((x) =>
        x.from === x.to ? (
          // only the name changed
          <>
            <span className={mono}>{x.to}</span>
            {x.fullName && <span className="text-caption text-text-muted">Name: {x.fullName}</span>}
          </>
        ) : (
          <>
            <span className={mono}>
              {x.from} <span className="text-text-muted">→</span> {x.to}
            </span>
            {x.fullName && <span className="text-caption text-text-muted">{x.fullName}</span>}
          </>
        ),
      ),
    },
    {
      key: "removed",
      title: done ? "Removed" : "To remove",
      note: "Not in Google any more",
      rows: report.removed.map((x) => <span className={mono}>{x.email}</span>),
    },
    {
      key: "domains",
      title: done ? "Domains added" : "Domains to add",
      rows: report.newDomains.map((d) => (
        <>
          <span className={mono}>{d}</span>
          {primaryDomain !== null && d.toLowerCase() === primaryDomain.toLowerCase() && <Chip>Primary</Chip>}
        </>
      )),
    },
    {
      key: "seats",
      title: "Seat changes",
      rows: report.seatChanges.map((x) => (
        <>
          <span className={mono}>{x.orderNumber}</span>
          <span className="text-[13px] tabular-nums text-text-secondary">
            {formatCount(x.from)} <span className="text-text-muted">→</span> {plural(x.to, "seat")}
          </span>
        </>
      )),
    },
    {
      key: "unrecordable",
      title: "Can't be recorded",
      note: "Left as they are",
      rows: (report.skipped ?? []).map((x) => (
        <>
          <span className={mono}>{x.email}</span>
          <span className="text-caption text-status-warning-text">{x.reason}</span>
        </>
      )),
    },
    {
      key: "not-imported",
      title: "Not imported",
      rows: notImported.map((x) => (
        <>
          <span className="text-[13px] text-text-primary">{x.pool}</span>
          <span className="text-caption text-status-warning-text">{x.reason}</span>
        </>
      )),
    },
  ].filter((s) => s.rows.length > 0);

  return (
    <div className="flex flex-col gap-4">
      <p>{report.message}</p>
      {client && (
        <p className="text-[13px]">
          {/* adopt.clients counts the new clients; one pool makes at most one */}
          {(report.adopt?.clients ?? 0) > 0 ? "New client" : "Existing client"} <strong>{client.client}</strong>{" "}
          <span className="font-mono text-text-secondary">{client.email}</span>
        </p>
      )}
      {sections.length > 0 && (
        <div className="max-h-[50vh] overflow-y-auto rounded-lg border border-border-base">
          {sections.map((s, i) => (
            <section key={s.key} className={i > 0 ? "border-t border-border-base" : ""}>
              <h3 className="flex items-baseline gap-2 bg-bg-muted px-3 py-1.5 text-[12px] font-medium text-text-secondary">
                {s.title}
                <span className="font-normal tabular-nums text-text-muted">{formatCount(s.rows.length)}</span>
                {s.note && <span className="ml-auto font-normal text-text-muted">{s.note}</span>}
              </h3>
              <ul className="divide-y divide-border-base">
                {s.rows.map((row, j) => (
                  <li key={j} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-1.5">
                    {row}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {!done && (report.mode === "import" || report.mode === "update") && (
        <p className="text-caption text-text-muted">
          This only reads Google; nothing changes there.
          {report.mode === "import" &&
            " The new order is marked paid, since its billing was handled outside the system."}
        </p>
      )}
    </div>
  );
}

/** A view tab: ink text and a 2px ink underline when active. */
function TabBtn({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count?: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`-mb-px inline-flex h-11 items-center gap-1.5 border-b-2 text-[14px] font-medium transition-colors duration-150 ease-out ${
        active
          ? "border-text-primary text-text-primary"
          : "border-transparent text-text-secondary hover:text-text-primary"
      }`}
    >
      {label}
      {count !== undefined && (
        <span className="text-[13px] font-normal tabular-nums text-text-muted">{formatCount(count)}</span>
      )}
    </button>
  );
}

/** One option of the Active / Cancelled / All switch: a surface step when active. */
function SegmentBtn({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`h-7 rounded-md px-3 text-[13px] font-medium transition-colors duration-150 ease-out ${
        active
          ? "bg-bg-surface text-text-primary shadow-[0_1px_2px_rgba(0,0,0,0.05)]"
          : "text-text-secondary hover:text-text-primary"
      }`}
    >
      {label}
    </button>
  );
}

// ── Google Workspace audit ───────────────────────────────────────────────────

type PoolFacts = { active: boolean; activeDomains: number };

/**
 * Whose workspace a pool is and who the system runs as, for the audit card's words (see
 * lib/poolIdentity.ts). Where the system works through the client's admin (a client's own
 * workspace, or a recycled pool a client holds), that admin is a client user, whatever
 * an older API marked as our operator. `clientUsers`: the client's users in Google as the
 * page header counts them, null when unknown.
 */
type PoolOwner = {
  poolType: PoolType | null;
  clientAdminRuns: boolean;
  isRunAs: (email: string) => boolean;
  clientUsers: number | null;
};

/** Why a client's own workspace is not offered to new clients, until the picker's answer is loaded. */
const CLIENT_POOL_NOT_OFFERED =
  "Not offered to new clients: this is a client's own workspace. New clients only go into our own pools.";

/**
 * Why this pool is or is not offered to new clients. Follows the backend's rules
 * (one pool holds one client; new clients only go into empty, working pools of ours, never
 * into a client's own workspace), and once the backend's own answer for this pool is
 * loaded (`candidate`, the pool picker's), its reason: e.g. a recycled pool with 1 seat, or
 * one whose last client's cancel has not finished securing our admin. The backend stays
 * the final word when an order is placed.
 */
function newClientNote(
  ws: PoolWorkspace,
  pool: PoolFacts,
  candidate: PoolCandidate | null | undefined,
  poolType: PoolType | null,
): { ok: boolean; text: string } {
  if (!pool.active) return { ok: false, text: "Not offered to new clients: this pool is not active" };
  if (ws.accessStatus === null) {
    return { ok: false, text: "Not offered to new clients until the pool has been checked" };
  }
  if (ws.accessStatus === "error") {
    return { ok: false, text: "Not offered to new clients until a check works" };
  }
  if (ws.accessStatus !== "ok") {
    return { ok: false, text: "Not offered to new clients: the system cannot act in this workspace" };
  }
  if (pool.activeDomains > 0) {
    return {
      ok: false,
      text: "Holds a client already. One pool holds one client, so only that client can add to it.",
    };
  }
  if (poolType === "client") {
    if (candidate?.eligible) return { ok: true, text: "Empty and working, so a new client can be placed here" };
    return {
      ok: false,
      text: candidate?.reason ? `Not offered to new clients: ${candidate.reason}` : CLIENT_POOL_NOT_OFFERED,
    };
  }
  if (ws.workspaceUserCount === null) {
    return { ok: false, text: "Not offered to new clients until an audit counts its users" };
  }
  if (ws.workspaceUserCount > 0) {
    return {
      ok: false,
      text: `Not offered to new clients: ${plural(ws.workspaceUserCount, "user")} besides our admin. New clients only go into empty pools.`,
    };
  }
  if (candidate && !candidate.eligible && candidate.reason) {
    return { ok: false, text: `Not offered to new clients: ${candidate.reason}` };
  }
  return { ok: true, text: "Empty and working, so a new client can be placed here" };
}

/**
 * The stored result of the last Google Workspace audit: access status, domains,
 * admins and users. Domains and users stay visible when a later check fails.
 */
function PoolAuditCard({
  poolId,
  canRun,
  pool,
  ...owner
}: {
  poolId: string;
  canRun: boolean;
  pool: PoolFacts;
} & PoolOwner) {
  const qc = useQueryClient();
  const audit = useQuery({
    queryKey: auditKey(poolId),
    queryFn: () => poolAudit.pool(poolId),
  });
  const run = useMutation({
    mutationFn: () => poolAudit.runOne(poolId),
    onSuccess: (fresh) => {
      qc.setQueryData(auditKey(poolId), fresh);
      // The journal may have an "access lost / restored" entry now, pool lists and
      // audit summaries show this pool's access status, and the page's usage carries
      // the client-user count and the domains (header, notice, primary domain).
      qc.invalidateQueries({ queryKey: ["admin-events", poolId] });
      qc.invalidateQueries({ queryKey: ["admin-usage", poolId] });
      qc.invalidateQueries({
        predicate: ({ queryKey: [root, sub] }) =>
          root === "admin-pools" ||
          root === "admins" ||
          (typeof root === "string" && root.startsWith("pool-audit") && sub !== "pool"),
      });
    },
  });

  const ws = audit.data;
  const neverChecked = !!ws && ws.accessStatus === null && ws.users.length === 0;
  // The pool picker's own answer for this pool (eligible for a new client, or why not).
  // Under the "admins" key, so an audit's refresh reloads it.
  const candidate = useQuery({
    queryKey: ["admins", "candidate", poolId],
    queryFn: () => admins.candidates(undefined, poolId),
    select: (items) => items.find((c) => c.id === poolId) ?? null,
  });

  const runButton = (primary: boolean) => (
    <button
      type="button"
      className={primary ? "btn-primary" : "btn-secondary"}
      onClick={() => run.mutate()}
      disabled={run.isPending}
    >
      {run.isPending && (
        <span className={`material-symbols-outlined spinner ${primary ? "" : "text-text-muted"}`} aria-hidden>
          progress_activity
        </span>
      )}
      {run.isPending ? "Auditing…" : "Run audit now"}
    </button>
  );

  return (
    <section
      className="overflow-hidden rounded-xl border border-border-base bg-bg-surface"
      aria-labelledby="audit-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border-base px-5 py-4">
        <div className="min-w-0">
          <h2 id="audit-title" className="text-h3 text-text-primary">
            Google Workspace audit
          </h2>
          <p className="text-[13px] text-text-secondary">
            Saved result of the last audit, kept even when a later check fails
          </p>
        </div>
        {canRun && !audit.isLoading && !neverChecked && runButton(false)}
      </div>

      {run.isPending && (
        <div className="border-b border-border-base px-5 py-2.5 text-[13px] text-text-secondary">
          Checking this workspace in Google. This can take up to a minute.
        </div>
      )}
      {run.isError && (
        <div className="mx-5 mt-4 rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text">
          {isTimeoutError(run.error)
            ? "The audit is taking longer than usual. It may still finish, so reload this page in a minute."
            : `The audit could not run: ${apiErrorMessage(run.error)}`}
        </div>
      )}

      {audit.isLoading ? (
        <div className="px-5 py-4 text-[13px] text-text-muted">Loading the saved audit…</div>
      ) : !ws ? (
        <div className="m-5 rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text">
          Could not load the saved audit: {apiErrorMessage(audit.error)}
        </div>
      ) : neverChecked ? (
        <div className="flex flex-col items-center gap-2 px-5 py-12 text-center">
          <div className="text-h3 text-text-primary">Not audited yet</div>
          <p className="max-w-xl text-body text-text-secondary">
            This pool has never been checked. An audit checks that the stored admin still works in
            this Google Workspace, then saves its domains, admins and users here.
          </p>
          {canRun ? (
            <div className="mt-2">{runButton(true)}</div>
          ) : (
            <p className="text-caption text-text-muted">
              You need the support role or higher to run an audit
            </p>
          )}
        </div>
      ) : (
        <AuditDetails ws={ws} pool={pool} candidate={candidate.data} {...owner} />
      )}
    </section>
  );
}

function AuditDetails({
  ws,
  pool,
  candidate,
  poolType,
  clientAdminRuns,
  isRunAs,
  clientUsers,
}: {
  ws: PoolWorkspace;
  pool: PoolFacts;
  candidate?: PoolCandidate | null;
} & PoolOwner) {
  const [filter, setFilter] = useState("");
  const clientPool = poolType === "client";
  // The client's admin the system works through (the API marks the run-as account; an older
  // API doesn't, so the pool record decides), and the accounts of ours: our operator, a
  // legacy placeholder admin (an older API also marked a client's own admin as our operator).
  const isClientAdmin = (x: PoolWorkspaceUserRow) => clientAdminRuns && (x.isRunAs ?? isRunAs(x.email));
  const isOurs = (x: PoolWorkspaceUserRow) => x.isOperator && !isClientAdmin(x);

  const meta = ACCESS[ws.accessStatus ?? "unchecked"] ?? {
    label: String(ws.accessStatus),
    tone: "neutral" as DotTone,
    meaning: "",
  };
  // A working, active pool with no users is "Empty" (yellow), as on the pools list, but only
  // while it holds no client's live domains and the pool picker takes it (a recycled pool
  // with 1 seat, or one not marked available yet, is not; nor is a client's own workspace):
  // then it really is offered to new clients.
  const empty =
    ws.accessStatus === "ok" &&
    ws.workspaceUserCount === 0 &&
    pool.active &&
    pool.activeDomains === 0 &&
    (candidate ? candidate.eligible : !clientPool);
  const dot = empty ? { label: "Empty", tone: "yellow" as DotTone } : meta;
  const problem = ws.accessStatus !== null && ws.accessStatus !== "ok";
  const hasList = ws.users.length > 0 || ws.workspaceDomains.length > 0;
  const note = newClientNote(ws, pool, candidate, poolType);
  // Every user row saved by one audit carries that audit's time.
  const savedAt = ws.users.reduce<string | null>(
    (latest, x) => (!latest || x.auditedAt > latest ? x.auditedAt : latest),
    null,
  );
  // The list's users that are not ours; in a client's own workspace, also those besides the
  // client's admin, which is how an older API counted them.
  const listedOthers = ws.users.filter((x) => !isOurs(x)).length;
  const listedBesidesAdmin = listedOthers - ws.users.filter(isClientAdmin).length;
  // A later count (a license sync) that this saved list doesn't match. A client's own
  // workspace matches either way of counting, since an older API left its admin out.
  const countDiffers =
    ws.workspaceUserCount !== null &&
    ws.workspaceUserCount !== listedOthers &&
    !(clientPool && ws.workspaceUserCount === listedBesidesAdmin);
  // The count line under "Users": in a client's own workspace, from this list (every user is
  // the client's, its admin included); in our pools, the last check's count.
  const superAdmins = clientPool ? ws.users.filter((x) => x.isAdmin && !isOurs(x)).length : ws.workspaceAdminCount;
  // The users a check counted, in words: in a client's own workspace the page's count of the
  // client's users, its admin included; in a recycled pool a client holds, the client's
  // users; while our admin runs one of our pools, the users besides it.
  const countedText = clientPool
    ? clientUsers !== null
      ? `${plural(clientUsers, "client user")}, the client's admin included`
      : null
    : ws.workspaceUserCount !== null
      ? clientAdminRuns
        ? plural(ws.workspaceUserCount, "client user")
        : `${plural(ws.workspaceUserCount, "user")} besides our admin`
      : null;
  const domains = [...ws.workspaceDomains].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.domain.localeCompare(b.domain),
  );
  const q = filter.trim().toLowerCase();
  const users = q
    ? ws.users.filter(
        (x) => x.email.toLowerCase().includes(q) || (x.fullName ?? "").toLowerCase().includes(q),
      )
    : ws.users;

  return (
    <>
      <div className="flex flex-col gap-2 px-5 py-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-2 text-body font-medium text-text-primary">
            <span className={`h-2 w-2 shrink-0 rounded-full ${DOT_CLASS[dot.tone]}`} aria-hidden />
            {dot.label}
          </span>
          <span className="text-body text-text-secondary">{meta.meaning}</span>
        </div>
        <div className="text-caption text-text-muted">
          {ws.accessCheckedAt ? (
            <>
              Last checked{" "}
              <span className="text-text-secondary" title={formatDateTime(ws.accessCheckedAt)}>
                {formatTimeAgo(ws.accessCheckedAt)}
              </span>{" "}
              as{" "}
            </>
          ) : (
            "Stored admin "
          )}
          <span className="font-mono text-text-secondary">{ws.impersonationEmail}</span>
        </div>
        {ws.accessError && (
          <div
            className={`break-words rounded-lg px-3 py-2 text-caption ${
              ws.accessStatus === "error"
                ? "bg-warning-bg text-status-warning-text"
                : "bg-danger-bg text-status-failed-text"
            }`}
          >
            <span className="font-medium">Last error</span> {ws.accessError}
          </div>
        )}
        <div
          className={`flex items-start gap-1.5 text-[13px] ${
            note.ok ? "text-text-primary" : "text-text-secondary"
          }`}
        >
          <span className="material-symbols-outlined text-[16px] text-text-muted" aria-hidden>
            {note.ok ? "person_add" : "person_add_disabled"}
          </span>
          <span>{note.text}</span>
        </div>
        {problem && hasList && (
          <div className="flex items-start gap-1.5 text-[13px] text-text-secondary">
            <span className="material-symbols-outlined text-[16px] text-text-muted" aria-hidden>
              history
            </span>
            <span>
              The last check did not work, so the domains and users below may be out of date.{" "}
              {savedAt
                ? `They were saved by the audit on ${formatDateTime(savedAt)}.`
                : "They were saved by an earlier audit."}
            </span>
          </div>
        )}
        {!hasList && (
          <div className="rounded-lg bg-bg-muted px-3 py-2 text-caption text-text-secondary">
            No domains or users saved yet. They are saved when an audit works.
            {countedText && ` A license sync counted ${countedText}.`}
          </div>
        )}
      </div>

      {hasList && (
        <>
          <div className="border-t border-border-base px-5 py-4">
            <h3 className="mb-3 flex items-baseline gap-2 text-label text-text-primary">
              Domains
              <span className="font-normal tabular-nums text-text-muted">{formatCount(domains.length)}</span>
            </h3>
            {domains.length === 0 ? (
              <p className="text-caption text-text-muted">No domains saved</p>
            ) : (
              <ul className="grid max-h-64 grid-cols-1 gap-2 overflow-y-auto md:grid-cols-2 xl:grid-cols-3">
                {domains.map((d) => (
                  <li
                    key={d.domain}
                    className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border-base px-3 py-2"
                  >
                    <span className="truncate font-mono text-[13px] text-text-primary" title={d.domain}>
                      {d.domain}
                    </span>
                    <span className="flex shrink-0 items-center gap-3">
                      {d.isPrimary && <Chip>Primary</Chip>}
                      <StatusDot tone={d.verified ? "success" : "warning"}>
                        {d.verified ? "Verified" : "Not verified"}
                      </StatusDot>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-base px-5 py-4">
            <h3 className="flex items-baseline gap-2 text-label text-text-primary">
              Users
              <span className="font-normal tabular-nums text-text-muted">{formatCount(ws.users.length)}</span>
            </h3>
            {(clientPool || countedText) && (
              <span className="text-[13px] tabular-nums text-text-secondary">
                {clientPool
                  ? `${plural(listedOthers, "client user")}${
                      ws.users.some(isClientAdmin) ? ", the client's admin included" : ""
                    }`
                  : countedText}
                {superAdmins !== null && <>, {plural(superAdmins, "super admin")}</>}
              </span>
            )}
            {savedAt && (
              <span className="text-caption text-text-muted" title={formatDateTime(savedAt)}>
                List saved {formatTimeAgo(savedAt)}
              </span>
            )}
            {ws.users.length > 10 && (
              <div className="relative w-full sm:ml-auto sm:w-64">
                <span
                  className="material-symbols-outlined pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-muted"
                  aria-hidden
                >
                  search
                </span>
                <input
                  className="input h-8 py-0 pl-8 text-[13px]"
                  placeholder="Filter by email or name"
                  aria-label="Filter users by email or name"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              </div>
            )}
          </div>
          {countDiffers && (
            <div className="-mt-2 px-5 pb-4 text-caption text-status-warning-text">
              {clientPool || !countedText
                ? `A later check counted a different number of users than this list has (${formatCount(listedOthers)}).`
                : `A later check counted ${countedText}, but this list has ${formatCount(listedOthers)}.`}{" "}
              Run an audit to refresh the list.
            </div>
          )}

          <div className="max-h-[28rem] overflow-auto border-t border-border-base">
            <table className="dense-table w-full border-collapse text-left">
              <thead className={`sticky top-0 z-[1] ${THEAD}`}>
                <tr>
                  <th className={TH}>Email</th>
                  <th className={TH}>Name</th>
                  <th className={TH}>Role</th>
                  <th className={TH}>Status</th>
                  <th className={TH}>Last login</th>
                  <th className={TH}>Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-base text-body text-text-primary">
                {users.map((x) => (
                  <tr
                    key={x.id}
                    className={`transition-colors duration-150 ease-out ${
                      isOurs(x) || isClientAdmin(x) ? "bg-bg-muted/50" : "hover:bg-bg-muted/60"
                    }`}
                  >
                    <td className={`${TD} font-mono text-[13px]`}>{x.email}</td>
                    <td className={TD}>{x.fullName || <span className="text-text-muted">—</span>}</td>
                    <td className={TD}>
                      <div className="flex flex-wrap gap-1">
                        {isClientAdmin(x) ? (
                          <Chip title={CLIENT_ADMIN_CHIP}>Client's admin</Chip>
                        ) : (
                          isOurs(x) && <Chip>Our admin</Chip>
                        )}
                        {x.isAdmin && <Chip>Super admin</Chip>}
                        {x.isDelegatedAdmin && <Chip>Delegated admin</Chip>}
                        {!isOurs(x) && !isClientAdmin(x) && !x.isAdmin && !x.isDelegatedAdmin && (
                          <span className="text-text-muted">—</span>
                        )}
                      </div>
                    </td>
                    <td className={TD}>
                      {x.suspended ? (
                        <StatusDot tone="warning">Suspended</StatusDot>
                      ) : (
                        <StatusDot tone="success">Active</StatusDot>
                      )}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                      {x.lastLoginAt ? formatDate(x.lastLoginAt) : "Never"}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-caption tabular-nums text-text-muted`}>
                      {x.googleCreatedAt ? formatDate(x.googleCreatedAt) : "—"}
                    </td>
                  </tr>
                ))}
                {users.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-5 py-8 text-center text-text-muted">
                      {q ? "No users match this filter" : "No users saved"}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
