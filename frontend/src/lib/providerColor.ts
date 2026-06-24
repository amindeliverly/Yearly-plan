// Deterministic per-provider chip color: the same provider name always maps to
// the same color, and different providers get visually distinct colors.
//
// NOTE: these are FULL static class strings (not template-built) so Tailwind's
// JIT compiler actually generates them.
const PALETTE = [
  "bg-indigo-50 text-indigo-700 border-indigo-200",
  "bg-emerald-50 text-emerald-700 border-emerald-200",
  "bg-amber-50 text-amber-700 border-amber-200",
  "bg-sky-50 text-sky-700 border-sky-200",
  "bg-rose-50 text-rose-700 border-rose-200",
  "bg-violet-50 text-violet-700 border-violet-200",
  "bg-teal-50 text-teal-700 border-teal-200",
  "bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200",
  "bg-cyan-50 text-cyan-700 border-cyan-200",
  "bg-orange-50 text-orange-700 border-orange-200",
  "bg-lime-50 text-lime-700 border-lime-200",
  "bg-pink-50 text-pink-700 border-pink-200",
];

const NEUTRAL = "bg-bg-muted text-text-secondary border-border-base";

/** Returns a stable Tailwind chip class for a provider name (neutral when empty). */
export function providerColor(name: string | null | undefined): string {
  const key = (name ?? "").trim();
  if (!key) return NEUTRAL;
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length]!;
}
