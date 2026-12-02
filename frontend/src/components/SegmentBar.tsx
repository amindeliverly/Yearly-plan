import type { ReactNode } from "react";

// A "moment": one stacked bar where every color is one state, with a legend
// that doubles as a filter. Used for the few figures a screen is about (seat
// capacity, pool access), never as decoration.

export interface Segment {
  key: string;
  label: string;
  value: number;
  /** a background class, e.g. "bg-brand-primary" */
  color: string;
  hint?: ReactNode;
}

export default function SegmentBar({
  segments,
  activeKey,
  onSelect,
  height = 12,
  className = "",
}: {
  segments: Segment[];
  activeKey?: string | null;
  onSelect?: (key: string) => void;
  height?: number;
  className?: string;
}) {
  const total = segments.reduce((n, s) => n + Math.max(0, s.value), 0);
  return (
    <div className={className}>
      <div
        className="flex w-full gap-[2px] overflow-hidden rounded-[4px] bg-bg-muted"
        style={{ height }}
        role="img"
        aria-label={segments.map((s) => `${s.label}: ${s.value}`).join(", ")}
      >
        {total > 0 &&
          segments
            .filter((s) => s.value > 0)
            .map((s) => (
              <span
                key={s.key}
                className={`${s.color} h-full transition-opacity duration-150 ease-out ${
                  activeKey && activeKey !== s.key ? "opacity-35" : ""
                }`}
                style={{ width: `${(s.value / total) * 100}%`, minWidth: 3 }}
              />
            ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
        {segments.map((s) => {
          const body = (
            <>
              <span className={`h-2.5 w-2.5 shrink-0 rounded-[2px] ${s.color}`} aria-hidden />
              <span className="text-[13px] text-text-secondary">{s.label}</span>
              <span className="text-[13px] font-medium tabular-nums text-text-primary">
                {s.value.toLocaleString()}
              </span>
              {s.hint && <span className="text-caption text-text-muted">{s.hint}</span>}
            </>
          );
          return onSelect ? (
            <button
              key={s.key}
              type="button"
              onClick={() => onSelect(s.key)}
              aria-pressed={activeKey === s.key}
              className={`-mx-1.5 inline-flex items-center gap-2 rounded-md px-1.5 py-0.5 transition-colors duration-150 ease-out hover:bg-bg-muted ${
                activeKey === s.key ? "bg-bg-muted" : ""
              }`}
            >
              {body}
            </button>
          ) : (
            <span key={s.key} className="inline-flex items-center gap-2">
              {body}
            </span>
          );
        })}
      </div>
    </div>
  );
}
