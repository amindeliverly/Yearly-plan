import { useQuery } from "@tanstack/react-query";
import { subscriptions } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import { formatCalendarDay } from "../lib/format";

const ENTITY_LABEL: Record<string, string> = {
  admin_account: "Admin pool",
  client: "Client",
};

function relativeDays(days: number): string {
  if (days <= 0) return "Today";
  if (days === 1) return "Tomorrow";
  return `In ${days} days`;
}

export default function Renewals() {
  const list = useQuery({
    queryKey: ["subscriptions", "upcoming"],
    queryFn: () => subscriptions.list({ upcomingDays: 90, limit: 500 }),
  });

  const grouped = list.data?.items.reduce(
    (acc, s) => {
      const date = s.renewalDate.slice(0, 10);
      (acc[date] ??= []).push(s);
      return acc;
    },
    {} as Record<string, typeof list.data.items>,
  );
  const groups = grouped ? Object.entries(grouped) : [];

  return (
    <div>
      <PageHeader
        title="Upcoming renewals"
        subtitle="Admin pool and client subscriptions renewing in the next 90 days"
      />

      {groups.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
          {groups.map(([date, items], index) => {
            const days = Math.ceil((new Date(date).getTime() - Date.now()) / (86400 * 1000));
            const urgent = days <= 7;
            return (
              <section key={date} className={index > 0 ? "border-t border-border-base" : ""}>
                <div className="flex items-baseline justify-between gap-4 border-b border-border-base bg-bg-muted/60 px-5 py-2.5">
                  <h2 className="text-label tabular-nums text-text-primary">{formatCalendarDay(date)}</h2>
                  <span
                    className={`text-[13px] tabular-nums ${urgent ? "font-medium text-status-warning-text" : "text-text-muted"}`}
                  >
                    {relativeDays(days)}
                  </span>
                </div>
                <ul className="divide-y divide-border-base">
                  {items.map((s) => (
                    <li
                      key={s.id}
                      className="flex items-center gap-6 px-5 py-2.5 transition-colors duration-150 ease-out hover:bg-bg-muted/40"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-body text-text-primary">{s.subscriptionType}</div>
                        <div className="font-mono text-caption text-text-muted">{s.entityId.slice(0, 8)}</div>
                      </div>
                      <span className="w-24 shrink-0 text-[13px] text-text-secondary">
                        {ENTITY_LABEL[s.entityType] ?? s.entityType}
                      </span>
                      <span className="w-20 shrink-0 text-right text-[13px] tabular-nums text-text-secondary">
                        {s.seatsPurchased.toLocaleString("en-US")} {s.seatsPurchased === 1 ? "seat" : "seats"}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      {list.isLoading && (
        <div className="py-12 text-center text-body text-text-muted">Loading renewals…</div>
      )}
      {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
        <div className="rounded-xl border border-border-base bg-bg-surface py-12 text-center text-body text-text-muted">
          No renewals in the next 90 days
        </div>
      )}
    </div>
  );
}
