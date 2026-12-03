import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import Papa from "papaparse";
import { admins, billing, clients, employees, orders } from "../api/endpoints";
import type { AccessStatus, ManualPaymentGateway, PaymentMethod, PoolCandidate } from "../api/types";
import Chip from "../components/Chip";
import PageHeader from "../components/PageHeader";
import SeatSlots, { ourAdminSeat } from "../components/SeatSlots";
import StatusDot from "../components/StatusDot";
import { formatPrice, plural } from "../lib/format";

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
  adminAccountId: string;
  detectInfo?: {
    matches: DetectMatch[];
    errors: number;
    scanned: number;
  };
}

type UserMode = "template" | "csv";
type PasswordMode = "auto" | "common";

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

/** One side of a two-way choice: the chosen side takes the selection tint, never a solid fill. */
function choiceClass(selected: boolean): string {
  return selected
    ? "btn w-full border border-brand-primary bg-brand-soft text-text-primary"
    : "btn-secondary w-full";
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

/** Detect asks Google about every active pool, so it can outlast the request timeout. */
function detectErrorText(err: unknown): string {
  const e = err as {
    code?: string;
    message?: string;
    response?: { data?: { message?: string; error?: string } };
  };
  if (e.code === "ECONNABORTED" || e.code === "ETIMEDOUT") {
    return "Detect took too long: it checks every pool in Google. Pick the pool by hand, or try again later.";
  }
  return `Detect failed: ${e.response?.data?.message ?? e.response?.data?.error ?? e.message ?? "unknown error"}`;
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
  | { kind: "inactive"; poolId: string };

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
    .sort((a, b) => b.seats - a.seats);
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

interface PoolSelectProps {
  index: number;
  value: string;
  onPick: (index: number, adminAccountId: string) => void;
  className: string;
  eligible: PoolCandidate[];
  /** the pools domains of this order picked: pool id → the first domain row that picked it */
  picks: ReadonlyMap<string, number>;
  candidateById: Map<string, PoolCandidate>;
  /** <optgroup>s of pools that can't take this client, built once and shared by every select */
  unavailableOptions: ReactNode;
  showUnavailable: boolean;
  loading: boolean;
  detectMatches?: DetectMatch[];
}

/**
 * Pool picker for one domain: auto-pick, the pools that can take this client, and on
 * request the rest (disabled). Each domain takes a pool of its own, so a pool another
 * domain of this order picked is not offered here.
 */
const PoolSelect = memo(function PoolSelect({
  index,
  value,
  onPick,
  className,
  eligible,
  picks,
  candidateById,
  unavailableOptions,
  showUnavailable,
  loading,
  detectMatches,
}: PoolSelectProps) {
  const found = new Set(detectMatches?.map((m) => m.adminId));
  const takenElsewhere = (id: string) => {
    const by = picks.get(id);
    return by !== undefined && by !== index;
  };
  const offered = eligible.filter((c) => !takenElsewhere(c.id));
  const selected = value ? candidateById.get(value) : undefined;
  // Keep the current pick visible when it isn't listed: a pool another domain took
  // first, an unavailable pool while those are hidden (e.g. set by Detect), or a pool
  // that is no longer active.
  const taken = !!value && takenElsewhere(value);
  const listed = !!selected && (selected.eligible ? !taken : showUnavailable);
  const pickHidden = !!value && !listed;
  let hiddenLabel = "";
  if (pickHidden) {
    const detected = detectMatches?.find((m) => m.adminId === value)?.displayName ?? "Chosen pool";
    hiddenLabel = selected
      ? `${poolLabel(selected)} · ${selected.eligible && taken ? "taken by another domain of this order" : reasonDetail(selected.reason)}`
      : loading
        ? detected
        : `${detected} (not active)`;
  }
  return (
    <select
      className={className}
      aria-label="Admin pool"
      // the whole text of the pick, which a narrow select cuts off (a long name or reason)
      title={pickHidden ? hiddenLabel : selected ? poolLabel(selected) : undefined}
      value={value}
      onChange={(e) => onPick(index, e.target.value)}
    >
      <option value="">Auto-pick a pool</option>
      {loading && <option disabled>Loading pools…</option>}
      {offered.length > 0 && (
        <optgroup label={`Can take this client (${offered.length.toLocaleString()})`}>
          {offered.map((c) => (
            <option key={c.id} value={c.id}>
              {`${poolLabel(c)}${c.sameClient ? " · this client's pool" : ""}${found.has(c.id) ? " · has this domain" : ""}`}
            </option>
          ))}
        </optgroup>
      )}
      {pickHidden && (
        <option value={value} disabled>
          {hiddenLabel}
        </option>
      )}
      {showUnavailable && unavailableOptions}
    </select>
  );
});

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
  const pool = entry.kind === "no_pool" ? undefined : candidateById.get(entry.poolId);

  if (entry.kind === "ok") {
    if (!entry.auto || !pool) return null;
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-text-muted">
        <span>Auto-pick will likely use</span>
        <span className="min-w-0 max-w-full truncate text-text-secondary" title={`${pool.displayName} · ${pool.domain}`}>
          {pool.displayName} · {pool.domain}
        </span>
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums">
          <SeatSlots
            used={pool.totalLicenses - pool.freeLicenses}
            total={pool.totalLicenses}
            ours={ourAdminSeat(pool.totalLicenses - pool.freeLicenses, pool.workspaceUserCount)}
          />
          {pool.freeLicenses.toLocaleString()} free
        </span>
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

export default function NewOrder() {
  const navigate = useNavigate();

  // Step 1 — Client
  const [clientMode, setClientMode] = useState<"existing" | "new">("new");
  const [clientId, setClientId] = useState("");
  const [clientSearch, setClientSearch] = useState("");
  const [newClient, setNewClient] = useState({ fullName: "", email: "", companyName: "", phone: "" });

  // Step 2 — Plan & Billing
  const [meta, setMeta] = useState({
    subscriptionType: "Google Workspace Business Starter",
    billingCycle: "yearly" as "monthly" | "yearly",
    costPerSeat: 0,
    currency: "USD",
    numberOfDomains: 1,
    accountsPerDomain: 1,
    notes: "",
  });

  // Step 2b — Sales context
  const [sales, setSales] = useState({
    platform: "",
    groupName: "",
    groupLink: "",
    dealClosedById: "",
  });

  // Step 2c — Payment method. Manual is the default: unpaid Stripe orders are
  // suspended and deleted automatically.
  const [payment, setPayment] = useState<{
    method: PaymentMethod;
    manualGateway: ManualPaymentGateway | "";
    manualInfo: string;
    manuallyPaid: boolean;
  }>({
    method: "manual",
    manualGateway: "",
    manualInfo: "",
    manuallyPaid: false,
  });

  // Step 3 — Domains & Users
  const [userMode, setUserMode] = useState<UserMode>("template");
  const [domainsDraft, setDomainsDraft] = useState<DomainDraft[]>([
    { domain: "", adminAccountId: "" },
  ]);
  const [templateUsers, setTemplateUsers] = useState<UserDraft[]>([
    { emailPrefix: "", fullName: "", password: "" },
  ]);
  const [passwordMode, setPasswordMode] = useState<PasswordMode>("auto");
  const [commonPassword, setCommonPassword] = useState("");
  const [showUnavailable, setShowUnavailable] = useState(false);

  // CSV mode state
  const [csvRows, setCsvRows] = useState<CsvRow[]>([]);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);

  const [error, setError] = useState<string | null>(null);

  // Sync domain count and template-user count from Step 2 fields
  useEffect(() => {
    if (userMode !== "template") return;
    const target = Math.max(1, meta.numberOfDomains);
    setDomainsDraft((prev) => {
      if (prev.length === target) return prev;
      const next = [...prev];
      while (next.length < target) next.push({ domain: "", adminAccountId: "" });
      while (next.length > target) next.pop();
      return next;
    });
    const userTarget = Math.max(1, meta.accountsPerDomain);
    setTemplateUsers((prev) => {
      if (prev.length === userTarget) return prev;
      const next = [...prev];
      while (next.length < userTarget) next.push({ emailPrefix: "", fullName: "" });
      while (next.length > userTarget) next.pop();
      return next;
    });
  }, [userMode, meta.numberOfDomains, meta.accountsPerDomain]);

  // Every active pool, marked eligible or not for this client (one pool holds one
  // client). Refetched when the selected client changes; no id = a new client.
  const poolClientId = clientMode === "existing" && clientId ? clientId : undefined;
  const candidateList = useQuery({
    queryKey: ["pool-candidates", poolClientId ?? "new-client"],
    queryFn: () => admins.candidates(poolClientId),
  });

  const pools = useMemo(() => {
    const all = candidateList.data ?? [];
    const byId = new Map(all.map((c) => [c.id, c]));
    const eligible = all.filter((c) => c.eligible);
    const groups = new Map<string, PoolCandidate[]>();
    for (const c of all) {
      if (c.eligible) continue;
      const label = unavailableGroup(c);
      const list = groups.get(label);
      if (list) list.push(c);
      else groups.set(label, [c]);
    }
    const unavailable = [...groups.entries()]
      .map(([label, items]) => ({ label, items }))
      .sort((a, b) => b.items.length - a.items.length);
    return {
      byId,
      eligible,
      unavailable,
      unavailableCount: all.length - eligible.length,
      ownCount: eligible.filter((c) => c.sameClient).length,
      maxFree: eligible.reduce((m, c) => Math.max(m, c.freeLicenses), 0),
    };
  }, [candidateList.data]);

  // Built once per candidate list and shared by every pool select (can be ~1,500 options).
  const unavailableOptions = useMemo(
    () =>
      pools.unavailable.map((g) => (
        <optgroup key={g.label} label={`${g.label} (${g.items.length.toLocaleString()})`}>
          {g.items.map((c) => (
            <option key={c.id} value={c.id} disabled>
              {`${poolLabel(c)} · ${reasonDetail(c.reason)}`}
            </option>
          ))}
        </optgroup>
      )),
    [pools],
  );

  const clientList = useQuery({
    queryKey: ["clients", "for-order", clientSearch],
    queryFn: () => clients.list({ search: clientSearch, limit: 20 }),
    enabled: clientMode === "existing",
  });

  const employeeList = useQuery({
    queryKey: ["employees", "for-order"],
    queryFn: () => employees.list({ active: true }),
  });

  // Whether Stripe is set up (server-wide). null = unknown (the lookup failed).
  const stripeSetup = useQuery({
    queryKey: ["billing", "stripe-configured"],
    queryFn: async () => (await billing.config()).stripeConfigured,
    enabled: payment.method === "stripe",
    staleTime: 5 * 60_000,
    retry: false,
  });
  const stripeConfigured = stripeSetup.data ?? null;

  // Auto-fill plan + cost from existing client's latest order
  useEffect(() => {
    if (clientMode !== "existing" || !clientId) return;
    let cancelled = false;
    orders.latestForClient(clientId).then((r) => {
      if (cancelled || !r.order) return;
      setMeta((m) => ({
        ...m,
        subscriptionType: r.order!.subscriptionType,
        costPerSeat: r.order!.costPerSeat ? Number(r.order!.costPerSeat) : 0,
        currency: r.order!.currency,
        billingCycle: "monthly",
      }));
      setPayment((p) => ({ ...p, method: r.order!.paymentMethod }));
      if (r.order!.platform) {
        setSales((s) => ({ ...s, platform: r.order!.platform ?? "" }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [clientMode, clientId]);

  const detect = useMutation({
    mutationFn: ({ domain }: { domain: string; di: number }) => admins.detectDomain(domain),
    onSuccess: (data, vars) => {
      // Prefer a found pool that can take this client. Otherwise keep the first one,
      // so the conflict shows: the domain already lives in that workspace.
      const pick = data.matches.find((m) => pools.byId.get(m.adminId)?.eligible) ?? data.matches[0];
      setDomainsDraft((prev) =>
        prev.map((d, idx) =>
          // A scan can take minutes: skip the row if its domain changed (or rows moved) meanwhile.
          idx === vars.di && d.domain === vars.domain
            ? {
                ...d,
                detectInfo: { matches: data.matches, errors: data.errors.length, scanned: data.scannedPools },
                adminAccountId: pick?.adminId ?? d.adminAccountId,
              }
            : d,
        ),
      );
    },
  });

  // The pools staff picked, by the first domain row that picked each: every pool select
  // leaves out the ones other rows took. Keyed on the picks alone, so typing a domain name
  // doesn't re-render the memoized selects.
  const pickKey = domainsDraft.map((d) => d.adminAccountId).join("|");
  const picks = useMemo(() => {
    const m = new Map<string, number>();
    pickKey.split("|").forEach((id, i) => {
      if (id && !m.has(id)) m.set(id, i);
    });
    return m;
  }, [pickKey]);

  // Stable so the memoized pool selects don't re-render on unrelated edits.
  const setPool = useCallback((di: number, adminAccountId: string) => {
    setDomainsDraft((prev) => prev.map((x, idx) => (idx === di ? { ...x, adminAccountId } : x)));
  }, []);

  // ────────────────────────────────────────────────────────────────────
  // Build the final domains[] payload from the chosen mode
  // ────────────────────────────────────────────────────────────────────
  const builtDomains = useMemo(() => {
    if (userMode === "csv") {
      const grouped = new Map<string, { adminAccountId: string; users: UserDraft[] }>();
      const adminLookup = new Map(domainsDraft.map((d) => [d.domain.toLowerCase(), d.adminAccountId]));
      for (const row of csvRows) {
        const key = row.domain.toLowerCase();
        if (!grouped.has(key)) {
          grouped.set(key, {
            adminAccountId: adminLookup.get(key) ?? "",
            users: [],
          });
        }
        grouped.get(key)!.users.push({
          emailPrefix: row.emailPrefix,
          fullName: row.fullName,
          password: row.password,
        });
      }
      return [...grouped.entries()].map(([domain, v]) => ({
        domain: domain.toLowerCase(),
        adminAccountId: v.adminAccountId || undefined,
        users: v.users.map((u) => ({
          emailPrefix: u.emailPrefix.toLowerCase(),
          fullName: u.fullName,
          ...(u.password ? { password: u.password } : {}),
        })),
      }));
    }
    // template mode
    return domainsDraft.map((d) => ({
      domain: d.domain.toLowerCase(),
      adminAccountId: d.adminAccountId || undefined,
      users: templateUsers.map((u) => ({
        emailPrefix: u.emailPrefix.toLowerCase(),
        fullName: u.fullName,
        ...(passwordMode === "common" && commonPassword
          ? { password: commonPassword }
          : u.password
          ? { password: u.password }
          : {}),
      })),
    }));
  }, [userMode, domainsDraft, templateUsers, csvRows, passwordMode, commonPassword]);

  const totalSeats = useMemo(() => {
    return builtDomains.reduce((s, d) => s + d.users.length, 0);
  }, [builtDomains]);

  const totalPrice = totalSeats * (meta.costPerSeat || 0);

  // Where each domain's users will go (same order as builtDomains); null until pools load.
  const poolPlan = useMemo(
    () =>
      candidateList.data
        ? planPools(
            builtDomains.map((d) => ({ domain: d.domain, adminAccountId: d.adminAccountId, seats: d.users.length })),
            candidateList.data,
          )
        : null,
    [candidateList.data, builtDomains],
  );
  const poolProblems = poolPlan?.filter((p) => p.kind !== "ok").length ?? 0;
  const existingClient = clientMode === "existing" && !!clientId;

  /** Plan entry and seat need for one pool-picker row: by position in template mode, by name in CSV mode. */
  const poolRow = (di: number, domain: string): { entry?: PoolPlanEntry; seats: number } => {
    const idx =
      userMode === "template" ? di : builtDomains.findIndex((b) => b.domain === domain.toLowerCase());
    if (idx < 0) return { seats: 0 };
    return { entry: poolPlan?.[idx], seats: builtDomains[idx]?.users.length ?? 0 };
  };

  // ────────────────────────────────────────────────────────────────────
  const submit = useMutation({
    mutationFn: () =>
      orders.create({
        ...(clientMode === "existing" ? { clientId } : { newClient }),
        subscriptionType: meta.subscriptionType,
        billingCycle: meta.billingCycle,
        costPerSeat: meta.costPerSeat || undefined,
        currency: meta.currency,
        notes: meta.notes || undefined,
        domains: builtDomains,
        platform: sales.platform || undefined,
        groupName: sales.groupName || undefined,
        groupLink: sales.groupLink || undefined,
        dealClosedById: sales.dealClosedById || undefined,
        paymentMethod: payment.method,
        ...(payment.method === "manual" && {
          manualPaymentGateway: payment.manualGateway || undefined,
          manualBillingInfo: payment.manualInfo || undefined,
          manuallyPaid: payment.manuallyPaid,
        }),
      }),
    onSuccess: (data) => navigate(`/orders/${data.order.id}`),
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
    },
  });

  // ────────────────────────────────────────────────────────────────────
  // CSV handling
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
    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        const errs: string[] = [];
        const rows: CsvRow[] = [];
        results.data.forEach((row, i) => {
          const domain = (row.domain ?? "").trim();
          const emailPrefix = (row.emailPrefix ?? "").trim();
          const fullName = (row.fullName ?? "").trim();
          const password = (row.password ?? "").trim();
          if (!domain || !emailPrefix || !fullName) {
            errs.push(`Row ${i + 2}: missing required field (domain/emailPrefix/fullName)`);
            return;
          }
          if (password && password.length < 8) {
            errs.push(`Row ${i + 2} (${emailPrefix}@${domain}): password must be at least 8 chars`);
            return;
          }
          rows.push({ domain, emailPrefix, fullName, password: password || undefined });
        });
        setCsvErrors(errs);
        setCsvRows(rows);
        // Auto-create the domains list for admin pool selection
        const uniqueDomains = [...new Set(rows.map((r) => r.domain.toLowerCase()))];
        setDomainsDraft(uniqueDomains.map((d) => ({ domain: d, adminAccountId: "" })));
      },
      error: (err) => setCsvErrors([err.message]),
    });
  };

  // ────────────────────────────────────────────────────────────────────
  // Validation + submit
  // ────────────────────────────────────────────────────────────────────
  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (clientMode === "existing" && !clientId) {
      setError("Select a client");
      return;
    }
    if (clientMode === "new" && (!newClient.fullName || !newClient.email)) {
      setError("New client needs full name and email");
      return;
    }

    if (passwordMode === "common" && commonPassword && commonPassword.length < 8) {
      setError("Common password must be at least 8 characters");
      return;
    }

    if (builtDomains.length === 0) {
      setError("Add at least one domain");
      return;
    }
    for (const d of builtDomains) {
      if (!d.domain) {
        setError("All domains must have a name");
        return;
      }
      if (d.users.length === 0) {
        setError(`Domain ${d.domain} has no users`);
        return;
      }
      for (const u of d.users) {
        if (!u.emailPrefix || !u.fullName) {
          setError(`Each user must have email prefix and full name (in domain ${d.domain})`);
          return;
        }
      }
    }
    submit.mutate();
  };

  const cycleWord = meta.billingCycle === "yearly" ? "year" : "month";

  return (
    <div>
      <PageHeader
        back={{ to: "/orders", label: "Orders" }}
        title="New order"
        subtitle="Create an order with domains and users, placed into admin pools"
      />

      <form onSubmit={onSubmit} className="flex flex-col gap-6">
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text"
          >
            {error}
          </div>
        )}

        {/* Three columns from 1400px; below that the third section runs full width under the first two. */}
        <div className="grid items-start gap-6 min-[1280px]:grid-cols-2 min-[1400px]:grid-cols-3">
          <div className="flex min-w-0 flex-col gap-6">
            {/* ─── 1 Client ─── */}
            <section className={CARD}>
              <h2 className="section-head mb-4">
                <span className="step-badge">1</span>Client
              </h2>
              <div className="mb-4 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  aria-pressed={clientMode === "new"}
                  onClick={() => setClientMode("new")}
                  className={choiceClass(clientMode === "new")}
                >
                  New client
                </button>
                <button
                  type="button"
                  aria-pressed={clientMode === "existing"}
                  onClick={() => setClientMode("existing")}
                  className={choiceClass(clientMode === "existing")}
                >
                  Existing client
                </button>
              </div>

              {clientMode === "new" ? (
                <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                  {/* Name and email get the full row while the three columns are narrow. */}
                  <Field label="Full name" required className="xl:col-span-2 2xl:col-span-1">
                    <input
                      className="input"
                      required
                      value={newClient.fullName}
                      onChange={(e) => setNewClient({ ...newClient, fullName: e.target.value })}
                    />
                  </Field>
                  <Field label="Email" required className="xl:col-span-2 2xl:col-span-1">
                    <input
                      className="input"
                      type="email"
                      required
                      value={newClient.email}
                      onChange={(e) => setNewClient({ ...newClient, email: e.target.value })}
                    />
                  </Field>
                  <Field label="Company">
                    <input
                      className="input"
                      value={newClient.companyName}
                      onChange={(e) => setNewClient({ ...newClient, companyName: e.target.value })}
                    />
                  </Field>
                  <Field label="Phone">
                    <input
                      className="input"
                      value={newClient.phone}
                      onChange={(e) => setNewClient({ ...newClient, phone: e.target.value })}
                    />
                  </Field>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <input
                    className="input"
                    aria-label="Search clients"
                    placeholder="Search clients"
                    value={clientSearch}
                    onChange={(e) => setClientSearch(e.target.value)}
                  />
                  <select
                    className="input"
                    aria-label="Client"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                  >
                    <option value="">Select a client</option>
                    {clientList.data?.items.map((c) => (
                      <option key={c.id} value={c.id}>
                        {`${c.fullName} · ${c.email}${c.companyName ? ` · ${c.companyName}` : ""}`}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </section>

            {/* ─── 2 Plan and billing ─── */}
            <section className={CARD}>
              <h2 className="section-head mb-4">
                <span className="step-badge">2</span>Plan and billing
              </h2>
              <div className="grid grid-cols-6 gap-x-3 gap-y-4">
                <Field label="Plan" required className="col-span-6">
                  <input
                    className="input"
                    required
                    value={meta.subscriptionType}
                    onChange={(e) => setMeta({ ...meta, subscriptionType: e.target.value })}
                  />
                </Field>
                <Field label="Billing" className="col-span-2">
                  <select
                    className="input"
                    value={meta.billingCycle}
                    onChange={(e) => setMeta({ ...meta, billingCycle: e.target.value as "monthly" | "yearly" })}
                  >
                    <option value="yearly">Yearly</option>
                    <option value="monthly">Monthly</option>
                  </select>
                </Field>
                <Field label="Cost per seat" className="col-span-2">
                  <input
                    className="input tabular-nums"
                    type="number"
                    step="0.01"
                    min={0}
                    value={meta.costPerSeat}
                    onChange={(e) => setMeta({ ...meta, costPerSeat: Number(e.target.value) })}
                  />
                </Field>
                <Field label="Currency" className="col-span-2">
                  <input
                    className="input"
                    maxLength={3}
                    value={meta.currency}
                    onChange={(e) => setMeta({ ...meta, currency: e.target.value.toUpperCase() })}
                  />
                </Field>
                <Field
                  label="Number of domains"
                  required
                  className="col-span-3"
                  hint={userMode === "csv" ? "Set by the CSV" : undefined}
                >
                  <input
                    className="input tabular-nums"
                    type="number"
                    min={1}
                    value={meta.numberOfDomains}
                    onChange={(e) => setMeta({ ...meta, numberOfDomains: Math.max(1, Number(e.target.value)) })}
                    disabled={userMode === "csv"}
                  />
                </Field>
                <Field
                  label="Accounts per domain"
                  required
                  className="col-span-3"
                  hint={userMode === "csv" ? "Set by the CSV" : undefined}
                >
                  <input
                    className="input tabular-nums"
                    type="number"
                    min={1}
                    value={meta.accountsPerDomain}
                    onChange={(e) => setMeta({ ...meta, accountsPerDomain: Math.max(1, Number(e.target.value)) })}
                    disabled={userMode === "csv"}
                  />
                </Field>
                <Field label="Notes" className="col-span-6">
                  <textarea
                    className="input"
                    rows={2}
                    value={meta.notes}
                    onChange={(e) => setMeta({ ...meta, notes: e.target.value })}
                  />
                </Field>
              </div>

              {/* Price preview */}
              <div className="mt-5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-border-base pt-4">
                <span className="text-caption tabular-nums text-text-secondary">
                  {userMode === "csv"
                    ? `${plural(builtDomains.length, "domain")} · ${plural(totalSeats, "seat")} from the CSV`
                    : `${plural(meta.numberOfDomains, "domain")} × ${plural(meta.accountsPerDomain, "account")} = ${plural(
                        meta.numberOfDomains * meta.accountsPerDomain,
                        "seat",
                      )}`}
                </span>
                <span className="text-body font-medium tabular-nums text-text-primary">
                  {formatPrice(totalPrice, meta.currency)}
                  <span className="font-normal text-text-secondary"> per {cycleWord}</span>
                </span>
              </div>
            </section>
          </div>

          <div className="flex min-w-0 flex-col gap-6">
            {/* ─── Sales context ─── */}
            <section className={CARD}>
              <h2 className="section-head mb-4">Sales context</h2>
              <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                <Field label="Platform">
                  <input
                    className="input"
                    value={sales.platform}
                    onChange={(e) => setSales({ ...sales, platform: e.target.value })}
                  />
                </Field>
                <Field label="Group or source">
                  <input
                    className="input"
                    value={sales.groupName}
                    onChange={(e) => setSales({ ...sales, groupName: e.target.value })}
                  />
                </Field>
                <Field label="Group link" className="col-span-2">
                  <input
                    className="input"
                    placeholder="https://"
                    value={sales.groupLink}
                    onChange={(e) => setSales({ ...sales, groupLink: e.target.value })}
                  />
                </Field>
                <Field
                  label="Deal closed by"
                  className="col-span-2"
                  hint={
                    (employeeList.data?.items.length ?? 0) === 0
                      ? "No employees yet. Add them on the Employees page first."
                      : undefined
                  }
                >
                  <select
                    className="input"
                    value={sales.dealClosedById}
                    onChange={(e) => setSales({ ...sales, dealClosedById: e.target.value })}
                  >
                    <option value="">Select an employee</option>
                    {employeeList.data?.items.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.fullName}
                        {emp.role ? ` · ${emp.role}` : ""}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
            </section>

            {/* ─── Payment method ─── */}
            <section className={CARD}>
              <h2 className="section-head mb-4">Payment method</h2>
              <div className="mb-4 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  aria-pressed={payment.method === "manual"}
                  onClick={() => setPayment({ ...payment, method: "manual" })}
                  className={choiceClass(payment.method === "manual")}
                >
                  Manual (default)
                </button>
                <button
                  type="button"
                  aria-pressed={payment.method === "stripe"}
                  onClick={() => setPayment({ ...payment, method: "stripe" })}
                  className={choiceClass(payment.method === "stripe")}
                >
                  Stripe
                </button>
              </div>

              {payment.method === "stripe" &&
                (stripeConfigured === false ? (
                  <div className="flex gap-2 rounded-lg border border-warning/30 bg-warning-bg px-3 py-3 text-body text-status-warning-text">
                    <span className="material-symbols-outlined mt-px shrink-0">warning</span>
                    <div className="flex flex-col items-start gap-3">
                      <span>
                        Stripe isn't set up, so this order gets no payment link and no automatic suspend or
                        delete. Use manual.
                      </span>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setPayment({ ...payment, method: "manual" })}
                      >
                        Switch to manual
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    <div className="flex gap-2 rounded-lg bg-bg-app px-3 py-2.5 text-caption text-text-secondary">
                      <span className="material-symbols-outlined shrink-0 text-[16px] text-text-muted">schedule</span>
                      <span>
                        Stripe orders are suspended after 7 days and deleted after 9 days unless paid through
                        the Stripe link.
                      </span>
                    </div>
                    {stripeConfigured && (
                      <p className="text-caption text-text-secondary">
                        A Stripe payment link is generated after the order is created. Copy it from the order
                        page.
                      </p>
                    )}
                  </div>
                ))}

              {payment.method === "manual" && (
                <div className="flex flex-col gap-4">
                  <Field label="Payment gateway" required>
                    <select
                      className="input"
                      value={payment.manualGateway}
                      onChange={(e) =>
                        setPayment({
                          ...payment,
                          manualGateway: e.target.value as ManualPaymentGateway | "",
                        })
                      }
                    >
                      <option value="">Select a gateway</option>
                      <option value="bank">Bank transfer</option>
                      <option value="wise">Wise</option>
                      <option value="others">Others</option>
                    </select>
                  </Field>
                  <Field label="Billing details">
                    <textarea
                      className="input font-mono"
                      rows={4}
                      placeholder="Account name, IBAN, reference"
                      value={payment.manualInfo}
                      onChange={(e) => setPayment({ ...payment, manualInfo: e.target.value })}
                    />
                  </Field>
                  <label className="flex items-center gap-2 text-body text-text-primary">
                    <input
                      type="checkbox"
                      checked={payment.manuallyPaid}
                      onChange={(e) => setPayment({ ...payment, manuallyPaid: e.target.checked })}
                      className="h-4 w-4 accent-brand-primary"
                    />
                    Already paid upfront
                  </label>
                </div>
              )}
            </section>
          </div>

          {/* ─── 3 Domains, pools and users ─── */}
          <section className={`${CARD} min-w-0 min-[1280px]:col-span-2 min-[1400px]:col-span-1`}>
            <div className="mb-4">
              <h2 className="section-head mb-1">
                <span className="step-badge">3</span>Domains, pools and users
              </h2>
              <p className="meta pl-8 tabular-nums">
                {plural(totalSeats, "seat")} · {plural(builtDomains.length, "domain")}
              </p>
            </div>

            <div className="flex flex-col gap-5">
              {/* How users are entered */}
              <div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    aria-pressed={userMode === "template"}
                    onClick={() => setUserMode("template")}
                    className={choiceClass(userMode === "template")}
                  >
                    Template
                  </button>
                  <button
                    type="button"
                    aria-pressed={userMode === "csv"}
                    onClick={() => setUserMode("csv")}
                    className={choiceClass(userMode === "csv")}
                  >
                    CSV
                  </button>
                </div>
                <p className="mt-2 text-caption text-text-muted">
                  {userMode === "template"
                    ? "The same users on every domain"
                    : "Users per domain, one CSV row each"}
                </p>
              </div>

              {/* Pool availability: one pool holds one client */}
              <div className="flex flex-col gap-3 rounded-lg bg-bg-app p-4">
                {candidateList.isLoading ? (
                  <p className="text-body text-text-secondary">Checking which pools can take this client…</p>
                ) : candidateList.isError ? (
                  <p className="text-body text-status-failed-text">
                    Couldn't load pools. Auto-pick still works when you submit.
                  </p>
                ) : (
                  <div>
                    <p className="text-body text-text-primary">
                      <span className="font-medium tabular-nums">{pools.eligible.length.toLocaleString()}</span>{" "}
                      pool{pools.eligible.length === 1 ? "" : "s"} can take this client
                    </p>
                    {(pools.ownCount > 0 || pools.eligible.length > 0) && (
                      <p className="mt-0.5 text-caption tabular-nums text-text-muted">
                        {[
                          pools.ownCount > 0 && `${pools.ownCount.toLocaleString()} of its own`,
                          pools.eligible.length > 0 && `up to ${plural(pools.maxFree, "free seat")} in one pool`,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    )}
                  </div>
                )}
                <p className="text-caption text-text-secondary">
                  One pool holds one client, and each domain takes a pool of its own: a new domain goes into an
                  empty pool of ours the system can act in, and a domain the client already has stays in its pool.
                </p>
                {pools.unavailable.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-caption text-text-muted">
                    <span className="mr-0.5">Unavailable</span>
                    {pools.unavailable.slice(0, 4).map((g) => (
                      <Chip key={g.label} tone="neutral">
                        {g.label}
                        <span className="tabular-nums text-text-muted">{g.items.length.toLocaleString()}</span>
                      </Chip>
                    ))}
                    {pools.unavailable.length > 4 && <span>+{pools.unavailable.length - 4} more</span>}
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border-base pt-3">
                  <label className="flex items-center gap-2 text-caption text-text-secondary">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-brand-primary"
                      checked={showUnavailable}
                      disabled={pools.unavailableCount === 0}
                      onChange={(e) => setShowUnavailable(e.target.checked)}
                    />
                    Show unavailable pools ({pools.unavailableCount.toLocaleString()})
                  </label>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-caption text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary disabled:opacity-50"
                    disabled={candidateList.isFetching}
                    onClick={() => void candidateList.refetch()}
                  >
                    <span
                      className={`material-symbols-outlined text-[16px] text-text-muted ${
                        candidateList.isFetching ? "spinner" : ""
                      }`}
                    >
                      refresh
                    </span>
                    Refresh
                  </button>
                </div>
              </div>

              {userMode === "template" ? (
                <>
                  {/* Password mode */}
                  <div role="radiogroup" aria-label="Passwords" className="flex flex-col gap-2.5">
                    <SubHead>Passwords</SubHead>
                    <label className="flex items-start gap-2">
                      <input
                        type="radio"
                        className="mt-0.5 h-4 w-4 accent-brand-primary"
                        checked={passwordMode === "auto"}
                        onChange={() => setPasswordMode("auto")}
                      />
                      <span>
                        <span className="block text-body text-text-primary">Temporary password</span>
                        <span className="block text-caption text-text-muted">
                          Generated, the user changes it at first sign-in
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2">
                      <input
                        type="radio"
                        className="mt-0.5 h-4 w-4 accent-brand-primary"
                        checked={passwordMode === "common"}
                        onChange={() => setPasswordMode("common")}
                      />
                      <span>
                        <span className="block text-body text-text-primary">Permanent password</span>
                        <span className="block text-caption text-text-muted">The same one for every user</span>
                      </span>
                    </label>
                    {passwordMode === "common" && (
                      <input
                        className="input"
                        type="text"
                        aria-label="Permanent password"
                        placeholder="At least 8 characters"
                        value={commonPassword}
                        onChange={(e) => setCommonPassword(e.target.value)}
                      />
                    )}
                  </div>

                  {/* Domain inputs */}
                  <div>
                    <div className="mb-2">
                      <SubHead count={domainsDraft.length}>Domains</SubHead>
                    </div>
                    <div className="flex flex-col gap-2">
                      {domainsDraft.map((d, di) => {
                        const row = poolRow(di, d.domain);
                        const detecting = detect.isPending && detect.variables?.di === di;
                        return (
                          <div key={di} className="flex flex-col gap-2 rounded-lg border border-border-base p-3">
                            <div className="flex items-center gap-2">
                              <input
                                className="input min-w-0 flex-1"
                                aria-label={`Domain ${di + 1}`}
                                placeholder={`Domain ${di + 1}`}
                                value={d.domain}
                                onChange={(e) =>
                                  // A new name makes the last Detect result stale.
                                  setDomainsDraft((prev) =>
                                    prev.map((x, idx) =>
                                      idx === di ? { ...x, domain: e.target.value, detectInfo: undefined } : x,
                                    ),
                                  )
                                }
                              />
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={!d.domain || detect.isPending}
                                onClick={() => detect.mutate({ domain: d.domain, di })}
                              >
                                {detecting ? "Detecting…" : "Detect"}
                              </button>
                            </div>
                            {d.detectInfo &&
                              (d.detectInfo.matches.length > 0 ? (
                                <StatusDot tone="success" className="!whitespace-normal text-text-secondary">
                                  Found in {d.detectInfo.matches.map((m) => m.displayName).join(", ")}
                                </StatusDot>
                              ) : (
                                <p className="text-caption text-text-muted">
                                  Not found in any pool
                                  {d.detectInfo.errors > 0 &&
                                    ` · ${d.detectInfo.errors.toLocaleString()} of ${d.detectInfo.scanned.toLocaleString()} pools couldn't be checked`}
                                </p>
                              ))}
                            {detect.isError && detect.variables?.di === di && (
                              <p className="text-caption text-status-failed-text">{detectErrorText(detect.error)}</p>
                            )}
                            <PoolSelect
                              index={di}
                              value={d.adminAccountId}
                              onPick={setPool}
                              className="input"
                              eligible={pools.eligible}
                              picks={picks}
                              candidateById={pools.byId}
                              unavailableOptions={unavailableOptions}
                              showUnavailable={showUnavailable}
                              loading={candidateList.isLoading}
                              detectMatches={d.detectInfo?.matches}
                            />
                            <PoolNotice
                              entry={row.entry}
                              seats={row.seats}
                              candidateById={pools.byId}
                              detectMatches={d.detectInfo?.matches}
                              existingClient={existingClient}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Template users */}
                  <div>
                    <SubHead count={templateUsers.length}>Users</SubHead>
                    <p className="mb-2 mt-0.5 text-caption text-text-muted">
                      {domainsDraft.length === 1
                        ? "Created on the domain above"
                        : `Created on each of the ${domainsDraft.length.toLocaleString()} domains`}
                    </p>
                    <div className="flex flex-col gap-2">
                      {templateUsers.map((u, ui) => (
                        <div key={ui} className="grid grid-cols-2 gap-2">
                          <input
                            className="input"
                            aria-label={`User ${ui + 1} email prefix`}
                            placeholder="Email prefix"
                            value={u.emailPrefix}
                            onChange={(e) =>
                              setTemplateUsers(
                                templateUsers.map((x, idx) => (idx === ui ? { ...x, emailPrefix: e.target.value } : x)),
                              )
                            }
                          />
                          <input
                            className="input"
                            aria-label={`User ${ui + 1} full name`}
                            placeholder="Full name"
                            value={u.fullName}
                            onChange={(e) =>
                              setTemplateUsers(
                                templateUsers.map((x, idx) => (idx === ui ? { ...x, fullName: e.target.value } : x)),
                              )
                            }
                          />
                        </div>
                      ))}
                    </div>
                    <p className="mt-2 text-caption text-text-muted">Rows follow accounts per domain in step 2</p>
                  </div>
                </>
              ) : (
                // CSV mode
                <>
                  <div className="rounded-lg bg-bg-app p-4">
                    <SubHead>CSV columns</SubHead>
                    <code className="mt-2 block rounded-md border border-border-base bg-bg-surface px-3 py-2 font-mono text-caption text-text-primary">
                      domain,emailPrefix,fullName,password
                    </code>
                    <p className="mt-2 text-caption text-text-secondary">
                      One row per user. The password column is optional: left empty, the user gets a temporary
                      password to change at first sign-in; filled in, it becomes a permanent password.
                    </p>
                    <button type="button" className="btn-secondary mt-3" onClick={downloadExampleCsv}>
                      Download example
                    </button>
                  </div>

                  <input
                    type="file"
                    accept=".csv,text/csv"
                    aria-label="CSV file"
                    className="block w-full rounded-lg border border-border-base bg-bg-surface p-1.5 text-body text-text-secondary file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-bg-muted file:px-3 file:py-1.5 file:text-[13px] file:font-medium file:text-text-primary file:transition-colors file:duration-150 hover:file:bg-border-base"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleCsvUpload(f);
                    }}
                  />

                  {csvErrors.length > 0 && (
                    <div className="rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-caption text-status-failed-text">
                      {csvErrors.map((e, i) => (
                        <div key={i}>{e}</div>
                      ))}
                    </div>
                  )}

                  {csvRows.length > 0 && (
                    <>
                      <p className="text-body tabular-nums text-text-primary">
                        Parsed {plural(csvRows.length, "user")} on {plural(builtDomains.length, "domain")}
                      </p>

                      <div>
                        <div className="mb-2">
                          <SubHead>Admin pool per domain</SubHead>
                        </div>
                        <div className="flex flex-col gap-2">
                          {domainsDraft.map((d, di) => {
                            const row = poolRow(di, d.domain);
                            return (
                              <div key={di} className="flex flex-col gap-2 rounded-lg border border-border-base p-3">
                                <div className="flex min-w-0 items-baseline justify-between gap-2">
                                  <span className="truncate font-mono text-body text-text-primary" title={d.domain}>
                                    {d.domain}
                                  </span>
                                  <span className="meta whitespace-nowrap tabular-nums">
                                    {plural(row.seats, "user")}
                                  </span>
                                </div>
                                <PoolSelect
                                  index={di}
                                  value={d.adminAccountId}
                                  onPick={setPool}
                                  className="input"
                                  eligible={pools.eligible}
                                  picks={picks}
                                  candidateById={pools.byId}
                                  unavailableOptions={unavailableOptions}
                                  showUnavailable={showUnavailable}
                                  loading={candidateList.isLoading}
                                  detectMatches={d.detectInfo?.matches}
                                />
                                <PoolNotice
                                  entry={row.entry}
                                  seats={row.seats}
                                  candidateById={pools.byId}
                                  detectMatches={d.detectInfo?.matches}
                                  existingClient={existingClient}
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <div className="max-h-64 overflow-auto rounded-lg border border-border-base">
                        <table className="w-full border-collapse text-left text-caption">
                          <thead className="sticky top-0 bg-bg-muted">
                            <tr>
                              <th className="px-3 py-2 font-medium text-text-secondary">Domain</th>
                              <th className="px-3 py-2 font-medium text-text-secondary">Email</th>
                              <th className="px-3 py-2 font-medium text-text-secondary">Name</th>
                              <th className="px-3 py-2 font-medium text-text-secondary">Password</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border-base">
                            {csvRows.slice(0, 100).map((r, i) => (
                              <tr key={i}>
                                <td className="whitespace-nowrap px-3 py-2 font-mono text-text-primary">{r.domain}</td>
                                <td className="whitespace-nowrap px-3 py-2 font-mono text-text-primary">
                                  {r.emailPrefix}@{r.domain}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-text-secondary">{r.fullName}</td>
                                <td className="whitespace-nowrap px-3 py-2 text-text-secondary">
                                  {r.password ? "Permanent" : "Auto-generated"}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        {csvRows.length > 100 && (
                          <div className="border-t border-border-base px-3 py-2 text-center text-caption text-text-muted">
                            Showing the first 100 of {csvRows.length.toLocaleString()} rows
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          </section>
        </div>

        {/* Total and actions, always in reach */}
        <div className="sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl border border-border-base bg-bg-surface px-5 py-3 shadow-[0_8px_24px_rgba(0,0,0,0.06)]">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-display text-h2 tabular-nums text-text-primary">
              {formatPrice(totalPrice, meta.currency)}
            </span>
            <span className="text-body text-text-secondary">per {cycleWord}</span>
            <span className="text-body text-text-muted" aria-hidden>
              ·
            </span>
            <span className="text-body tabular-nums text-text-secondary">
              {plural(totalSeats, "user")} on {plural(builtDomains.length, "domain")}
            </span>
            {poolProblems > 0 && (
              <StatusDot tone="warning" className="ml-2 self-center text-status-warning-text">
                Pool issue on {plural(poolProblems, "domain")}
              </StatusDot>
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
      </form>
    </div>
  );
}
