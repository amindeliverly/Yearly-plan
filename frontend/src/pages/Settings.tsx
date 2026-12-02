import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { settings } from "../api/endpoints";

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
    <div className="flex flex-col gap-lg max-w-2xl">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">Settings</h1>
        <p className="text-body text-text-secondary mt-1">
          Operator-tunable values for the cancellation, rotation &amp; verification lifecycle.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
        <h2 className="text-h3 font-h3 text-text-primary">Cancellation grace period</h2>
        <div>
          <label className="label">Grace period (days)</label>
          <p className="text-caption text-text-muted mb-sm">
            When a client cancels, their account is suspended (data retained). After this many days
            the system permanently deletes their users/domains and frees the pool. Set{" "}
            <span className="font-mono">0</span> to delete immediately.
          </p>
          <input
            type="number"
            min={0}
            className="input max-w-[160px]"
            value={graceDays}
            onChange={(e) => setGraceDays(e.target.value)}
          />
        </div>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
        <h2 className="text-h3 font-h3 text-text-primary">Migration workers</h2>
        <div>
          <label className="label">Concurrent browser workers</label>
          <p className="text-caption text-text-muted mb-sm">
            How many primary-domain recycles (headed Chrome sessions) run at once. Bounded by the
            server's RAM/CPU — raise this after scaling the VPS. Applies live, no restart needed.
          </p>
          <input
            type="number"
            min={1}
            max={32}
            className="input max-w-[160px]"
            value={concurrency}
            onChange={(e) => setConcurrency(e.target.value)}
          />
        </div>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
        <h2 className="text-h3 font-h3 text-text-primary">Cloudflare (DNS automation)</h2>
        <p className="text-caption text-text-muted">
          Used to auto-add Google domain-verification TXT records so domain provisioning runs fully
          headless. The key is stored write-only and never shown again.
        </p>
        <div>
          <label className="label">Account email (X-Auth-Email)</label>
          <input
            className="input"
            placeholder="tool@yourdomain.com"
            value={cfEmail}
            onChange={(e) => setCfEmail(e.target.value)}
          />
        </div>
        <div>
          <label className="label">
            Global API Key{" "}
            {cfKeySet && <span className="text-status-active-text">— set ✓</span>}
          </label>
          <input
            type="password"
            className="input"
            autoComplete="new-password"
            placeholder={cfKeySet ? "•••••••• (leave blank to keep current)" : "paste key"}
            value={cfKey}
            onChange={(e) => setCfKey(e.target.value)}
          />
        </div>
      </div>

      {error && <div className="text-caption text-status-failed-text">{error}</div>}
      <div className="flex items-center gap-sm">
        <button className="btn-primary" onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending ? "Saving..." : "Save settings"}
        </button>
        {saved && <span className="text-caption text-status-active-text">Saved ✓</span>}
      </div>
    </div>
  );
}
