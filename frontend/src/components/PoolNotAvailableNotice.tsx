// What staff must know after a cancel, as the backend says it: a recycled pool the cancel
// emptied is not offered to new clients yet (securing our admin there failed), a domain
// Google did not remove, or a domain without a pool (nothing removed in Google). Each
// message says why and what to do.

/** One notice: a title and the backend's messages. */
export type CancelNotice = { title: string; messages: string[] };

/**
 * The notices for a whole-order or project cancel's answer (`what`: "order" or
 * "project"; `done`: what happened to it, "is cancelled" by default, e.g. "Order X was
 * deleted" after a billing Delete now); empty when there is nothing to tell.
 */
export function cancelNotices(
  what: "order" | "project",
  r: { poolsNotAvailable?: string[]; notCancelled?: Array<{ domain: string; error: string }>; notes?: string[] },
  done = `The ${what} is cancelled`,
): CancelNotice[] {
  const out: CancelNotice[] = [];
  if (r.notCancelled?.length) {
    out.push({
      title: `${done}, but Google did not remove ${r.notCancelled.length === 1 ? "one domain" : `${r.notCancelled.length} domains`}`,
      messages: r.notCancelled.map((f) => `${f.domain}: ${f.error}`),
    });
  }
  if (r.poolsNotAvailable?.length) {
    out.push({ title: `${done}, but a pool it emptied is not offered to new clients yet`, messages: r.poolsNotAvailable });
  }
  if (r.notes?.length) out.push({ title: done, messages: r.notes });
  return out;
}

export default function PoolNotAvailableNotice({
  title,
  messages,
  onDismiss,
}: {
  title: string;
  messages: string[];
  onDismiss: () => void;
}) {
  return (
    <div
      role="status"
      className="flex items-start justify-between gap-4 rounded-lg border border-warning/30 bg-warning-bg px-4 py-3 text-body text-status-warning-text"
    >
      <div className="flex min-w-0 gap-2">
        <span className="material-symbols-outlined mt-px shrink-0" aria-hidden>
          warning
        </span>
        <div className="min-w-0 break-words">
          <div className="font-medium">{title}</div>
          {messages.map((m, i) => (
            <p key={i} className="mt-1 text-caption">
              {m}
            </p>
          ))}
        </div>
      </div>
      <button
        type="button"
        className="shrink-0 text-[13px] font-medium transition-colors duration-150 ease-out hover:text-text-primary"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}
