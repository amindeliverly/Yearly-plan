import type { ReactNode } from "react";

export type ChipTone =
  | "success"
  | "pending"
  | "warning"
  | "danger"
  | "brand"
  | "neutral"
  | "dimmed";

// Status is a small colored dot; the chip itself stays neutral. Neutral and
// dimmed chips (categories, plans, providers) carry no dot and no color.
const DOT: Record<ChipTone, string | null> = {
  success: "bg-success",
  pending: "bg-brand-primary",
  warning: "bg-warning",
  danger: "bg-danger",
  brand: "bg-brand-primary",
  neutral: null,
  dimmed: null,
};
const TEXT: Record<ChipTone, string> = {
  success: "text-text-primary",
  pending: "text-text-primary",
  warning: "text-text-primary",
  danger: "text-status-failed-text",
  brand: "text-text-primary",
  neutral: "text-text-secondary",
  dimmed: "text-text-muted",
};

/**
 * Status / category chip. `hashColor` (a free-text value like a provider name)
 * used to pick a per-value color; it is accepted and ignored, since a color that
 * means nothing is noise.
 */
export default function Chip({
  children,
  tone = "neutral",
  icon,
  title,
  className = "",
}: {
  children: ReactNode;
  tone?: ChipTone;
  hashColor?: string;
  icon?: string;
  title?: string;
  className?: string;
}) {
  const dot = DOT[tone];
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-border-base bg-bg-surface px-2 py-0.5 text-caption font-medium ${TEXT[tone]} ${className}`}
    >
      {dot && <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />}
      {icon && <span className="material-symbols-outlined !text-[14px] text-text-muted">{icon}</span>}
      {children}
    </span>
  );
}
