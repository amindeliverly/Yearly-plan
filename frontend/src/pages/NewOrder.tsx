import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import Papa from "papaparse";
import { admins, clients, dnsAccounts, orders, projects } from "../api/endpoints";
import type {
  AccessStatus,
  DnsAccount,
  DnsAccountList,
  DnsLookupResult,
  DnsProviderInfo,
  DnsProviderKind,
  PoolCandidate,
} from "../api/types";
import Chip from "../components/Chip";
import DnsAccountForm from "../components/DnsAccountForm";
import PageHeader from "../components/PageHeader";
import SeatSlots, { ourAdminSeat } from "../components/SeatSlots";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { apiErrorMessage } from "../lib/apiError";
import { plural } from "../lib/format";

interface UserDraft {
  emailPrefix: string;
  fullName: string;
  password?: string;
}
interface DetectMatch {
  adminId: string;
  displayName: string;
  verified: boolean;
}
interface DomainDraft {
  domain: string;
  /** "" = auto-pick */
  adminAccountId: string;
  /** "" or absent = the order's DNS account */
  dnsAccountId?: string;
  detectInfo?: {
    matches: DetectMatch[];
    errors: number;
    scanned: number;
  };
}

interface CsvRow {
  domain: string;
  emailPrefix: string;
  fullName: string;
  password?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin pool choice. One pool holds one client: a pool can take this order only
// if it already holds this client's domains, or if it is an empty pool of ours the
// system can act in. Each domain takes a pool of its own: its first user becomes that
// pool's admin, and a pool keeps one client admin, so a pool one domain of this order
// takes is not offered to another, and a new domain never joins the client's other
// pools (a domain the client already has goes back to its own pool on the server).
// The server enforces this (and auto-picks when no pool is chosen); the helpers below
// mirror its rules so staff see problems before submitting.
// ─────────────────────────────────────────────────────────────────────────────

const ACCESS_LABEL: Record<AccessStatus, string> = {
  ok: "Working",
  admin_missing: "Admin not found",
  dwd_missing: "No API access",
  not_admin: "Not an admin",
  suspended: "Suspended",
  error: "Check failed",
};

/** A reason saying the pool is a client's own workspace, which new clients never go into. */
const CLIENT_WORKSPACE_REASON =
  /own workspace|client's own domain|legacy (pool|workspace)|\bold(er)? pool|not (one of )?our (own )?pools?\b/;

/**
 * A reason's short "category:" prefix (e.g. "not empty" in "not empty: 5 user(s) in
 * Google that no order records"), or null. Only a short lead counts: a long reason can
 * have ": " deep inside a sentence, and cutting there would lose what it says.
 */
function reasonCategory(reason: string): string | null {
  const i = reason.indexOf(": ");
  if (i < 2 || i > 40) return null;
  const lead = reason.slice(0, i);
  return lead.includes(".") ? null : lead;
}

/** Short group name for a pool that can't take this client (same order of checks as the server). */
function unavailableGroup(c: PoolCandidate): string {
  const reason = (c.reason ?? "").toLowerCase();
  if (reason.includes("recycle") && reason.includes("running")) return "Recycle running";
  if (c.accessStatus !== "ok") return c.accessStatus ? ACCESS_LABEL[c.accessStatus] : "Not checked";
  if (reason.includes("another client")) return "Used by another client";
  if (c.sameClient || reason.includes("already holds this client")) return "Holds this client's domain";
  if (CLIENT_WORKSPACE_REASON.test(reason)) return "Client's own workspace";
  if (reason.includes("old client flow")) return "Old client flow";
  if (reason.includes("cancel has not finished") || reason.includes("not marked available")) {
    return "Last cancel not finished";
  }
  if (reason.includes("added as one of our pools")) return "Not confirmed empty";
  if (/needs \d+ or more/.test(reason)) return "Too few seats";
  if (reason.startsWith("not empty")) return "Not empty";
  if (reason.includes("unknown")) return "User count unknown";
  if (reason.includes("previous client left")) return "Domains left behind";
  // a reason the server added since: its own short category, when it has one
  const category = reasonCategory(c.reason ?? "");
  return category ? `${category.charAt(0).toUpperCase()}${category.slice(1)}` : "Other";
}

/** A reason without its short "category:" prefix, e.g. "5 user(s) in Google that no order records". */
function reasonDetail(reason: string | null): string {
  if (!reason) return "not available";
  const category = reasonCategory(reason);
  return category ? reason.slice(category.length + 2) : reason;
}

function poolLabel(c: PoolCandidate): string {
  return `${c.displayName} · ${c.domain} · ${c.freeLicenses.toLocaleString()} free`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Presentation helpers
// ─────────────────────────────────────────────────────────────────────────────

const CARD = "rounded-xl border border-border-base bg-bg-surface p-5";

/** Check DNS asks every account about each domain, one domain at a time: at most this many. */
const DNS_CHECK_CAP = 50;

interface DnsCheckEntry {
  domain: string;
  result?: DnsLookupResult;
  error?: string;
}

interface DnsCheckState {
  running: boolean;
  total: number;
  /** domains over the cap, not asked about */
  skipped: number;
  results: DnsCheckEntry[];
}

/** A form field: sentence-case label (a red asterisk when required), the control, an optional hint. */
function Field({
  label,
  required,
  hint,
  className = "",
  children,
}: {
  label: string;
  required?: boolean;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`min-w-0 ${className}`}>
      <label className="block">
        <span className="label">
          {label}
          {required && (
            <span className="req" aria-hidden>
              *
            </span>
          )}
        </span>
        {children}
      </label>
      {hint && <p className="mt-1 text-caption text-text-muted">{hint}</p>}
    </div>
  );
}

/** A small heading inside a section, with an optional count in muted figures. */
function SubHead({ children, count }: { children: ReactNode; count?: number }) {
  return (
    <h3 className="text-label text-text-primary">
      {children}
      {count !== undefined && (
        <span className="ml-1.5 font-normal tabular-nums text-text-muted">{count.toLocaleString()}</span>
      )}
    </h3>
  );
}

/** Where one domain of the order goes, as the server would decide it. */
type PoolPlanEntry =
  | { kind: "ok"; poolId: string; auto: boolean }
  /** auto-pick finds no pool with enough free seats */
  | { kind: "no_pool" }
  /** the chosen pool lacks free seats */
  | { kind: "short"; poolId: string; free: number }
  /** the chosen pool can't take this client */
  | { kind: "ineligible"; poolId: string }
  /** the chosen pool already takes another domain of this order (`byDomain`, "" while unnamed) */
  | { kind: "taken"; poolId: string; byDomain: string }
  /** the chosen pool is not active */
  | { kind: "inactive"; poolId: string }
  /** the client already runs this domain: the server keeps it in that pool (`poolName`) */
  | { kind: "pinned"; poolName: string };

/**
 * Mirror of the server's pool assignment (createOrder): chosen pools first, then
 * auto-pick for the rest, biggest seat need first. Each domain takes a pool of its own
 * (its first user becomes that pool's admin, and a pool keeps one client admin), so a
 * pool taken by one domain of this order is not used for another, and auto-pick only
 * takes empty pools: one that holds this client's other domains already has a client
 * admin (a domain the client already has goes back to its own pool on the server, which
 * this page can't see). Among empty pools it prefers the client's own projects, then the
 * tightest fit, so big pools stay free for big clients.
 */
function planPools(
  domains: Array<{ domain: string; adminAccountId?: string; seats: number }>,
  candidates: PoolCandidate[],
): PoolPlanEntry[] {
  const byId = new Map(candidates.map((c) => [c.id, c]));
  /** pool id → the domain of this order that takes it */
  const takenBy = new Map<string, string>();
  const out: PoolPlanEntry[] = domains.map(() => ({ kind: "no_pool" }));
  const clientProjects = new Set(
    candidates.filter((c) => c.sameClient && c.projectName).map((c) => c.projectName!),
  );
  const ofClientProject = (c: PoolCandidate) => c.projectName !== null && clientProjects.has(c.projectName);

  domains.forEach((d, i) => {
    if (!d.adminAccountId) return;
    const c = byId.get(d.adminAccountId);
    if (!c) {
      out[i] = { kind: "inactive", poolId: d.adminAccountId };
      return;
    }
    const by = takenBy.get(c.id);
    if (by !== undefined) {
      out[i] = { kind: "taken", poolId: c.id, byDomain: by };
      return;
    }
    if (!c.eligible) {
      out[i] = { kind: "ineligible", poolId: c.id };
      return;
    }
    if (c.freeLicenses < d.seats) {
      out[i] = { kind: "short", poolId: c.id, free: c.freeLicenses };
      return;
    }
    takenBy.set(c.id, d.domain);
    out[i] = { kind: "ok", poolId: c.id, auto: false };
  });

  const autoDomains = domains
    .map((d, i) => ({ i, domain: d.domain, seats: d.seats, auto: !d.adminAccountId }))
    .filter((d) => d.auto)
    // a row not named yet takes what is left, so it never holds a pool a named domain needs
    .sort((a, b) => b.seats - a.seats || Number(a.domain === "") - Number(b.domain === ""));
  for (const { i, domain, seats } of autoDomains) {
    const pick = candidates
      .filter((c) => c.eligible && !c.sameClient && !takenBy.has(c.id) && c.freeLicenses >= seats)
      .sort(
        (a, b) =>
          Number(ofClientProject(b)) - Number(ofClientProject(a)) ||
          a.freeLicenses - b.freeLicenses ||
          a.displayName.localeCompare(b.displayName),
      )[0];
    if (!pick) continue; // stays "no_pool"
    takenBy.set(pick.id, domain);
    out[i] = { kind: "ok", poolId: pick.id, auto: true };
  }
  return out;
}

/**
 * planPools for the domains the client does not run yet. A domain it already runs
 * (`pinned`: domain → its pool) stays in that pool on the server and takes no other.
 */
function planWithPins(
  domains: Array<{ domain: string; adminAccountId?: string; users: unknown[] }>,
  candidates: PoolCandidate[],
  pinned: ReadonlyMap<string, string>,
): PoolPlanEntry[] {
  const open = domains.map((d, i) => ({ d, i })).filter(({ d }) => !pinned.has(d.domain));
  const plan = planPools(
    open.map(({ d }) => ({ domain: d.domain, adminAccountId: d.adminAccountId, seats: d.users.length })),
    candidates,
  );
  const out: PoolPlanEntry[] = domains.map((d) => ({ kind: "pinned", poolName: pinned.get(d.domain) ?? "" }));
  open.forEach(({ i }, k) => {
    out[i] = plan[k]!;
  });
  return out;
}

/** A pool's seats: the slots and "{free} free". */
function PoolSeats({ c }: { c: PoolCandidate }) {
  const used = c.totalLicenses - c.freeLicenses;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-caption tabular-nums text-text-secondary">
      <SeatSlots used={used} total={c.totalLicenses} ours={ourAdminSeat(used, c.workspaceUserCount)} />
      {c.freeLicenses.toLocaleString()} free
    </span>
  );
}

function AccessDot({ status }: { status: AccessStatus | null }) {
  if (!status) return <StatusDot tone="neutral">Not checked</StatusDot>;
  const tone = status === "ok" ? "success" : status === "error" ? "warning" : "danger";
  return <StatusDot tone={tone}>{ACCESS_LABEL[status]}</StatusDot>;
}

/** "Our Cloudflare · Cloudflare", or the label alone when it already names the provider. */
function dnsAccountText(a: { label: string; providerLabel: string }): string {
  return a.label.toLowerCase().includes(a.providerLabel.toLowerCase()) ? a.label : `${a.label} · ${a.providerLabel}`;
}

/** DNS accounts grouped by provider for a <select>: our accounts and this client's keys. */
function DnsAccountOptions({ accounts }: { accounts: DnsAccount[] }) {
  const groups = new Map<string, DnsAccount[]>();
  for (const a of accounts) {
    const list = groups.get(a.providerLabel);
    if (list) list.push(a);
    else groups.set(a.providerLabel, [a]);
  }
  return (
    <>
      {[...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, items]) => (
          <optgroup key={label} label={label}>
            {items.map((a) => (
              <option key={a.id} value={a.id}>
                {`${a.label}${a.clientId ? " · client's key" : ""}${a.isDefault ? " · default" : ""}`}
              </option>
            ))}
          </optgroup>
        ))}
    </>
  );
}

/** A quiet panel over a neutral scrim, with a header and a scrolling body (as on Admin pools). */
function Modal({
  title,
  subtitle,
  onClose,
  width = "max-w-2xl",
  footer,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  width?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  // Escape closes, as the close button does.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`flex max-h-[90vh] w-full ${width} flex-col rounded-xl bg-bg-surface shadow-[0_8px_24px_rgba(0,0,0,0.06)]`}
      >
        <div className="flex items-start gap-4 border-b border-border-base px-6 pb-4 pt-6">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="break-words text-h3 text-text-primary">
              {title}
            </h2>
            {subtitle && <p className="mt-1 text-body text-text-secondary">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            title="Close"
            aria-label="Close"
            className="-mr-1 rounded-lg p-1 text-text-muted transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        <div className="flex flex-col gap-5 overflow-y-auto px-6 py-5">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-border-base px-6 py-4">{footer}</div>
        )}
      </div>
    </div>
  );
}

/** Rows the pool popup draws at most (there can be ~1,600 active pools); search narrows them. */
const POPUP_ROW_CAP = 200;

/** One pool in the popup: a radio row with its access, seats and project. */
function PoolOption({
  c,
  checked,
  disabled,
  note,
  hasDomain,
  onPick,
}: {
  c: PoolCandidate;
  checked: boolean;
  disabled: boolean;
  note?: string;
  hasDomain: boolean;
  onPick: () => void;
}) {
  return (
    <label
      className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors duration-150 ease-out ${
        checked ? "border-brand-primary bg-brand-soft" : "border-border-base"
      } ${disabled ? "cursor-not-allowed" : "cursor-pointer hover:bg-bg-app"}`}
    >
      <input
        type="radio"
        name="pool-choice"
        className="mt-0.5 h-4 w-4 shrink-0 accent-brand-primary"
        checked={checked}
        disabled={disabled}
        onChange={onPick}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className={`truncate text-body ${disabled ? "text-text-secondary" : "text-text-primary"}`}>
            {c.displayName}
          </span>
          <span className="truncate font-mono text-caption text-text-muted">{c.domain}</span>
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <AccessDot status={c.accessStatus} />
          <PoolSeats c={c} />
          {c.projectName && (
            <span className="truncate text-caption text-text-secondary" title={c.projectName}>
              Project {c.projectName}
            </span>
          )}
          {c.sameClient && <Chip>This client's pool</Chip>}
          {hasDomain && <Chip>Has this domain</Chip>}
        </span>
        {note && <span className="mt-1 block break-words text-caption text-text-muted">{note}</span>}
      </span>
    </label>
  );
}

interface DomainSetupProps {
  /** the domain, or "Domain 3" while it has no name */
  title: string;
  seats: number;
  poolId: string;
  dnsAccountId: string;
  candidates: PoolCandidate[];
  loading: boolean;
  /** pools other domains of this order picked: pool id → that domain */
  takenBy: ReadonlyMap<string, string>;
  /** the pool auto-pick would likely use for this domain */
  autoPool?: PoolCandidate;
  detectMatches?: DetectMatch[];
  /** set when the client already runs this domain: the server keeps it in that pool */
  pinnedPool?: string;
  showUnavailable: boolean;
  onShowUnavailable: (v: boolean) => void;
  dnsAccounts: DnsAccount[];
  /** what "Same as order" means now */
  orderDnsLabel: string;
  onApply: (poolId: string, dnsAccountId: string) => void;
  onClose: () => void;
}

/**
 * One domain's pool and DNS account. Lists the pools that can take this client (each
 * domain takes a pool of its own, so one another domain of this order picked is not
 * offered), and on request the rest with why they can't.
 */
function DomainSetupModal(p: DomainSetupProps) {
  const [pool, setPool] = useState(p.poolId);
  const [dnsId, setDnsId] = useState(p.dnsAccountId);
  const [q, setQ] = useState("");

  const needle = q.trim().toLowerCase();
  const matches = (c: PoolCandidate) =>
    !needle ||
    c.displayName.toLowerCase().includes(needle) ||
    c.domain.toLowerCase().includes(needle) ||
    (c.projectName ?? "").toLowerCase().includes(needle);
  const found = new Set(p.detectMatches?.map((m) => m.adminId));
  const eligible = p.candidates.filter((c) => c.eligible && matches(c));
  const unavailable = p.showUnavailable ? p.candidates.filter((c) => !c.eligible && matches(c)) : [];
  const room = Math.max(0, POPUP_ROW_CAP - eligible.length);
  const shownUnavailable = unavailable.slice(0, room);
  const unavailableTotal = p.candidates.filter((c) => !c.eligible).length;
  const chosen = pool ? p.candidates.find((c) => c.id === pool) : undefined;
  // A pick the list does not show (hidden as unavailable, filtered out, or no longer active) stays named.
  const pickListed = !!chosen && (chosen.eligible ? eligible.includes(chosen) : shownUnavailable.includes(chosen));
  const knownDns = new Set(p.dnsAccounts.map((a) => a.id));

  const eligibleNote = (c: PoolCandidate): { disabled: boolean; note?: string } => {
    const by = p.takenBy.get(c.id);
    if (by !== undefined) return { disabled: true, note: `Taken by ${by || "another domain"} in this order` };
    if (c.freeLicenses < p.seats) {
      return { disabled: true, note: `${plural(c.freeLicenses, "free seat")}, this domain needs ${p.seats.toLocaleString()}` };
    }
    return { disabled: false };
  };

  return (
    <Modal
      title={p.title}
      subtitle={`${plural(p.seats, "user")} · its pool and DNS account`}
      onClose={p.onClose}
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={p.onClose}>
            Cancel
          </button>
          <button type="button" className="btn-primary" onClick={() => p.onApply(pool, dnsId)}>
            Apply
          </button>
        </>
      }
    >
      {p.pinnedPool && (
        <div className="flex gap-2 rounded-lg bg-bg-app px-3 py-2.5 text-caption text-text-secondary">
          <span className="material-symbols-outlined shrink-0 text-[16px] text-text-muted">info</span>
          <span>
            This client already runs this domain in {p.pinnedPool}, so its new users go there. Leave it on auto-pick: another
            pool picked here is refused.
          </span>
        </div>
      )}

      <div className="flex flex-col gap-2">
        <SubHead>Admin pool</SubHead>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <input
            className="input min-w-0 flex-1"
            aria-label="Search pools"
            placeholder="Search pools by name, domain or project"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <label className="flex items-center gap-2 text-caption text-text-secondary">
            <input
              type="checkbox"
              className="h-4 w-4 accent-brand-primary"
              checked={p.showUnavailable}
              disabled={unavailableTotal === 0}
              onChange={(e) => p.onShowUnavailable(e.target.checked)}
            />
            Show unavailable ({unavailableTotal.toLocaleString()})
          </label>
        </div>

        <label
          className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors duration-150 ease-out hover:bg-bg-app ${
            pool === "" ? "border-brand-primary bg-brand-soft" : "border-border-base"
          }`}
        >
          <input
            type="radio"
            name="pool-choice"
            className="mt-0.5 h-4 w-4 shrink-0 accent-brand-primary"
            checked={pool === ""}
            onChange={() => setPool("")}
          />
          <span className="min-w-0 flex-1">
            <span className="block text-body text-text-primary">Auto-pick</span>
            <span className="mt-0.5 block text-caption text-text-muted">
              {p.pinnedPool
                ? `Goes to ${p.pinnedPool}, where the client already runs it`
                : p.autoPool
                  ? `Likely ${p.autoPool.displayName} · ${p.autoPool.domain}, the tightest empty pool that fits`
                  : p.loading
                    ? "Loading pools…"
                    : "No pool left for this domain: the order is refused until one is free"}
            </span>
          </span>
        </label>

        {chosen === undefined && pool !== "" && (
          <p className="text-caption text-status-warning-text">
            The chosen pool is no longer active. Pick another pool or use auto-pick.
          </p>
        )}
        {chosen && !pickListed && (
          <PoolOption
            c={chosen}
            checked
            disabled={false}
            note={chosen.eligible ? "Current pick" : `Current pick, which can't take this client: ${reasonDetail(chosen.reason)}`}
            hasDomain={found.has(chosen.id)}
            onPick={() => setPool(chosen.id)}
          />
        )}

        <p className="mt-2 text-caption text-text-muted">
          Can take this client <span className="tabular-nums">{eligible.length.toLocaleString()}</span>
        </p>
        {eligible.length === 0 && !p.loading && (
          <p className="text-caption text-text-secondary">
            {needle ? "No pool that can take this client matches the search." : "No pool can take this client right now."}
          </p>
        )}
        {eligible.map((c) => {
          const { disabled, note } = eligibleNote(c);
          return (
            <PoolOption
              key={c.id}
              c={c}
              checked={pool === c.id}
              disabled={disabled}
              note={note}
              hasDomain={found.has(c.id)}
              onPick={() => setPool(c.id)}
            />
          );
        })}

        {p.showUnavailable && unavailable.length > 0 && (
          <>
            <p className="mt-2 text-caption text-text-muted">
              Can't take this client <span className="tabular-nums">{unavailable.length.toLocaleString()}</span>
            </p>
            {shownUnavailable.map((c) => (
              <PoolOption
                key={c.id}
                c={c}
                checked={pool === c.id}
                disabled
                note={`${unavailableGroup(c)}: ${reasonDetail(c.reason)}`}
                hasDomain={found.has(c.id)}
                onPick={() => undefined}
              />
            ))}
            {unavailable.length > shownUnavailable.length && (
              <p className="text-caption text-text-muted">
                Showing {shownUnavailable.length.toLocaleString()} of {unavailable.length.toLocaleString()}. Search to narrow
                the list.
              </p>
            )}
          </>
        )}
      </div>

      <div className="flex flex-col gap-2 border-t border-border-base pt-4">
        <SubHead>DNS account</SubHead>
        <select className="input" aria-label="DNS account" value={dnsId} onChange={(e) => setDnsId(e.target.value)}>
          <option value="">Same as order ({p.orderDnsLabel})</option>
          {dnsId && !knownDns.has(dnsId) && (
            <option value={dnsId} disabled>
              Chosen account (no longer offered)
            </option>
          )}
          <DnsAccountOptions accounts={p.dnsAccounts} />
        </select>
        <p className="text-caption text-text-muted">
          The domain's Google records (verification, MX, SPF and DMARC) are published through this account.
        </p>
      </div>
    </Modal>
  );
}

const TH = "px-4 py-2 text-[12px] font-medium text-text-secondary first:pl-6 last:pr-6 whitespace-nowrap";
const TD = "px-4 py-3 align-top first:pl-6 last:pr-6";

/** A domain row's pool: the pick, or what auto-pick will likely use. Opens the domain's pool and DNS popup. */
function PoolButton({
  domain,
  poolId,
  pool,
  entry,
  loading,
  candidateById,
  onOpen,
}: {
  domain: string;
  poolId: string;
  pool?: PoolCandidate;
  entry: PoolPlanEntry | undefined;
  loading: boolean;
  candidateById: Map<string, PoolCandidate>;
  onOpen: () => void;
}) {
  let tone: DotTone;
  let text: ReactNode;
  if (entry?.kind === "pinned") {
    tone = "success";
    text = `Stays in ${entry.poolName || "its pool"}`;
  } else if (poolId) {
    tone = pool && (!entry || entry.kind === "ok") ? "success" : "warning";
    text = pool ? (
      <>
        <span className="truncate" title={poolLabel(pool)}>
          {pool.displayName}
        </span>
        <PoolSeats c={pool} />
      </>
    ) : loading ? (
      "Loading pools…"
    ) : (
      "Chosen pool (not active)"
    );
  } else {
    const likely = entry?.kind === "ok" ? candidateById.get(entry.poolId) : undefined;
    tone = entry?.kind === "no_pool" ? "warning" : "neutral";
    text = likely ? (
      <>
        Auto-pick
        <span className="truncate text-text-muted" title={poolLabel(likely)}>
          likely {likely.displayName}
        </span>
      </>
    ) : entry?.kind === "no_pool" ? (
      "No pool left"
    ) : (
      "Auto-pick"
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      className="inline-flex max-w-full items-center gap-2 rounded-md border border-border-base px-2.5 py-1 text-left text-text-primary transition-colors duration-150 ease-out hover:bg-bg-muted"
    >
      <span className="sr-only">Pool and DNS for {domain}: </span>
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[tone]}`} aria-hidden />
      <span className="inline-flex min-w-0 items-center gap-2">{text}</span>
      <span className="material-symbols-outlined !text-[16px] text-text-muted" aria-hidden>
        expand_more
      </span>
    </button>
  );
}

/** One domain of the CSV: its row, a pool warning under it, and its users when opened. */
function DomainRows({
  domain,
  users,
  open,
  onToggle,
  pool,
  dns,
  notice,
}: {
  domain: string;
  users: Array<{ emailPrefix: string; fullName: string; password?: string }>;
  open: boolean;
  onToggle: () => void;
  pool: ReactNode;
  dns: ReactNode;
  notice: ReactNode;
}) {
  return (
    <>
      <tr className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
        <td className={`${TD} break-all font-mono text-body text-text-primary`}>{domain}</td>
        <td className={`${TD} tabular-nums text-text-secondary`}>{users.length.toLocaleString()}</td>
        <td className={TD}>{pool}</td>
        <td className={TD}>{dns}</td>
        <td className={`${TD} text-right`}>
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-label={`${open ? "Hide" : "Show"} the users of ${domain}`}
            title={open ? "Hide users" : "Show users"}
            className="rounded p-0.5 text-text-muted transition-colors duration-150 ease-out hover:text-text-primary"
          >
            <span className="material-symbols-outlined" aria-hidden>
              {open ? "expand_less" : "expand_more"}
            </span>
          </button>
        </td>
      </tr>
      {notice && (
        <tr className="!border-t-0">
          <td colSpan={5} className="px-6 pb-3">
            {notice}
          </td>
        </tr>
      )}
      {open && (
        <tr>
          <td colSpan={5} className="bg-bg-app px-6 py-3">
            <ul className="flex flex-col gap-1 text-caption">
              {users.map((u) => (
                <li
                  key={u.emailPrefix}
                  className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] gap-4"
                >
                  <span className="truncate font-mono text-text-primary">
                    {u.emailPrefix}@{domain}
                  </span>
                  <span className="truncate text-text-secondary">{u.fullName}</span>
                  <span className="text-text-muted">{u.password ? "Permanent password" : "Temporary password"}</span>
                </li>
              ))}
            </ul>
          </td>
        </tr>
      )}
    </>
  );
}

/** Check DNS's answer for one domain: the account that holds its zone, or that none does. */
function DnsCheckLine({ entry, wanted }: { entry: DnsCheckEntry; wanted?: DnsAccount }) {
  if (entry.error || !entry.result) {
    return (
      <StatusDot tone="danger" className="!whitespace-normal text-status-failed-text">
        Check failed: {entry.error ?? "no answer"}
      </StatusDot>
    );
  }
  const r = entry.result;
  const unasked = r.errors.length > 0 ? ` · ${plural(r.errors.length, "account")} could not be asked` : "";
  const first = r.matches[0];
  if (!first) {
    return (
      <StatusDot tone="neutral" className="!whitespace-normal text-text-secondary">
        Not found in any account{unasked}
      </StatusDot>
    );
  }
  const inWanted = !wanted || r.matches.some((m) => m.account.id === wanted.id);
  return (
    <>
      <StatusDot tone={first.zoneStatus === "active" ? "success" : "warning"} className="!whitespace-normal text-text-secondary">
        {dnsAccountText(first.account)}
        {first.zoneName.toLowerCase() !== entry.domain.toLowerCase() && ` · zone ${first.zoneName}`}
        {first.zoneStatus !== "active" && ` · zone ${first.zoneStatus}`}
        {r.matches.length > 1 && ` · ${r.matches.length - 1} more`}
        {unasked}
      </StatusDot>
      {wanted && !inWanted && (
        <span className="text-caption text-status-warning-text">Not in the chosen account ({dnsAccountText(wanted)})</span>
      )}
    </>
  );
}

/** What happens to one domain's pool: a warning, or the pool auto-pick will likely use. */
function PoolNotice({
  entry,
  seats,
  candidateById,
  detectMatches,
  existingClient,
}: {
  entry: PoolPlanEntry | undefined;
  seats: number;
  candidateById: Map<string, PoolCandidate>;
  detectMatches?: DetectMatch[];
  existingClient: boolean;
}) {
  if (!entry) return null;
  if (entry.kind === "pinned") {
    return (
      <p className="text-caption text-text-muted">
        This client already runs this domain in {entry.poolName || "a pool"}: its new users go there.
      </p>
    );
  }
  const pool = entry.kind === "no_pool" ? undefined : candidateById.get(entry.poolId);

  if (entry.kind === "ok") {
    if (!entry.auto || !pool) return null;
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-text-muted">
        <span>Auto-pick will likely use</span>
        <span className="min-w-0 max-w-full truncate text-text-secondary" title={`${pool.displayName} · ${pool.domain}`}>
          {pool.displayName} · {pool.domain}
        </span>
        <PoolSeats c={pool} />
        {pool.sameClient && <span>· this client's pool</span>}
      </p>
    );
  }

  const name = pool?.displayName ?? "This pool";
  let title: string;
  let body: ReactNode;
  if (entry.kind === "no_pool") {
    title = `No pool can take ${plural(seats, "user")} for this domain`;
    body = (
      <>
        Each domain takes an empty pool of its own, and none left for this order has enough free seats
        {existingClient && " (a domain this client already has goes back to its own pool when the order is placed)"}
        . Run an audit on {/* New tab, so the order being typed here isn't lost. */}
        <Link to="/admin-pools" target="_blank" rel="noreferrer" className="font-medium underline">
          Admin pools
        </Link>
        , or add a pool.
      </>
    );
  } else if (entry.kind === "taken") {
    title = `${name} already takes ${entry.byDomain || "another domain"} in this order`;
    body =
      "Each domain goes to a pool of its own: its first user becomes that pool's admin, and a pool keeps one client admin. Pick another pool or use auto-pick.";
  } else if (entry.kind === "short") {
    title = `${name} has ${plural(entry.free, "free seat")} left, but this domain needs ${seats.toLocaleString()}`;
    body = "Pick another pool or use auto-pick.";
  } else if (entry.kind === "ineligible" && pool?.sameClient) {
    // One of this client's own pools: it keeps the domain it holds, and takes no new one.
    const reason = pool.reason ?? "it already holds a domain of this client";
    title = `${name} already holds a domain of this client`;
    body = `${reason.charAt(0).toUpperCase()}${reason.slice(1)}. Users for that domain are fine here; a new domain picked here is refused, so pick another pool or use auto-pick.`;
  } else if (entry.kind === "ineligible") {
    const poolId = entry.poolId;
    const reason = pool?.reason ?? "not available";
    title = `${name} can't take this client`;
    body = `${reason.charAt(0).toUpperCase()}${reason.slice(1)}. ${
      detectMatches?.some((m) => m.adminId === poolId)
        ? "This domain already lives in that workspace, so the order will be refused. If it belongs to that pool's client, import the client from the Admin pools audit, then order as an existing client."
        : "The order will be refused. Pick another pool or use auto-pick."
    }`;
  } else {
    title = "The chosen pool is no longer active";
    body = "Pick another pool or use auto-pick.";
  }
  return (
    <div className="flex gap-2 rounded-lg border border-warning/30 bg-warning-bg px-3 py-2.5 text-caption text-status-warning-text">
      <span className="material-symbols-outlined shrink-0 text-[16px]">warning</span>
      {/* break-words: a reason can carry long domain names */}
      <div className="min-w-0 break-words">
        <div className="font-medium">{title}</div>
        <div className="mt-0.5">{body}</div>
      </div>
    </div>
  );
}

/** A loose email check, so the existing-client lookup runs only on a whole address. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** The server's rule for an email prefix (order.controller userInputSchema). */
const PREFIX_RE = /^[a-z0-9._-]+$/i;

export default function NewOrder() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // saving a DNS key is admin-only on the server; support can still place the order
  const { isAdmin } = usePermission();
  const projectListId = useId();

  // The client: an existing one is found by its email. Plan and payment live on the
  // order website, so the order carries only who it is for and its reference there.
  const [client, setClient] = useState({ email: "", fullName: "" });
  const [projectName, setProjectName] = useState("");
  const [externalId, setExternalId] = useState("");
  /** the existing client's last project, offered on the project field */
  const [lastProject, setLastProject] = useState<string | null>(null);

  // DNS: "" = auto-detect (each domain's zone is found among the saved accounts)
  const [dnsProvider, setDnsProvider] = useState<DnsProviderKind | "">("");
  const [dnsAccountId, setDnsAccountId] = useState("");
  const [addKeyOpen, setAddKeyOpen] = useState(false);
  /** keys added here before the client existed: linked to it once the order is created */
  const [keysForNewClient, setKeysForNewClient] = useState<string[]>([]);
  const [dnsCheck, setDnsCheck] = useState<DnsCheckState | null>(null);
  const dnsCheckRun = useRef(0);

  // Domains and users, all from the CSV
  const [csvFileName, setCsvFileName] = useState<string | null>(null);
  const [csvRows, setCsvRows] = useState<CsvRow[]>([]);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /** one row per CSV domain, in the CSV's order: its pool and DNS choice */
  const [domainsDraft, setDomainsDraft] = useState<DomainDraft[]>([]);
  /** the domain whose users are shown under its row */
  const [openDomain, setOpenDomain] = useState<string | null>(null);
  const [showUnavailable, setShowUnavailable] = useState(false);
  /** the domain row whose pool and DNS popup is open */
  const [setupIndex, setSetupIndex] = useState<number | null>(null);
  /** domains this client already runs (found by Auto-select all): domain → its pool */
  const [pinned, setPinned] = useState<ReadonlyMap<string, string>>(new Map());
  const [autoSelectResult, setAutoSelectResult] = useState<{ picked: number; onAuto: number } | null>(null);

  const [error, setError] = useState<string | null>(null);

  // ────────────────────────────────────────────────────────────────────
  // The client, found by email
  // ────────────────────────────────────────────────────────────────────
  const emailKey = client.email.trim().toLowerCase();
  const [lookupEmail, setLookupEmail] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setLookupEmail(EMAIL_RE.test(emailKey) ? emailKey : ""), 350);
    return () => clearTimeout(t);
  }, [emailKey]);
  const clientLookup = useQuery({
    queryKey: ["clients", "by-email", lookupEmail],
    queryFn: () => clients.list({ search: lookupEmail, limit: 10 }),
    enabled: !!lookupEmail,
    staleTime: 30_000,
  });
  const existing =
    lookupEmail && lookupEmail === emailKey
      ? clientLookup.data?.items.find((c) => c.email.toLowerCase() === lookupEmail)
      : undefined;
  const existingClient = !!existing;
  const clientId = existing?.id ?? "";
  /** pools and keys are read for this client; undefined = a new client */
  const poolClientId = existing?.id;

  // An existing client: its name when none is typed, and its last project.
  useEffect(() => {
    if (!existing) {
      setLastProject(null);
      return;
    }
    setClient((c) => (c.fullName.trim() ? c : { ...c, fullName: existing.fullName }));
    let cancelled = false;
    orders
      .latestForClient(existing.id)
      .then((r) => {
        if (!cancelled) setLastProject(r.order?.project?.name ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // only when another client is found
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing?.id]);

  // Every active pool, marked eligible or not for this client (one pool holds one
  // client). Refetched when the client found by email changes; no id = a new client.
  const candidateList = useQuery({
    queryKey: ["pool-candidates", poolClientId ?? "new-client"],
    queryFn: () => admins.candidates(poolClientId),
  });

  const pools = useMemo(() => {
    const all = candidateList.data ?? [];
    const eligible = all.filter((c) => c.eligible);
    return {
      byId: new Map(all.map((c) => [c.id, c])),
      eligible,
      ownCount: eligible.filter((c) => c.sameClient).length,
      maxFree: eligible.reduce((m, c) => Math.max(m, c.freeLicenses), 0),
    };
  }, [candidateList.data]);

  // Existing projects, suggested on the project field.
  const projectList = useQuery({
    queryKey: ["projects", "for-order"],
    queryFn: () => projects.list(),
    staleTime: 60_000,
  });
  const projectOptions = useMemo(
    () => (projectList.data?.items ?? []).filter((p) => p.projectName !== "(Unassigned)"),
    [projectList.data],
  );
  const typedProject = projectName.trim();
  const projectMatch = typedProject
    ? projectOptions.find((p) => p.projectName.toLowerCase() === typedProject.toLowerCase())
    : undefined;

  // Saved DNS accounts and the providers they can be at.
  const dnsProviders = useQuery({
    queryKey: ["dns-providers"],
    queryFn: () => dnsAccounts.providers(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const dnsAccountList = useQuery({
    queryKey: ["dns-accounts"],
    queryFn: () => dnsAccounts.list(),
    retry: false,
  });
  const dns = useMemo(() => {
    const all = dnsAccountList.data?.items ?? [];
    // Our accounts and this client's own keys; another client's key is never offered.
    const usable = all
      .filter((a) => a.active && (!a.clientId || a.clientId === poolClientId))
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.label.localeCompare(b.label));
    const labels = new Map((dnsProviders.data ?? []).map((p) => [p.kind, p.label]));
    const providers = [...new Set(usable.map((a) => a.provider))]
      .map((kind) => ({ kind, label: labels.get(kind) ?? usable.find((a) => a.provider === kind)!.providerLabel }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return { usable, providers, byId: new Map(all.map((a) => [a.id, a])) };
  }, [dnsAccountList.data, dnsProviders.data, poolClientId]);
  const providerAccounts = useMemo(
    () => (dnsProvider ? dns.usable.filter((a) => a.provider === dnsProvider) : []),
    [dns, dnsProvider],
  );
  /** the account every domain uses unless it has its own; "" = auto-detect */
  const orderDnsAccountId = dnsProvider ? dnsAccountId : "";
  const orderDnsAccount = orderDnsAccountId ? dns.byId.get(orderDnsAccountId) : undefined;
  const orderDnsLabel = orderDnsAccount ? dnsAccountText(orderDnsAccount) : "Auto-detect";

  // Keep the account valid for the provider: its default when none (or one of another
  // provider, or a key of a client no longer found) is picked.
  useEffect(() => {
    if (!dnsProvider || !dnsAccountList.data) return;
    if (providerAccounts.some((a) => a.id === dnsAccountId)) return;
    const pick = providerAccounts.find((a) => a.isDefault) ?? providerAccounts[0];
    if (pick) {
      setDnsAccountId(pick.id);
    } else {
      setDnsProvider("");
      setDnsAccountId("");
    }
  }, [dnsProvider, dnsAccountId, providerAccounts, dnsAccountList.data]);

  // Another client: the domains it runs (found by Auto-select all) are not this one's.
  useEffect(() => {
    setPinned(new Map());
    setAutoSelectResult(null);
  }, [poolClientId]);

  // A Check DNS still running stops when the page closes.
  useEffect(
    () => () => {
      dnsCheckRun.current++;
    },
    [],
  );

  // The pools staff picked, by the first domain row that picked each.
  const pickKey = domainsDraft.map((d) => d.adminAccountId).join("|");
  const picks = useMemo(() => {
    const m = new Map<string, number>();
    pickKey.split("|").forEach((id, i) => {
      if (id && !m.has(id)) m.set(id, i);
    });
    return m;
  }, [pickKey]);

  const applySetup = useCallback((di: number, adminAccountId: string, domainDnsAccountId: string) => {
    setDomainsDraft((prev) =>
      prev.map((x, idx) => (idx === di ? { ...x, adminAccountId, dnsAccountId: domainDnsAccountId } : x)),
    );
    setSetupIndex(null);
  }, []);

  // ────────────────────────────────────────────────────────────────────
  // The domains[] payload: the CSV's users grouped by domain, in the CSV's order (the
  // same order as domainsDraft, so a row's index is its domain's index here)
  // ────────────────────────────────────────────────────────────────────
  const builtDomains = useMemo(() => {
    const grouped = new Map<string, UserDraft[]>();
    for (const row of csvRows) {
      const key = row.domain.toLowerCase();
      const user = { emailPrefix: row.emailPrefix, fullName: row.fullName, password: row.password };
      const list = grouped.get(key);
      if (list) list.push(user);
      else grouped.set(key, [user]);
    }
    const draftLookup = new Map(domainsDraft.map((d) => [d.domain, d]));
    return [...grouped.entries()].map(([domain, users]) => ({
      domain,
      adminAccountId: draftLookup.get(domain)?.adminAccountId || undefined,
      dnsAccountId: draftLookup.get(domain)?.dnsAccountId || undefined,
      users: users.map((u) => ({
        emailPrefix: u.emailPrefix.toLowerCase(),
        fullName: u.fullName,
        ...(u.password ? { password: u.password } : {}),
      })),
    }));
  }, [domainsDraft, csvRows]);

  const totalSeats = useMemo(() => builtDomains.reduce((s, d) => s + d.users.length, 0), [builtDomains]);

  // Where each domain's users will go (same order as builtDomains); null until pools load.
  // A domain the client already runs stays in its pool and takes none of the others.
  const poolPlan = useMemo(
    () => (candidateList.data ? planWithPins(builtDomains, candidateList.data, pinned) : null),
    [candidateList.data, builtDomains, pinned],
  );
  const poolProblems = poolPlan?.filter((p) => p.kind !== "ok" && p.kind !== "pinned").length ?? 0;

  // Domains still on auto-pick (a domain the client runs excluded), the eligible pools no
  // staff pick holds, and the auto domains left without a pool.
  const autoNamed = builtDomains.filter((d) => !d.adminAccountId && !pinned.has(d.domain)).length;
  const freeEligible = pools.eligible.filter((c) => !c.sameClient && !picks.has(c.id)).length;
  const autoWithoutPool = poolPlan
    ? builtDomains.filter((d, i) => !d.adminAccountId && poolPlan[i]?.kind === "no_pool").length
    : 0;
  const autoPickable = poolPlan
    ? builtDomains.filter((d, i) => {
        const e = poolPlan[i];
        return !d.adminAccountId && e?.kind === "ok" && e.auto;
      }).length
    : 0;

  const autoSelect = useMutation({
    // A domain this client already runs goes back to its own pool on the server, so it
    // is found first and left on auto.
    mutationFn: async () => {
      const found = new Map<string, string>();
      const names = [...new Set(builtDomains.filter((d) => !d.adminAccountId).map((d) => d.domain))];
      if (existing && names.length > 0) {
        const res = await orders.search(names.slice(0, 500));
        for (const r of res) {
          const live = r.matches.find(
            (m) => m.order.client.id === existing.id && m.status !== "cancelled" && m.adminAccount,
          );
          if (live) found.set(r.domain, live.adminAccount!.displayName);
        }
      }
      return { found, built: builtDomains };
    },
    onSuccess: ({ found, built }) => {
      setPinned(found);
      if (!candidateList.data) return;
      // The same plan the table shows: each pool goes to one domain only.
      const plan = planWithPins(built, candidateList.data, found);
      const pickFor = new Map<string, string>();
      built.forEach((d, i) => {
        const e = plan[i];
        if (!d.adminAccountId && e?.kind === "ok" && e.auto) pickFor.set(d.domain, e.poolId);
      });
      // A row gets its pick only while it is still on auto (staff may pick meanwhile).
      setDomainsDraft((prev) =>
        prev.map((x) => {
          const id = pickFor.get(x.domain);
          return id && !x.adminAccountId ? { ...x, adminAccountId: id } : x;
        }),
      );
      setAutoSelectResult({
        picked: pickFor.size,
        onAuto: built.filter((d) => !d.adminAccountId && !found.has(d.domain)).length,
      });
    },
  });

  // ────────────────────────────────────────────────────────────────────
  const submit = useMutation({
    mutationFn: () =>
      orders.create({
        ...(existing ? { clientId: existing.id } : { newClient: { fullName: client.fullName.trim(), email: emailKey } }),
        domains: builtDomains,
        projectName: typedProject || undefined,
        externalId: externalId.trim() || undefined,
        dnsAccountId: orderDnsAccountId || undefined,
      }),
    onSuccess: async (data) => {
      // Keys added here for a client that did not exist yet now belong to it (best effort:
      // the order stands either way, and the DNS accounts page can link them too).
      if (keysForNewClient.length > 0) {
        await Promise.allSettled(
          keysForNewClient.map((id) => dnsAccounts.update(id, { clientId: data.order.clientId })),
        );
      }
      navigate(`/orders/${data.order.id}`);
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  // ────────────────────────────────────────────────────────────────────
  // DNS: the client's own key, and where each domain's zone is
  // ────────────────────────────────────────────────────────────────────
  const onKeySaved = (account: DnsAccount) => {
    // In the list at once (the select keeps it), then read again from the server.
    queryClient.setQueryData<DnsAccountList>(["dns-accounts"], (old) =>
      old ? { ...old, items: [...old.items.filter((a) => a.id !== account.id), account] } : old,
    );
    void queryClient.invalidateQueries({ queryKey: ["dns-accounts"] });
    setDnsProvider(account.provider);
    setDnsAccountId(account.id);
    if (!account.clientId) setKeysForNewClient((prev) => [...prev, account.id]);
    setAddKeyOpen(false);
  };

  /** Asks the server which saved accounts hold each domain's zone, one domain at a time. */
  const runDnsCheck = async () => {
    const names = builtDomains.map((d) => d.domain);
    const list = names.slice(0, DNS_CHECK_CAP);
    const run = ++dnsCheckRun.current;
    setDnsCheck({ running: true, total: list.length, skipped: names.length - list.length, results: [] });
    for (const domain of list) {
      let entry: DnsCheckEntry;
      try {
        entry = { domain, result: await dnsAccounts.lookup(domain) };
      } catch (e) {
        entry = { domain, error: apiErrorMessage(e) };
      }
      // a newer check started, or the page closed
      if (dnsCheckRun.current !== run) return;
      setDnsCheck((prev) => prev && { ...prev, results: [...prev.results, entry] });
    }
    setDnsCheck((prev) => prev && { ...prev, running: false });
  };

  // ────────────────────────────────────────────────────────────────────
  // CSV
  // ────────────────────────────────────────────────────────────────────
  const downloadExampleCsv = () => {
    const csv =
      "domain,emailPrefix,fullName,password\n" +
      "site1.com,alice,Alice Johnson,Permanent#Pass1\n" +
      "site1.com,bob,Bob Smith,\n" +
      "site2.com,carol,Carol Diaz,\n";
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "users-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCsvUpload = (file: File) => {
    setError(null);
    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
      complete: (results) => {
        const errs: string[] = [];
        const rows: CsvRow[] = [];
        const seen = new Set<string>();
        results.data.forEach((row, i) => {
          const domain = (row.domain ?? "").trim().toLowerCase();
          const emailPrefix = (row.emailPrefix ?? "").trim();
          const fullName = (row.fullName ?? "").trim();
          const password = (row.password ?? "").trim();
          const at = `Row ${(i + 2).toLocaleString()}`;
          if (!domain || !emailPrefix || !fullName) {
            errs.push(`${at}: domain, emailPrefix and fullName are required`);
            return;
          }
          if (!domain.includes(".") || /\s/.test(domain)) {
            errs.push(`${at}: "${domain}" is not a domain`);
            return;
          }
          if (!PREFIX_RE.test(emailPrefix)) {
            errs.push(`${at}: "${emailPrefix}" can have only letters, digits, dots, dashes and underscores`);
            return;
          }
          const email = `${emailPrefix.toLowerCase()}@${domain}`;
          if (seen.has(email)) {
            errs.push(`${at}: ${email} is in the CSV twice`);
            return;
          }
          if (password && password.length < 8) {
            errs.push(`${at} (${email}): a password needs at least 8 characters`);
            return;
          }
          seen.add(email);
          rows.push({ domain, emailPrefix, fullName, password: password || undefined });
        });
        if (rows.length === 0 && errs.length === 0) errs.push("The CSV has no rows");
        setCsvFileName(file.name);
        setCsvErrors(errs);
        setCsvRows(rows);
        // One row per domain for its pool and DNS choice, in the CSV's order
        const uniqueDomains = [...new Set(rows.map((r) => r.domain))];
        setDomainsDraft(uniqueDomains.map((d) => ({ domain: d, adminAccountId: "" })));
        setOpenDomain(null);
        setAutoSelectResult(null);
        setPinned(new Map());
        setDnsCheck(null);
        dnsCheckRun.current++;
      },
      error: (err) => {
        setCsvFileName(file.name);
        setCsvErrors([`The file could not be read: ${err.message}`]);
        setCsvRows([]);
        setDomainsDraft([]);
      },
    });
  };

  const pickFile = (files: FileList | null) => {
    const f = files?.[0];
    if (f) handleCsvUpload(f);
  };

  // ────────────────────────────────────────────────────────────────────
  // Validation + submit
  // ────────────────────────────────────────────────────────────────────
  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!EMAIL_RE.test(emailKey)) {
      setError("Enter the client's email");
      return;
    }
    if (!existing && !client.fullName.trim()) {
      setError("Enter the client's name");
      return;
    }
    if (typedProject.length > 120) {
      setError("Project name can be at most 120 characters");
      return;
    }
    if (externalId.trim().length > 100) {
      setError("External ID can be at most 100 characters");
      return;
    }
    if (dnsProvider && !dnsAccountId) {
      setError("Pick a DNS account, or set the provider to auto-detect");
      return;
    }
    if (csvRows.length === 0) {
      setError("Upload the CSV with the order's domains and users");
      return;
    }
    if (csvErrors.length > 0) {
      setError("Fix the CSV's errors and upload it again");
      return;
    }
    submit.mutate();
  };

  const projectHint: ReactNode = projectMatch ? (
    `Existing project${projectMatch.code ? ` ${projectMatch.code}` : ""}. The order is filed under it.`
  ) : typedProject ? (
    "A new project. The order is filed under it."
  ) : lastProject ? (
    <>
      Optional. This client's last order is in {lastProject}.{" "}
      <button
        type="button"
        className="font-medium text-text-primary underline transition-colors duration-150 ease-out hover:text-brand-primary"
        onClick={() => setProjectName(lastProject)}
      >
        Use it
      </button>
    </>
  ) : (
    "Optional. Files the order under a project name."
  );

  const emailHint: ReactNode = existing ? (
    <StatusDot tone="success" className="!whitespace-normal text-text-secondary">
      Existing client: {existing.fullName}
      {existing.summary && existing.summary.activeOrders > 0
        ? `, ${plural(existing.summary.activeOrders, "active order")}`
        : ""}
    </StatusDot>
  ) : lookupEmail && lookupEmail === emailKey && clientLookup.isSuccess ? (
    "A new client"
  ) : (
    "An existing client is found by email"
  );

  /** A domain's own DNS account, for its row; undefined = the order's. */
  const domainDnsLabel = (id: string | undefined): string | undefined => {
    if (!id) return undefined;
    const a = dns.byId.get(id);
    return a ? dnsAccountText(a) : "Chosen account";
  };
  /** The account a domain's records will go through, when one is chosen (for Check DNS). */
  const wantedDnsAccount = (di: number): DnsAccount | undefined => {
    const id = builtDomains[di]?.dnsAccountId || orderDnsAccountId;
    return id ? dns.byId.get(id) : undefined;
  };

  // The client's own key: its provider, and "<client> – <provider>" as the label.
  const keyProvider: DnsProviderKind | undefined =
    dnsProvider ||
    (dnsProviders.data?.some((p) => p.kind === "cloudflare") ? "cloudflare" : dnsProviders.data?.[0]?.kind);
  const keyClient = existing ? existing.fullName : client.fullName.trim();
  // a function, so the label follows a provider switch inside the form
  const keyLabel = (p: DnsProviderInfo) => (keyClient ? `${keyClient} – ${p.label}` : undefined);

  // The open pool popup: the pools other rows took, and what auto-pick would give this domain.
  const setupDraft = setupIndex !== null ? domainsDraft[setupIndex] : undefined;
  const setupTakenBy = new Map<string, string>();
  let setupAutoPool: PoolCandidate | undefined;
  if (setupDraft && setupIndex !== null) {
    domainsDraft.forEach((x, i) => {
      if (i !== setupIndex && x.adminAccountId && !setupTakenBy.has(x.adminAccountId)) {
        setupTakenBy.set(x.adminAccountId, x.domain);
      }
    });
    if (candidateList.data) {
      const asAuto = builtDomains.map((b, i) => (i === setupIndex ? { ...b, adminAccountId: undefined } : b));
      const e = planWithPins(asAuto, candidateList.data, pinned)[setupIndex];
      if (e?.kind === "ok") setupAutoPool = pools.byId.get(e.poolId);
    }
  }

  const loaded = csvRows.length > 0;
  const poolSummary = candidateList.isLoading
    ? "Checking which pools can take this client…"
    : candidateList.isError
      ? "Couldn't load pools. Auto-pick still works when the order is created."
      : `${plural(pools.eligible.length, "pool")} can take this client${
          pools.eligible.length > 0 ? `, up to ${plural(pools.maxFree, "free seat")} in one pool` : ""
        }${pools.ownCount > 0 ? ` (${pools.ownCount.toLocaleString()} of its own)` : ""}. Each domain takes a pool of its own.`;

  return (
    <div className="mx-auto max-w-[1180px]">
      <PageHeader
        back={{ to: "/orders", label: "Orders" }}
        title="New order"
        subtitle="The client's details and their CSV. Plan and payment stay on the order website."
      />

      <form onSubmit={onSubmit} className="flex flex-col gap-6" noValidate>
        {/* ─── 1 Order ─── */}
        <section className={`${CARD} !p-6`}>
          <h2 className="section-head mb-5">
            <span className="step-badge">1</span>Order
          </h2>

          <div className="grid gap-x-5 gap-y-5 md:grid-cols-2">
            <Field label="Client email" required hint={emailHint}>
              <input
                className="input"
                type="email"
                autoComplete="off"
                value={client.email}
                onChange={(e) => setClient({ ...client, email: e.target.value })}
              />
            </Field>
            <Field
              label="Client name"
              required={!existing}
              hint={existing && client.fullName.trim() !== existing.fullName ? `Saved as ${existing.fullName}` : undefined}
            >
              <input
                className="input"
                autoComplete="off"
                value={client.fullName}
                onChange={(e) => setClient({ ...client, fullName: e.target.value })}
              />
            </Field>
            <Field label="Project name" hint={projectHint}>
              <input
                className="input"
                list={projectListId}
                maxLength={120}
                autoComplete="off"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
              />
              <datalist id={projectListId}>
                {projectOptions.map((p) => (
                  <option key={p.projectName} value={p.projectName}>
                    {[p.code, plural(p.adminCount, "pool")].filter(Boolean).join(" · ")}
                  </option>
                ))}
              </datalist>
            </Field>
            <Field label="External ID" hint="The order's number on the order website, to match the two">
              <input
                className="input font-mono"
                maxLength={100}
                autoComplete="off"
                placeholder="e.g. WEB-10234"
                value={externalId}
                onChange={(e) => setExternalId(e.target.value)}
              />
            </Field>
            <Field
              label="DNS provider"
              hint={
                dnsAccountList.isError
                  ? `Couldn't load DNS accounts: ${apiErrorMessage(dnsAccountList.error)} Auto-detect still works.`
                  : dnsProvider
                    ? "Every domain's records go through this account, unless a domain picks its own."
                    : dnsAccountList.isSuccess && dns.usable.length === 0
                      ? "No DNS account is saved yet: the client adds each record by hand."
                      : "Each domain's records go through whichever saved account holds its zone."
              }
            >
              <select
                className="input"
                value={dnsProvider}
                onChange={(e) => {
                  setDnsProvider(e.target.value as DnsProviderKind | "");
                  // the provider's default is picked for it
                  setDnsAccountId("");
                }}
              >
                <option value="">Auto-detect</option>
                {dns.providers.map((p) => (
                  <option key={p.kind} value={p.kind}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Field>
            <div className="min-w-0">
              <Field label="DNS account">
                <select
                  className="input"
                  value={orderDnsAccountId}
                  disabled={!dnsProvider}
                  onChange={(e) => setDnsAccountId(e.target.value)}
                >
                  {!dnsProvider && <option value="">Found per domain</option>}
                  {providerAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {`${a.label}${a.clientId ? " · client's key" : ""}${a.isDefault ? " · default" : ""}`}
                    </option>
                  ))}
                </select>
              </Field>
              {isAdmin && (
                <button
                  type="button"
                  className="mt-1 inline-flex items-center gap-0.5 text-caption font-medium text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary disabled:opacity-50"
                  disabled={!dnsProviders.data || dnsAccountList.data?.encryptionReady === false}
                  title={
                    dnsAccountList.data?.encryptionReady === false
                      ? "Saving a key needs the server's encryption key (DATA_ENCRYPTION_KEY)"
                      : undefined
                  }
                  onClick={() => setAddKeyOpen(true)}
                >
                  <span className="material-symbols-outlined !text-[16px]" aria-hidden>
                    add
                  </span>
                  Add client's key
                </button>
              )}
            </div>
          </div>

          {/* CSV */}
          <div className="mt-6">
            <span className="label">
              CSV file
              <span className="req" aria-hidden>
                *
              </span>
            </span>
            <input
              ref={fileInput}
              type="file"
              accept=".csv,text/csv"
              aria-label="CSV file"
              className="sr-only"
              onChange={(e) => {
                pickFile(e.target.files);
                // the same file can be chosen again after it is fixed
                e.target.value = "";
              }}
            />
            {csvFileName ? (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border-base px-4 py-3">
                <span className="material-symbols-outlined text-text-muted" aria-hidden>
                  description
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-body text-text-primary">{csvFileName}</div>
                  <div className="text-caption tabular-nums text-text-muted">
                    {plural(totalSeats, "user")} on {plural(builtDomains.length, "domain")}
                    {csvErrors.length > 0 ? `, ${plural(csvErrors.length, "error")}` : ", no errors"}
                  </div>
                </div>
                <button type="button" className="btn-secondary" onClick={() => fileInput.current?.click()}>
                  Replace file
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  pickFile(e.dataTransfer.files);
                }}
                className={`flex w-full flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors duration-150 ease-out ${
                  dragOver ? "border-brand-primary bg-brand-soft" : "border-border-strong bg-bg-app hover:bg-bg-muted"
                }`}
              >
                <span className="material-symbols-outlined !text-[28px] text-text-muted" aria-hidden>
                  upload_file
                </span>
                <span className="text-body text-text-primary">
                  Drop the CSV here, or <span className="font-medium underline">choose a file</span>
                </span>
                <span className="text-caption text-text-muted">
                  Columns: <span className="font-mono">domain, emailPrefix, fullName, password</span>. An empty password
                  gives a temporary one, changed at first sign-in.
                </span>
              </button>
            )}
            <button
              type="button"
              className="mt-2 inline-flex items-center gap-1 text-caption font-medium text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary"
              onClick={downloadExampleCsv}
            >
              <span className="material-symbols-outlined !text-[16px]" aria-hidden>
                download
              </span>
              Download template
            </button>
            {csvErrors.length > 0 && (
              <div
                role="alert"
                className="mt-3 max-h-48 overflow-auto rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-caption text-status-failed-text"
              >
                {csvErrors.slice(0, 50).map((e, i) => (
                  <div key={i}>{e}</div>
                ))}
                {csvErrors.length > 50 && <div>…and {plural(csvErrors.length - 50, "more error")}</div>}
              </div>
            )}
          </div>

          {/* Advanced */}
          <details className="group mt-5 border-t border-border-base pt-4">
            <summary className="flex cursor-pointer list-none items-center gap-1 text-label text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary">
              <span
                className="material-symbols-outlined !text-[18px] transition-transform duration-150 group-open:rotate-90"
                aria-hidden
              >
                chevron_right
              </span>
              Advanced
              <span className="ml-2 font-normal text-text-muted">Warm-up tool: none</span>
            </summary>
            <div className="mt-4 grid gap-x-5 md:grid-cols-2">
              <Field label="Warm-up tool" hint="Instantly, Smartlead and PlusVibe come in a later update.">
                <select className="input" disabled value="">
                  <option value="">None</option>
                </select>
              </Field>
            </div>
          </details>
        </section>

        {/* ─── 2 Domains ─── */}
        <section className={`${CARD} !p-0 overflow-hidden`}>
          <div className="flex flex-wrap items-start justify-between gap-3 px-6 pb-4 pt-5">
            <div className="min-w-0">
              <h2 className="section-head mb-1">
                <span className="step-badge">2</span>Domains
                {loaded && (
                  <span className="font-normal tabular-nums text-text-muted">{builtDomains.length.toLocaleString()}</span>
                )}
              </h2>
              <p
                className={`text-caption ${candidateList.isError ? "text-status-failed-text" : "text-text-secondary"}`}
              >
                {poolSummary}
                {!loaded && " Upload the CSV to see its domains here."}
              </p>
            </div>
            {loaded && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={!!dnsCheck?.running}
                  onClick={() => void runDnsCheck()}
                >
                  {dnsCheck?.running && (
                    <span className="material-symbols-outlined spinner text-text-secondary">progress_activity</span>
                  )}
                  {dnsCheck?.running
                    ? `Checking ${Math.min(dnsCheck.results.length + 1, dnsCheck.total).toLocaleString()} of ${dnsCheck.total.toLocaleString()}…`
                    : "Check DNS"}
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  title="Pick a pool for every domain on auto-pick, as auto-pick would: each pool for one domain only"
                  disabled={!candidateList.data || autoNamed === 0 || autoPickable === 0 || autoSelect.isPending}
                  onClick={() => autoSelect.mutate()}
                >
                  <span
                    className={`material-symbols-outlined !text-[18px] text-text-muted ${autoSelect.isPending ? "spinner" : ""}`}
                    aria-hidden
                  >
                    {autoSelect.isPending ? "progress_activity" : "auto_awesome"}
                  </span>
                  Auto-select all
                </button>
                <button
                  type="button"
                  className="btn-secondary !px-2.5"
                  title="Read the pools again"
                  aria-label="Read the pools again"
                  disabled={candidateList.isFetching}
                  onClick={() => void candidateList.refetch()}
                >
                  <span
                    className={`material-symbols-outlined !text-[18px] text-text-muted ${candidateList.isFetching ? "spinner" : ""}`}
                    aria-hidden
                  >
                    refresh
                  </span>
                </button>
              </div>
            )}
          </div>

          {loaded && (autoSelectResult || autoSelect.isError || (candidateList.data && (autoNamed > freeEligible || autoWithoutPool > 0))) && (
            <div className="flex flex-col gap-1 px-6 pb-4">
              {autoSelectResult && (
                <p className="text-caption text-text-muted">
                  {autoSelectResult.onAuto === 0
                    ? "Every domain stays in the pool where this client already runs it."
                    : `Picked pools for ${autoSelectResult.picked.toLocaleString()} of ${plural(
                        autoSelectResult.onAuto,
                        "domain",
                      )} on auto-pick. Change any of them from its row.`}
                </p>
              )}
              {candidateList.data && autoNamed > freeEligible ? (
                <StatusDot tone="warning" className="!whitespace-normal text-status-warning-text">
                  Not enough eligible pools: {plural(autoNamed, "domain")} still {autoNamed === 1 ? "needs" : "need"} a
                  pool, and{" "}
                  {freeEligible === 0 ? "none is" : `only ${plural(freeEligible, "pool")} ${freeEligible === 1 ? "is" : "are"}`}{" "}
                  left. The order is refused until enough pools are free.
                </StatusDot>
              ) : (
                autoWithoutPool > 0 && (
                  <StatusDot tone="warning" className="!whitespace-normal text-status-warning-text">
                    {plural(autoWithoutPool, "domain")} {autoWithoutPool === 1 ? "needs" : "need"} more free seats than
                    any eligible pool left has.
                  </StatusDot>
                )
              )}
              {autoSelect.isError && (
                <p className="text-caption text-status-failed-text">
                  Auto-select failed: {apiErrorMessage(autoSelect.error)}
                </p>
              )}
            </div>
          )}

          {loaded && (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left">
                <thead className="border-y border-border-base bg-bg-muted">
                  <tr>
                    <th className={TH}>Domain</th>
                    <th className={TH}>Users</th>
                    <th className={TH}>Admin pool</th>
                    <th className={TH}>DNS</th>
                    <th className={`${TH} w-10`}>
                      <span className="sr-only">Users</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-base text-[13px]">
                  {builtDomains.map((d, di) => {
                    const draft = domainsDraft[di];
                    const entry = poolPlan?.[di];
                    const open = openDomain === d.domain;
                    const check = dnsCheck?.results.find((r) => r.domain === d.domain);
                    const pending = !!dnsCheck?.running && !check && dnsCheck.results.length < dnsCheck.total;
                    const problem = !!entry && entry.kind !== "ok" && entry.kind !== "pinned";
                    return (
                      <DomainRows
                        key={d.domain}
                        domain={d.domain}
                        users={d.users}
                        open={open}
                        onToggle={() => setOpenDomain(open ? null : d.domain)}
                        pool={
                          <PoolButton
                            domain={d.domain}
                            poolId={draft?.adminAccountId ?? ""}
                            pool={draft?.adminAccountId ? pools.byId.get(draft.adminAccountId) : undefined}
                            entry={entry}
                            loading={candidateList.isLoading}
                            candidateById={pools.byId}
                            onOpen={() => setSetupIndex(di)}
                          />
                        }
                        dns={
                          <>
                            <div className="text-text-primary">{domainDnsLabel(draft?.dnsAccountId) ?? orderDnsLabel}</div>
                            {check ? (
                              <div className="mt-0.5 flex flex-col gap-0.5">
                                <DnsCheckLine entry={check} wanted={wantedDnsAccount(di)} />
                              </div>
                            ) : (
                              pending && <div className="mt-0.5 text-caption text-text-muted">Checking…</div>
                            )}
                          </>
                        }
                        notice={
                          problem ? (
                            <PoolNotice
                              entry={entry}
                              seats={d.users.length}
                              candidateById={pools.byId}
                              existingClient={existingClient}
                            />
                          ) : null
                        }
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {dnsCheck && dnsCheck.skipped > 0 && (
            <p className="px-6 pt-3 text-caption text-text-muted">
              Only the first {DNS_CHECK_CAP} domains are checked: {plural(dnsCheck.skipped, "domain")} not checked.
            </p>
          )}

          {error && (
            <div
              role="alert"
              className="mx-6 mt-4 rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text"
            >
              {error}
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border-base px-6 py-4">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption text-text-muted">
              {loaded ? (
                <>
                  <span className="tabular-nums text-text-secondary">
                    {plural(totalSeats, "user")} on {plural(builtDomains.length, "domain")}
                  </span>
                  {poolProblems > 0 && (
                    <StatusDot tone="warning" className="text-status-warning-text">
                      Pool issue on {plural(poolProblems, "domain")}
                    </StatusDot>
                  )}
                  <span>Each domain gets its Google records: verification, MX, SPF and DMARC.</span>
                </>
              ) : (
                <span>Each domain gets its Google records: verification, MX, SPF and DMARC.</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Link to="/orders" className="btn-secondary">
                Cancel
              </Link>
              <button type="submit" className="btn-primary" disabled={submit.isPending}>
                {submit.isPending && <span className="material-symbols-outlined spinner">progress_activity</span>}
                {submit.isPending ? "Creating…" : "Create order"}
              </button>
            </div>
          </div>
        </section>
      </form>

      {setupDraft && setupIndex !== null && (
        <DomainSetupModal
          key={setupIndex}
          title={setupDraft.domain}
          seats={builtDomains[setupIndex]?.users.length ?? 0}
          poolId={setupDraft.adminAccountId}
          dnsAccountId={setupDraft.dnsAccountId ?? ""}
          candidates={candidateList.data ?? []}
          loading={candidateList.isLoading}
          takenBy={setupTakenBy}
          autoPool={setupAutoPool}
          pinnedPool={pinned.get(setupDraft.domain)}
          showUnavailable={showUnavailable}
          onShowUnavailable={setShowUnavailable}
          dnsAccounts={dns.usable}
          orderDnsLabel={orderDnsLabel}
          onApply={(poolId, domainDns) => applySetup(setupIndex, poolId, domainDns)}
          onClose={() => setSetupIndex(null)}
        />
      )}

      {addKeyOpen && dnsProviders.data && (
        <Modal
          title="Add client's DNS key"
          subtitle="The key is tested with the provider before it is saved, and kept as this client's."
          width="max-w-xl"
          onClose={() => setAddKeyOpen(false)}
        >
          <DnsAccountForm
            providers={dnsProviders.data}
            initialProvider={keyProvider}
            clientId={existingClient ? clientId : null}
            defaultLabel={keyLabel}
            allowDefault={false}
            onSaved={onKeySaved}
            onCancel={() => setAddKeyOpen(false)}
          />
        </Modal>
      )}
    </div>
  );
}
