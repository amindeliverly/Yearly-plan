import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { orders } from "../api/endpoints";
import type { BulkCancelOrder, BulkCancelScope } from "../api/types";
import { apiErrorMessage, isTimeoutError } from "../lib/apiError";
import { plural } from "../lib/format";
import StatusDot, { type DotTone } from "./StatusDot";

type Outcome = "cancelled" | "handing_back" | "already" | "failed" | "timeout" | "not_sent";

interface Result {
  order: BulkCancelOrder;
  outcome: Outcome;
  text?: string;
  notes: string[];
}

const OUTCOME: Record<Outcome, { tone: DotTone; label: string }> = {
  cancelled: { tone: "success", label: "Cancelled" },
  handing_back: { tone: "brand", label: "Being handed back" },
  already: { tone: "neutral", label: "Cancelled already" },
  failed: { tone: "danger", label: "Not cancelled" },
  timeout: { tone: "warning", label: "No answer in time" },
  not_sent: { tone: "neutral", label: "Not sent" },
};

interface Props {
  open: boolean;
  scope: BulkCancelScope;
  /** the panel's title, e.g. "Cancel project Acme?" */
  title: string;
  /** typed to confirm (a project's name, a client's email); none: no typing */
  requireText?: string;
  onClose: () => void;
  /** after the last order's answer: reload what the page shows */
  onFinished?: () => void;
}

/**
 * Cancel many orders at once: ticked orders, every order of a client, or every order of a
 * project. It first shows what goes (orders, domains, pools, users) and what is left out
 * (cancelled already, or on an old pool, which stays as it is). Then it sends each order's
 * own cancel, one after the other, so each answer and its time limit stay per order, and
 * shows each order's outcome at the end.
 */
export default function BulkCancelOrders({ open, scope, title, requireText, onClose, onFinished }: Props) {
  if (!open) return null;
  return (
    <Panel scope={scope} title={title} requireText={requireText} onClose={onClose} onFinished={onFinished} />
  );
}

function Panel({ scope: given, title, requireText, onClose, onFinished }: Omit<Props, "open">) {
  // the orders as they were when the panel opened (the page may clear its ticks meanwhile)
  const [scope] = useState(given);
  const titleId = useId();
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const [running, setRunning] = useState<{ index: number; total: number; order: BulkCancelOrder } | null>(null);
  const [results, setResults] = useState<Result[] | null>(null);
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);

  const preview = useQuery({
    queryKey: ["cancel-preview", JSON.stringify(scope)],
    queryFn: () => orders.cancelPreview(scope),
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  const p = preview.data;
  const going = p?.orders.filter((o) => o.skip === null) ?? [];
  const leftOut = p?.orders.filter((o) => o.skip !== null) ?? [];
  const busy = running !== null;

  // Leaving the page stops the orders not sent yet: ask first while the cancel runs.
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
  const canConfirm = !busy && going.length > 0 && (!requireText || typed === requireText);

  async function run() {
    stop.current = false;
    setStopping(false);
    const out: Result[] = [];
    for (const [index, order] of going.entries()) {
      if (stop.current) {
        out.push({ order, outcome: "not_sent", notes: [] });
        continue;
      }
      setRunning({ index, total: going.length, order });
      try {
        const r = await orders.cancelOrder(order.id);
        const notes = [
          ...(r.notCancelled ?? []).map((f) => `${f.domain}: ${f.error}`),
          ...(r.poolsNotAvailable ?? []),
          ...(r.notes ?? []),
        ];
        const queued = r.queued ?? 0;
        out.push(
          queued > 0
            ? {
                order,
                outcome: "handing_back",
                text: `${plural(queued, "domain")} ${queued === 1 ? "is" : "are"} being handed back by the system. Follow it on the order's page.`,
                notes,
              }
            : { order, outcome: "cancelled", notes },
        );
      } catch (err) {
        if (isTimeoutError(err)) {
          out.push({
            order,
            outcome: "timeout",
            text: "The cancel may still be running on the server. Check the order before you try again.",
            notes: [],
          });
        } else {
          const message = apiErrorMessage(err);
          out.push(
            /already cancelled/i.test(message)
              ? { order, outcome: "already", notes: [] }
              : { order, outcome: "failed", text: message, notes: [] },
          );
        }
      }
    }
    setRunning(null);
    setResults(out);
    onFinished?.();
  }

  const count = (o: Outcome) => results?.filter((r) => r.outcome === o).length ?? 0;
  const summary = results
    ? (
        [
          ["cancelled", "cancelled"],
          ["handing_back", "being handed back"],
          ["already", "cancelled already"],
          ["failed", "not cancelled"],
          ["timeout", "with no answer in time"],
          ["not_sent", "not sent"],
        ] as Array<[Outcome, string]>
      )
        .filter(([o]) => count(o) > 0)
        .map(([o, words]) => `${count(o)} ${words}`)
        .join(", ")
    : "";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-xl border border-border-base bg-bg-surface p-6 shadow-[0_8px_24px_rgba(14,20,28,0.08)]"
      >
        <h2 id={titleId} className="text-h3 text-text-primary">
          {results ? "Bulk cancel finished" : title}
        </h2>

        <div className="mt-2 min-h-0 overflow-y-auto text-body text-text-secondary [&_strong]:font-medium [&_strong]:text-text-primary">
          {preview.isLoading && <p>Checking the orders…</p>}
          {preview.isError && (
            <div
              role="alert"
              className="break-words rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-status-failed-text"
            >
              {apiErrorMessage(preview.error)}
            </div>
          )}

          {p && !results && (
            <>
              {going.length > 0 ? (
                <p>
                  This cancels <strong>{plural(going.length, "order")}</strong>:{" "}
                  <span className="tabular-nums">
                    {plural(p.totals.domains, "domain")} in {plural(p.totals.pools, "pool")}
                  </span>
                  . Every user on those domains is deleted from Google (
                  <strong className="tabular-nums">{plural(p.totals.users, "user")}</strong> on our records, plus any
                  the client added). Each pool comes back to us: our admin is set up first, then the client's users
                  and domains are removed. It can't be undone.
                </p>
              ) : (
                <p>Nothing here can be cancelled in bulk.</p>
              )}
              <ul className="mt-4 divide-y divide-border-base rounded-lg border border-border-base">
                {[...going, ...leftOut].map((o) => (
                  <li key={o.id} className="px-3 py-2">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate">
                        <span className="font-mono text-[13px] font-medium text-text-primary">{o.orderNumber}</span>
                        <span className="ml-2 text-caption text-text-muted">{o.client.fullName}</span>
                      </span>
                      {o.skip === null ? (
                        <span className="shrink-0 text-caption tabular-nums text-text-secondary">
                          {plural(o.domains, "domain")} · {plural(o.users, "user")}
                        </span>
                      ) : (
                        <StatusDot tone="neutral" className="shrink-0 text-caption">
                          Left out
                        </StatusDot>
                      )}
                    </div>
                    {o.reason && <p className="mt-0.5 text-caption text-text-muted">{o.reason}</p>}
                  </li>
                ))}
              </ul>
            </>
          )}

          {results && (
            <>
              <p>{summary}.</p>
              <ul className="mt-4 divide-y divide-border-base rounded-lg border border-border-base">
                {results.map((r) => (
                  <li key={r.order.id} className="px-3 py-2">
                    <div className="flex items-baseline justify-between gap-3">
                      <Link
                        to={`/orders/${r.order.id}`}
                        className="font-mono text-[13px] font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                        onClick={onClose}
                      >
                        {r.order.orderNumber}
                      </Link>
                      <StatusDot tone={OUTCOME[r.outcome].tone} className="shrink-0 text-caption">
                        {OUTCOME[r.outcome].label}
                      </StatusDot>
                    </div>
                    {r.text && <p className="mt-0.5 break-words text-caption text-text-secondary">{r.text}</p>}
                    {r.notes.map((n, i) => (
                      <p key={i} className="mt-0.5 break-words text-caption text-status-warning-text">
                        {n}
                      </p>
                    ))}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        {p && !results && going.length > 0 && requireText && (
          <div className="mt-5">
            <label htmlFor={inputId} className="label">
              Type{" "}
              <code className="rounded bg-bg-muted px-1 py-0.5 font-mono text-text-primary">{requireText}</code> to
              confirm
            </label>
            <input
              id={inputId}
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              disabled={busy}
              autoFocus
            />
          </div>
        )}

        {running && (
          <p role="status" className="mt-4 flex items-center gap-2 text-body text-text-secondary">
            <span className="material-symbols-outlined spinner text-text-secondary" aria-hidden>
              progress_activity
            </span>
            <span className="min-w-0 truncate tabular-nums">
              Cancelling {running.index + 1} of {running.total}: {running.order.orderNumber} ·{" "}
              {running.order.client.fullName}
            </span>
          </p>
        )}

        <div className="mt-6 flex justify-end gap-2">
          {running ? (
            <button
              className="btn-secondary"
              disabled={stopping}
              onClick={() => {
                stop.current = true;
                setStopping(true);
              }}
            >
              {stopping ? "Stopping after this order…" : "Stop after this order"}
            </button>
          ) : (
            <button onClick={onClose} className="btn-secondary">
              {results || !p || going.length === 0 ? "Close" : "Cancel"}
            </button>
          )}
          {!results && going.length > 0 && (
            <button onClick={run} className="btn-danger-solid" disabled={!canConfirm}>
              {busy ? "Working…" : `Cancel ${plural(going.length, "order")}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
