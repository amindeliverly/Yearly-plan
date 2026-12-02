import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { projects } from "../api/endpoints";

function freeBadge(free: number): string {
  if (free <= 0) return "bg-danger-bg text-status-failed-text border-danger/20";
  if (free <= 2) return "bg-warning-bg text-status-warning-text border-warning/20";
  return "bg-success-bg text-status-active-text border-success/20";
}

export default function Projects() {
  const [search, setSearch] = useState("");

  const list = useQuery({
    queryKey: ["projects", { search }],
    queryFn: () => projects.list({ search }),
  });

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">Projects</h1>
        <p className="text-body text-text-secondary mt-1">
          Admin pools grouped by project. Open a project to see all its pools, domains, clients,
          and orders in one place.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden flex flex-col">
        <div className="p-md border-b border-border-base">
          <div className="relative max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-text-muted text-[18px]">
              search
            </span>
            <input
              className="w-full pl-10 pr-4 py-2 bg-bg-surface border border-border-base rounded text-body focus:outline-none focus:ring-2 focus:ring-brand-primary/20 focus:border-brand-primary"
              placeholder="Search projects..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Project</th>
                <th className="px-md py-sm font-medium text-right">Admin Pools</th>
                <th className="px-md py-sm font-medium text-right">Total</th>
                <th className="px-md py-sm font-medium text-right">Used</th>
                <th className="px-md py-sm font-medium text-right">Free</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((p) => (
                <tr key={p.projectName} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm">
                    <Link
                      to={`/projects/${encodeURIComponent(p.projectName)}`}
                      className="font-medium text-brand-primary hover:text-brand-primary-hover hover:underline inline-flex items-center gap-1"
                    >
                      <span className="material-symbols-outlined text-[18px]">folder</span>
                      {p.projectName}
                    </Link>
                    {p.code && (
                      <span className="ml-2 font-mono text-caption text-text-muted">{p.code}</span>
                    )}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right font-medium">
                    {p.adminCount}
                  </td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{p.totalLicenses}</td>
                  <td className="px-md py-sm whitespace-nowrap text-right">{p.used}</td>
                  <td className="px-md py-sm whitespace-nowrap text-right">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-label border ${freeBadge(p.free)}`}
                    >
                      {p.free}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && <div className="py-xl text-center text-text-muted">Loading...</div>}
        {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
          <div className="py-xl text-center text-text-muted">No projects found.</div>
        )}
      </div>
    </div>
  );
}
