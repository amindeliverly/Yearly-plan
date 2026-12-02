import type { ReactNode } from "react";
import { Link } from "react-router-dom";

// One header for every page: optional back link, the page name in the brand
// display face, one short line under it, and the page's actions on the right
// (one primary at most).
export default function PageHeader({
  title,
  subtitle,
  actions,
  back,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  back?: { to: string; label: string };
  /** extra content under the title row, e.g. tabs */
  children?: ReactNode;
}) {
  return (
    <header className="mb-6">
      {back && (
        <Link
          to={back.to}
          className="mb-3 inline-flex items-center gap-1 text-[13px] text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary"
        >
          <span className="material-symbols-outlined !text-[16px]">arrow_back</span>
          {back.label}
        </Link>
      )}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="page-title">{title}</h1>
          {subtitle && <p className="mt-1 max-w-3xl text-body text-text-secondary">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </header>
  );
}
