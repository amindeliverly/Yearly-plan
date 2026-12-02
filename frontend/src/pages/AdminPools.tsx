import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import ConfirmModal from "../components/ConfirmModal";
import Chip, { type ChipTone } from "../components/Chip";
import CopyButton from "../components/CopyButton";
import RowActionsMenu, { type RowAction } from "../components/RowActionsMenu";
import StatCard from "../components/StatCard";
import { usePermission } from "../hooks/usePermission";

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
  "bg-bg-surface border border-border-base rounded py-1.5 pl-3 pr-8 text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary cursor-pointer";

function statusTone(status: string): ChipTone {
  if (status === "active") return "success";
  if (status === "suspended") return "warning";
  return "dimmed"; // decommissioned
}

function freeTone(free: number | null): ChipTone {
  if (free === null) return "dimmed";
  if (free <= 2) return "danger";
  if (free <= 5) return "warning";
  return "success";
}

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "never";
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days > 1 ? "s" : ""} ago`;
  return new Date(iso).toLocaleDateString();
}

const fmt = (n: number) => n.toLocaleString();

function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmt(n)} ${n === 1 ? one : many}`;
}

// ── Access status (last access check by license sync or audit) ──────────────

const ACCESS: Record<AccessStatus, { label: string; tone: ChipTone; help: string }> = {
  ok: {
    label: "Working",
    tone: "success",
    help: "The system can act in this workspace through the stored admin.",
  },
  admin_missing: {
    label: "Admin missing",
    tone: "danger",
    help: "Google no longer knows the stored admin: it was deleted or renamed, or the workspace is gone.",
  },
  dwd_missing: {
    label: "No API access",
    tone: "danger",
    help: "The workspace never granted our service account its API scopes.",
  },
  not_admin: {
    label: "Not an admin",
    tone: "danger",
    help: "The stored account exists but is not an admin.",
  },
  suspended: {
    label: "Suspended",
    tone: "danger",
    help: "The stored admin or the whole workspace is suspended.",
  },
  error: {
    label: "Check failed",
    tone: "warning",
    help: "The check failed for another reason. Try again.",
  },
};

/** The statuses the API groups as access="problem" ("No access"). */
const PROBLEM_STATUSES: AccessStatus[] = ["admin_missing", "dwd_missing", "not_admin", "suspended", "error"];

const ACCESS_FILTERS: AccessFilter[] = ["ok", "empty", "problem", "unchecked", ...PROBLEM_STATUSES];

function parseAccess(value: string | null): AccessFilter | "" {
  return value && (ACCESS_FILTERS as string[]).includes(value) ? (value as AccessFilter) : "";
}

function accessInfo(status: string) {
  return ACCESS[status as AccessStatus] ?? { label: status, tone: "neutral" as ChipTone, help: "" };
}

function accessTitle(a: AdminAccount): string {
  if (!a.access_status) return "Not checked yet. Run an audit to check this pool.";
  const lines = [accessInfo(a.access_status).help];
  if (a.access_checked_at) {
    lines.push(
      `Checked ${relativeTime(a.access_checked_at)} (${new Date(a.access_checked_at).toLocaleString()}).`,
    );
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
  return data?.message ?? data?.error ?? e?.message ?? "Something went wrong.";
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

const NOTE_STYLE: Record<NoteTone, { box: string; icon: string }> = {
  success: { box: "bg-success-bg border-success/20 text-status-active-text", icon: "check_circle" },
  info: { box: "bg-info-bg border-info/20 text-status-pending-text", icon: "info" },
  warning: { box: "bg-warning-bg border-warning/20 text-status-warning-text", icon: "warning" },
  danger: { box: "bg-danger-bg border-danger/20 text-status-failed-text", icon: "error" },
};

function NoteBanner({ note, onClose }: { note: Note; onClose?: () => void }) {
  const style = NOTE_STYLE[note.tone];
  return (
    <div className={`border rounded-lg p-sm text-body flex items-start gap-sm ${style.box}`} role="status">
      <span className="material-symbols-outlined text-[18px] shrink-0">{style.icon}</span>
      <div className="flex-1 min-w-0 break-words">{note.text}</div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          title="Dismiss"
          aria-label="Dismiss"
          className="shrink-0 opacity-70 hover:opacity-100"
        >
          <span className="material-symbols-outlined text-[16px]">close</span>
        </button>
      )}
    </div>
  );
}

function queuedText(r: { queued: number; alreadyQueued: number }): string {
  if (r.queued === 0 && r.alreadyQueued === 0) return "Nothing to check.";
  if (r.queued === 0) {
    return `Nothing new was queued. Already in the queue: ${plural(r.alreadyQueued, "pool")}.`;
  }
  return `Queued ${plural(r.queued, "pool")} for an access check. Already in the queue: ${fmt(
    r.alreadyQueued,
  )}. The counts above update as checks finish; the list reloads when all are done.`;
}

function checkResultNote(name: string, r: PoolWorkspace): Note {
  if (!r.accessStatus) return { tone: "warning", text: `${name}: no result. Try again.` };
  if (r.accessStatus === "ok") {
    const users = r.workspaceUserCount ?? 0;
    return {
      tone: "success",
      text: `${name}: working, ${
        users === 0 ? "empty (ready for a new client)" : `${plural(users, "user")} in Google`
      }.`,
    };
  }
  return {
    tone: r.accessStatus === "error" ? "warning" : "danger",
    text: `${name}: ${accessInfo(r.accessStatus).label}.${r.accessError ? ` ${r.accessError}` : ""}`,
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
              workspace_admin_count: r.workspaceAdminCount,
            }
          : it,
      ),
    };
  });
}

// ── Table cells ──────────────────────────────────────────────────────────────

function AccessChip({ a, checking }: { a: AdminAccount; checking: boolean }) {
  if (checking) {
    return (
      <Chip tone="pending" title="Checking access in Google…">
        <span className="material-symbols-outlined text-[14px] spinner">sync</span>
        Checking…
      </Chip>
    );
  }
  if (!a.access_status) {
    return (
      <Chip tone="neutral" title={accessTitle(a)}>
        Not checked
      </Chip>
    );
  }
  const info = accessInfo(a.access_status);
  return (
    <Chip tone={info.tone} title={accessTitle(a)}>
      {info.label}
    </Chip>
  );
}

/** Users in Google besides our operator admin, from the last successful audit. */
function GoogleUsers({ a }: { a: AdminAccount }) {
  const users = a.workspace_user_count;
  if (users == null) {
    return (
      <span className="text-text-muted text-caption" title="Unknown until the pool is audited.">
        —
      </span>
    );
  }
  const superAdmins = a.workspace_admin_count ?? 0;
  const detail = `${plural(users, "user")} in Google besides our admin${
    superAdmins > 0 ? `, ${plural(superAdmins, "super admin")} among them` : ""
  }.`;
  if (a.access_status !== "ok") {
    return (
      <span
        className="text-text-muted text-caption"
        title={`${detail} Counted at the last successful check, so it may be out of date.`}
      >
        {plural(users, "user")}
      </span>
    );
  }
  if (users === 0) {
    // Only an active pool is offered to new clients.
    if (a.status !== "active") {
      return (
        <span
          className="text-text-muted text-caption"
          title={`No users besides our admin, but the pool is ${a.status}, so it is not offered to new clients.`}
        >
          0 users
        </span>
      );
    }
    return (
      <Chip tone="brand" title="Working, with no users besides our admin: ready for a new client.">
        Empty
      </Chip>
    );
  }
  return <span title={detail}>{plural(users, "user")}</span>;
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
      className="w-4 h-4 accent-brand-primary cursor-pointer disabled:cursor-not-allowed align-middle"
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      title="Select all pools shown"
      aria-label="Select all pools shown"
    />
  );
}

function AuditButton({
  icon,
  label,
  title,
  busy,
  disabled,
  onClick,
}: {
  icon: string;
  label: string;
  title: string;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="btn-secondary disabled:opacity-50 disabled:cursor-not-allowed"
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={`material-symbols-outlined text-[18px] ${busy ? "spinner" : ""}`}>
        {busy ? "sync" : icon}
      </span>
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

  return (
    <tr
      className={`group hover:bg-bg-app transition-colors ${a.status !== "active" ? "opacity-60" : ""} ${
        selected ? "bg-brand-primary/5" : ""
      }`}
    >
      {selectable && (
        <td className="pl-md pr-0 py-sm w-8">
          <input
            type="checkbox"
            className="w-4 h-4 accent-brand-primary cursor-pointer disabled:cursor-not-allowed align-middle"
            checked={selected}
            disabled={a.status === "decommissioned"}
            onChange={() => on.toggle(a.id)}
            title={a.status === "decommissioned" ? "Decommissioned pools are not audited" : "Select"}
            aria-label={`Select ${a.display_name}`}
          />
        </td>
      )}
      <td className="px-md py-sm whitespace-nowrap">
        <Link
          to={`/admin-pools/${a.id}`}
          className="font-medium text-brand-primary hover:text-brand-primary-hover hover:underline"
        >
          {a.display_name}
        </Link>
      </td>
      <td className="px-md py-sm whitespace-nowrap font-mono text-text-secondary text-[13px]">
        <span className="inline-flex items-center gap-1">
          {a.domain}
          <CopyButton value={a.domain} label="Copy domain" />
        </span>
      </td>
      <td className="px-md py-sm whitespace-nowrap text-caption">
        {a.project_sheet ? (
          <a
            href={a.project_sheet}
            target="_blank"
            rel="noopener noreferrer"
            className="text-brand-primary hover:underline inline-flex items-center gap-1"
          >
            {a.project_name || "Sheet"}
            <span className="material-symbols-outlined text-[14px]">open_in_new</span>
          </a>
        ) : (
          a.project_name || <span className="text-text-muted">—</span>
        )}
      </td>
      <td className="px-md py-sm whitespace-nowrap">
        {a.provider ? (
          <Chip hashColor={a.provider}>{a.provider}</Chip>
        ) : (
          <span className="text-text-muted text-caption">—</span>
        )}
      </td>
      <td className="px-md py-sm whitespace-nowrap text-text-muted text-caption">
        <span className="inline-flex items-center gap-1">
          {a.impersonation_email}
          <CopyButton value={a.impersonation_email} label="Copy email" />
        </span>
      </td>
      <td className="px-md py-sm whitespace-nowrap text-right">{a.total_licenses}</td>
      <td className="px-md py-sm whitespace-nowrap text-right">{a.used_licenses ?? "—"}</td>
      <td className="px-md py-sm whitespace-nowrap text-right">
        <Chip tone={freeTone(a.free_licenses)}>{a.free_licenses ?? "—"}</Chip>
      </td>
      <td className="px-md py-sm whitespace-nowrap">
        <Chip tone={statusTone(a.status)}>{a.status}</Chip>
      </td>
      <td className="px-md py-sm whitespace-nowrap">
        <AccessChip a={a} checking={checking} />
      </td>
      <td className="px-md py-sm whitespace-nowrap">
        <GoogleUsers a={a} />
      </td>
      <td className="px-md py-sm whitespace-nowrap text-text-muted text-caption">
        {relativeTime(a.license_synced_at)}
      </td>
      <td className="px-md py-sm whitespace-nowrap text-right">
        <div className="inline-flex items-center gap-1">
          {isSupport && (
            <button
              onClick={() => on.sync(a.id)}
              disabled={syncBusy}
              title="Sync"
              className="text-text-muted hover:text-brand-primary p-1 rounded hover:bg-brand-primary/10 disabled:opacity-50"
            >
              <span className={`material-symbols-outlined text-[18px] ${syncing ? "spinner" : ""}`}>sync</span>
            </button>
          )}
          {isAdmin && (
            <Link
              to={`/admin-pools/${a.id}/edit`}
              title="Edit"
              className="text-text-muted hover:text-brand-primary p-1 rounded hover:bg-brand-primary/10"
            >
              <span className="material-symbols-outlined text-[18px]">edit</span>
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
      setNote(checkResultNote(a.display_name, r));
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
  const tileValue = (n: number) => (summary.data ? fmt(n) : "—");
  const lastCheckedAt = summary.data?.lastCheckedAt ?? null;
  const progressPct =
    peak > 0 ? Math.min(100, Math.max(0, Math.round(((peak - remaining) / peak) * 100))) : 0;
  const hasFilters = Boolean(debouncedSearch || status || access);

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex justify-between items-end">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">Admin Pools</h1>
          <p className="text-body text-text-secondary mt-1">
            All Google Workspace admin accounts and their license capacity.
          </p>
        </div>
        {perm.isAdmin && (
          <div className="flex gap-sm">
            <Link to="/admin-pools/bulk-import" className="btn-secondary">
              <span className="material-symbols-outlined text-[18px]">upload</span>
              Bulk Import (CSV)
            </Link>
            <Link to="/admin-pools/new" className="btn-primary">
              <span className="material-symbols-outlined text-[18px]">add</span>
              Add Admin Pool
            </Link>
          </div>
        )}
      </div>

      {/* ── Access audit ─────────────────────────────────────────────────── */}
      <section className="flex flex-col gap-sm" aria-labelledby="access-audit-title">
        <div className="flex flex-wrap justify-between items-end gap-sm">
          <div>
            <h2 id="access-audit-title" className="text-h3 text-text-primary flex items-center gap-2">
              <span className="material-symbols-outlined text-[20px] text-brand-primary">fact_check</span>
              Access audit
            </h2>
            <p className="text-caption text-text-muted mt-0.5">
              Can the system still act in each pool through its stored admin? New clients only go
              into working pools with no users.{" "}
              <span title={lastCheckedAt ? new Date(lastCheckedAt).toLocaleString() : undefined}>
                Last check: {relativeTime(lastCheckedAt)}.
              </span>{" "}
              Decommissioned pools are not counted.
            </p>
          </div>
          {perm.isAdmin && (
            <div className="flex flex-wrap gap-sm">
              <AuditButton
                icon="fact_check"
                label="Audit all pools"
                title="Check every pool that is not decommissioned"
                busy={runningScope === "all"}
                disabled={runAudit.isPending}
                onClick={() => runAudit.mutate({ scope: "all" })}
              />
              <AuditButton
                icon="sync_problem"
                label="Re-check problems"
                title="Check again every pool with no access or a failed check"
                busy={runningScope === "problems"}
                disabled={runAudit.isPending || (!!summary.data && problemCount === 0)}
                onClick={() => runAudit.mutate({ scope: "problems" })}
              />
              <AuditButton
                icon="pending_actions"
                label="Check unchecked"
                title="Check only the pools that were never checked"
                busy={runningScope === "unchecked"}
                disabled={runAudit.isPending || (!!summary.data && countOf("unchecked") === 0)}
                onClick={() => runAudit.mutate({ scope: "unchecked" })}
              />
              <button type="button" className="btn-primary" onClick={() => setImportOpen(true)}>
                <span className="material-symbols-outlined text-[18px]">group_add</span>
                Import existing clients
              </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-sm">
          <StatCard
            label="Working"
            value={tileValue(countOf("ok"))}
            tone="success"
            icon="check_circle"
            hint="API access works"
            active={access === "ok"}
            onClick={() => toggleAccess("ok")}
          />
          <StatCard
            label="Empty"
            value={tileValue(summary.data?.emptyPools ?? 0)}
            tone="brand"
            icon="inbox"
            hint="Ready for a new client"
            active={access === "empty"}
            onClick={() => toggleAccess("empty")}
          />
          <StatCard
            label="No access"
            value={tileValue(problemCount)}
            tone="danger"
            icon="block"
            hint="Can't act in the workspace"
            active={access === "problem"}
            onClick={() => toggleAccess("problem")}
          />
          <StatCard
            label="Not checked"
            value={tileValue(countOf("unchecked"))}
            tone="neutral"
            icon="help"
            hint="Never audited"
            active={access === "unchecked"}
            onClick={() => toggleAccess("unchecked")}
          />
        </div>

        {summary.isError && (
          <p className="text-caption text-status-failed-text">
            Could not load the audit counts: {errorText(summary.error)}
          </p>
        )}

        {(!summary.data || problemCount > 0) && (
          <div className="flex flex-wrap items-center gap-xs">
            <span className="text-caption text-text-muted">No access, by reason:</span>
            {PROBLEM_STATUSES.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => toggleAccess(s)}
                title={ACCESS[s].help}
                aria-pressed={access === s}
                className={`rounded-full transition-shadow ${
                  access === s ? "ring-2 ring-brand-primary/40" : "hover:ring-2 hover:ring-border-base"
                }`}
              >
                <Chip tone={ACCESS[s].tone}>
                  {ACCESS[s].label}
                  <span className="font-semibold">{tileValue(countOf(s))}</span>
                </Chip>
              </button>
            ))}
          </div>
        )}

        {remaining > 0 && (
          <div className="bg-info-bg border border-info/20 rounded-lg p-sm flex flex-col gap-xs">
            <div className="flex flex-wrap items-center gap-sm text-body text-status-pending-text">
              <span className="material-symbols-outlined text-[18px] spinner">sync</span>
              <span className="font-medium">
                Auditing… {fmt(queueWaiting)} waiting, {fmt(queueRunning)} running
              </span>
              <span className="text-caption">The list reloads when the queue is done.</span>
              <button
                type="button"
                className="ml-auto text-label font-medium text-brand-primary hover:underline disabled:opacity-50"
                onClick={() => list.refetch()}
                disabled={list.isFetching}
              >
                {list.isFetching ? "Reloading…" : "Reload list now"}
              </button>
            </div>
            <div
              className="h-1.5 rounded-full bg-info/20 overflow-hidden"
              role="progressbar"
              aria-label="Audit progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct}
            >
              <div className="h-full bg-info transition-all duration-500" style={{ width: `${progressPct}%` }} />
            </div>
          </div>
        )}

        {note && <NoteBanner note={note} onClose={() => setNote(null)} />}
      </section>

      {/* ── Pools table ──────────────────────────────────────────────────── */}
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-md border-b border-border-base flex flex-wrap items-center gap-md">
          <div className="relative flex-1 min-w-[220px] max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
              search
            </span>
            <input
              className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
              placeholder="Search by name, domain, email, or project..."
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
            <option value="empty">Empty (ready for a new client)</option>
            <option value="problem">No access</option>
            <option value="unchecked">Not checked</option>
            <optgroup label="No access, by reason">
              {PROBLEM_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {ACCESS[s].label}
                </option>
              ))}
            </optgroup>
          </select>
          <select
            className={SELECT_CLASS}
            aria-label="Filter by status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="decommissioned">Decommissioned</option>
          </select>
          <span className="ml-auto text-caption text-text-muted whitespace-nowrap">
            {list.isFetching && !list.isLoading
              ? "Updating…"
              : list.data
                ? plural(list.data.total, "pool")
                : ""}
          </span>
        </div>

        {canSelect && selectedIds.length > 0 && (
          <div className="px-md py-xs border-b border-border-base bg-brand-primary/5 flex flex-wrap items-center gap-sm">
            <span className="text-body font-medium text-text-primary">
              {plural(selectedIds.length, "pool")} selected
            </span>
            <button
              type="button"
              className="btn-secondary py-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={runAudit.isPending}
              onClick={() => runAudit.mutate({ adminIds: selectedIds })}
            >
              <span className={`material-symbols-outlined text-[18px] ${runningScope === "selected" ? "spinner" : ""}`}>
                {runningScope === "selected" ? "sync" : "fact_check"}
              </span>
              Audit selected
            </button>
            <button
              type="button"
              className="text-label font-medium text-text-secondary hover:text-brand-primary"
              onClick={() => setSelected(new Set())}
            >
              Clear selection
            </button>
          </div>
        )}

        {list.isError && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-sm rounded-lg m-md">
            Could not load the pools: {errorText(list.error)}
          </div>
        )}

        <div className={`overflow-x-auto transition-opacity ${list.isPlaceholderData ? "opacity-60" : ""}`}>
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                {canSelect && (
                  <th className="pl-md pr-0 py-sm w-8">
                    <SelectAllBox
                      checked={allSelected}
                      indeterminate={selectedIds.length > 0 && !allSelected}
                      disabled={selectableIds.length === 0}
                      onChange={toggleAll}
                    />
                  </th>
                )}
                <th className="px-md py-sm font-medium">Name</th>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium">Project</th>
                <th className="px-md py-sm font-medium">Provider</th>
                <th className="px-md py-sm font-medium">Impersonation</th>
                <th className="px-md py-sm font-medium text-right">Total</th>
                <th className="px-md py-sm font-medium text-right">Used</th>
                <th className="px-md py-sm font-medium text-right">Free</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th
                  className="px-md py-sm font-medium"
                  title="Can the system act in this workspace through the stored admin? Hover a chip for details."
                >
                  Access
                </th>
                <th className="px-md py-sm font-medium" title="Users in Google besides our admin, from the last audit">
                  Google users
                </th>
                <th className="px-md py-sm font-medium">Last Sync</th>
                <th className="px-md py-sm font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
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
          <div className="py-xl text-center text-text-muted">Loading...</div>
        )}
        {!list.isLoading && !list.isError && items.length === 0 && (
          <div className="py-xl text-center text-text-muted">
            {hasFilters
              ? "No pools match these filters."
              : "No admin pools yet. Add your first one to get started."}
          </div>
        )}
        {list.data && list.data.total > items.length && (
          <div className="px-md py-sm border-t border-border-base bg-warning-bg text-status-warning-text text-caption">
            Showing the first {fmt(items.length)} of {fmt(list.data.total)} pools. Search or filter to
            see the rest.
          </div>
        )}
      </div>

      <ConfirmModal
        open={deleteTarget !== null}
        title={`Hard-delete "${deleteTarget?.name}"?`}
        message={
          <>
            <p>
              This <strong>permanently removes</strong> the admin pool from our system.
              The pool will be refused if any historical orders, domains, or users reference it.
            </p>
            <p className="mt-2 text-caption text-text-muted">
              Note: this does NOT touch Google. The Workspace admin account itself stays untouched.
              For pools with history, use Decommission instead.
            </p>
          </>
        }
        confirmLabel="Hard Delete"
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
        title={`Decommission "${decommissionTarget?.name}"?`}
        message={
          <>
            <p>
              The pool will be marked <strong>decommissioned</strong>. New orders won't be routed
              here, but existing users and domains stay intact in Google.
            </p>
            {decommissionTarget?.forceMode && (
              <p className="mt-2 text-status-warning-text bg-warning-bg p-2 rounded text-caption">
                This pool still has <strong>{decommissionTarget.activeDomains}</strong> active order domain(s).
                Confirming again will force-decommission and proceed.
              </p>
            )}
          </>
        }
        confirmLabel={decommissionTarget?.forceMode ? "Force Decommission" : "Decommission"}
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
    <div className="fixed inset-0 bg-text-primary/50 flex items-center justify-center z-50 p-md">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-clients-title"
        className="bg-bg-surface rounded-xl shadow-xl max-w-3xl w-full max-h-[90vh] flex flex-col"
      >
        <div className="px-lg pt-lg pb-md border-b border-border-base flex items-start gap-sm">
          <div className="flex-1 min-w-0">
            <h2 id="import-clients-title" className="text-h3 text-text-primary">
              Import existing clients
            </h2>
            <p className="text-body text-text-secondary mt-1">
              This records the users the last audit found in working pools as clients and orders
              without changing anything in Google, with one client and one order per project (or
              per pool when it has no project).
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            title="Close"
            aria-label="Close"
            className="text-text-muted hover:text-text-primary p-1 rounded hover:bg-bg-muted disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        <div className="px-lg py-md overflow-y-auto flex flex-col gap-md">
          {auditing && !result && (
            <NoteBanner
              note={{
                tone: "info",
                text: "An audit is still running. Pools it has not reached yet are left out; you can import them later.",
              }}
            />
          )}
          {!report && plan.isLoading && (
            <div className="py-lg text-center text-text-muted flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-[18px] spinner">sync</span>
              Building the import plan…
            </div>
          )}
          {!report && plan.isError && (
            <div className="flex flex-col items-start gap-sm">
              <NoteBanner note={{ tone: "danger", text: `Could not build the plan: ${errorText(plan.error)}` }} />
              <button type="button" className="btn-secondary" onClick={() => plan.refetch()}>
                <span className="material-symbols-outlined text-[18px]">refresh</span>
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
                    ? `Created ${plural(result.orders, "order")}. They use manual payment, and price and billing dates were not imported, so check each new order.`
                    : "Nothing was created.",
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

        <div className="px-lg py-md border-t border-border-base flex items-center justify-end gap-sm">
          {result ? (
            <button type="button" className="btn-primary" onClick={onClose}>
              Close
            </button>
          ) : (
            <>
              {busy && <span className="text-caption text-text-muted mr-auto">This can take a minute…</span>}
              <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy || !plan.data || orders === 0}
                onClick={() => create.mutate()}
              >
                <span className={`material-symbols-outlined text-[18px] ${busy ? "spinner" : ""}`}>
                  {busy ? "sync" : "group_add"}
                </span>
                {createLabel}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ImportReport({ report, done }: { report: AdoptReport; done: boolean }) {
  const failedClients = new Set(report.skipped.filter(isImportFailure).map((s) => s.pool));
  // After a real run, count only the groups that were created.
  const rows = done ? report.plan.filter((p) => !failedClients.has(p.client)) : report.plan;
  const total = (key: "pools" | "domains" | "users") => rows.reduce((n, p) => n + p[key], 0);
  // New clients can't be recounted per row; hide the number when some groups failed.
  const newClients = done && failedClients.size > 0 ? null : report.clients;

  return (
    <>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-sm">
        <StatCard label={done ? "Orders created" : "Orders"} value={fmt(report.orders)} tone="brand" />
        <StatCard
          label="New clients"
          value={newClients == null ? "—" : fmt(newClients)}
          tone="info"
          hint={
            newClients != null && report.orders > newClients
              ? `${fmt(report.orders - newClients)} already exist`
              : undefined
          }
        />
        <StatCard label="Pools" value={fmt(total("pools"))} tone="neutral" />
        <StatCard label="Domains" value={fmt(total("domains"))} tone="neutral" />
        <StatCard label="Users" value={fmt(total("users"))} tone="neutral" />
      </div>

      <div>
        <h3 className="text-label uppercase text-text-secondary mb-xs">Left out</h3>
        <ul className="flex flex-col gap-1 text-body text-text-secondary">
          <li>
            <span className="font-semibold text-text-primary">{fmt(report.notReady.notAudited)} not audited yet</span>
            {" — "}never checked, so we don't know who is in them. Run the audit first.
          </li>
          <li>
            <span className="font-semibold text-text-primary">{fmt(report.notReady.noAccess)} with no access</span>
            {" — "}we can't read these workspaces through the stored admin, so their users are unknown.
          </li>
          <li>
            <span className="font-semibold text-text-primary">{fmt(report.notReady.empty)} empty</span>
            {" — "}working, but no users besides our admin, so there is no client to import. They are
            free for new clients.
          </li>
        </ul>
      </div>

      <div>
        <h3 className="text-label uppercase text-text-secondary mb-xs">
          {done ? "Clients and orders" : "Will be created"} ({fmt(report.plan.length)})
        </h3>
        {report.plan.length === 0 ? (
          <p className="text-caption text-text-muted">
            {done ? "Nothing was created." : "Nothing to import right now."}
          </p>
        ) : (
          <>
            <div className="overflow-auto max-h-64 border border-border-base rounded-lg">
              <table className="w-full text-left border-collapse dense-table">
                <thead className="bg-bg-muted text-label text-text-secondary sticky top-0">
                  <tr>
                    <th className="px-md py-sm font-medium">Client</th>
                    <th className="px-md py-sm font-medium">Email</th>
                    <th className="px-md py-sm font-medium text-right">Pools</th>
                    <th className="px-md py-sm font-medium text-right">Domains</th>
                    <th className="px-md py-sm font-medium text-right">Users</th>
                    {done && <th className="px-md py-sm font-medium">Result</th>}
                  </tr>
                </thead>
                <tbody className="text-body text-text-primary divide-y divide-border-base">
                  {report.plan.slice(0, PREVIEW_ROWS).map((p, i) => (
                    <tr key={`${p.email}-${i}`}>
                      <td className="px-md py-sm font-medium">{p.client}</td>
                      <td className="px-md py-sm font-mono text-[13px] text-text-secondary">{p.email}</td>
                      <td className="px-md py-sm text-right">{fmt(p.pools)}</td>
                      <td className="px-md py-sm text-right">{fmt(p.domains)}</td>
                      <td className="px-md py-sm text-right">{fmt(p.users)}</td>
                      {done && (
                        <td className="px-md py-sm">
                          {failedClients.has(p.client) ? (
                            <Chip tone="danger">Failed</Chip>
                          ) : (
                            <Chip tone="success">Created</Chip>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {report.plan.length > PREVIEW_ROWS && (
              <p className="text-caption text-text-muted mt-1">
                Showing the first {PREVIEW_ROWS} of {fmt(report.plan.length)}.
              </p>
            )}
          </>
        )}
      </div>

      <div>
        <h3 className="text-label uppercase text-text-secondary mb-xs">
          Skipped ({fmt(report.skipped.length)})
        </h3>
        {report.skipped.length === 0 ? (
          <p className="text-caption text-text-muted">Nothing was skipped.</p>
        ) : (
          <>
            <div className="overflow-auto max-h-64 border border-border-base rounded-lg">
              <table className="w-full text-left border-collapse dense-table">
                <thead className="bg-bg-muted text-label text-text-secondary sticky top-0">
                  <tr>
                    <th className="px-md py-sm font-medium">Pool</th>
                    <th className="px-md py-sm font-medium">Reason</th>
                  </tr>
                </thead>
                <tbody className="text-body text-text-primary divide-y divide-border-base">
                  {report.skipped.slice(0, PREVIEW_ROWS).map((s, i) => (
                    <tr key={`${s.pool}-${i}`}>
                      <td className="px-md py-sm whitespace-nowrap">{s.pool}</td>
                      <td
                        className={`px-md py-sm text-caption ${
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
              <p className="text-caption text-text-muted mt-1">
                Showing the first {PREVIEW_ROWS} of {fmt(report.skipped.length)}.
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}
