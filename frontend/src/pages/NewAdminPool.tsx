import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { admins } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot from "../components/StatusDot";

const OPTIONAL = <span className="font-normal text-text-muted">(optional)</span>;
const HELP = "mt-1.5 text-caption text-text-muted";

export default function NewAdminPool() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [form, setForm] = useState({
    displayName: "",
    primaryEmail: "",
    impersonationEmail: "",
    projectName: "",
    projectSheet: "",
    password: "",
    provider: "",
    adminCreatedAt: "",
    recoveryEmail: "",
    totalLicenses: 20,
  });
  const [verifyResult, setVerifyResult] = useState<
    { ok: true; customerId?: string; customerDomain?: string }
    | { ok: false; error: string; hint?: string }
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  const verify = useMutation({
    mutationFn: () => admins.verify(form.impersonationEmail),
    onSuccess: (data) => {
      setVerifyResult(data as never);
      if (data.ok) {
        // Auto-fill primary email + a default display name (domain is derived from the email)
        setForm((f) => ({
          ...f,
          primaryEmail: f.primaryEmail || f.impersonationEmail,
          displayName: f.displayName || `Pool — ${data.customerDomain ?? f.impersonationEmail}`,
        }));
      }
    },
    onError: (err: { response?: { data?: { error?: string; hint?: string } }; message: string }) => {
      setVerifyResult({
        ok: false,
        error: err.response?.data?.error ?? err.message,
        hint: err.response?.data?.hint,
      });
    },
  });

  const create = useMutation({
    mutationFn: () =>
      admins.create({
        displayName: form.displayName,
        primaryEmail: form.primaryEmail,
        impersonationEmail: form.impersonationEmail,
        projectName: form.projectName || undefined,
        projectSheet: form.projectSheet || undefined,
        password: form.password || undefined,
        provider: form.provider || undefined,
        adminCreatedAt: form.adminCreatedAt || undefined,
        recoveryEmail: form.recoveryEmail.trim() || undefined,
        totalLicenses: Number(form.totalLicenses),
      }),
    onSuccess: async (admin) => {
      try {
        await admins.verifyAndSync(admin.id);
      } catch {
        // ignore — admin saved, just sync didn't work
      }
      // Show the new pool (and its access status from the sync) right away.
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
      qc.invalidateQueries({ queryKey: ["pool-audit-summary"] });
      navigate("/admin-pools");
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
    },
  });

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    create.mutate();
  };

  return (
    <div className="max-w-3xl">
      <PageHeader
        back={{ to: "/admin-pools", label: "Admin pools" }}
        title="Add admin pool"
        subtitle="Verify the workspace's super admin first; the other fields fill in from Google"
      />

      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        {error && (
          <div className="rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
            {error}
          </div>
        )}

        <section className="card">
          <h2 className="text-h3 text-text-primary">Google access</h2>
          <p className="mt-1 text-[13px] leading-5 text-text-secondary">
            The service account acts in the workspace by impersonating its super admin through
            domain-wide delegation (DWD)
          </p>
          <div className="mt-4">
            <label htmlFor="np-impersonation" className="label">
              Super-admin email
              <span className="req" aria-hidden>*</span>
            </label>
            <div className="flex gap-2">
              <input
                id="np-impersonation"
                className="input flex-1"
                type="email"
                required
                placeholder="admin@yourpool.com"
                value={form.impersonationEmail}
                onChange={(e) => {
                  setForm({ ...form, impersonationEmail: e.target.value });
                  setVerifyResult(null);
                }}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={!form.impersonationEmail || verify.isPending}
                onClick={() => verify.mutate()}
              >
                {verify.isPending ? "Verifying…" : "Verify DWD"}
              </button>
            </div>
            {verifyResult?.ok && (
              <div className="mt-3 rounded-lg border border-success/20 bg-success-bg px-3 py-2.5">
                <StatusDot tone="success" className="text-body font-medium text-text-primary">
                  DWD works{verifyResult.customerDomain && ` for ${verifyResult.customerDomain}`}
                </StatusDot>
                <div className="mt-0.5 pl-3 text-[13px] text-text-secondary">
                  Customer ID <span className="font-mono text-text-primary">{verifyResult.customerId}</span>
                  . The fields below were filled in.
                </div>
              </div>
            )}
            {verifyResult && !verifyResult.ok && (
              <div className="mt-3 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5">
                <StatusDot tone="danger" className="!whitespace-normal text-body text-status-failed-text">
                  {verifyResult.error}
                </StatusDot>
                {verifyResult.hint && (
                  <div className="mt-0.5 pl-3 text-[13px] text-text-secondary">{verifyResult.hint}</div>
                )}
              </div>
            )}
          </div>
        </section>

        <section className="card flex flex-col gap-5">
          <h2 className="text-h3 text-text-primary">Pool details</h2>

          <div>
            <label htmlFor="np-display" className="label">
              Display name
              <span className="req" aria-hidden>*</span>
            </label>
            <input
              id="np-display"
              className="input"
              required
              placeholder="Pool-042"
              value={form.displayName}
              onChange={(e) => setForm({ ...form, displayName: e.target.value })}
            />
            <p className={HELP}>For your own reference; it is not sent to Google</p>
          </div>

          <div>
            <label htmlFor="np-primary" className="label">
              Primary email
              <span className="req" aria-hidden>*</span>
            </label>
            <input
              id="np-primary"
              className="input"
              type="email"
              required
              placeholder="admin@yourpool.com"
              value={form.primaryEmail}
              onChange={(e) => setForm({ ...form, primaryEmail: e.target.value })}
            />
            <p className={HELP}>
              Usually the same as the super-admin email; the pool's domain is taken from it
            </p>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="np-project" className="label">
                Project name {OPTIONAL}
              </label>
              <input
                id="np-project"
                className="input"
                placeholder="Acme Onboarding"
                value={form.projectName}
                onChange={(e) => setForm({ ...form, projectName: e.target.value })}
              />
              <p className={HELP}>The project this pool is used in</p>
            </div>
            <div>
              <label htmlFor="np-provider" className="label">
                Provider {OPTIONAL}
              </label>
              <input
                id="np-provider"
                className="input"
                placeholder="Who you bought this admin from"
                value={form.provider}
                onChange={(e) => setForm({ ...form, provider: e.target.value })}
              />
            </div>
          </div>

          <div>
            <label htmlFor="np-sheet" className="label">
              Project sheet URL {OPTIONAL}
            </label>
            <input
              id="np-sheet"
              className="input"
              type="url"
              placeholder="https://docs.google.com/spreadsheets/d/…"
              value={form.projectSheet}
              onChange={(e) => setForm({ ...form, projectSheet: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="np-seats" className="label">
                Total seats purchased
                <span className="req" aria-hidden>*</span>
              </label>
              <input
                id="np-seats"
                className="input tabular-nums"
                type="number"
                min={0}
                required
                value={form.totalLicenses}
                onChange={(e) => setForm({ ...form, totalLicenses: Number(e.target.value) })}
              />
              <p className={HELP}>
                Seats bought for this workspace. After saving, the system reads it in Google and records
                the users already in it; the rest are free.
              </p>
            </div>
            <div>
              <label htmlFor="np-created" className="label">
                Admin creation date {OPTIONAL}
              </label>
              <input
                id="np-created"
                className="input"
                type="date"
                value={form.adminCreatedAt}
                onChange={(e) => setForm({ ...form, adminCreatedAt: e.target.value })}
              />
              <p className={HELP}>When this admin was created or bought</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="np-password" className="label">
                Password {OPTIONAL}
              </label>
              <input
                id="np-password"
                className="input"
                type="password"
                autoComplete="new-password"
                placeholder="Admin account password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
              />
              <p className={HELP}>Stored for reference; only admins and super admins can reveal it</p>
            </div>
            <div>
              <label htmlFor="np-recovery" className="label">
                Recovery email {OPTIONAL}
              </label>
              <input
                id="np-recovery"
                className="input"
                type="email"
                autoComplete="off"
                placeholder="recovery@example.com"
                value={form.recoveryEmail}
                onChange={(e) => setForm({ ...form, recoveryEmail: e.target.value })}
              />
              <p className={HELP}>
                Google may ask for it when our admin signs in during a primary-domain swap
              </p>
            </div>
          </div>
        </section>

        <div className="flex justify-end gap-2">
          <Link to="/admin-pools" className="btn-secondary">
            Cancel
          </Link>
          <button type="submit" className="btn-primary" disabled={create.isPending}>
            {create.isPending && <span className="material-symbols-outlined spinner">progress_activity</span>}
            {create.isPending ? "Creating…" : "Create admin pool"}
          </button>
        </div>
      </form>
    </div>
  );
}
