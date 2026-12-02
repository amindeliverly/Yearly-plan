// A status as a small dot plus plain text, for table cells and inline meta.

export type DotTone = "success" | "brand" | "warning" | "danger" | "neutral" | "yellow" | "ink";

// Same color classes as the SegmentBar legends, so a row's dot matches the bar.
export const DOT_CLASS: Record<DotTone, string> = {
  success: "bg-success",
  brand: "bg-brand-primary",
  warning: "bg-warning",
  danger: "bg-danger",
  neutral: "bg-text-muted/40",
  yellow: "bg-brand-yellow",
  ink: "bg-text-primary/70",
};
const DOT = DOT_CLASS;

export default function StatusDot({
  tone,
  children,
  title,
  className = "",
}: {
  tone: DotTone;
  children: React.ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    // items-baseline + a self-centered dot: the label gives the box its
    // baseline, so the text lines up with the text around it.
    <span title={title} className={`inline-flex items-baseline gap-1.5 whitespace-nowrap text-[13px] ${className}`}>
      <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${DOT[tone]}`} aria-hidden />
      {children}
    </span>
  );
}
