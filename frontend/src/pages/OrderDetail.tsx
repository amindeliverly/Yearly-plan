import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { billing, orders } from "../api/endpoints";
import Chip from "../components/Chip";
import ConfirmModal from "../components/ConfirmModal";
import PoolNotAvailableNotice, { cancelNotices, type CancelNotice } from "../components/PoolNotAvailableNotice";
import CopyButton from "../components/CopyButton";
import PageHeader from "../components/PageHeader";
import StatusDot, { DOT_CLASS, type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import { apiErrorMessage, isTimeoutError } from "../lib/apiError";
import {
  formatDate,
  formatDateTime,
  formatPrice,
  formatShortDateTime,
  formatTime,
  formatTimeAgo,
  plural,
} from "../lib/format";
import type {
  DnsAccountRef,
  DomainVerifyStatus,
  OrderActivityEntry,
  OrderActivityTone,
  OrderDomainRecord,
  OrderDomainStatus,
  OrderProgress,
  OrderProgressDomain,
  OrderProgressPhase,
  OrderProgressRecord,
  OrderProgressStep,
  OrderProgressStepState,
  OrderRecordState,
  OrderRow,
  OrderStatus,
  OrderUserStatus,
} from "../api/types";
import type { OrderBilling, VerifyDomainResult } from "../api/endpoints";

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
  cancelling: ["warning", "Cancelling"],
  failed: ["danger", "Failed"],
  cancelled: ["neutral", "Cancelled"],
};

/** Orders nothing changes any more: the backend refuses a retry, and a cancel has nothing left to do. */
const CLOSED_ORDER: OrderStatus[] = ["cancelled", "deleted"];

const CANCEL_TIMEOUT_TEXT =
  "No answer in time. The cancel may still be running on the server, so this page reloads the order now. Check it again in a minute before you try again.";

/** What staff read when a cancel call failed: the backend's reason, or that it may still be running. */
function cancelErrorText(err: unknown): string {
  return isTimeoutError(err) ? CANCEL_TIMEOUT_TEXT : apiErrorMessage(err);
}

/** The backend's refusal of a domain that is cancelled already: an earlier try finished it. */
function alreadyCancelled(err: unknown): boolean {
  const e = err as { response?: { status?: number; data?: { message?: unknown } } } | null;
  return e?.response?.status === 409 && e.response.data?.message === "Domain already cancelled";
}

/**
 * What happened on one domain, shown under its header: after Verify now (users still
 * waiting and why, or why it failed), after a cancel the backend has something to say
 * about, or after Finish cancel.
 */
type DomainNote = { kind: "held" | "error" | "done"; title: string; text?: string };

/** The note for a domain cancel's answer (Cancel domain, bulk cancel, Finish cancel), or null. */
function cancelNote(r: { finished?: boolean; note?: string }): DomainNote | null {
  if (!r.note) return null;
  return r.finished ? { kind: "done", title: "Cancel finished", text: r.note } : { kind: "held", title: "Domain cancelled", text: r.note };
}

/** The note for a Verify now answer, or null when every user was created. */
function verifyNote(r: VerifyDomainResult): DomainNote | null {
  if (!r.ok) return null; // the page shows Google's reason as the domain's last attempt
  const held = r.usersHeld ?? 0;
  if (held === 0 && !r.note) return null;
  const parts = [
    r.usersProvisioned > 0 ? `${plural(r.usersProvisioned, "user")} created` : null,
    r.usersFailed > 0 ? `${r.usersFailed.toLocaleString()} failed` : null,
    held > 0 ? `${plural(held, "user")} waiting` : null,
  ].filter((x): x is string => x !== null);
  return { kind: "held", title: `Domain verified${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`, text: r.note };
}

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

// ── Progress: polling ────────────────────────────────────────────────────────

/** How often the page reads the progress while a step runs or waits. */
const LIVE_POLL_MS = 3000;

/** While the progress does not change, the order is still reloaded this often. */
const ORDER_RELOAD_MS = 15_000;

/**
 * How often the progress is read again: every 3 s while a step runs or waits (live). As
 * the order was polled before the progress existed, an order that is provisioning is read
 * every 3 s too, and one with a domain cancelling every 10 s (a queued cancel ends in the
 * background), should its progress not say live then. Otherwise not at all. Without the
 * progress, the order itself is polled this way.
 */
function pollInterval(live: boolean, o: Pick<OrderRow, "status" | "domains"> | undefined): number | false {
  if (live || o?.status === "provisioning") return LIVE_POLL_MS;
  return o?.domains?.some((d) => d.status === "cancelling") ? 10_000 : false;
}

/**
 * The notes of the placement steps that failed and ask for the order's Retry (a cancel's
 * failed step is retried on the Migrations page; a domain Google has not verified asks for
 * Verify now). The order can be "pending" then, as when the setup job itself had a user
 * refused, so Retry is offered on them and not only on a partially active order.
 */
function retryNotes(p: OrderProgress | null | undefined): string[] {
  return (p?.domains ?? [])
    .filter((d) => d.phase !== "cancelling" && d.phase !== "cancelled")
    .flatMap((d) => d.steps)
    .filter((s) => s.state === "failed" && !!s.note && /\bretry\b/i.test(s.note) && !/migrations page/i.test(s.note))
    .map((s) => s.note!);
}

/** A 4xx answer (an API without the progress answers 404): asking again won't help. */
function isClientError(err: unknown): boolean {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  return status !== undefined && status >= 400 && status < 500;
}

/**
 * The progress answer, safe to render: domains, steps and entries without their text are
 * left out (unknown states, phases and tones fall back where they are shown). null when the
 * answer is not a progress at all.
 */
function readProgress(raw: unknown): OrderProgress | null {
  const r = raw as Partial<OrderProgress> | null;
  if (!r || typeof r !== "object" || !Array.isArray(r.domains)) return null;
  return {
    live: r.live === true,
    domains: r.domains
      .filter((d) => d && typeof d.domainId === "string" && typeof d.domain === "string")
      .map((d) => ({
        ...d,
        steps: (Array.isArray(d.steps) ? d.steps : []).filter((s) => s && typeof s.key === "string"),
        records: (Array.isArray(d.records) ? d.records : []).filter(
          (r) => r && typeof r.kind === "string" && typeof r.state === "string",
        ),
      })),
    activity: (Array.isArray(r.activity) ? r.activity : []).filter(
      (a) => a && typeof a.text === "string" && typeof a.at === "string",
    ),
  };
}

export default function OrderDetail() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const perm = usePermission();

  // What each domain has done, is doing or waits for, and what comes next. Its key sits
  // under the order's, so every reload of the order (["order", id]) reloads it too, and
  // while the page polls, its reads reload the order (below). An API without it (404)
  // hides the card, and the order is polled on its own, as before.
  const progress = useQuery({
    queryKey: ["order", id, "progress"],
    queryFn: () => orders.progress(id!).then(readProgress),
    enabled: !!id,
    retry: (failures, err) => failures < 1 && !isClientError(err),
    refetchInterval: (q) =>
      q.state.data ? pollInterval(q.state.data.live, qc.getQueryData<OrderRow>(["order", id])) : false,
  });
  const progressDriven = !!progress.data && !progress.isError;

  const order = useQuery({
    queryKey: ["order", id],
    queryFn: () => orders.get(id!),
    refetchInterval: (q) => (progressDriven ? false : pollInterval(false, q.state.data)),
  });
  const refreshOrder = () => qc.invalidateQueries({ queryKey: ["order", id] });

  // While the page polls, a read of the progress that changed (and the one that ends the
  // polling) reloads the order right away, so the domain and user statuses move with the
  // steps; an unchanged one only every ORDER_RELOAD_MS. (The backend counts every request
  // under /api/orders against a per-minute limit; the progress poll itself is exempt.) The
  // first read comes with the order's own first load.
  const lastProgressRead = useRef<{ id?: string; at: number; polling: boolean; data?: OrderProgress; orderAt: number }>(
    { at: 0, polling: false, orderAt: 0 },
  );
  useEffect(() => {
    const data = progress.data;
    const at = progress.dataUpdatedAt;
    const prev = lastProgressRead.current;
    if (!data || !at || (prev.id === id && prev.at === at)) return;
    const polling = pollInterval(data.live, order.data) !== false;
    const first = prev.id !== id;
    // an unchanged answer keeps its object (the query shares equal data)
    const reload =
      !first && (prev.polling || polling) && (data !== prev.data || !polling || at - prev.orderAt >= ORDER_RELOAD_MS);
    lastProgressRead.current = { id, at, polling, data, orderAt: first || reload ? at : prev.orderAt };
    if (reload) void qc.invalidateQueries({ queryKey: ["order", id], exact: true });
  }, [progress.data, progress.dataUpdatedAt, order.data, id, qc]);

  const [domainNotes, setDomainNotes] = useState<Record<string, DomainNote>>({});
  const setDomainNote = (domainId: string, note: DomainNote | null) =>
    setDomainNotes((prev) => {
      const next = { ...prev };
      if (note) next[domainId] = note;
      else delete next[domainId];
      return next;
    });

  const verify = useMutation({
    mutationFn: (domainId: string) => orders.verifyDomain(domainId),
    onMutate: (domainId) => setDomainNote(domainId, null),
    onSuccess: (r, domainId) => setDomainNote(domainId, verifyNote(r)),
    onError: (err, domainId) =>
      setDomainNote(domainId, {
        kind: "error",
        title: "Verify now did not finish",
        text: isTimeoutError(err)
          ? "No answer in time. Google may still be verifying the domain and its users may still be created; this page reloads the order."
          : apiErrorMessage(err),
      }),
    onSettled: refreshOrder,
  });

  const regenerate = useMutation({
    mutationFn: (domainId: string) => orders.regenerateToken(domainId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["order", id] }),
  });

  const retry = useMutation({
    mutationFn: () => orders.retry(id!),
    onSettled: refreshOrder,
  });

  const [cancelKind, setCancelKind] = useState<
    | { kind: "order" }
    | { kind: "domain"; id: string; domain: string; userCount: number }
    | { kind: "domains-bulk"; targets: Array<{ id: string; domain: string }> }
    | { kind: "user"; id: string; email: string }
    | null
  >(null);
  const [cancelError, setCancelError] = useState<ReactNode>(null);
  // what a whole-order cancel says beyond "done": a pool it emptied that is not offered to
  // new clients yet, a legacy domain Google did not remove, a domain without a pool
  const [notices, setNotices] = useState<CancelNotice[]>([]);
  // the bulk cancel's progress: which domain it is on
  const [bulkAt, setBulkAt] = useState<{ index: number; total: number; domain: string } | null>(null);
  const [selectedDomainIds, setSelectedDomainIds] = useState<Set<string>>(new Set());
  const toggleDomain = (domainId: string) =>
    setSelectedDomainIds((prev) => {
      const next = new Set(prev);
      if (next.has(domainId)) next.delete(domainId);
      else next.add(domainId);
      return next;
    });

  // A failed cancel can still have done part of the work (a whole-order cancel cancels
  // what it can before it answers 409), so the order is reloaded either way.
  const cancelOrder = useMutation({
    mutationFn: () => orders.cancelOrder(id!),
    onMutate: () => {
      setCancelError(null);
      setNotices([]);
    },
    onSuccess: (r) => {
      setCancelKind(null);
      setNotices(cancelNotices("order", r));
    },
    onError: (err) => setCancelError(cancelErrorText(err)),
    onSettled: refreshOrder,
  });
  const cancelDomain = useMutation({
    mutationFn: (domainId: string) => orders.cancelDomain(domainId),
    onMutate: (domainId) => {
      setCancelError(null);
      setDomainNote(domainId, null);
    },
    onSuccess: (r, domainId) => {
      setCancelKind(null);
      setDomainNote(domainId, cancelNote(r));
    },
    onError: (err) => setCancelError(cancelErrorText(err)),
    onSettled: refreshOrder,
  });
  // A cancelled domain whose cancel did not finish (its recycled pool is not offered to
  // new clients yet): the same cancel call secures our admin and marks the pool available,
  // or says again why it can't and what to do.
  const finishCancel = useMutation({
    mutationFn: (domainId: string) => orders.cancelDomain(domainId),
    onMutate: (domainId) => setDomainNote(domainId, null),
    onSuccess: (r, domainId) =>
      setDomainNote(domainId, cancelNote(r) ?? { kind: "done", title: "Cancel finished" }),
    onError: (err, domainId) =>
      setDomainNote(domainId, { kind: "error", title: "The cancel is still not finished", text: cancelErrorText(err) }),
    onSettled: refreshOrder,
  });
  const cancelSelectedDomains = useMutation({
    // One domain at a time: the domains of one recycled pool share its lock, so cancels sent
    // together would queue on it and the later ones would be refused as busy because of
    // this page's own first cancel. Each refusal is kept with its own reason.
    mutationFn: async (targets: Array<{ id: string; domain: string }>) => {
      const failures: Array<{ id: string; domain: string; message: string }> = [];
      const notes: Array<{ id: string; note: DomainNote }> = [];
      for (const [index, t] of targets.entries()) {
        setBulkAt({ index, total: targets.length, domain: t.domain });
        try {
          const note = cancelNote(await orders.cancelDomain(t.id));
          if (note) notes.push({ id: t.id, note });
        } catch (err) {
          if (alreadyCancelled(err)) continue;
          failures.push({ ...t, message: cancelErrorText(err) });
          if (isTimeoutError(err)) {
            // That cancel may still be running on the server: the next domain (often of
            // the same pool) would only be refused as busy meanwhile, so the rest is not
            // sent now.
            for (const rest of targets.slice(index + 1)) {
              failures.push({
                ...rest,
                message: `Not sent: the cancel of ${t.domain} got no answer in time and may still be running on the server. Check this order in a minute, then cancel this domain again.`,
              });
            }
            break;
          }
        }
      }
      return { failures, total: targets.length, notes };
    },
    onMutate: () => setCancelError(null),
    onSuccess: ({ failures, total, notes }) => {
      for (const n of notes) setDomainNote(n.id, n.note);
      if (failures.length === 0) {
        setCancelKind(null);
        setSelectedDomainIds(new Set());
        return;
      }
      // Keep only the refused domains selected, so confirming again retries just those.
      setSelectedDomainIds(new Set(failures.map((f) => f.id)));
      setCancelKind({ kind: "domains-bulk", targets: failures.map(({ id: did, domain }) => ({ id: did, domain })) });
      setCancelError(<BulkCancelFailures failures={failures} total={total} />);
    },
    onError: (err) => setCancelError(cancelErrorText(err)),
    onSettled: () => {
      setBulkAt(null);
      refreshOrder();
    },
  });
  const cancelUser = useMutation({
    mutationFn: (userId: string) => orders.cancelUser(userId),
    onMutate: () => setCancelError(null),
    onSuccess: () => setCancelKind(null),
    onError: (err) => setCancelError(cancelErrorText(err)),
    onSettled: refreshOrder,
  });

  if (order.isLoading) return <div className="text-body text-text-muted">Loading order…</div>;
  if (!order.data) return <div className="text-body text-text-muted">Order not found</div>;
  const o = order.data;
  // A cancelled or deleted order offers no cancel and no retry. Retry is offered while the
  // order is partially active, while our admin still runs a client's pool, or when a
  // placement step failed and says to press it.
  const closed = CLOSED_ORDER.includes(o.status);
  const stepRetry = retryNotes(progress.data);
  const offerRetry = !closed && (o.status === "partially_active" || !!o.handOverWaiting || stepRetry.length > 0);
  const retryUsers = o.status === "partially_active" || stepRetry.some((n) => /retry failed users/i.test(n));
  // the page reads the progress (and the order) again by itself
  const polling = !!progress.data && pollInterval(progress.data.live, o) !== false;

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
            {o.externalId && (
              <>
                <span className="text-text-muted" aria-hidden>
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  External ID <span className="font-mono text-text-primary">{o.externalId}</span>
                  <CopyButton value={o.externalId} label="Copy external ID" />
                </span>
              </>
            )}
          </span>
        }
        actions={
          <>
            {perm.isAdmin && offerRetry && (
              <button
                className="btn-secondary"
                onClick={() => retry.mutate()}
                disabled={retry.isPending}
                title={
                  o.handOverWaiting
                    ? "Our admin still runs this client's pool. Retry creates any waiting users and hands the pool to the client's admin (our admin is then removed, freeing its seat)."
                    : undefined
                }
              >
                {retry.isPending && (
                  <span className="material-symbols-outlined spinner text-text-secondary">progress_activity</span>
                )}
                {retry.isPending ? "Retrying…" : retryUsers ? "Retry failed users" : "Retry"}
              </button>
            )}
            {perm.isAdmin && !closed && (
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
        {notices.map((n, i) => (
          <PoolNotAvailableNotice
            key={`${i}-${n.title}`}
            title={n.title}
            messages={n.messages}
            onDismiss={() => setNotices((prev) => prev.filter((_, j) => j !== i))}
          />
        ))}
        {retry.isError && (
          <div
            role="alert"
            className="rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text"
          >
            Could not retry: {apiErrorMessage(retry.error)}
          </div>
        )}

        {progress.data && progress.data.domains.length > 0 && (
          <ProgressCard
            key={o.id}
            orderId={o.id}
            canAct={perm.hasRole("support")}
            progress={progress.data}
            polling={polling}
            readFailed={progress.isRefetchError}
            readAt={progress.dataUpdatedAt}
          />
        )}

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
            <Row k="External ID">
              {o.externalId ? <span className="font-mono">{o.externalId}</span> : <span className="text-text-muted">None</span>}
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
            {o.project !== undefined && (
              <Row k="Project">
                {o.project ? (
                  <Link
                    to={`/projects/${encodeURIComponent(o.project.name)}`}
                    className="block truncate text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                    title={o.project.name}
                  >
                    <span className="tabular-nums text-text-secondary">{o.project.code}</span> {o.project.name}
                  </Link>
                ) : (
                  "—"
                )}
              </Row>
            )}
            {o.dnsAccount !== undefined && (
              <Row k="DNS account">
                {o.dnsAccount ? (
                  <span className="block truncate" title={dnsAccountText(o.dnsAccount)}>
                    {dnsAccountText(o.dnsAccount)}
                  </span>
                ) : (
                  <>
                    Auto-detect
                    <div className="text-caption text-text-muted">The account that holds each zone</div>
                  </>
                )}
              </Row>
            )}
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
                      targets: o.domains
                        .filter((d) => selectedDomainIds.has(d.id))
                        .map((d) => ({ id: d.id, domain: d.domain })),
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
                  {d.status !== "cancelled" && <RecordTicks records={d.records} />}
                  <span className="ml-auto text-caption tabular-nums text-text-muted">
                    {d.adminAccount?.displayName ?? "No admin pool"} · {plural(d.users.length, "user")}
                    {/* the domain's DNS account, where it is not the order's */}
                    {d.dnsAccount !== undefined &&
                      (d.dnsAccount?.id ?? null) !== (o.dnsAccount?.id ?? null) &&
                      ` · DNS ${d.dnsAccount ? dnsAccountText(d.dnsAccount) : "auto-detect"}`}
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
                  {perm.isAdmin && d.status === "cancelled" && d.cancelUnfinished && (
                    <button
                      className="btn-secondary"
                      onClick={() => finishCancel.mutate(d.id)}
                      disabled={finishCancel.isPending}
                    >
                      {finishCancel.isPending && finishCancel.variables === d.id && (
                        <span className="material-symbols-outlined spinner text-text-secondary">progress_activity</span>
                      )}
                      {finishCancel.isPending && finishCancel.variables === d.id ? "Finishing…" : "Finish cancel"}
                    </button>
                  )}
                </div>

                {d.status === "cancelled" && d.cancelUnfinished && (
                  <p className="mx-6 -mt-2 mb-4 text-caption text-status-warning-text">
                    This cancel did not finish: the domain is removed, but its pool is not offered to new clients until
                    our admin there is secured. Finish cancel finishes it now, or says what stops it.
                  </p>
                )}

                {d.status === "cancelling" && d.verifyLastError && (
                  <p className="mx-6 -mt-2 mb-4 text-caption text-status-failed-text">
                    Last attempt: {d.verifyLastError}
                  </p>
                )}

                {domainNotes[d.id] && <DomainNoteBox note={domainNotes[d.id]!} />}

                {d.verificationStatus !== "verified" && d.verificationToken && (
                  <div className="mx-6 mb-4 rounded-lg border border-border-base bg-bg-app p-4">
                    <div className="text-label text-text-primary">DNS verification required</div>
                    <p className="mt-1 text-caption text-text-secondary">
                      {RECORD_DONE.has(d.records?.find((r) => r.kind === "verification")?.state ?? "") ? (
                        <>
                          This TXT record is already in the DNS of{" "}
                          <span className="font-mono text-text-primary">{d.domain}</span>. Google checks it every few
                          minutes; Verify now asks at once.
                        </>
                      ) : (
                        <>
                          Send this TXT record to the client. They must add it at their DNS provider for{" "}
                          <span className="font-mono text-text-primary">{d.domain}</span>.
                        </>
                      )}
                    </p>
                    <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md border border-border-base bg-bg-surface px-3 py-2.5 text-caption">
                      <dt className="text-text-muted">Host</dt>
                      <dd className="font-mono text-text-primary">@</dd>
                      <dt className="text-text-muted">Type</dt>
                      <dd className="font-mono text-text-primary">TXT</dd>
                      <dt className="text-text-muted">Value</dt>
                      <dd className="select-all break-all font-mono text-text-primary">{d.verificationToken}</dd>
                    </dl>
                    {d.verifyLastError && d.status !== "cancelling" && (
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
        title={cancelKind?.kind === "domains-bulk" ? `Cancel ${plural(cancelKind.targets.length, "domain")}?` : ""}
        message={
          cancelKind?.kind === "domains-bulk" && (
            <>
              <p>
                All active users on the{" "}
                <span className="font-medium text-text-primary">
                  {cancelKind.targets.length.toLocaleString()} selected domain
                  {cancelKind.targets.length === 1 ? "" : "s"}
                </span>{" "}
                will be deleted from Google, their licenses freed, and each domain removed from its admin pool. This
                cannot be undone.
              </p>
              {bulkAt && (
                <p className="mt-2 tabular-nums" role="status">
                  Cancelling {(bulkAt.index + 1).toLocaleString()} of {bulkAt.total.toLocaleString()}:{" "}
                  <span className="font-mono text-text-primary">{bulkAt.domain}</span>
                </p>
              )}
            </>
          )
        }
        confirmLabel="Cancel selected domains"
        busy={cancelSelectedDomains.isPending}
        errorMessage={cancelError}
        onConfirm={() => {
          if (cancelKind?.kind === "domains-bulk") cancelSelectedDomains.mutate(cancelKind.targets);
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

/** The domains a bulk cancel could not cancel, each with the backend's reason. */
function BulkCancelFailures({
  failures,
  total,
}: {
  failures: Array<{ id: string; domain: string; message: string }>;
  total: number;
}) {
  const done = total - failures.length;
  return (
    <>
      <p>
        {failures.length.toLocaleString()} of {plural(total, "domain")} could not be cancelled
        {done > 0 ? `; the other ${done.toLocaleString()} ${done === 1 ? "was" : "were"} cancelled or queued` : ""}.
        Confirm again to retry {failures.length === 1 ? "it" : "them"}.
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {failures.map((f) => (
          <li key={f.id}>
            <span className="font-mono">{f.domain}</span>: {f.message}
          </li>
        ))}
      </ul>
    </>
  );
}

/** What happened on a domain: users still waiting and why, a cancel's note, or why it failed. */
function DomainNoteBox({ note }: { note: DomainNote }) {
  if (note.kind === "error") {
    return (
      <div
        role="alert"
        className="mx-6 mb-4 rounded-lg border border-danger/20 bg-danger-bg px-4 py-3 text-body text-status-failed-text"
      >
        <div className="font-medium">{note.title}</div>
        {note.text && <p className="mt-1 text-caption">{note.text}</p>}
      </div>
    );
  }
  return (
    <div role="status" className="mx-6 mb-4 rounded-lg border border-border-base bg-bg-app px-4 py-3">
      <StatusDot tone={note.kind === "done" ? "success" : "warning"} className="font-medium text-text-primary">
        {note.title}
      </StatusDot>
      {note.text && <p className="mt-1 text-caption text-text-secondary">{note.text}</p>}
    </div>
  );
}

// ── Progress: the card ───────────────────────────────────────────────────────

const PHASE_STATUS: Record<OrderProgressPhase, StatusLook> = {
  placing: ["brand", "Provisioning"],
  active: ["success", "Active"],
  cancelling: ["warning", "Cancelling"],
  cancelled: ["neutral", "Cancelled"],
  failed: ["danger", "Failed"],
};

type ShownStepState = Exclude<OrderProgressStepState, "skipped">;
type ShownStep = Omit<OrderProgressStep, "state"> & { state: ShownStepState };

/** Each step state's icon and its color, and the word a screen reader reads for it. */
const STEP_LOOK: Record<ShownStepState, { icon: string; color: string; word: string }> = {
  done: { icon: "check_circle", color: "text-success", word: "Done" },
  running: { icon: "progress_activity", color: "spinner text-text-secondary", word: "Running" },
  waiting: { icon: "schedule", color: "text-warning", word: "Waiting" },
  failed: { icon: "cancel", color: "text-danger", word: "Failed" },
  todo: { icon: "radio_button_unchecked", color: "text-text-muted/50", word: "Not started" },
};
const SHOWN_STATES = new Set<string>(Object.keys(STEP_LOOK));

const ACTIVITY_TONE: Record<OrderActivityTone, DotTone> = {
  info: "ink",
  success: "success",
  warning: "warning",
  danger: "danger",
};

/** Activity entries shown before "Show all": more while something happens on the order. */
const ACTIVITY_FIRST_BUSY = 8;
const ACTIVITY_FIRST_IDLE = 3;

/** A quiet text button that shows or hides more. */
const TEXT_BUTTON =
  "inline-flex items-center gap-0.5 rounded text-caption font-medium text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary";

/** A domain's steps as shown: skipped ones left out, an unknown state read as not started. */
function shownSteps(d: OrderProgressDomain): ShownStep[] {
  return d.steps
    .filter((s) => s.state !== "skipped")
    .map((s) => ({ ...s, state: SHOWN_STATES.has(s.state) ? (s.state as ShownStepState) : "todo" }));
}

/** The step running, waiting or stopped now: the first such one, as the steps run in order. */
function currentStep(steps: ShownStep[]): ShownStep | undefined {
  return steps.find((s) => s.state === "running" || s.state === "waiting" || s.state === "failed");
}

/** Nothing happens on the domain any more: it is active or cancelled, and every step it shows is done. */
function settled(d: OrderProgressDomain): boolean {
  return (d.phase === "active" || d.phase === "cancelled") && shownSteps(d).every((s) => s.state === "done");
}

/** A valid date-time, or null. */
function validIso(iso: string | null | undefined): string | null {
  return iso && !Number.isNaN(new Date(iso).getTime()) ? iso : null;
}

function isToday(iso: string): boolean {
  return new Date(iso).toDateString() === new Date().toDateString();
}

/** "10:04 AM" today, "Dec 2, 4:02 PM" on another day, "—" when unreadable. */
function clockTime(iso: string): string {
  if (!validIso(iso)) return "—";
  return isToday(iso) ? formatTime(iso) : formatShortDateTime(iso);
}

/** Renders again every `ms`, so a "5 min ago" keeps up while nothing else changes. */
function useTick(ms: number) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), ms);
    return () => window.clearInterval(t);
  }, [ms]);
}

/**
 * The order's progress: one block per domain with its steps (done; running or waiting
 * now, and why; still to come), then the latest activity. A domain nothing happens on any
 * more shows its steps folded, unless it was busy while the page was open: then its last
 * step stays in sight.
 */
function ProgressCard({
  orderId,
  canAct,
  progress,
  polling,
  readFailed,
  readAt,
}: {
  orderId: string;
  /** support and up: confirm Replace with Google MX, check the records again */
  canAct: boolean;
  progress: OrderProgress;
  /** the page reads the progress again by itself */
  polling: boolean;
  /** the last read failed: the steps shown are from the read before */
  readFailed: boolean;
  /** when the progress was last read (epoch ms) */
  readAt: number;
}) {
  useTick(30_000);
  // Domains seen busy on this visit, and the ones staff folded or unfolded since they last were.
  const [seenBusy, setSeenBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const busy = progress.domains.filter((d) => !settled(d)).map((d) => d.domainId);
    if (busy.some((id) => !seenBusy.has(id))) setSeenBusy((prev) => new Set([...prev, ...busy]));
    if (Object.keys(unfolded).some((id) => busy.includes(id))) {
      setUnfolded((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !busy.includes(id))));
    }
  }, [progress.domains, seenBusy, unfolded]);

  return (
    <section className={PANEL} aria-labelledby="order-progress-title">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-6 pb-3 pt-5">
        <h2 id="order-progress-title" className="text-h3 text-text-primary">
          Progress
        </h2>
        {polling && (
          <span
            role="status"
            className="inline-flex items-center gap-1.5 text-caption text-text-muted"
            title={readAt ? `Last read at ${new Date(readAt).toLocaleTimeString("en-US")}` : undefined}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[readFailed ? "warning" : "brand"]}`}
              aria-hidden
            />
            {readFailed ? "Can't reach the server, trying again" : "Updating live"}
          </span>
        )}
      </div>
      <div className="divide-y divide-border-base border-t border-border-base">
        {progress.domains.map((d) => {
          const done = settled(d);
          // a busy domain always shows its steps (one folded earlier too, when a cancel starts)
          const open = !done || (unfolded[d.domainId] ?? seenBusy.has(d.domainId));
          return (
            <ProgressDomainBlock
              key={d.domainId}
              orderId={orderId}
              canAct={canAct}
              live={polling}
              d={d}
              open={open}
              onToggle={done ? () => setUnfolded((prev) => ({ ...prev, [d.domainId]: !open })) : undefined}
            />
          );
        })}
      </div>
      <ActivityList
        entries={progress.activity}
        showDomain={progress.domains.length > 1}
        first={
          seenBusy.size > 0 || progress.domains.some((d) => !settled(d)) ? ACTIVITY_FIRST_BUSY : ACTIVITY_FIRST_IDLE
        }
      />
    </section>
  );
}

/** One domain: its name, phase and pool, then its steps (onToggle: they can be folded). */
function ProgressDomainBlock({
  orderId,
  canAct,
  live,
  d,
  open,
  onToggle,
}: {
  orderId: string;
  canAct: boolean;
  /** the page reads the progress again by itself (a pending record is being added) */
  live: boolean;
  d: OrderProgressDomain;
  open: boolean;
  onToggle?: () => void;
}) {
  const steps = shownSteps(d);
  const done = steps.filter((s) => s.state === "done").length;
  const current = currentStep(steps);
  const records = d.records ?? [];
  const recordsDone = records.filter((r) => RECORD_DONE.has(r.state)).length;
  // A record staff or the client must act on shows even while the finished steps are folded.
  const showRecords = records.length > 0 && (open || records.some((r) => RECORD_NEEDS_YOU.has(r.state)));
  const showSteps = open && steps.length > 0;
  return (
    <div className="px-6 py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="min-w-0 break-all font-mono text-body font-medium text-text-primary">{d.domain}</h3>
        <Status map={PHASE_STATUS} value={d.phase} />
        {steps.length > 0 && (
          <span className="text-caption tabular-nums text-text-muted">
            {done.toLocaleString()} of {plural(steps.length, "step")} done
          </span>
        )}
        {records.length > 0 && (
          <span className="text-caption tabular-nums text-text-muted">
            {recordsDone.toLocaleString()} of {plural(records.length, "DNS record")} in
          </span>
        )}
        {onToggle && steps.length > 0 && (
          <button type="button" className={TEXT_BUTTON} onClick={onToggle} aria-expanded={open}>
            {open ? "Hide steps" : "Show steps"}
            <span className="material-symbols-outlined !text-[16px]" aria-hidden>
              {open ? "expand_less" : "expand_more"}
            </span>
          </button>
        )}
        {d.poolId ? (
          <Link
            to={`/admin-pools/${d.poolId}`}
            title="Open the pool"
            className="ml-auto min-w-0 break-words text-caption text-text-secondary transition-colors duration-150 ease-out hover:text-brand-primary"
          >
            {d.poolName ?? "Admin pool"}
          </Link>
        ) : (
          <span className="ml-auto min-w-0 break-words text-caption text-text-muted">
            {d.poolName ?? "No admin pool"}
          </span>
        )}
      </div>
      {(showSteps || showRecords) && (
        <div className={`mt-3 grid items-start gap-4 ${showSteps && showRecords ? "lg:grid-cols-2" : ""}`}>
          {showSteps && (
            <ol className="-mx-3 flex flex-col gap-0.5">
              {steps.map((s, i) => (
                <ProgressStepRow key={`${s.key}-${i}`} step={s} current={s === current} />
              ))}
            </ol>
          )}
          {showRecords && (
            <RecordsPanel
              orderId={orderId}
              domainId={d.domainId}
              domain={d.domain}
              records={records}
              live={live}
              canAct={canAct}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// DNS records for Google mail (verification TXT, MX, SPF, DMARC): each new order domain's,
// written through its DNS account by the domain-verify sweep, or added by hand.
// ─────────────────────────────────────────────────────────────────────────────

/** In the domain's DNS: we added it, or it was already there. */
const RECORD_DONE = new Set<string>(["added", "exists"]);
/** Staff (or the client) must act: add it by hand, choose, or see why it failed. */
const RECORD_NEEDS_YOU = new Set<string>(["manual", "conflict", "failed"]);

const RECORD_SHORT: Record<string, string> = { verification: "TXT", mx: "MX", spf: "SPF", dmarc: "DMARC" };
const RECORD_LABEL: Record<string, string> = {
  verification: "Google verification",
  mx: "MX",
  spf: "SPF",
  dmarc: "DMARC",
};

const RECORD_LOOK: Record<OrderRecordState, { icon: string; color: string; word: string }> = {
  added: { icon: "check_circle", color: "text-success", word: "Added" },
  exists: { icon: "check_circle", color: "text-success", word: "Already there" },
  pending: { icon: "progress_activity", color: "spinner text-text-secondary", word: "Adding" },
  manual: { icon: "schedule", color: "text-warning", word: "Add by hand" },
  conflict: { icon: "error", color: "text-warning", word: "Needs a choice" },
  failed: { icon: "cancel", color: "text-danger", word: "Failed" },
};
/** A pending record while nothing is writing it (the page no longer reads the progress again). */
const RECORD_NOT_YET = { icon: "radio_button_unchecked", color: "text-text-muted/50", word: "Not added yet" };

function recordLook(state: string, live: boolean): { icon: string; color: string; word: string } {
  if (state === "pending" && !live) return RECORD_NOT_YET;
  return RECORD_LOOK[state as OrderRecordState] ?? RECORD_NOT_YET;
}

/** The host to type at a DNS provider: "@" for the domain itself, else the part before it. */
function hostOf(name: string, domain: string): string {
  const n = name.toLowerCase();
  const d = domain.toLowerCase();
  if (n === d) return "@";
  return n.endsWith(`.${d}`) ? n.slice(0, -(d.length + 1)) : n;
}

function recordType(kind: string): string {
  return kind === "mx" ? "MX" : "TXT";
}

/** One domain's records on the Progress card: each one's state, and what staff can do about it. */
function RecordsPanel({
  orderId,
  domainId,
  domain,
  records,
  live,
  canAct,
}: {
  orderId: string;
  domainId: string;
  domain: string;
  records: OrderProgressRecord[];
  live: boolean;
  canAct: boolean;
}) {
  const qc = useQueryClient();
  const [confirmMx, setConfirmMx] = useState(false);
  const reload = () => qc.invalidateQueries({ queryKey: ["order", orderId] });
  const retry = useMutation({ mutationFn: () => orders.retryRecords(orderId, domainId), onSettled: reload });
  const replace = useMutation({
    mutationFn: () => orders.replaceMx(orderId, domainId),
    onSuccess: () => setConfirmMx(false),
    onSettled: reload,
  });
  const done = records.filter((r) => RECORD_DONE.has(r.state)).length;
  const open = records.some((r) => !RECORD_DONE.has(r.state));
  const mx = records.find((r) => r.kind === "mx");

  return (
    <div className="rounded-lg border border-border-base">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border-base px-3 py-2">
        <span className="text-label text-text-primary">DNS records</span>
        <span className="inline-flex items-center gap-3">
          <span className="text-caption tabular-nums text-text-muted">
            {done.toLocaleString()} of {records.length.toLocaleString()} in
          </span>
          {canAct && open && (
            <button
              type="button"
              className={TEXT_BUTTON}
              disabled={retry.isPending}
              title="Write or look up each record now, instead of at the next sweep"
              onClick={() => retry.mutate()}
            >
              {retry.isPending && (
                <span className="material-symbols-outlined spinner !text-[14px] text-text-secondary" aria-hidden>
                  progress_activity
                </span>
              )}
              {retry.isPending ? "Checking…" : "Check again"}
            </button>
          )}
        </span>
      </div>
      <ul className="divide-y divide-border-base">
        {records.map((r) => {
          const look = recordLook(r.state, live);
          const at = validIso(r.at);
          const byHand = r.state === "manual" || r.state === "failed";
          return (
            <li key={r.kind} className="flex gap-3 px-3 py-2">
              <span className={`material-symbols-outlined mt-px shrink-0 !text-[20px] ${look.color}`} aria-hidden>
                {look.icon}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <span className="text-body text-text-primary">
                    {r.label || RECORD_LABEL[r.kind] || r.kind}
                    <span className="ml-2 text-caption text-text-muted">{look.word}</span>
                  </span>
                  {at && RECORD_DONE.has(r.state) && (
                    <time
                      dateTime={at}
                      title={formatDateTime(at)}
                      className="shrink-0 whitespace-nowrap text-caption tabular-nums text-text-muted"
                    >
                      {formatTimeAgo(at)}
                    </time>
                  )}
                </div>
                {byHand ? (
                  <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-caption">
                    <dt className="text-text-muted">Host</dt>
                    <dd className="font-mono text-text-primary">{hostOf(r.name, domain)}</dd>
                    <dt className="text-text-muted">Type</dt>
                    <dd className="font-mono text-text-primary">
                      {r.type || recordType(r.kind)}
                      {r.priority !== null && ` · priority ${r.priority}`}
                    </dd>
                    <dt className="text-text-muted">Value</dt>
                    <dd className="flex min-w-0 items-center gap-1">
                      <span className="select-all break-all font-mono text-text-primary">{r.value}</span>
                      <CopyButton value={r.value} label={`Copy the ${r.label || r.kind} value`} />
                    </dd>
                  </dl>
                ) : (
                  r.value &&
                  r.state !== "conflict" && (
                    <div className="mt-0.5 truncate font-mono text-caption text-text-secondary" title={r.value}>
                      {r.value}
                      {r.priority !== null && `, priority ${r.priority}`}
                    </div>
                  )
                )}
                {r.note && (
                  <p
                    className={`mt-0.5 break-words text-caption ${
                      r.state === "failed" ? "text-status-failed-text" : "text-text-secondary"
                    }`}
                  >
                    {r.note}
                  </p>
                )}
                {canAct && r.kind === "mx" && r.state === "conflict" && (
                  <button type="button" className="btn-secondary mt-2" onClick={() => setConfirmMx(true)}>
                    Replace with Google MX
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {retry.isError && (
        <p className="border-t border-border-base px-3 py-2 text-caption text-status-failed-text">
          Could not check: {apiErrorMessage(retry.error)}
        </p>
      )}
      <ConfirmModal
        open={confirmMx}
        title={`Replace the mail servers of ${domain}?`}
        message={
          <>
            The MX records there now{mx?.note ? ` (${mx.note})` : ""} are deleted, and Google's MX ({mx?.value || "smtp.google.com"}
            {mx?.priority !== null && mx?.priority !== undefined ? `, priority ${mx.priority}` : ""}) is added. Mail for{" "}
            {domain} then goes to Google Workspace. The old values are kept on the order.
          </>
        }
        confirmLabel="Replace with Google MX"
        busy={replace.isPending}
        errorMessage={replace.isError ? apiErrorMessage(replace.error) : undefined}
        onConfirm={() => replace.mutate()}
        onClose={() => {
          setConfirmMx(false);
          replace.reset();
        }}
      />
    </div>
  );
}

/** A domain's records as ticks on its card: a tick once the record is in its DNS. */
function RecordTicks({ records }: { records?: OrderDomainRecord[] }) {
  if (!records || records.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 border-l border-border-base pl-3">
      <span className="sr-only">DNS records:</span>
      {records.map((r) => {
        const done = RECORD_DONE.has(r.state);
        const problem = r.state === "conflict" || r.state === "failed";
        const look = recordLook(r.state, false);
        const added = validIso(r.addedAt);
        const title = [
          `${RECORD_LABEL[r.kind] ?? r.kind}: ${look.word}`,
          `${recordType(r.kind)} ${r.name}${r.priority !== null ? ` (priority ${r.priority})` : ""}`,
          r.value,
          added ? `Added ${formatDateTime(added)}` : null,
          r.note,
        ]
          .filter(Boolean)
          .join("\n");
        return (
          <span
            key={r.kind}
            title={title}
            className={`inline-flex items-center gap-1 text-caption ${done ? "text-text-primary" : "text-text-muted"}`}
          >
            <span
              className={`material-symbols-outlined !text-[16px] ${
                done ? "text-success" : problem ? "text-warning" : "text-text-muted/50"
              }`}
              aria-hidden
            >
              {done ? "check_circle" : problem ? "error" : "radio_button_unchecked"}
            </span>
            {RECORD_SHORT[r.kind] ?? r.kind}
            <span className="sr-only">: {look.word}</span>
          </span>
        );
      })}
    </span>
  );
}

/**
 * One step: its state as an icon, its label, when it was done (or last changed), and its
 * note under it. The step running, waiting or stopped now stands out.
 */
function ProgressStepRow({ step: s, current }: { step: ShownStep; current: boolean }) {
  const look = STEP_LOOK[s.state];
  const labelColor =
    current || s.state === "failed"
      ? "font-medium text-text-primary"
      : s.state === "todo"
        ? "text-text-muted"
        : "text-text-primary";
  const noteColor =
    s.state === "failed"
      ? "text-status-failed-text"
      : s.state === "running"
        ? "text-text-secondary"
        : "text-text-muted";
  const at = s.state === "todo" ? null : validIso(s.at);
  return (
    <li
      aria-current={current ? "step" : undefined}
      className={`flex gap-3 rounded-lg px-3 py-1.5 ${
        current ? (s.state === "failed" ? "bg-danger-bg" : "bg-bg-muted") : ""
      }`}
    >
      <span className={`material-symbols-outlined mt-px shrink-0 ${look.color}`} aria-hidden>
        {look.icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
          <span className={`min-w-0 break-words text-body ${labelColor}`}>
            <span className="sr-only">{look.word}: </span>
            {s.label || cap(s.key.replace(/_/g, " "))}
          </span>
          {at && (
            <time
              dateTime={at}
              title={`${look.word} · ${formatDateTime(at)}`}
              className="shrink-0 whitespace-nowrap text-caption tabular-nums text-text-muted"
            >
              {formatTimeAgo(at)}
            </time>
          )}
        </div>
        {s.note && <p className={`mt-0.5 break-words text-caption ${noteColor}`}>{s.note}</p>}
      </div>
    </li>
  );
}

/** The latest activity, newest first: the first few, or all of it. */
function ActivityList({
  entries,
  showDomain,
  first,
}: {
  entries: OrderActivityEntry[];
  /** name each entry's domain (the order has more than one) */
  showDomain: boolean;
  /** how many entries show before "Show all" */
  first: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? entries : entries.slice(0, first);
  // the time column fits its longest time: a clock time alone today, with the date before
  const timeWidth = shown.some((a) => validIso(a.at) && !isToday(a.at)) ? "w-[6.5rem]" : "w-[4.25rem]";
  return (
    <div className="border-t border-border-base px-6 py-4">
      <h3 className="text-body font-medium text-text-primary">Activity</h3>
      {entries.length === 0 ? (
        <p className="mt-1 text-caption text-text-muted">Nothing recorded yet</p>
      ) : (
        <ol className="mt-2 flex flex-col gap-1">
          {shown.map((a, i) => (
            <li key={`${a.at}-${i}`} className="flex gap-3 text-[13px] leading-5">
              <time
                dateTime={a.at}
                title={validIso(a.at) ? `${formatDateTime(a.at)} (${formatTimeAgo(a.at)})` : undefined}
                className={`${timeWidth} shrink-0 text-caption leading-5 tabular-nums text-text-muted`}
              >
                {clockTime(a.at)}
              </time>
              <span
                className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[ACTIVITY_TONE[a.tone] ?? "ink"]}`}
                aria-hidden
              />
              <span className="min-w-0 break-words text-text-primary">
                {showDomain && a.domain && <span className="font-mono text-text-secondary">{a.domain}: </span>}
                {a.text}
              </span>
            </li>
          ))}
        </ol>
      )}
      {entries.length > first && (
        <button type="button" className={`${TEXT_BUTTON} mt-2`} onClick={() => setAll((v) => !v)} aria-expanded={all}>
          {all ? "Show fewer" : `Show all ${entries.length.toLocaleString()}`}
          <span className="material-symbols-outlined !text-[16px]" aria-hidden>
            {all ? "expand_less" : "expand_more"}
          </span>
        </button>
      )}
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

/** "Our Cloudflare · Cloudflare", or the label alone when it already names the provider. */
function dnsAccountText(a: DnsAccountRef): string {
  return a.label.toLowerCase().includes(a.providerLabel.toLowerCase()) ? a.label : `${a.label} · ${a.providerLabel}`;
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
  status: string;
  verificationToken: string | null;
  verificationStatus: string;
  records?: OrderDomainRecord[];
}

interface HandRecord {
  domain: string;
  host: string;
  type: string;
  priority: number | null;
  value: string;
}

/**
 * The records to add by hand (no DNS account of ours holds the zone): for each domain its
 * records in state manual. An older order without records: its verification TXT, until verified.
 */
function handRecords(domains: DomainWithToken[]): HandRecord[] {
  return domains
    .filter((d) => d.status !== "cancelled")
    .flatMap((d): HandRecord[] => {
      const recs = d.records ?? [];
      if (recs.length === 0) {
        return d.verificationToken && d.verificationStatus !== "verified"
          ? [{ domain: d.domain, host: "@", type: "TXT", priority: null, value: d.verificationToken }]
          : [];
      }
      return recs
        .filter((r) => r.state === "manual" && !(r.kind === "verification" && d.verificationStatus === "verified"))
        .map((r) => ({
          domain: d.domain,
          host: hostOf(r.name, d.domain),
          type: recordType(r.kind),
          priority: r.priority,
          value: r.value,
        }));
    });
}

function DnsRecordsBlock({
  domains,
  orderNumber,
}: {
  domains: DomainWithToken[];
  orderNumber: string;
}) {
  const [copied, setCopied] = useState(false);
  const records = handRecords(domains);
  if (records.length === 0) return null;
  const domainCount = new Set(records.map((r) => r.domain)).size;

  const text = records
    .map(
      (r) =>
        `Domain: ${r.domain}\n  Host: ${r.host}\n  Type: ${r.type}\n${
          r.priority !== null ? `  Priority: ${r.priority}\n` : ""
        }  Value: ${r.value}\n`,
    )
    .join("\n");

  const csv =
    "domain,host,type,priority,value\n" +
    records.map((r) => [r.domain, r.host, r.type, r.priority ?? "", r.value].map(csvEscape).join(",")).join("\n");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // the browser refused the clipboard: the table can still be selected and copied
    }
  };

  const download = () => {
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${orderNumber}-dns-records.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className={PANEL}>
      <div className="flex flex-wrap items-start justify-between gap-4 px-6 pb-4 pt-5">
        <div className="min-w-0">
          <h2 className="text-h3 text-text-primary">
            DNS records to add by hand
            <span className="ml-2 font-normal tabular-nums text-text-muted">{records.length.toLocaleString()}</span>
          </h2>
          <p className="mt-1 max-w-3xl text-caption text-text-secondary">
            No DNS account of ours holds {domainCount === 1 ? "this domain" : `these ${domainCount.toLocaleString()} domains`}.
            Send these records to the client to add at their DNS provider. Each one is found by itself once it is live, and
            gets its tick below.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn-secondary" onClick={() => void copy()}>
            {copied ? "Copied" : "Copy all"}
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
              <th className={TH}>Priority</th>
              <th className={TH}>Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-base text-[13px]">
            {records.map((r) => (
              <tr
                key={`${r.domain}|${r.type}|${r.host}`}
                className="h-10 transition-colors duration-150 ease-out hover:bg-bg-muted/60"
              >
                <td className={`${TD} whitespace-nowrap font-mono text-text-primary`}>{r.domain}</td>
                <td className={`${TD} font-mono text-text-secondary`}>{r.host}</td>
                <td className={`${TD} font-mono text-text-secondary`}>{r.type}</td>
                <td className={`${TD} font-mono tabular-nums text-text-secondary`}>{r.priority ?? ""}</td>
                <td className={`${TD} select-all break-all font-mono text-text-secondary`}>{r.value}</td>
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
