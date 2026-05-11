import { useQuery } from "@tanstack/react-query";
import { subscriptions } from "../api/endpoints";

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

  return (
    <div className="flex flex-col gap-lg">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Upcoming Renewals
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Admin pool and client subscriptions renewing in the next 90 days.
        </p>
      </div>

      <div className="flex flex-col gap-md">
        {grouped &&
          Object.entries(grouped).map(([date, items]) => {
            const days = Math.ceil((new Date(date).getTime() - Date.now()) / (86400 * 1000));
            const urgent = days <= 7;
            return (
              <div
                key={date}
                className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg"
              >
                <div className="flex items-baseline justify-between mb-sm">
                  <h2 className="text-h3 font-h3 text-text-primary">{date}</h2>
                  <span
                    className={`text-caption ${urgent ? "text-status-failed-text font-medium" : "text-text-muted"}`}
                  >
                    {days} day{days === 1 ? "" : "s"} from now
                  </span>
                </div>
                <ul className="divide-y divide-border-base">
                  {items.map((s) => (
                    <li key={s.id} className="flex justify-between items-center py-sm">
                      <div>
                        <div className="font-medium text-body text-text-primary">
                          {s.subscriptionType}
                        </div>
                        <div className="text-caption text-text-muted">
                          {s.entityType} · {s.entityId.slice(0, 8)} · {s.seatsPurchased} seats
                        </div>
                      </div>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
                          s.entityType === "admin_account"
                            ? "bg-info-bg text-status-pending-text border-info/20"
                            : "bg-success-bg text-status-active-text border-success/20"
                        }`}
                      >
                        {s.entityType}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
      </div>
      {list.isLoading && (
        <div className="py-xl text-center text-text-muted">Loading...</div>
      )}
      {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
        <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-xl text-center text-text-muted">
          No upcoming renewals.
        </div>
      )}
    </div>
  );
}
