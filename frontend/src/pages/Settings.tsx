import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { settings } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot from "../components/StatusDot";

export default function Settings() {
  const qc = useQueryClient();
  const [graceDays, setGraceDays] = useState("");
  const [concurrency, setConcurrency] = useState("");
  const [cfEmail, setCfEmail] = useState("");
  const [cfKey, setCfKey] = useState("");
  const [cfKeySet, setCfKeySet] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const q = useQuery({ queryKey: ["settings"], queryFn: () => settings.get() });

  useEffect(() => {
    if (!q.data) return;
    if (q.data.cancel_grace_days !== undefined) setGraceDays(String(q.data.cancel_grace_days));
    if (q.data.migration_concurrency !== undefined) setConcurrency(String(q.data.migration_concurrency));
    if (q.data.cloudflare_api_email !== undefined) setCfEmail(q.data.cloudflare_api_email);
    setCfKeySet(q.data.cloudflare_api_key === "__set__");
  }, [q.data]);

  const save = useMutation({
    mutationFn: () =>
      settings.update({
        cancel_grace_days: Number(graceDays),
        migration_concurrency: Number(concurrency),
        cloudflare_api_email: cfEmail.trim(),
        ...(cfKey.trim() ? { cloudflare_api_key: cfKey.trim() } : {}),
      }),
    onSuccess: () => {
      setSaved(true);
      setError(null);
      setCfKey("");
      qc.invalidateQueries({ queryKey: ["settings"] });
      setTimeout(() => setSaved(false), 2000);
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setError(err.response?.data?.message ?? err.message),
  });

  return (
    <div className="max-w-2xl">
      <PageHeader
        title="Settings"
        subtitle="Timing and limits for cancellation, pool recycling and domain verification"
      />

      <div className="flex flex-col gap-4">
        <section className="card">
          <h2 className="text-h3 text-text-primary">Cancellation grace period</h2>
          <p className="mt-1 text-[13px] leading-5 text-text-secondary">
            When a client cancels, their account is suspended and the data is kept. After this many
            days the system deletes their users and domains for good and frees the pool. Set{" "}
            <span className="font-mono text-text-primary">0</span> to delete right away.
          </p>
          <div className="mt-4">
            <label htmlFor="grace-days" className="label">
              Days before deletion
            </label>
            <input
              id="grace-days"
              type="number"
              min={0}
              className="input w-40 tabular-nums"
              value={graceDays}
              onChange={(e) => setGraceDays(e.target.value)}
            />
          </div>
        </section>

        <section className="card">
          <h2 className="text-h3 text-text-primary">Migration workers</h2>
          <p className="mt-1 text-[13px] leading-5 text-text-secondary">
            How many primary-domain recycles (headed Chrome sessions) run at the same time. The
            server's memory and CPU set the limit, so raise it after scaling the VPS. Changes apply
            right away, without a restart.
          </p>
          <div className="mt-4">
            <label htmlFor="concurrency" className="label">
              Browser workers at once
            </label>
            <input
              id="concurrency"
              type="number"
              min={1}
              max={32}
              className="input w-40 tabular-nums"
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
            />
          </div>
        </section>

        <section className="card">
          <h2 className="text-h3 text-text-primary">Cloudflare DNS</h2>
          <p className="mt-1 text-[13px] leading-5 text-text-secondary">
            Adds Google's domain-verification TXT records automatically, so domain setup runs without
            manual steps. The key is stored write-only and never shown again.
          </p>
          <div className="mt-4 flex flex-col gap-4">
            <div>
              <label htmlFor="cf-email" className="label">
                Account email (X-Auth-Email)
              </label>
              <input
                id="cf-email"
                className="input"
                placeholder="tool@yourdomain.com"
                value={cfEmail}
                onChange={(e) => setCfEmail(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="cf-key" className="label flex items-center justify-between">
                Global API key
                {cfKeySet && (
                  <StatusDot tone="success" className="font-normal text-text-secondary">
                    Stored
                  </StatusDot>
                )}
              </label>
              <input
                id="cf-key"
                type="password"
                className="input"
                autoComplete="new-password"
                placeholder={cfKeySet ? "Leave blank to keep the stored key" : "Paste the key"}
                value={cfKey}
                onChange={(e) => setCfKey(e.target.value)}
              />
            </div>
          </div>
        </section>
      </div>

      {error && (
        <div className="mt-4 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
          {error}
        </div>
      )}
      <div className="mt-6 flex items-center gap-3">
        <button className="btn-primary" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save settings"}
        </button>
        {saved && (
          <StatusDot tone="success" className="text-text-secondary">
            Saved
          </StatusDot>
        )}
      </div>
    </div>
  );
}
