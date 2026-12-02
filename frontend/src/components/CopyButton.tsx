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
      title={copied ? "Copied" : label}
      aria-label={label}
      className={`inline-flex shrink-0 items-center justify-center rounded-md p-0.5 transition-[opacity,color] duration-150 ease-out ${
        copied
          ? "text-text-primary opacity-100"
          : "text-text-muted opacity-0 hover:text-text-primary focus:opacity-100 group-hover:opacity-100"
      } ${className}`}
    >
      <span className="material-symbols-outlined text-[14px]">{copied ? "check" : "content_copy"}</span>
    </button>
  );
}
