import type { ReactNode } from "react";

export type StatTone = "brand" | "success" | "warning" | "danger" | "info" | "neutral";

// Literal class maps (Tailwind JIT can't see interpolated names) — same idiom as Chip.
const CARD: Record<StatTone, string> = {
  brand: "border-l-4 border-l-brand-primary",
  success: "border-l-4 border-l-success",
  warning: "border-l-4 border-l-warning",
  danger: "border-l-4 border-l-danger",
  info: "border-l-4 border-l-info",
  neutral: "border-l-4 border-l-text-muted",
};
const BADGE: Record<StatTone, string> = {
  brand: "bg-brand-primary/10 text-brand-primary",
  success: "bg-success-bg text-status-active-text",
  warning: "bg-warning-bg text-status-warning-text",
  danger: "bg-danger-bg text-status-failed-text",
  info: "bg-info-bg text-status-pending-text",
  neutral: "bg-bg-muted text-text-secondary",
};
const VALUE: Record<StatTone, string> = {
  brand: "text-brand-primary",
  success: "text-status-active-text",
  warning: "text-status-warning-text",
  danger: "text-status-failed-text",
  info: "text-status-pending-text",
  neutral: "text-text-primary",
};
const RING: Record<StatTone, string> = {
  brand: "ring-2 ring-brand-primary/30",
  success: "ring-2 ring-success/30",
  warning: "ring-2 ring-warning/30",
  danger: "ring-2 ring-danger/30",
  info: "ring-2 ring-info/30",
  neutral: "ring-2 ring-brand-primary/20",
};

/**
 * Compact, colorful KPI tile: tinted icon badge + colored left-accent + colored
 * value. Renders a <button> when `onClick` is given (filter tiles), else a <div>.
 */
export default function StatCard({
  label,
  value,
  tone = "brand",
  icon,
  hint,
  active,
  onClick,
  className = "",
}: {
  label: string;
  value: ReactNode;
  tone?: StatTone;
  icon?: string;
  hint?: ReactNode;
  active?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  const base = `relative flex items-center gap-sm rounded-lg border border-border-base bg-bg-surface p-sm shadow-sm ${CARD[tone]} ${active ? RING[tone] : ""} ${className}`;
  const content = (
    <>
      {icon && (
        <div
          className={`h-9 w-9 shrink-0 rounded-lg flex items-center justify-center ${BADGE[tone]}`}
        >
          <span className="material-symbols-outlined text-[20px]">{icon}</span>
        </div>
      )}
      <div className="min-w-0">
        <div className="text-caption uppercase tracking-wider text-text-muted truncate">{label}</div>
        <div className={`text-h2 font-display leading-tight ${VALUE[tone]}`}>{value}</div>
        {hint && <div className="text-caption text-text-muted mt-0.5 truncate">{hint}</div>}
      </div>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`${base} text-left w-full transition-all hover:shadow cursor-pointer`}
      >
        {content}
      </button>
    );
  }
  return <div className={base}>{content}</div>;
}
