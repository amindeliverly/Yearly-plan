import { useState } from "react";

/**
 * Small "copy to clipboard" affordance that stays invisible until the row/cell
 * (a `group` ancestor) is hovered or it receives keyboard focus. Stops click
 * propagation so it works inside <Link> rows without navigating.
 */
export default function CopyButton({
  value,
  label = "Copy",
  className = "",
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard blocked — ignore */
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      title={copied ? "Copied!" : label}
      aria-label={label}
      className={`opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity text-text-muted hover:text-brand-primary p-0.5 rounded shrink-0 ${className}`}
    >
      <span className="material-symbols-outlined text-[14px] align-middle">
        {copied ? "check" : "content_copy"}
      </span>
    </button>
  );
}
