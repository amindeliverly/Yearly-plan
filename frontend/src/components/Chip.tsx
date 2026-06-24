import type { ReactNode } from "react";
import { providerColor } from "../lib/providerColor";

export type ChipTone =
  | "success"
  | "pending"
  | "warning"
  | "danger"
  | "brand"
  | "neutral"
  | "dimmed";

// Full static class strings per tone (Tailwind JIT cannot see interpolated names).
const TONE: Record<ChipTone, string> = {
  success: "bg-success-bg text-status-active-text border-success/20",
  pending: "bg-info-bg text-status-pending-text border-info/20",
  warning: "bg-warning-bg text-status-warning-text border-warning/20",
  danger: "bg-danger-bg text-status-failed-text border-danger/20",
  brand: "bg-brand-primary/10 text-brand-primary border-brand-primary/20",
  neutral: "bg-bg-muted text-text-secondary border-border-base",
  dimmed: "bg-bg-muted text-text-muted border-border-base",
};

/**
 * Status / category chip. Pass a `tone` for semantic colors, or `hashColor`
 * (a free-text value like a provider name) to get a stable per-value color.
 */
export default function Chip({
  children,
  tone = "neutral",
  hashColor,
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
  const color = hashColor ? providerColor(hashColor) : TONE[tone];
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption font-medium border ${color} ${className}`}
    >
      {icon && <span className="material-symbols-outlined text-[14px]">{icon}</span>}
      {children}
    </span>
  );
}
