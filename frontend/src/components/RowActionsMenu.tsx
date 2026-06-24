import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

export interface RowAction {
  label: string;
  icon?: string;
  onClick?: () => void;
  href?: string;
  tone?: "default" | "danger" | "warning";
  disabled?: boolean;
}

/**
 * Kebab ("⋯") overflow menu for secondary / destructive row actions
 * (progressive disclosure). Rendered through a portal with fixed positioning so
 * it is never clipped by the table's overflow-x-auto / card overflow-hidden.
 * The caller passes an ALREADY permission-filtered actions array.
 */
export default function RowActionsMenu({
  actions,
  ariaLabel = "More actions",
}: {
  actions: RowAction[];
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 4, right: window.innerWidth - r.right });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (
        !menuRef.current?.contains(e.target as Node) &&
        !btnRef.current?.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const close = () => setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEsc);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onEsc);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  if (actions.length === 0) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={ariaLabel}
        aria-label={ariaLabel}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          setOpen((o) => !o);
        }}
        className="text-text-muted hover:text-brand-primary p-1 rounded hover:bg-brand-primary/10"
      >
        <span className="material-symbols-outlined text-[18px]">more_vert</span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: "fixed", top: pos.top, right: pos.right }}
            className="bg-bg-surface border border-border-base rounded-xl shadow-xl z-50 p-2 flex items-stretch gap-1"
          >
            {actions.map((a, i) => {
              const iconBg =
                a.tone === "danger"
                  ? "bg-danger-bg text-status-failed-text"
                  : a.tone === "warning"
                    ? "bg-warning-bg text-status-warning-text"
                    : "bg-brand-primary/10 text-brand-primary";
              const cls = `flex flex-col items-center gap-1 px-1.5 py-1 rounded-lg hover:bg-bg-app w-[68px] ${
                a.disabled ? "opacity-50 pointer-events-none" : ""
              }`;
              const inner = (
                <>
                  <span className={`w-9 h-9 rounded-lg flex items-center justify-center ${iconBg}`}>
                    <span className="material-symbols-outlined text-[20px]">{a.icon ?? "bolt"}</span>
                  </span>
                  <span className="text-caption text-text-secondary text-center leading-tight">
                    {a.label}
                  </span>
                </>
              );
              return a.href ? (
                <Link key={i} to={a.href} className={cls} onClick={() => setOpen(false)}>
                  {inner}
                </Link>
              ) : (
                <button
                  key={i}
                  type="button"
                  className={cls}
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    setOpen(false);
                    a.onClick?.();
                  }}
                >
                  {inner}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
