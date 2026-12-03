// The console's signature: a pool's seats drawn as slots, like numbered
// pigeonholes. Filled = in use, hollow = free. Used wherever a pool's seat count
// appears, and nowhere else. When the caller knows it, our own admin's seat is
// drawn after the client seats in the brand blue: the one place the signature
// uses the brand color, meaning "this seat is ours".

import type { PoolType } from "../api/types";

const MAX_SLOTS = 12;

// Slot tones, shared by the slots and their legend.
const CLIENT_FILL = "bg-text-primary/75";
const OURS_FILL = "bg-brand-primary";
const FREE_SLOT = "border border-text-primary/25";

/**
 * Our admin's seat among the used ones, from a license count and the users in
 * Google that are not ours: 1 when our admin's seat is counted, 0 when it isn't (a
 * client holds a recycled pool and our admin is removed, or the recycled pool is idle,
 * has 2 or more seats, and our admin's seat is counted as free although Google still
 * counts it), null when either count is unknown. Always 0 in a client's own workspace
 * (`poolType` "client"): every account there is the client's, its admin included, even
 * where an older API left that admin out of the client users.
 */
export function ourAdminSeat(
  used: number | null | undefined,
  clientUsers: number | null | undefined,
  poolType?: PoolType | null,
): 0 | 1 | null {
  if (used == null || clientUsers == null) return null;
  if (poolType === "client") return 0;
  return used - clientUsers >= 1 ? 1 : 0;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export default function SeatSlots({
  used,
  total,
  ours,
  className = "",
}: {
  /** seats in use, our admin's included; null when unknown (the pool couldn't be counted) */
  used: number | null | undefined;
  total: number;
  /** our admin's seat (0 or 1) inside `used`; leave out when unknown */
  ours?: number | null;
  className?: string;
}) {
  const known = used !== null && used !== undefined;
  const u = known ? Math.max(0, Math.min(used!, total)) : 0;
  // Google can report more users than seats; say so instead of capping the number.
  const over = known ? Math.max(0, used! - total) : 0;
  const withOurs = known && ours !== null && ours !== undefined;
  // Our seat is one of the used ones, drawn last.
  const o = withOurs ? Math.max(0, Math.min(ours!, 1, u)) : 0;
  const client = u - o;
  const label = !known
    ? `${total} seats, usage unknown`
    : over > 0
      ? `${used} users on ${total} seats, ${over} over`
      : withOurs
        ? `${count(used! - o, "client user")}${o > 0 ? " + our admin" : ""}, ${total - u} free (${count(total, "seat")})`
        : `${u} of ${total} seats in use`;

  if (total <= 0) return null;
  const fill = over > 0 ? "bg-warning" : CLIENT_FILL;
  const oursFill = OURS_FILL;

  // Big pools: one short bar in the same tones instead of dozens of slots.
  if (total > MAX_SLOTS) {
    const pct = known ? (client / total) * 100 : 0;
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
        {o > 0 && (
          <span
            className={`absolute inset-y-0 ${oursFill}`}
            style={{ left: `${pct}%`, width: `${(o / total) * 100}%`, minWidth: 2 }}
          />
        )}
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
              : i < client
                ? fill
                : i < u
                  ? oursFill
                  : FREE_SLOT
          }`}
        />
      ))}
    </span>
  );
}

/**
 * What the slot tones mean, shown next to a table whose slots mark our admin's seat.
 * `display` is the legend's display class, e.g. "hidden lg:inline-flex".
 */
export function SeatLegend({ display = "inline-flex" }: { display?: string }) {
  const item = (tone: string, label: string) => (
    <span className="inline-flex items-center gap-1.5">
      <span className={`h-2.5 w-[7px] rounded-[2px] ${tone}`} aria-hidden />
      {label}
    </span>
  );
  return (
    <span className={`${display} items-center gap-3 whitespace-nowrap text-caption text-text-muted`}>
      {item(CLIENT_FILL, "Client user")}
      {item(OURS_FILL, "Our admin")}
      {item(FREE_SLOT, "Free")}
    </span>
  );
}
