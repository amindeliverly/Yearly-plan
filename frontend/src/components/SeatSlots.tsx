// The console's signature: a pool's seats drawn as slots, like numbered
// pigeonholes. Filled = in use, hollow = free. Used wherever a pool's seat count
// appears, and nowhere else.

const MAX_SLOTS = 12;

export default function SeatSlots({
  used,
  total,
  className = "",
}: {
  /** seats in use; null when unknown (the pool couldn't be counted) */
  used: number | null | undefined;
  total: number;
  className?: string;
}) {
  const known = used !== null && used !== undefined;
  const u = known ? Math.max(0, Math.min(used!, total)) : 0;
  // Google can report more users than seats; say so instead of capping the number.
  const over = known ? Math.max(0, used! - total) : 0;
  const label = !known
    ? `${total} seats, usage unknown`
    : over > 0
      ? `${used} users on ${total} seats, ${over} over`
      : `${u} of ${total} seats in use`;

  if (total <= 0) return null;
  const fill = over > 0 ? "bg-warning" : "bg-text-primary/75";

  // Big pools: one short bar in the same two tones instead of dozens of slots.
  if (total > MAX_SLOTS) {
    const pct = known ? (u / total) * 100 : 0;
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        className={`relative inline-block h-2 w-[72px] overflow-hidden rounded-[2px] border ${
          known ? "border-text-primary/25" : "border-dashed border-text-muted/50"
        } ${className}`}
      >
        <span className={`absolute inset-y-0 left-0 ${fill}`} style={{ width: `${pct}%` }} />
      </span>
    );
  }

  return (
    <span role="img" aria-label={label} title={label} className={`inline-flex items-center gap-[3px] ${className}`}>
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`h-2.5 w-[7px] rounded-[2px] ${
            !known
              ? "border border-dashed border-text-muted/50"
              : i < u
                ? fill
                : "border border-text-primary/25"
          }`}
        />
      ))}
    </span>
  );
}
