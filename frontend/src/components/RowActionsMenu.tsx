import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

export interface RowAction {
  label: string;
  icon?: string;
  onClick?: () => void;
  href?: string;
  tone?: "default" | "danger" | "warning";
  disabled?: boolean;
  /** tooltip with what the action does */
  title?: string;
}

/**
 * Kebab ("⋯") overflow menu for secondary / destructive row actions
 * (progressive disclosure). Rendered through a portal with fixed positioning so
 * it is never clipped by the table's overflow-x-auto / card overflow-hidden.
 * The caller passes an ALREADY permission-filtered actions array.
 *
 * A plain list: neutral items with muted icons. Only destructive ("danger")
 * items take the failed-text color, set apart by a hairline. "warning" items
 * read as ordinary items; their label says what they do.
 *
 * variant "row" (default) is the small kebab for table rows; "button" is a 36px
 * secondary button for a card or toolbar, beside other buttons.
 */
export default function RowActionsMenu({
  actions,
  ariaLabel = "More actions",
  variant = "row",
}: {
  actions: RowAction[];
  ariaLabel?: string;
  variant?: "row" | "button";
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number; above?: boolean } | null>(null);
  const [shown, setShown] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 4, right: window.innerWidth - r.right });
  }, [open]);

  // Open above the button when the list would run past the bottom of the viewport.
  useLayoutEffect(() => {
    if (!open || !pos || pos.above || !menuRef.current || !btnRef.current) return;
    // Measure from the button itself: on a reopen this first runs with the last open's
    // position still in state.
    const h = menuRef.current.offsetHeight;
    const r = btnRef.current.getBoundingClientRect();
    if (r.bottom + 4 + h > window.innerHeight - 8 && r.top - 4 - h >= 8) {
      setPos({ top: r.top - 4 - h, right: window.innerWidth - r.right, above: true });
    }
  }, [open, pos]);

  // Fade in a few pixels from the button on the next frame.
  useEffect(() => {
    if (!open || !pos) {
      setShown(false);
      return;
    }
    const id = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(id);
  }, [open, pos]);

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

  const offset = pos?.above ? "translate-y-1" : "-translate-y-1";

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        title={ariaLabel}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          setOpen((o) => !o);
        }}
        className={
          variant === "button"
            ? `btn-secondary w-9 px-0 ${open ? "bg-bg-muted" : ""}`
            : `inline-flex h-7 w-7 items-center justify-center rounded-lg align-middle transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary ${
                open ? "bg-bg-muted text-text-primary" : "text-text-muted"
              }`
        }
      >
        <span className="material-symbols-outlined">more_vert</span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={ariaLabel}
            style={{ position: "fixed", top: pos.top, right: pos.right }}
            className={`z-50 min-w-[184px] rounded-xl border border-border-base bg-bg-surface p-1 shadow-[0_8px_24px_rgba(14,20,28,0.08)] transition-[opacity,transform] duration-150 ease-out ${
              shown ? "translate-y-0 opacity-100" : `${offset} opacity-0`
            }`}
          >
            {actions.map((a, i) => {
              const danger = a.tone === "danger";
              const divider = danger && i > 0 && actions[i - 1].tone !== "danger";
              const cls = `flex h-8 w-full items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 text-left text-[13px] transition-colors duration-150 ease-out ${
                danger
                  ? "text-status-failed-text hover:bg-danger-bg"
                  : "text-text-primary hover:bg-bg-muted"
              } ${a.disabled ? "pointer-events-none opacity-50" : ""}`;
              const inner = (
                <>
                  <span
                    aria-hidden
                    className={`material-symbols-outlined w-[18px] shrink-0 ${
                      danger ? "" : "text-text-muted"
                    }`}
                  >
                    {a.icon ?? ""}
                  </span>
                  <span>{a.label}</span>
                </>
              );
              return (
                <Fragment key={i}>
                  {divider && <div role="separator" className="mx-1 my-1 h-px bg-border-base" />}
                  {a.href ? (
                    <Link
                      to={a.href}
                      role="menuitem"
                      title={a.title}
                      aria-disabled={a.disabled || undefined}
                      tabIndex={a.disabled ? -1 : undefined}
                      className={cls}
                      onClick={(e) => {
                        if (a.disabled) {
                          e.preventDefault();
                          return;
                        }
                        setOpen(false);
                      }}
                    >
                      {inner}
                    </Link>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      title={a.title}
                      disabled={a.disabled}
                      aria-disabled={a.disabled || undefined}
                      className={cls}
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        if (a.disabled) return;
                        setOpen(false);
                        a.onClick?.();
                      }}
                    >
                      {inner}
                    </button>
                  )}
                </Fragment>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
