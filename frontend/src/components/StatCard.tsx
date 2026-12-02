import type { ReactNode } from "react";

export type StatTone = "brand" | "success" | "warning" | "danger" | "info" | "neutral";

// The figure is the point: no colored borders, icon tiles or tinted values.
// Only a count that is itself a warning or an error takes a semantic color.
const VALUE: Record<StatTone, string> = {
  brand: "text-text-primary",
  success: "text-text-primary",
  info: "text-text-primary",
  neutral: "text-text-primary",
  warning: "text-status-warning-text",
  danger: "text-status-failed-text",
};

/**
 * A number with its label (and an optional line under it). Renders a <button>
 * when `onClick` is given (filter tiles); `active` marks the selected filter.
 * `icon` is accepted for compatibility and intentionally not drawn.
 */
export default function StatCard({
  label,
  value,
  tone = "neutral",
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
  const base = `flex flex-col rounded-xl border bg-bg-surface px-4 py-3.5 text-left ${
    active ? "border-brand-primary bg-brand-soft/60" : "border-border-base"
  } ${className}`;
  const content = (
    <>
      <div className="text-[13px] leading-[18px] text-text-secondary">{label}</div>
      <div className={`mt-1 font-display text-[28px] font-medium leading-8 tabular-nums ${VALUE[tone]}`}>
        {value}
      </div>
      {hint && <div className="mt-1 text-caption text-text-muted">{hint}</div>}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={active}
        className={`${base} w-full cursor-pointer transition-colors duration-150 ease-out hover:border-border-strong`}
      >
        {content}
      </button>
    );
  }
  return <div className={base}>{content}</div>;
}
