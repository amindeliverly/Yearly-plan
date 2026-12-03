import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { admins, licenses } from "../api/endpoints";
import type { AdminAccount, LicenseSummary } from "../api/types";
import { usePermission } from "../hooks/usePermission";
import PageHeader from "../components/PageHeader";
import StatCard from "../components/StatCard";
import SegmentBar, { type Segment } from "../components/SegmentBar";
import SeatSlots, { SeatLegend, ourAdminSeat } from "../components/SeatSlots";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { formatDateStrict, formatDateTimeStrict } from "../lib/format";

const STATUS: Record<AdminAccount["status"], { tone: DotTone; label: string }> = {
  active: { tone: "success", label: "Active" },
  suspended: { tone: "warning", label: "Suspended" },
  decommissioned: { tone: "neutral", label: "Decommissioned" },
};

function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "Never";
  const minutes = Math.floor((Date.now() - at.getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} day${days > 1 ? "s" : ""} ago`;
  return formatDateStrict(iso);
}

function exactTime(iso: string | null | undefined): string | undefined {
  if (!iso) return undefined;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? undefined : formatDateTimeStrict(iso);
}

/** "82%", "<1%", or nothing for an empty share. */
function share(part: number, whole: number): string | undefined {
  if (whole <= 0 || part <= 0) return undefined;
  const pct = (part / whole) * 100;
  return pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

// Pools by free seats, in plain ranges. Full pools are drawn in ink like filled
// seat slots; pools with room left carry the brand blue.
function headroomSegments(s: LicenseSummary): Segment[] {
  const unknown = Math.max(0, s.totalAdmins - s.critical - s.low - s.healthy);
  const segments: Segment[] = [
    {
      key: "full",
      label: "0–2 free",
      value: s.critical,
      color: "bg-text-primary/75",
      hint: share(s.critical, s.totalAdmins),
    },
    {
      key: "low",
      label: "3–5 free",
      value: s.low,
      color: "bg-text-primary/30",
      hint: share(s.low, s.totalAdmins),
    },
    {
      key: "room",
      label: "6 or more free",
      value: s.healthy,
      color: "bg-brand-primary",
      hint: share(s.healthy, s.totalAdmins),
    },
  ];
  if (unknown > 0) {
    segments.push({
      key: "unknown",
      label: "Not counted yet",
      value: unknown,
      color: "bg-text-primary/10",
      hint: share(unknown, s.totalAdmins),
    });
  }
  return segments;
}

export default function LicenseInventory() {
  const [search, setSearch] = useState("");
  const [order, setOrder] = useState<"free_licenses_asc" | "free_licenses_desc" | "name">(
    "free_licenses_asc",
  );
  const qc = useQueryClient();
  const perm = usePermission();

  const summary = useQuery({ queryKey: ["license-summary"], queryFn: licenses.summary });
  const list = useQuery({
    queryKey: ["admins", { search, order }],
    queryFn: () => admins.list({ search, orderBy: order, limit: 200 }),
  });

  const syncAll = useMutation({
    mutationFn: licenses.syncAll,
    onSuccess: () => {
      setTimeout(() => {
        qc.invalidateQueries({ queryKey: ["admins"] });
        qc.invalidateQueries({ queryKey: ["license-summary"] });
      }, 5_000);
    },
  });

  const syncOne = useMutation({
    mutationFn: licenses.syncOne,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admins"] });
      qc.invalidateQueries({ queryKey: ["license-summary"] });
    },
  });

  const s = summary.data;
  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;

  return (
    <div>
      <PageHeader
        title="License inventory"
        subtitle="Seats used and free in every Google Workspace admin pool"
        actions={
          perm.isAdmin && (
            <button
              type="button"
              className="btn-primary"
              onClick={() => syncAll.mutate()}
              disabled={syncAll.isPending}
            >
              <span className={`material-symbols-outlined ${syncAll.isPending ? "spinner" : ""}`}>
                sync
              </span>
              {syncAll.isPending ? "Starting sync…" : "Sync all now"}
            </button>
          )
        }
      />

      {s && (
        <div className="mb-8 flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
            <StatCard label="Active pools" value={s.totalAdmins.toLocaleString()} />
            <StatCard label="Seats" value={s.totalCapacity.toLocaleString()} />
            <StatCard
              label="In use"
              value={
                <>
                  {s.totalUsed.toLocaleString()}
                  {share(s.totalUsed, s.totalCapacity) && (
                    <span className="ml-2 font-sans text-body font-normal text-text-muted">
                      {share(s.totalUsed, s.totalCapacity)}
                    </span>
                  )}
                </>
              }
            />
            <StatCard
              label="Free for new clients"
              value={s.freeForNewClients.toLocaleString()}
              hint={`In ${s.readyPools.toLocaleString()} empty ${s.readyPools === 1 ? "pool" : "pools"} of ours`}
            />
            <StatCard
              label="Unused, not for sale"
              value={s.unusedNotForSale.toLocaleString()}
              hint="Seats a client holds but doesn't use, and old pools"
            />
          </div>

          <section className="card">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 className="text-h3 text-text-primary">Seat headroom</h2>
              <p className="text-caption text-text-muted">
                {s.totalAdmins.toLocaleString()} active pools by free seats
              </p>
            </div>
            <SegmentBar className="mt-4" segments={headroomSegments(s)} />
          </section>
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="flex flex-wrap items-center gap-3 border-b border-border-base px-4 py-3">
          <div className="relative w-full max-w-sm">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted">
              search
            </span>
            <input
              className="input pl-10"
              placeholder="Search pools or domains"
              aria-label="Search pools or domains"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="ml-auto flex items-center gap-4">
            <SeatLegend display="hidden lg:inline-flex" />
            {list.data && (
              <span className="text-caption tabular-nums text-text-muted">
                {items.length < total
                  ? `${items.length.toLocaleString()} of ${total.toLocaleString()} pools`
                  : `${total.toLocaleString()} pool${total === 1 ? "" : "s"}`}
              </span>
            )}
            <label className="flex items-center gap-2 text-[13px] text-text-secondary">
              Sort
              <select
                className="input w-auto cursor-pointer pr-8"
                value={order}
                onChange={(e) => setOrder(e.target.value as never)}
              >
                <option value="free_licenses_asc">Fewest free first</option>
                <option value="free_licenses_desc">Most free first</option>
                <option value="name">Name, A to Z</option>
              </select>
            </label>
          </div>
        </div>

        <div className="relative overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] leading-4 text-text-secondary">
              <tr>
                <th className="px-4 py-2.5 font-medium">Name</th>
                <th className="px-4 py-2.5 font-medium">Domain</th>
                <th className="px-4 py-2.5 font-medium">Seats</th>
                <th className="px-4 py-2.5 font-medium">Last sync</th>
                <th
                  className="px-4 py-2.5 font-medium"
                  title="This pool in our system: Active, Suspended or Decommissioned. Not an order status."
                >
                  Pool status
                </th>
                <th className="w-14 px-4 py-2.5">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {items.map((a) => {
                const status = STATUS[a.status] ?? { tone: "neutral" as const, label: a.status };
                const syncingThis = syncOne.isPending && syncOne.variables === a.id;
                return (
                  <tr key={a.id} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                    <td className="whitespace-nowrap px-4 py-2.5 font-medium">{a.display_name}</td>
                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[13px] text-text-secondary">
                      {a.domain}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <span className="inline-flex items-center gap-3">
                        <SeatSlots
                          used={a.used_licenses}
                          total={a.total_licenses}
                          ours={ourAdminSeat(a.used_licenses, a.client_users ?? a.workspace_user_count, a.poolType)}
                        />
                        {a.free_licenses === null ? (
                          <span
                            className="text-[13px] text-text-muted"
                            title={`${a.total_licenses.toLocaleString()} seats, usage unknown until a sync works`}
                          >
                            —
                          </span>
                        ) : (
                          <span className="text-[13px] tabular-nums text-text-secondary">
                            {a.free_licenses.toLocaleString()} free
                            {/* The slots stop at the seat count; show the real count when
                                the workspace has more users than seats. */}
                            {a.used_licenses != null && a.used_licenses > a.total_licenses && (
                              <span className="text-status-warning-text">
                                {" "}
                                · {a.used_licenses.toLocaleString()} in use
                              </span>
                            )}
                          </span>
                        )}
                      </span>
                    </td>
                    <td
                      className="whitespace-nowrap px-4 py-2.5 text-[13px] text-text-muted"
                      title={exactTime(a.license_synced_at)}
                    >
                      {relativeTime(a.license_synced_at)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5">
                      <StatusDot tone={status.tone}>
                        {status.label}
                      </StatusDot>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      {perm.isSupport && (
                        <button
                          type="button"
                          onClick={() => syncOne.mutate(a.id)}
                          disabled={syncOne.isPending}
                          title="Sync this pool"
                          aria-label={`Sync ${a.display_name}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors duration-150 ease-out hover:bg-bg-muted hover:text-text-primary disabled:opacity-50"
                        >
                          <span className={`material-symbols-outlined ${syncingThis ? "spinner" : ""}`}>
                            sync
                          </span>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="px-4 py-12 text-center text-body text-text-muted">Loading pools…</div>
        )}
        {!list.isLoading && items.length === 0 && (
          <div className="px-4 py-12 text-center text-body text-text-muted">
            {search ? "No pools match this search" : "No admin pools yet"}
          </div>
        )}
      </div>
    </div>
  );
}
