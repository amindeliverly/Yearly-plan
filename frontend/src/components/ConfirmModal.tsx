import { useId, useState } from "react";

interface Props {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  confirmTone?: "danger" | "primary";
  /** no confirm button: the panel only tells something (e.g. there is nothing to do) */
  hideConfirm?: boolean;
  cancelLabel?: string;
  requireText?: string;
  onConfirm: () => void;
  onClose: () => void;
  busy?: boolean;
  /** shown in a red box under the message: the backend's refusal, or a list of them */
  errorMessage?: React.ReactNode;
}

// A quiet panel over a neutral scrim. The solid red button is only for
// destructive confirms (the default tone); everything else uses the primary.
export default function ConfirmModal({
  open,
  title,
  message,
  confirmLabel = "Confirm",
  confirmTone = "danger",
  hideConfirm,
  cancelLabel,
  requireText,
  onConfirm,
  onClose,
  busy,
  errorMessage,
}: Props) {
  const [typed, setTyped] = useState("");
  const titleId = useId();
  const inputId = useId();

  if (!open) return null;
  const enabled = !busy && (!requireText || typed === requireText);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-md rounded-xl border border-border-base bg-bg-surface p-6 shadow-[0_8px_24px_rgba(14,20,28,0.08)]"
      >
        <h2 id={titleId} className="text-h3 text-text-primary">
          {title}
        </h2>
        <div className="mt-2 text-body text-text-secondary [&_strong]:font-medium [&_strong]:text-text-primary">
          {message}
        </div>

        {requireText && (
          <div className="mt-5">
            <label htmlFor={inputId} className="label">
              Type{" "}
              <code className="rounded bg-bg-muted px-1 py-0.5 font-mono text-text-primary">
                {requireText}
              </code>{" "}
              to confirm
            </label>
            <input
              id={inputId}
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
            />
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="mt-4 max-h-[40vh] overflow-y-auto break-words rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text"
          >
            {errorMessage}
          </div>
        )}

        <div className="mt-6 flex justify-end gap-2">
          <button onClick={onClose} className="btn-secondary" disabled={busy}>
            {cancelLabel ?? (hideConfirm ? "Close" : "Cancel")}
          </button>
          {!hideConfirm && (
            <button
              onClick={onConfirm}
              className={confirmTone === "danger" ? "btn-danger-solid" : "btn-primary"}
              disabled={!enabled}
            >
              {busy ? "Working…" : confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
