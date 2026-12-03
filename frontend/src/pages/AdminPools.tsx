import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { adminMutations, admins, poolAudit } from "../api/endpoints";
import type {
  AccessFilter,
  AccessStatus,
  AdminAccount,
  AdoptReport,
  ListResult,
  PoolWorkspace,
} from "../api/types";
import Chip from "../components/Chip";
import ConfirmModal from "../components/ConfirmModal";
import CopyButton from "../components/CopyButton";
import PageHeader from "../components/PageHeader";
import RowActionsMenu, { type RowAction } from "../components/RowActionsMenu";
import SeatSlots, { SeatLegend, ourAdminSeat } from "../components/SeatSlots";
import SegmentBar, { type Segment } from "../components/SegmentBar";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { formatCount, formatDateTime, formatTimeAgo, plural } from "../lib/format";
import { POOL_TYPE_HINT, POOL_TYPE_LABEL, seatSplit } from "../lib/poolIdentity";

/** The API's largest page size, so every pool (~1,600 today) loads in one request. */
const LIST_LIMIT = 2000;
/** How often the audit summary is polled while audits are queued or running. */
const AUDIT_POLL_MS = 5_000;
/** Rows shown in each table of the import preview. */
const PREVIEW_ROWS = 50;

const POOLS_KEY = ["admin-pools"] as const;
const SUMMARY_KEY = ["pool-audit-summary"] as const;
const NO_POOLS: AdminAccount[] = [];

const SELECT_CLASS =
  "h-9 cursor-pointer rounded-lg border border-border-base bg-bg-surface pl-3 pr-8 text-body text-text-primary transition-[border-color,box-shadow] duration-150 ease-out hover:border-border-strong focus:border-brand-primary focus:outline-none focus:ring-2 focus:ring-brand-primary/15";

/** Table header and body cells: one padding everywhere (dense-table sets the row height). */
const TH = "whitespace-nowrap px-4 py-2.5 font-medium";
const TD = "whitespace-nowrap px-4 py-2.5";

/** Quiet icon button used inside table rows; same box as the row's "More actions" button. */
const ROW_ICON_BTN =
  "inline-flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary disabled:opacity-50";

/**
 * The actions column stays pinned to the right edge while the wide table scrolls
 * sideways, with a hairline on its left. It needs a solid background of its own.
 */
const PINNED = "sticky right-0 z-[1] shadow-[inset_1px_0_0_theme(colors.border-base)]";

const POOL_STATUS: Record<AdminAccount["status"], { label: string; tone: DotTone }> = {
  active: { label: "Active", tone: "success" },
  suspended: { label: "Suspended", tone: "warning" },
  decommissioned: { label: "Decommissioned", tone: "neutral" },
};

function poolStatus(status: string): { label: string; tone: DotTone } {
  return POOL_STATUS[status as AdminAccount["status"]] ?? { label: status, tone: "neutral" };
}

/** formatTimeAgo, but "never" when there is no time. */
function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  return formatTimeAgo(iso);
}

// ── Access status (last access check by license sync or audit) ──────────────

// Dot colors match the "Pool access" bar: working pools in ink, no access in red.
const ACCESS: Record<AccessStatus, { label: string; tone: DotTone; help: string }> = {
  ok: {
    label: "Working",
    tone: "ink",
    help: "The system can get into this workspace through the stored admin.",
  },
  admin_missing: {
    label: "Admin not found",
    tone: "danger",
    help: "Google has no user with the stored admin email (deleted, renamed, or the workspace is gone), so the system can't get in.",
  },
  dwd_missing: {
    label: "No API access",
    tone: "danger",
    help: "Google knows the admin, but this workspace hasn't given our service account API access (domain-wide delegation).",
  },
  not_admin: {
    label: "Not an admin",
    tone: "danger",
    help: "The stored account exists but has no admin rights, so the system can't manage this workspace.",
  },
  suspended: {
    label: "Suspended",
    tone: "danger",
    help: "Google has suspended the stored admin or the whole workspace.",
  },
  error: {
    label: "Check failed",
    tone: "danger",
    help: "The last check failed for another reason, such as network or quota. Try again.",
  },
};

/** The statuses the API groups as access="problem" ("No access"). */
const PROBLEM_STATUSES: AccessStatus[] = ["admin_missing", "dwd_missing", "not_admin", "suspended", "error"];

const ACCESS_FILTERS: AccessFilter[] = ["ok", "in_use", "empty", "problem", "unchecked", ...PROBLEM_STATUSES];

/** Access filters that are a segment of the "Pool access" bar. */
const BAR_FILTERS: AccessFilter[] = ["in_use", "empty", "problem", "unchecked"];

function parseAccess(value: string | null): AccessFilter | "" {
  return value && (ACCESS_FILTERS as string[]).includes(value) ? (value as AccessFilter) : "";
}

function accessInfo(status: string) {
  return ACCESS[status as AccessStatus] ?? { label: status, tone: "neutral" as DotTone, help: "" };
}

/**
 * Working, active and no users besides our admin: offered to new clients (the bar's yellow
 * segment). The backend's answer when the list carries it (it also leaves out a recycled
 * pool with 1 seat, or one whose last cancel has not finished securing our admin).
 */
function isEmptyPool(a: AdminAccount): boolean {
  if (a.ready_for_new_client !== undefined) return a.ready_for_new_client;
  return a.access_status === "ok" && a.workspace_user_count === 0 && a.status === "active";
}

/**
 * A pool's client users and our admin's seat, from the last check and license sync
 * (seatSplit): in a client's own workspace (poolType "client") every user is the client's,
 * its admin included, and no seat is ours; in our pools, the users besides our admin.
 */
function seatsOf(a: AdminAccount): { clients: number | null; ours: 0 | 1 | null } {
  const users = a.client_users ?? a.workspace_user_count ?? null;
  return seatSplit(users, ourAdminSeat(a.used_licenses, users), a.poolType);
}

/** "3 client users, the client's admin included" or "3 users besides our admin". */
function clientUsersText(a: AdminAccount, n: number): string {
  return a.poolType === "client"
    ? `${plural(n, "client user")}, the client's admin included`
    : `${plural(n, "user")} besides our admin`;
}

function accessTitle(a: AdminAccount): string {
  if (!a.access_status) return "Not checked yet. Run an audit to check this pool.";
  const lines = [accessInfo(a.access_status).help];
  if (isEmptyPool(a)) lines.push("No users besides our admin, so it is ready for a new client.");
  else if (a.access_status === "ok" && seatsOf(a).clients === 0 && a.status === "active") {
    lines.push("No users besides our admin, but not offered to new clients yet: its page says why.");
  }
  if (a.access_checked_at) {
    lines.push(`Checked ${relativeTime(a.access_checked_at)} (${formatDateTime(a.access_checked_at)}).`);
  }
  if (a.access_error) lines.push(`Error: ${a.access_error}`);
  return lines.join("\n");
}

// ── Small helpers ────────────────────────────────────────────────────────────

type ApiError = {
  code?: string;
  response?: { data?: { message?: string; error?: string } };
  message?: string;
};

function errorText(err: unknown): string {
  const e = err as ApiError | null;
  // Most errors carry `message`; a failed license sync answers { ok: false, error }.
  const data = e?.response?.data;
  return data?.message ?? data?.error ?? e?.message ?? "Something went wrong";
}

function useDebouncedValue<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

type NoteTone = "success" | "info" | "warning" | "danger";
interface Note {
  tone: NoteTone;
  text: ReactNode;
}

const NOTE_DOT: Record<NoteTone, string> = {
  success: DOT_CLASS.success,
  info: DOT_CLASS.brand,
  warning: DOT_CLASS.warning,
  danger: DOT_CLASS.danger,
};

/** A result line: neutral surface with a status dot; only errors take a tint. */
function NoteBanner({ note, onClose }: { note: Note; onClose?: () => void }) {
  const danger = note.tone === "danger";
  return (
    <div
      role="status"
      className={`flex items-start gap-3 rounded-lg border px-4 py-3 text-body ${
        danger
          ? "border-danger/20 bg-danger-bg text-status-failed-text"
          : "border-border-base bg-bg-surface text-text-primary"
      }`}
    >
      <span className="flex h-5 shrink-0 items-center" aria-hidden>
        <span className={`h-1.5 w-1.5 rounded-full ${NOTE_DOT[note.tone]}`} />
      </span>
      <div className="min-w-0 flex-1 break-words">{note.text}</div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          title="Dismiss"
          aria-label="Dismiss"
          className="-my-0.5 shrink-0 rounded-md p-0.5 text-text-muted transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary"
        >
          <span className="material-symbols-outlined text-[16px]">close</span>
        </button>
      )}
    </div>
  );
}

function queuedText(r: { queued: number; alreadyQueued: number }): string {
  if (r.queued === 0 && r.alreadyQueued === 0) return "Nothing to check";
  if (r.queued === 0) {
    return `Nothing new was queued. Already in the queue: ${plural(r.alreadyQueued, "pool")}.`;
  }
  return `Queued ${plural(r.queued, "pool")} for an access check. Already in the queue: ${formatCount(
    r.alreadyQueued,
  )}. The bar above updates as checks finish, and the list reloads when all are done.`;
}

function checkResultNote(a: AdminAccount, r: PoolWorkspace): Note {
  const name = a.display_name;
  if (!r.accessStatus) return { tone: "warning", text: `${name}: no result. Try again.` };
  if (r.accessStatus === "ok" && a.poolType === "client") {
    // Every user of a client's own workspace is the client's: counted from the fresh list,
    // where an older API marked the client's admin as our operator.
    const runAs = r.impersonationEmail.toLowerCase();
    const users = r.users.filter((x) => !x.isOperator || x.email.toLowerCase() === runAs).length;
    return { tone: "success", text: `${name}: working, ${clientUsersText(a, users)}` };
  }
  if (r.accessStatus === "ok") {
    const users = r.workspaceUserCount ?? 0;
    return {
      tone: "success",
      text: `${name}: working, ${
        users === 0 ? "empty and ready for a new client" : `${plural(users, "user")} in Google`
      }`,
    };
  }
  return {
    tone: r.accessStatus === "error" ? "warning" : "danger",
    text: `${name}: ${accessInfo(r.accessStatus).label}${r.accessError ? `. ${r.accessError}` : ""}`,
  };
}

/** Put one pool's fresh audit into the cached lists, so its row updates without reloading every pool. */
function patchPoolRow(qc: QueryClient, r: PoolWorkspace) {
  qc.setQueriesData<ListResult<AdminAccount>>({ queryKey: POOLS_KEY }, (old) => {
    if (!old || !Array.isArray(old.items)) return old;
    return {
      ...old,
      items: old.items.map((it) =>
        it.id === r.id
          ? {
              ...it,
              access_status: r.accessStatus,
              access_checked_at: r.accessCheckedAt,
              access_error: r.accessError,
              workspace_user_count: r.workspaceUserCount,
              // dropped, so the cell counts from workspace_user_count and the seats
              // (seatsOf), which reads an older API's count of a client's own workspace too
              client_users: undefined,
              workspace_admin_count: r.workspaceAdminCount,
            }
          : it,
      ),
    };
  });
}

// ── Table cells ──────────────────────────────────────────────────────────────

/** Same mapping as the "Pool access" bar: Working (ink), Empty (yellow), no access (red). */
function AccessCell({ a, checking }: { a: AdminAccount; checking: boolean }) {
  if (checking) {
    return (
      <span
        className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-text-secondary"
        title="Checking access in Google…"
      >
        <span className="material-symbols-outlined spinner text-[14px] text-text-muted" aria-hidden>
          sync
        </span>
        Checking…
      </span>
    );
  }
  if (!a.access_status) {
    return (
      <StatusDot tone="neutral" title={accessTitle(a)}>
        Not checked
      </StatusDot>
    );
  }
  if (isEmptyPool(a)) {
    return (
      <StatusDot tone="yellow" title={accessTitle(a)}>
        Empty
      </StatusDot>
    );
  }
  const info = accessInfo(a.access_status);
  return (
    <StatusDot tone={info.tone} title={accessTitle(a)}>
      {info.label}
    </StatusDot>
  );
}

/**
 * Seats as slots (the console's signature) and the free count, right-aligned in one
 * column. Our admin's seat is drawn in the brand blue after the client seats; a client's
 * own workspace has none: its admin is one of the client's users.
 */
function SeatsCell({ a }: { a: AdminAccount }) {
  const used = a.used_licenses;
  const { ours } = seatsOf(a);
  let title: string;
  if (used == null) {
    title = `${plural(a.total_licenses, "seat")}, usage unknown until a sync works`;
  } else {
    const split =
      ours === null ? "" : ` (${plural(used - ours, "client user")}${ours === 1 ? " + our admin" : ""})`;
    // An idle pool of ours: our admin is in Google, but its seat is counted as free.
    const forSale =
      a.poolType === "ours" && a.ready_for_new_client === true
        ? ". Our admin's seat counts as free: it is freed when a new client comes."
        : "";
    title = `${formatCount(used)} of ${plural(a.total_licenses, "seat")} used${split}${forSale}`;
  }
  return (
    <span className="inline-flex items-center justify-end gap-2">
      <SeatSlots used={used} total={a.total_licenses} ours={ours} />
      <span
        className={`w-12 text-right text-[13px] tabular-nums ${used != null ? "text-text-secondary" : "text-text-muted"}`}
        title={title}
      >
        {a.free_licenses == null ? "—" : `${formatCount(a.free_licenses)} free`}
      </span>
    </span>
  );
}

/** Why a pool's client users are not counted: never checked, or the system can't get in. */
function uncountedTitle(a: AdminAccount): string {
  if (!a.access_status) return "Not counted yet: this pool has not been checked. Run an audit to count its users.";
  if (a.access_status === "ok") return "Not counted yet. Run an audit to count its users.";
  if (a.access_status === "error") {
    return "Not counted: the last check failed, so the system couldn't read this workspace. Try again.";
  }
  return `Not counted: the system can't get into this workspace (${accessInfo(a.access_status).label}), so it can't read its users.`;
}

/**
 * Client users, from the last successful check: in a client's own workspace every user in
 * Google, the client's admin included; in our pools every user besides our admin.
 */
function ClientUsers({ a }: { a: AdminAccount }) {
  const users = seatsOf(a).clients;
  if (users == null) {
    return (
      <span className="text-text-muted" title={uncountedTitle(a)}>
        —
      </span>
    );
  }
  // An older API counted a client's own admin apart, so its super admins are left out there.
  const superAdmins = a.poolType === "client" ? 0 : (a.workspace_admin_count ?? 0);
  const detail = `${clientUsersText(a, users)} in Google${
    superAdmins > 0 ? `, ${plural(superAdmins, "super admin")} among them` : ""
  }.`;
  if (a.access_status !== "ok") {
    return (
      <span
        className="text-text-muted"
        title={`${detail} Counted at the last successful check, so it may be out of date.`}
      >
        {formatCount(users)}
      </span>
    );
  }
  // Our pools only: a client's own workspace always holds its admin, so it is never empty.
  if (users === 0 && a.poolType !== "client") {
    // Only an active pool is offered to new clients.
    if (a.status !== "active") {
      return (
        <span
          className="text-text-muted"
          title={`No users besides our admin, but the pool is ${a.status}, so it is not offered to new clients.`}
        >
          0
        </span>
      );
    }
    return (
      <span
        title={
          isEmptyPool(a)
            ? "Working, with no users besides our admin: ready for a new client."
            : "Working, with no users besides our admin. Not offered to new clients yet: its page says why."
        }
      >
        0
      </span>
    );
  }
  return <span title={detail}>{formatCount(users)}</span>;
}

function SelectAllBox({
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="h-4 w-4 cursor-pointer align-middle accent-brand-primary disabled:cursor-not-allowed"
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      title="Select all pools shown"
      aria-label="Select all pools shown"
    />
  );
}

function AuditButton({
  label,
  title,
  busy,
  disabled,
  onClick,
}: {
  label: string;
  title: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className="btn-secondary" title={title} disabled={disabled} onClick={onClick}>
      {busy && (
        <span className="material-symbols-outlined spinner text-text-muted" aria-hidden>
          sync
        </span>
      )}
      {label}
    </button>
  );
}

interface RowHandlers {
  sync: (id: string) => void;
  setStatus: (id: string, status: "active" | "suspended") => void;
  decommission: (a: AdminAccount) => void;
  hardDelete: (a: AdminAccount) => void;
  checkAccess: (a: AdminAccount) => void;
  toggle: (id: string) => void;
}

/**
 * One pool row. Memoized: with ~1,600 rows, typing in the search box or polling
 * the audit summary must not re-render the whole table.
 */
const PoolRow = memo(function PoolRow({
  a,
  selectable,
  selected,
  checking,
  isAdmin,
  isSupport,
  syncBusy,
  syncing,
  on,
}: {
  a: AdminAccount;
  /** show the selection checkbox column */
  selectable: boolean;
  selected: boolean;
  /** a "Check access" request for this pool is running */
  checking: boolean;
  isAdmin: boolean;
  isSupport: boolean;
  /** some license sync is running (all sync buttons wait for it) */
  syncBusy: boolean;
  /** this pool's license sync is running */
  syncing: boolean;
  on: RowHandlers;
}) {
  const rowActions: RowAction[] = [];
  if (isSupport && a.status !== "decommissioned")
    rowActions.push({
      label: checking ? "Checking…" : "Check access",
      icon: "fact_check",
      disabled: checking,
      onClick: () => on.checkAccess(a),
    });
  if (isAdmin && a.status === "active")
    rowActions.push({ label: "Suspend", icon: "pause_circle", tone: "warning", onClick: () => on.setStatus(a.id, "suspended") });
  if (isAdmin && a.status === "suspended")
    rowActions.push({ label: "Activate", icon: "play_circle", onClick: () => on.setStatus(a.id, "active") });
  if (isAdmin && a.status !== "decommissioned")
    rowActions.push({ label: "Decommission", icon: "power_settings_new", tone: "danger", onClick: () => on.decommission(a) });
  if (isAdmin)
    rowActions.push({ label: "Hard delete", icon: "delete", tone: "danger", onClick: () => on.hardDelete(a) });

  const status = poolStatus(a.status);
  // Pools that are not active read quieter. Dimmed per cell, so the pinned actions
  // cell stays opaque over the columns that scroll under it.
  const td = `${TD} ${a.status !== "active" ? "opacity-60" : ""}`;

  return (
    <tr
      className={`group transition-colors duration-150 ease-out ${
        selected ? "bg-brand-soft" : "hover:bg-bg-app"
      }`}
    >
      {selectable && (
        <td className={`w-10 py-2.5 pl-4 pr-0 ${a.status !== "active" ? "opacity-60" : ""}`}>
          <input
            type="checkbox"
            className="h-4 w-4 cursor-pointer align-middle accent-brand-primary disabled:cursor-not-allowed"
            checked={selected}
            disabled={a.status === "decommissioned"}
            onChange={() => on.toggle(a.id)}
            title={a.status === "decommissioned" ? "Decommissioned pools are not audited" : "Select"}
            aria-label={`Select ${a.display_name}`}
          />
        </td>
      )}
      <td className={td}>
        <span className="inline-flex items-center gap-2">
          <Link
            to={`/admin-pools/${a.id}`}
            className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
          >
            {a.display_name}
          </Link>
          {/* Only our own pools are marked: nearly every pool is a client's own workspace. */}
          {a.poolType === "ours" && <Chip title={POOL_TYPE_HINT.ours}>{POOL_TYPE_LABEL.ours}</Chip>}
        </span>
      </td>
      <td className={`${td} font-mono text-[13px] text-text-secondary`}>
        <span className="inline-flex items-center gap-1">
          {a.domain}
          <CopyButton value={a.domain} label="Copy domain" />
        </span>
      </td>
      <td className={td}>
        <AccessCell a={a} checking={checking} />
      </td>
      <td className={`${td} text-right`}>
        <SeatsCell a={a} />
      </td>
      <td className={`${td} text-right tabular-nums`}>
        <ClientUsers a={a} />
      </td>
      <td className={td}>
        <StatusDot tone={status.tone}>{status.label}</StatusDot>
      </td>
      <td className={`${td} text-[13px] text-text-secondary`}>
        {a.project_sheet ? (
          <a
            href={a.project_sheet}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 transition-colors duration-150 ease-out hover:text-brand-primary"
          >
            {a.project_name || "Sheet"}
            <span className="material-symbols-outlined text-[14px] text-text-muted" aria-hidden>
              open_in_new
            </span>
          </a>
        ) : (
          a.project_name || <span className="text-text-muted">—</span>
        )}
      </td>
      <td className={`${td} text-[13px] text-text-secondary`}>
        {a.provider || <span className="text-text-muted">—</span>}
      </td>
      <td className={`${td} text-caption text-text-muted`}>
        <span className="inline-flex items-center gap-1">
          {a.impersonation_email}
          <CopyButton value={a.impersonation_email} label="Copy email" />
        </span>
      </td>
      <td
        className={`${td} text-caption text-text-muted`}
        title={a.license_synced_at ? formatDateTime(a.license_synced_at) : undefined}
      >
        {a.license_synced_at ? relativeTime(a.license_synced_at) : "Never"}
      </td>
      <td
        className={`${TD} ${PINNED} text-right transition-colors duration-150 ease-out ${
          selected ? "bg-brand-soft" : "bg-bg-surface group-hover:bg-bg-app"
        }`}
      >
        {/* -my-1 lets the 32px buttons reach into the row padding, so rows stay compact */}
        <div className="-my-1 inline-flex items-center gap-0.5 align-middle">
          {isSupport && (
            <button
              type="button"
              onClick={() => on.sync(a.id)}
              disabled={syncBusy}
              title="Sync"
              aria-label={`Sync ${a.display_name}`}
              className={ROW_ICON_BTN}
            >
              <span className={`material-symbols-outlined ${syncing ? "spinner" : ""}`}>sync</span>
            </button>
          )}
          {isAdmin && (
            <Link
              to={`/admin-pools/${a.id}/edit`}
              title="Edit"
              aria-label={`Edit ${a.display_name}`}
              className={ROW_ICON_BTN}
            >
              <span className="material-symbols-outlined">edit</span>
            </Link>
          )}
          <RowActionsMenu actions={rowActions} />
        </div>
      </td>
    </tr>
  );
});

// ── Page ─────────────────────────────────────────────────────────────────────

type AuditScope = "all" | "problems" | "unchecked";

export default function AdminPools() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<string>("");
  const [params, setParams] = useSearchParams();
  const access = parseAccess(params.get("access"));
  const debouncedSearch = useDebouncedValue(search.trim(), 300);
  const qc = useQueryClient();
  const perm = usePermission();

  const [note, setNote] = useState<Note | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [checking, setChecking] = useState<ReadonlySet<string>>(() => new Set());
  const [importOpen, setImportOpen] = useState(false);
  /** largest queue size seen in the current audit run, for the progress bar */
  const [peak, setPeak] = useState(0);
  /** refetch the pool list once the audit queue is empty again */
  const refreshOnIdle = useRef(false);

  // The access filter lives in the URL (?access=empty), so it survives back/forward and can be linked.
  const setAccess = useCallback(
    (next: AccessFilter | "") =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (next) p.set("access", next);
          else p.delete("access");
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  const toggleAccess = (next: AccessFilter) => setAccess(access === next ? "" : next);

  const list = useQuery({
    queryKey: [...POOLS_KEY, { search: debouncedSearch, status, access }],
    queryFn: () =>
      admins.list({
        search: debouncedSearch,
        ...(status && { status }),
        ...(access && { access }),
        orderBy: "name",
        limit: LIST_LIMIT,
      }),
    placeholderData: keepPreviousData,
  });
  const items = list.data?.items ?? NO_POOLS;

  const summary = useQuery({
    queryKey: SUMMARY_KEY,
    queryFn: poolAudit.summary,
    refetchInterval: (q) => {
      const d = q.state.data;
      return d && d.queue.waiting + d.queue.active > 0 ? AUDIT_POLL_MS : false;
    },
  });
  const queueWaiting = summary.data?.queue.waiting ?? 0;
  const queueRunning = summary.data?.queue.active ?? 0;
  const remaining = queueWaiting + queueRunning;

  useEffect(() => {
    setPeak((p) => (remaining > 0 ? Math.max(p, remaining) : 0));
  }, [remaining]);

  // Audits update pools in the background: reload the list when the queue drains.
  useEffect(() => {
    if (!summary.data) return;
    if (remaining > 0) {
      refreshOnIdle.current = true;
    } else if (refreshOnIdle.current) {
      refreshOnIdle.current = false;
      qc.invalidateQueries({ queryKey: POOLS_KEY });
    }
  }, [summary.data, summary.dataUpdatedAt, remaining, qc]);

  const refreshPools = useCallback(() => {
    qc.invalidateQueries({ queryKey: POOLS_KEY });
    qc.invalidateQueries({ queryKey: SUMMARY_KEY });
  }, [qc]);

  // A sync also records whether the stored admin still works, so refresh after a failure too.
  const sync = useMutation({
    mutationFn: admins.verifyAndSync,
    onSettled: refreshPools,
    onError: (err, id) => {
      const name = items.find((a) => a.id === id)?.display_name ?? "the pool";
      setNote({ tone: "danger", text: `Could not sync ${name}: ${errorText(err)}` });
    },
  });

  const suspend = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      admins.update(id, { status }),
    onSuccess: refreshPools,
  });

  const [decommissionTarget, setDecommissionTarget] = useState<{
    id: string;
    name: string;
    forceMode?: boolean;
    activeDomains?: number;
  } | null>(null);
  const [decomError, setDecomError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const hardDelete = useMutation({
    mutationFn: (id: string) => adminMutations.hardDelete(id),
    onSuccess: () => {
      setDeleteTarget(null);
      refreshPools();
    },
    onError: (err: { response?: { data?: { reason?: string } }; message: string }) => {
      setDeleteError(err.response?.data?.reason ?? err.message);
    },
  });

  const decommission = useMutation({
    mutationFn: ({ id, force }: { id: string; force: boolean }) =>
      adminMutations.decommission(id, force),
    onSuccess: (data) => {
      if (!data.ok && data.activeOrderDomains > 0) {
        setDecommissionTarget((t) =>
          t ? { ...t, forceMode: true, activeDomains: data.activeOrderDomains } : t,
        );
        setDecomError(data.message);
        return;
      }
      setDecommissionTarget(null);
      refreshPools();
    },
    onError: (err: { response?: { data?: { message?: string; activeOrderDomains?: number } }; message: string }) => {
      const data = err.response?.data;
      if (data?.activeOrderDomains && data.activeOrderDomains > 0) {
        setDecommissionTarget((t) =>
          t ? { ...t, forceMode: true, activeDomains: data.activeOrderDomains } : t,
        );
      }
      setDecomError(data?.message ?? err.message);
    },
  });

  // Queue background audits (admin): a scope, or the selected pools.
  const runAudit = useMutation({
    mutationFn: (body: { adminIds?: string[]; scope?: AuditScope }) => poolAudit.run(body),
    onSuccess: (r, body) => {
      setNote({ tone: r.queued > 0 ? "success" : "info", text: queuedText(r) });
      if (body.adminIds) setSelected(new Set());
      if (r.queued > 0) {
        refreshOnIdle.current = true;
        // Already auditing: grow the progress total by what was just added.
        setPeak((p) => (p > 0 ? p + r.queued : p));
      }
      qc.invalidateQueries({ queryKey: SUMMARY_KEY });
    },
    onError: (err) => setNote({ tone: "danger", text: `Could not start the audit: ${errorText(err)}` }),
  });
  const runningScope: AuditScope | "selected" | null = runAudit.isPending
    ? runAudit.variables?.adminIds
      ? "selected"
      : (runAudit.variables?.scope ?? "all")
    : null;

  // Check one pool right now (support): takes 10–60 s, so several rows can be checking at once.
  const checkAccess = useMutation({
    mutationFn: (a: AdminAccount) => poolAudit.runOne(a.id),
    onMutate: (a) => {
      setChecking((prev) => new Set(prev).add(a.id));
    },
    onSuccess: (r, a) => {
      patchPoolRow(qc, r);
      qc.invalidateQueries({ queryKey: SUMMARY_KEY });
      setNote(checkResultNote(a, r));
    },
    onError: (err, a) =>
      setNote({ tone: "danger", text: `Could not check ${a.display_name}: ${errorText(err)}` }),
    onSettled: (_r, _err, a) => {
      setChecking((prev) => {
        const next = new Set(prev);
        next.delete(a.id);
        return next;
      });
    },
  });

  const toggleOne = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const syncMutate = sync.mutate;
  const suspendMutate = suspend.mutate;
  const checkMutate = checkAccess.mutate;
  const rowHandlers = useMemo<RowHandlers>(
    () => ({
      sync: (id) => syncMutate(id),
      setStatus: (id, next) => suspendMutate({ id, status: next }),
      decommission: (a) => {
        setDecomError(null);
        setDecommissionTarget({ id: a.id, name: a.display_name });
      },
      hardDelete: (a) => {
        setDeleteError(null);
        setDeleteTarget({ id: a.id, name: a.display_name });
      },
      checkAccess: (a) => checkMutate(a),
      toggle: toggleOne,
    }),
    [syncMutate, suspendMutate, checkMutate, toggleOne],
  );

  // Selection (admin): only rows shown right now, and never decommissioned pools.
  const canSelect = perm.isAdmin;
  const selectableIds = useMemo(
    () => items.filter((a) => a.status !== "decommissioned").map((a) => a.id),
    [items],
  );
  const selectedIds = useMemo(
    () => items.filter((a) => a.status !== "decommissioned" && selected.has(a.id)).map((a) => a.id),
    [items, selected],
  );
  const allSelected = selectableIds.length > 0 && selectedIds.length === selectableIds.length;
  const toggleAll = () =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of selectableIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });

  const onImported = useCallback(() => {
    refreshPools();
    qc.invalidateQueries({ queryKey: ["orders"] });
    qc.invalidateQueries({ queryKey: ["clients"] });
  }, [qc, refreshPools]);

  const byStatus = summary.data?.byStatus;
  const countOf = (s: AccessStatus | "unchecked") => byStatus?.[s] ?? 0;
  const problemCount = PROBLEM_STATUSES.reduce((n, s) => n + countOf(s), 0);
  const tileValue = (n: number) => (summary.data ? formatCount(n) : "—");
  const lastCheckedAt = summary.data?.lastCheckedAt ?? null;
  const progressPct =
    peak > 0 ? Math.min(100, Math.max(0, Math.round(((peak - remaining) / peak) * 100))) : 0;
  const hasFilters = Boolean(debouncedSearch || status || access);

  // The fleet: every pool that is not decommissioned, in four disjoint groups.
  // Empty pools are a subset of the working ones, so "In use" is working minus empty;
  // its legend filters with access=in_use, which the API counts the same way.
  // The hint keeps the working total (in use + empty) in view.
  const emptyPools = summary.data?.emptyPools ?? 0;
  const segments: Segment[] = [
    {
      key: "in_use",
      label: "In use",
      value: Math.max(0, countOf("ok") - emptyPools),
      color: DOT_CLASS.ink,
      hint: `of ${formatCount(countOf("ok"))} working`,
    },
    { key: "empty", label: "Empty, ready for a new client", value: emptyPools, color: DOT_CLASS.yellow },
    { key: "problem", label: "No access", value: problemCount, color: DOT_CLASS.danger },
    { key: "unchecked", label: "Not checked", value: countOf("unchecked"), color: DOT_CLASS.neutral },
  ];
  const barKey = access && BAR_FILTERS.includes(access) ? access : null;

  return (
    <div>
      <PageHeader
        title="Admin pools"
        subtitle="Every Google Workspace admin pool, one client each, with its seats and API access"
        actions={
          perm.isAdmin && (
            <>
              <Link to="/admin-pools/bulk-import" className="btn-secondary" title="Import pools from a CSV file">
                <span className="material-symbols-outlined text-text-secondary" aria-hidden>
                  upload
                </span>
                Bulk import
              </Link>
              <Link to="/admin-pools/new" className="btn-primary">
                <span className="material-symbols-outlined" aria-hidden>
                  add
                </span>
                Add admin pool
              </Link>
            </>
          )
        }
      />

      <div className="flex flex-col gap-6">
        {/* ── Pool access: the fleet by API access ─────────────────────────── */}
        <section
          className="rounded-xl border border-border-base bg-bg-surface p-6"
          aria-labelledby="pool-access-title"
        >
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0">
              <h2 id="pool-access-title" className="text-h3 text-text-primary">
                Pool access
              </h2>
              <p className="mt-0.5 text-[13px] text-text-secondary">
                Whether the system can still act in each pool through its stored admin
              </p>
            </div>
            {perm.isAdmin && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  title="Record the users found in working pools as clients and orders"
                  onClick={() => setImportOpen(true)}
                >
                  Import existing clients
                </button>
                <AuditButton
                  label="Audit all pools"
                  title="Check every pool that is not decommissioned"
                  busy={runningScope === "all"}
                  disabled={runAudit.isPending}
                  onClick={() => runAudit.mutate({ scope: "all" })}
                />
                {/* The narrower checks are occasional, so they sit in a menu. */}
                <RowActionsMenu
                  variant="button"
                  ariaLabel="More checks"
                  actions={[
                    {
                      label: runningScope === "problems" ? "Re-checking problems…" : "Re-check problems",
                      icon: "refresh",
                      title: "Check again every pool with no access or a failed check",
                      disabled: runAudit.isPending || (!!summary.data && problemCount === 0),
                      onClick: () => runAudit.mutate({ scope: "problems" }),
                    },
                    {
                      label: runningScope === "unchecked" ? "Checking unchecked…" : "Check unchecked",
                      icon: "help",
                      title: "Check only the pools that were never checked",
                      disabled: runAudit.isPending || (!!summary.data && countOf("unchecked") === 0),
                      onClick: () => runAudit.mutate({ scope: "unchecked" }),
                    },
                  ]}
                />
              </div>
            )}
          </div>

          <div className="mt-6">
            {summary.data ? (
              <SegmentBar
                segments={segments}
                activeKey={barKey}
                onSelect={(key) => toggleAccess(key as AccessFilter)}
                height={20}
              />
            ) : (
              <>
                <div className="h-5 rounded-[4px] bg-bg-muted" aria-hidden />
                <p className="mt-3 text-[13px] text-text-muted">
                  {summary.isError ? "Access counts are not available" : "Loading access counts…"}
                </p>
              </>
            )}
          </div>

          {summary.isError && (
            <p className="mt-3 text-caption text-status-failed-text">
              Could not load the audit counts: {errorText(summary.error)}
            </p>
          )}

          <div className="mt-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border-base pt-4">
            {!summary.data || problemCount > 0 ? (
              <div className="-ml-1.5 flex flex-wrap items-center gap-y-1 text-[13px]">
                <span className="ml-1.5 mr-2 text-text-muted">No access by reason</span>
                {PROBLEM_STATUSES.map((s, i) => (
                  <Fragment key={s}>
                    {i > 0 && (
                      <span className="px-0.5 text-text-muted" aria-hidden>
                        ·
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => toggleAccess(s)}
                      title={ACCESS[s].help}
                      aria-pressed={access === s}
                      className={`inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary ${
                        access === s ? "bg-bg-muted text-text-primary" : "text-text-secondary"
                      }`}
                    >
                      {ACCESS[s].label}
                      <span
                        className={`font-medium tabular-nums ${
                          countOf(s) > 0 ? "text-text-primary" : "text-text-muted"
                        }`}
                      >
                        {tileValue(countOf(s))}
                      </span>
                    </button>
                  </Fragment>
                ))}
              </div>
            ) : (
              <span />
            )}
            <p className="text-caption text-text-muted">
              <span title={lastCheckedAt ? formatDateTime(lastCheckedAt) : undefined}>
                {lastCheckedAt ? `Last check ${relativeTime(lastCheckedAt)}` : "Never checked"}
              </span>
              <span aria-hidden> · </span>
              Decommissioned pools are not counted
            </p>
          </div>

          {remaining > 0 && (
            <div className="mt-4 border-t border-border-base pt-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <span className="material-symbols-outlined spinner text-[16px] text-text-muted" aria-hidden>
                  sync
                </span>
                <span className="tabular-nums text-text-primary">
                  Auditing… {formatCount(queueWaiting)} waiting, {formatCount(queueRunning)} running
                </span>
                <span className="text-text-muted">The list reloads when the queue is done</span>
                <button
                  type="button"
                  className="ml-auto font-medium text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary disabled:opacity-50"
                  onClick={() => list.refetch()}
                  disabled={list.isFetching}
                >
                  {list.isFetching ? "Reloading…" : "Reload list now"}
                </button>
              </div>
              <div
                className="mt-3 h-1 overflow-hidden rounded-sm bg-bg-muted"
                role="progressbar"
                aria-label="Audit progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPct}
              >
                <div
                  className="h-full origin-left bg-text-secondary transition-transform duration-300 ease-out"
                  style={{ transform: `scaleX(${progressPct / 100})` }}
                />
              </div>
            </div>
          )}
        </section>

        {note && <NoteBanner note={note} onClose={() => setNote(null)} />}

        {/* ── Pools table ──────────────────────────────────────────────────── */}
        <section
          className="flex flex-col overflow-hidden rounded-xl border border-border-base bg-bg-surface"
          aria-label="Pools"
        >
          <div className="flex flex-wrap items-center gap-3 border-b border-border-base px-4 py-3">
            <div className="relative min-w-56 max-w-md flex-1">
              <span
                className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
                aria-hidden
              >
                search
              </span>
              <input
                className="input h-9 py-0 pl-9"
                placeholder="Search name, domain, email or project"
                aria-label="Search pools"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <select
              className={SELECT_CLASS}
              aria-label="Filter by access"
              value={access}
              onChange={(e) => setAccess(parseAccess(e.target.value))}
            >
              <option value="">All access</option>
              <option value="ok">Working</option>
              <option value="in_use">In use</option>
              <option value="empty">Empty, ready for a new client</option>
              <option value="problem">No access</option>
              <option value="unchecked">Not checked</option>
              <optgroup label="No access by reason">
                {PROBLEM_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {ACCESS[s].label}
                  </option>
                ))}
              </optgroup>
            </select>
            <select
              className={SELECT_CLASS}
              aria-label="Filter by pool status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All pool statuses</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="decommissioned">Decommissioned</option>
            </select>
            <div className="ml-auto flex items-center gap-5">
              <SeatLegend display="hidden lg:inline-flex" />
              <span className="whitespace-nowrap text-caption tabular-nums text-text-muted">
                {list.isFetching && !list.isLoading
                  ? "Updating…"
                  : list.data
                    ? plural(list.data.total, "pool")
                    : ""}
              </span>
            </div>
          </div>

          {canSelect && selectedIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-3 border-b border-border-base bg-brand-soft px-4 py-2">
              <span className="text-body font-medium tabular-nums text-text-primary">
                {plural(selectedIds.length, "pool")} selected
              </span>
              <button
                type="button"
                className="btn-secondary h-8 px-3"
                disabled={runAudit.isPending}
                onClick={() => runAudit.mutate({ adminIds: selectedIds })}
              >
                {runningScope === "selected" && (
                  <span className="material-symbols-outlined spinner text-text-muted" aria-hidden>
                    sync
                  </span>
                )}
                Audit selected
              </button>
              <button
                type="button"
                className="text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary"
                onClick={() => setSelected(new Set())}
              >
                Clear selection
              </button>
            </div>
          )}

          {list.isError && (
            <div className="m-4 rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text">
              Could not load the pools: {errorText(list.error)}
            </div>
          )}

          <div
            className={`relative overflow-x-auto transition-opacity duration-150 ease-out ${
              list.isPlaceholderData ? "opacity-60" : ""
            }`}
          >
            <table className="dense-table w-full border-collapse text-left">
              <thead className="bg-bg-muted text-[12px] text-text-secondary">
                <tr>
                  {canSelect && (
                    <th className="w-10 py-2.5 pl-4 pr-0">
                      <SelectAllBox
                        checked={allSelected}
                        indeterminate={selectedIds.length > 0 && !allSelected}
                        disabled={selectableIds.length === 0}
                        onChange={toggleAll}
                      />
                    </th>
                  )}
                  <th className={TH}>Name</th>
                  <th className={TH}>Domain</th>
                  <th
                    className={TH}
                    title="Can the system act in this workspace through the stored admin? Hover a status for details."
                  >
                    Access
                  </th>
                  <th
                    className={`${TH} text-right`}
                    title="Seats used and free, from the last license sync. Filled: client users, blue: our admin, hollow: free."
                  >
                    Seats
                  </th>
                  <th
                    className={`${TH} text-right`}
                    title="The client's users in Google, from the last check: in a client's own workspace every user, the client's admin included; in our pools every user besides our admin"
                  >
                    Client users
                  </th>
                  <th
                    className={TH}
                    title="This pool in our system: Active, Suspended or Decommissioned. Not an order status."
                  >
                    Pool status
                  </th>
                  <th className={TH}>Project</th>
                  <th className={TH}>Provider</th>
                  <th className={TH}>Impersonation</th>
                  <th className={TH}>Last sync</th>
                  <th className={`${TH} ${PINNED} bg-bg-muted text-right`}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-base text-body text-text-primary">
                {items.map((a) => (
                  <PoolRow
                    key={a.id}
                    a={a}
                    selectable={canSelect}
                    selected={selected.has(a.id)}
                    checking={checking.has(a.id)}
                    isAdmin={perm.isAdmin}
                    isSupport={perm.isSupport}
                    syncBusy={sync.isPending}
                    syncing={sync.isPending && sync.variables === a.id}
                    on={rowHandlers}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {list.isLoading && (
            <div className="py-12 text-center text-body text-text-muted">Loading pools…</div>
          )}
          {!list.isLoading && !list.isError && items.length === 0 && (
            <div className="py-12 text-center text-body text-text-muted">
              {hasFilters ? "No pools match these filters" : "No admin pools yet"}
            </div>
          )}
          {list.data && list.data.total > items.length && (
            <div className="border-t border-border-base bg-bg-muted/60 px-4 py-3 text-caption text-text-secondary">
              Showing the first {formatCount(items.length)} of {formatCount(list.data.total)} pools, search or filter
              to see the rest
            </div>
          )}
        </section>
      </div>

      <ConfirmModal
        open={deleteTarget !== null}
        title={`Hard delete ${deleteTarget?.name}?`}
        message={
          <>
            <p>
              This <span className="font-medium text-text-primary">permanently removes</span> the
              admin pool from our system. It is refused if any historical orders, domains or users
              reference it.
            </p>
            <p className="mt-2 text-caption text-text-muted">
              This does not touch Google: the Workspace admin account stays as it is. For pools
              with history, use Decommission instead.
            </p>
          </>
        }
        confirmLabel="Hard delete"
        requireText={deleteTarget?.name}
        busy={hardDelete.isPending}
        errorMessage={deleteError}
        onConfirm={() => {
          if (deleteTarget) hardDelete.mutate(deleteTarget.id);
        }}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        open={decommissionTarget !== null}
        title={`Decommission ${decommissionTarget?.name}?`}
        message={
          <>
            <p>
              The pool will be marked{" "}
              <span className="font-medium text-text-primary">decommissioned</span>. New orders
              won't be routed here, but existing users and domains stay in Google.
            </p>
            {decommissionTarget?.forceMode && (
              <p className="mt-3 rounded-lg bg-warning-bg px-3 py-2 text-caption text-status-warning-text">
                This pool still has{" "}
                <span className="font-medium tabular-nums">{decommissionTarget.activeDomains}</span>{" "}
                active order domain(s). Confirm again to force-decommission it.
              </p>
            )}
          </>
        }
        confirmLabel={decommissionTarget?.forceMode ? "Force decommission" : "Decommission"}
        busy={decommission.isPending}
        errorMessage={decomError}
        onConfirm={() => {
          if (!decommissionTarget) return;
          decommission.mutate({
            id: decommissionTarget.id,
            force: decommissionTarget.forceMode ?? false,
          });
        }}
        onClose={() => setDecommissionTarget(null)}
      />

      {importOpen && (
        <ImportClientsModal
          auditing={remaining > 0}
          onClose={() => setImportOpen(false)}
          onImported={onImported}
        />
      )}
    </div>
  );
}

// ── Import existing clients ──────────────────────────────────────────────────

/** Failures during a real import come back as skipped rows named after the client. */
const isImportFailure = (s: { reason: string }) => s.reason.startsWith("not imported");

function importErrorText(err: unknown): string {
  if ((err as ApiError | null)?.code === "ECONNABORTED") {
    return "The import is taking longer than expected and may still be running. Wait a minute, then open this window again to see what is left. Running it again is safe: pools that already have orders are skipped.";
  }
  return `The import failed: ${errorText(err)}`;
}

function ImportClientsModal({
  auditing,
  onClose,
  onImported,
}: {
  auditing: boolean;
  onClose: () => void;
  onImported: () => void;
}) {
  // The dry run only reads; it is a POST, but safe to run on every open.
  const plan = useQuery({
    queryKey: ["pool-audit-adopt-plan"],
    queryFn: () => poolAudit.adopt({ dryRun: true }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const create = useMutation({
    mutationFn: () => poolAudit.adopt({ dryRun: false }),
    onSuccess: () => onImported(),
  });

  const result = create.data;
  const report = result ?? plan.data;
  const busy = create.isPending;
  const orders = plan.data?.orders ?? 0;
  const failures = result ? result.skipped.filter(isImportFailure).length : 0;
  const createLabel = busy
    ? "Creating…"
    : !plan.data
      ? "Create orders"
      : orders === 0
        ? "Nothing to import"
        : `Create ${plural(orders, "order")}`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-clients-title"
        className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl bg-bg-surface shadow-[0_8px_24px_rgba(0,0,0,0.06)]"
      >
        <div className="flex items-start gap-4 border-b border-border-base px-6 pb-4 pt-6">
          <div className="min-w-0 flex-1">
            <h2 id="import-clients-title" className="text-h3 text-text-primary">
              Import existing clients
            </h2>
            <p className="mt-1 text-body text-text-secondary">
              Records the users the last audit found in working pools as clients and orders, with
              one client and one order per project (or per pool when it has no project). The orders
              are marked paid, since their billing was handled outside the system. Nothing changes
              in Google.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            title="Close"
            aria-label="Close"
            className="-mr-1 rounded-lg p-1 text-text-muted transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary disabled:opacity-50"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        <div className="flex flex-col gap-6 overflow-y-auto px-6 py-5">
          {auditing && !result && (
            <NoteBanner
              note={{
                tone: "info",
                text: "An audit is still running. Pools it has not reached yet are left out; you can import them later.",
              }}
            />
          )}
          {!report && plan.isLoading && (
            <div className="flex items-center justify-center gap-2 py-6 text-body text-text-muted">
              <span className="material-symbols-outlined spinner" aria-hidden>
                sync
              </span>
              Building the import plan…
            </div>
          )}
          {!report && plan.isError && (
            <div className="flex flex-col items-start gap-3">
              <NoteBanner note={{ tone: "danger", text: `Could not build the plan: ${errorText(plan.error)}` }} />
              <button type="button" className="btn-secondary" onClick={() => plan.refetch()}>
                Try again
              </button>
            </div>
          )}
          {create.isError && <NoteBanner note={{ tone: "danger", text: importErrorText(create.error) }} />}
          {result && (
            <NoteBanner
              note={{
                tone: result.orders > 0 ? "success" : "info",
                text:
                  result.orders > 0
                    ? `Created ${plural(result.orders, "order")}, marked paid since their billing was handled outside the system. Price and billing dates were not imported, so check each new order.`
                    : "Nothing was created",
              }}
            />
          )}
          {failures > 0 && (
            <NoteBanner
              note={{
                tone: "warning",
                text: `${plural(failures, "client")} could not be imported. The reasons are listed under Skipped.`,
              }}
            />
          )}
          {report && <ImportReport report={report} done={!!result} />}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border-base px-6 py-4">
          {result ? (
            <button type="button" className="btn-primary" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              {busy && <span className="mr-auto text-caption text-text-muted">This can take a minute…</span>}
              <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy || !plan.data || orders === 0}
                onClick={() => create.mutate()}
              >
                {busy && (
                  <span className="material-symbols-outlined spinner" aria-hidden>
                    sync
                  </span>
                )}
                {createLabel}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function SectionTitle({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <h3 className="mb-2 flex items-baseline gap-2 text-label text-text-primary">
      {children}
      {count !== undefined && <span className="font-normal tabular-nums text-text-muted">{formatCount(count)}</span>}
    </h3>
  );
}

function ImportReport({ report, done }: { report: AdoptReport; done: boolean }) {
  const failedClients = new Set(report.skipped.filter(isImportFailure).map((s) => s.pool));
  // After a real run, count only the groups that were created.
  const rows = done ? report.plan.filter((p) => !failedClients.has(p.client)) : report.plan;
  const total = (key: "pools" | "domains" | "users") => rows.reduce((n, p) => n + p[key], 0);
  // New clients can't be recounted per row; hide the number when some groups failed.
  const newClients = done && failedClients.size > 0 ? null : report.clients;

  const figures: Array<{ label: string; value: string; hint?: string }> = [
    { label: done ? "Orders created" : "Orders", value: formatCount(report.orders) },
    {
      label: "New clients",
      value: newClients == null ? "—" : formatCount(newClients),
      hint:
        newClients != null && report.orders > newClients
          ? `${formatCount(report.orders - newClients)} already exist`
          : undefined,
    },
    { label: "Pools", value: formatCount(total("pools")) },
    { label: "Domains", value: formatCount(total("domains")) },
    { label: "Users", value: formatCount(total("users")) },
  ];

  return (
    <>
      <dl className="grid shrink-0 grid-cols-2 gap-px overflow-hidden rounded-lg border border-border-base bg-border-base sm:grid-cols-5">
        {figures.map((f) => (
          <div key={f.label} className="bg-bg-surface px-4 py-3">
            <dt className="text-[13px] text-text-secondary">{f.label}</dt>
            <dd className="mt-1 font-display text-[24px] font-medium leading-8 tabular-nums text-text-primary">
              {f.value}
            </dd>
            {f.hint && <dd className="text-caption text-text-muted">{f.hint}</dd>}
          </div>
        ))}
      </dl>

      <div>
        <SectionTitle>Left out</SectionTitle>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body">
          <dt className="font-medium tabular-nums text-text-primary">
            {formatCount(report.notReady.notAudited)} not audited yet
          </dt>
          <dd className="text-text-secondary">
            Never checked, so we don't know who is in them. Run the audit first.
          </dd>
          <dt className="font-medium tabular-nums text-text-primary">
            {formatCount(report.notReady.noAccess)} with no access
          </dt>
          <dd className="text-text-secondary">
            We can't read these workspaces through the stored admin, so their users are unknown.
          </dd>
          <dt className="font-medium tabular-nums text-text-primary">{formatCount(report.notReady.empty)} empty</dt>
          <dd className="text-text-secondary">
            Working, with no client users at the last check, so there is no client to import.
          </dd>
        </dl>
      </div>

      <div>
        <SectionTitle count={report.plan.length}>{done ? "Clients and orders" : "Will be created"}</SectionTitle>
        {report.plan.length === 0 ? (
          <p className="text-caption text-text-muted">
            {done ? "Nothing was created" : "Nothing to import right now"}
          </p>
        ) : (
          <>
            <div className="max-h-64 overflow-auto rounded-lg border border-border-base">
              <table className="dense-table w-full border-collapse text-left">
                <thead className="sticky top-0 bg-bg-muted text-[12px] text-text-secondary">
                  <tr>
                    <th className={TH}>Client</th>
                    <th className={TH}>Email</th>
                    <th className={`${TH} text-right`}>Pools</th>
                    <th className={`${TH} text-right`}>Domains</th>
                    <th className={`${TH} text-right`}>Users</th>
                    {done && <th className={TH}>Result</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-base text-body text-text-primary">
                  {report.plan.slice(0, PREVIEW_ROWS).map((p, i) => (
                    <tr key={`${p.email}-${i}`}>
                      <td className={`${TD} font-medium`}>{p.client}</td>
                      <td className={`${TD} font-mono text-[13px] text-text-secondary`}>{p.email}</td>
                      <td className={`${TD} text-right tabular-nums`}>{formatCount(p.pools)}</td>
                      <td className={`${TD} text-right tabular-nums`}>{formatCount(p.domains)}</td>
                      <td className={`${TD} text-right tabular-nums`}>{formatCount(p.users)}</td>
                      {done && (
                        <td className={TD}>
                          {failedClients.has(p.client) ? (
                            <StatusDot tone="danger">Failed</StatusDot>
                          ) : (
                            <StatusDot tone="success">Created</StatusDot>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {report.plan.length > PREVIEW_ROWS && (
              <p className="mt-2 text-caption text-text-muted">
                Showing the first {PREVIEW_ROWS} of {formatCount(report.plan.length)}
              </p>
            )}
          </>
        )}
      </div>

      <div>
        <SectionTitle count={report.skipped.length}>Skipped</SectionTitle>
        {report.skipped.length === 0 ? (
          <p className="text-caption text-text-muted">Nothing was skipped</p>
        ) : (
          <>
            <div className="max-h-64 overflow-auto rounded-lg border border-border-base">
              <table className="dense-table w-full border-collapse text-left">
                <thead className="sticky top-0 bg-bg-muted text-[12px] text-text-secondary">
                  <tr>
                    <th className={TH}>Pool</th>
                    <th className={TH}>Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-base text-body text-text-primary">
                  {report.skipped.slice(0, PREVIEW_ROWS).map((s, i) => (
                    <tr key={`${s.pool}-${i}`}>
                      <td className={TD}>{s.pool}</td>
                      <td
                        className={`px-4 py-2.5 text-[13px] ${
                          isImportFailure(s) ? "text-status-failed-text" : "text-text-secondary"
                        }`}
                      >
                        {s.reason}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {report.skipped.length > PREVIEW_ROWS && (
              <p className="mt-2 text-caption text-text-muted">
                Showing the first {PREVIEW_ROWS} of {formatCount(report.skipped.length)}
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
