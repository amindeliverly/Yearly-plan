import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { projects } from "../api/endpoints";
import PageHeader from "../components/PageHeader";

export default function Projects() {
  const [search, setSearch] = useState("");

  const list = useQuery({
    queryKey: ["projects", { search }],
    queryFn: () => projects.list({ search }),
  });

  const items = list.data?.items ?? [];

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle="Admin pools grouped by project, with the seats they hold"
      />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="border-b border-border-base px-4 py-3">
          <div className="relative w-full max-w-sm">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              className="input pl-10"
              placeholder="Search projects"
              aria-label="Search projects"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className="px-4 py-2.5 font-medium">Project</th>
                <th className="w-32 px-4 py-2.5 text-right font-medium">Admin pools</th>
                <th className="w-28 px-4 py-2.5 text-right font-medium">Seats</th>
                <th className="w-28 px-4 py-2.5 text-right font-medium">In use</th>
                <th className="w-28 px-4 py-2.5 text-right font-medium">Free</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {items.map((p) => (
                <tr
                  key={p.projectName}
                  className="transition-colors duration-150 ease-out hover:bg-bg-muted/60"
                >
                  <td className="px-4 py-2.5">
                    <Link
                      to={`/projects/${encodeURIComponent(p.projectName)}`}
                      className="font-medium text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                    >
                      {p.projectName}
                    </Link>
                    {p.code && (
                      <span className="ml-2 font-mono text-caption text-text-muted">{p.code}</span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                    {p.adminCount.toLocaleString()}
                  </td>
                  {/* Plain figures: the seat slots are kept for a single pool's seats. */}
                  <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                    {p.totalLicenses.toLocaleString()}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                    {p.used.toLocaleString()}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums">
                    {p.free.toLocaleString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="px-4 py-12 text-center text-body text-text-muted">Loading projects…</div>
        )}
        {!list.isLoading && items.length === 0 && (
          <div className="px-4 py-12 text-center text-body text-text-muted">
            {search ? "No projects match this search" : "No projects yet"}
          </div>
        )}
      </div>
    </div>
  );
}
