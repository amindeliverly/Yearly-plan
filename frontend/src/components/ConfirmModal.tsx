import { useState } from "react";

interface Props {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  confirmTone?: "danger" | "primary";
  requireText?: string;
  onConfirm: () => void;
  onClose: () => void;
  busy?: boolean;
  errorMessage?: string | null;
}

export default function ConfirmModal({
  open,
  title,
  message,
  confirmLabel = "Confirm",
  confirmTone = "danger",
  requireText,
  onConfirm,
  onClose,
  busy,
  errorMessage,
}: Props) {
  const [typed, setTyped] = useState("");

  if (!open) return null;
  const enabled = !busy && (!requireText || typed === requireText);

  return (
    <div className="fixed inset-0 bg-text-primary/50 flex items-center justify-center z-50 p-md">
      <div className="bg-bg-surface rounded-xl shadow-xl max-w-md w-full p-lg">
        <h2 className="text-h3 font-h3 text-text-primary mb-sm">{title}</h2>
        <div className="text-body text-text-secondary mb-md">{message}</div>

        {requireText && (
          <div className="mb-md">
            <label className="text-caption text-text-secondary block mb-1">
              Type{" "}
              <code className="font-mono bg-bg-muted text-text-primary px-1 rounded">
                {requireText}
              </code>{" "}
              to confirm:
            </label>
            <input
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
            />
          </div>
        )}

        {errorMessage && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg mb-md">
            {errorMessage}
          </div>
        )}

        <div className="flex justify-end gap-sm">
          <button onClick={onClose} className="btn-secondary" disabled={busy}>
            Cancel
          </button>
          <button
            onClick={onConfirm}
            className={confirmTone === "danger" ? "btn-danger-solid" : "btn-primary"}
            disabled={!enabled}
          >
            {busy ? "Working..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
