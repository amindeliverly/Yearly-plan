import { useQuery } from "@tanstack/react-query";
import { subscriptions } from "../api/endpoints";

export default function Renewals() {
  const list = useQuery({
    queryKey: ["subscriptions", "upcoming"],
    queryFn: () => subscriptions.list({ upcomingDays: 90, limit: 500 }),
  });

  const grouped = list.data?.items.reduce((acc, s) => {
    const date = s.renewalDate.slice(0, 10);
    (acc[date] ??= []).push(s);
    return acc;
  }, {} as Record<string, typeof list.data.items>);

  return (
    <div>
      <h1 className="text-2xl font-semibold mb-6">Upcoming Renewals (90 days)</h1>
      <div className="space-y-4">
        {grouped &&
          Object.entries(grouped).map(([date, items]) => {
            const days = Math.ceil((new Date(date).getTime() - Date.now()) / (86400 * 1000));
            return (
              <div key={date} className="card">
                <div className="flex items-baseline justify-between mb-2">
                  <h2 className="text-lg font-semibold">{date}</h2>
                  <span className="text-xs text-slate-500">{days} days from now</span>
                </div>
                <ul className="text-sm space-y-2">
                  {items.map((s) => (
                    <li key={s.id} className="flex justify-between border-t border-slate-100 pt-2">
                      <div>
                        <div className="font-medium">{s.subscriptionType}</div>
                        <div className="text-xs text-slate-500">
                          {s.entityType} · {s.entityId.slice(0, 8)} · {s.seatsPurchased} seats
                        </div>
                      </div>
                      <span
                        className={`badge ${
                          s.entityType === "admin_account"
                            ? "bg-purple-100 text-purple-700"
                            : "bg-blue-100 text-blue-700"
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
      {list.isLoading && <div className="py-8 text-center text-slate-500">Loading...</div>}
      {!list.isLoading && (list.data?.items.length ?? 0) === 0 && (
        <div className="card text-center text-slate-500">No upcoming renewals.</div>
      )}
    </div>
  );
}
