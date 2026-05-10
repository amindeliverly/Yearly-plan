import { useState } from "react";

interface Props {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  confirmTone?: "danger" | "primary";
  requireText?: string; // user must type this exactly to enable confirm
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
    <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
        <h2 className="text-lg font-semibold mb-2">{title}</h2>
        <div className="text-sm text-slate-600 mb-4">{message}</div>

        {requireText && (
          <div className="mb-4">
            <label className="text-xs text-slate-600 block mb-1">
              Type <code className="bg-slate-100 px-1">{requireText}</code> to confirm:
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
          <div className="bg-red-50 text-red-700 text-sm p-3 rounded mb-4">{errorMessage}</div>
        )}

        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn-secondary" disabled={busy}>
            Cancel
          </button>
          <button
            onClick={onConfirm}
            className={confirmTone === "danger" ? "btn-danger" : "btn-primary"}
            disabled={!enabled}
          >
            {busy ? "Working..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
