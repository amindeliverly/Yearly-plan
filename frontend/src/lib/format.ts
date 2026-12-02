/**
 * Display formatters shared by the pages. Look-alikes are separate on purpose: they differ in what a
 * missing or invalid value prints, or in the locale of the digits, so merging two of them would change
 * what some page shows.
 */

// ── Dates ────────────────────────────────────────────────────────────────────

const DATE_OPTIONS: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
const DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = { ...DATE_OPTIONS, hour: "numeric", minute: "2-digit" };
const DATE_FORMATTER = new Intl.DateTimeFormat("en-US", DATE_OPTIONS);
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", DATE_TIME_OPTIONS);

/** "Dec 2, 2026"; an invalid date prints "Invalid Date". */
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", DATE_OPTIONS);
}

/** "Dec 2, 2026", like formatDate, but an invalid date throws a RangeError. */
export function formatDateStrict(iso: string): string {
  return DATE_FORMATTER.format(new Date(iso));
}

/** "Dec 2, 2026", or "—" when the date is missing or invalid. */
export function formatDateOrDash(iso: string | null | undefined): string {
  if (!iso) return "—";
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? "—" : DATE_FORMATTER.format(at);
}

/** A YYYY-MM-DD calendar date, read in UTC so it never shifts a day: "Sat, Dec 5, 2026". */
export function formatCalendarDay(date: string): string {
  return new Date(date).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

// ── Date-times and times ─────────────────────────────────────────────────────

/** "Dec 2, 2026, 4:15 PM"; an invalid date prints "Invalid Date". */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", DATE_TIME_OPTIONS);
}

/** "Dec 2, 2026, 4:15 PM", like formatDateTime, but an invalid date throws a RangeError. */
export function formatDateTimeStrict(iso: string): string {
  return DATE_TIME_FORMATTER.format(new Date(iso));
}

/** "Dec 2, 4:02 PM", with the year only when it isn't this year: "Dec 2, 2025, 4:02 PM". */
export function formatShortDateTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== new Date().getFullYear() && { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "4:06 PM" */
export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** "just now", "5 min ago", "3 hr ago", "2 days ago", then formatDate ("Dec 2, 2026") from 7 days on. */
export function formatTimeAgo(iso: string): string {
  const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days > 1 ? "s" : ""} ago`;
  return formatDate(iso);
}

// ── Money ────────────────────────────────────────────────────────────────────

/** "$1,125.00" with the currency's own decimals ("¥1,125"); a malformed code prints "US 1,125.00". */
export function formatMoney(value: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value);
  } catch {
    return `${currency} ${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
}

/** "$1,250.00" with 2+ decimals in any currency, up to maxDecimals ("$6.125"); an empty code prints "1,250.00". */
export function formatPrice(v: number | string, currency: string, maxDecimals = 2): string {
  const n = Number(v);
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: maxDecimals };
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, ...digits }).format(n);
  } catch {
    const plain = n.toLocaleString("en-US", digits);
    return currency ? `${currency} ${plain}` : plain;
  }
}

// ── Counts ───────────────────────────────────────────────────────────────────

/** "1,234" in the browser's locale (an en-IN browser prints "12,34,567"). */
export function formatCount(n: number): string {
  return n.toLocaleString();
}

/** "1,234" in en-US, whatever the browser's locale. */
export function formatCountEnUS(n: number): string {
  return n.toLocaleString("en-US");
}

/** "1,234" as formatCount, or "—" while the count is undefined. */
export function formatCountOrDash(n: number | undefined): string {
  return n === undefined ? "—" : formatCount(n);
}

/** "1 pool", "3 pools" (count as formatCount); pass `many` for an irregular plural. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/** "1 attempt", "1,200 attempts" with the count in en-US; both word forms are given. */
export function pluralEnUS(n: number, one: string, many: string): string {
  return `${formatCountEnUS(n)} ${n === 1 ? one : many}`;
}
