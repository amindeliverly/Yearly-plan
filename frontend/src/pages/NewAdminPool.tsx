import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { admins } from "../api/endpoints";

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
    <div className="flex flex-col gap-md max-w-4xl">
      <Link
        to="/admin-pools"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to admin pools
      </Link>
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Add Admin Pool
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Step 1: enter the workspace's super-admin email and click <strong>Verify DWD</strong>.
          The other fields will auto-fill from the API response.
        </p>
      </div>

      <form
        onSubmit={onSubmit}
        className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md"
      >
        {error && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
            {error}
          </div>
        )}

        <div>
          <label className="label">Super-admin email (used for impersonation) *</label>
          <div className="flex gap-2">
            <input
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
              {verify.isPending ? "Verifying..." : "Verify DWD"}
            </button>
          </div>
          <p className="text-caption text-text-muted mt-1">
            This is the workspace's super-admin email. The service account will impersonate this user via DWD.
          </p>
          {verifyResult?.ok && (
            <div className="bg-success-bg border border-success/20 text-status-active-text text-body p-md rounded-lg mt-sm flex items-start gap-sm">
              <span className="material-symbols-outlined text-[18px] mt-0.5">check_circle</span>
              <div>
                DWD working. Customer ID:{" "}
                <code className="font-mono">{verifyResult.customerId}</code>
                {verifyResult.customerDomain && ` · domain: ${verifyResult.customerDomain}`}
                <div className="text-caption mt-1">Other fields below have been auto-filled.</div>
              </div>
            </div>
          )}
          {verifyResult && !verifyResult.ok && (
            <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg mt-sm flex items-start gap-sm">
              <span className="material-symbols-outlined text-[18px] mt-0.5">cancel</span>
              <div>
                {verifyResult.error}
                {verifyResult.hint && (
                  <div className="text-caption mt-1 opacity-80">{verifyResult.hint}</div>
                )}
              </div>
            </div>
          )}
        </div>

        <hr className="border-border-base" />

        <div>
          <label className="label">Display name *</label>
          <input
            className="input"
            required
            placeholder="e.g. Pool-042"
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
          />
          <p className="text-caption text-text-muted mt-1">
            Internal label — for your own reference (won't be sent to Google).
          </p>
        </div>

        <div>
          <label className="label">Primary email *</label>
          <input
            className="input"
            type="email"
            required
            placeholder="admin@yourpool.com"
            value={form.primaryEmail}
            onChange={(e) => setForm({ ...form, primaryEmail: e.target.value })}
          />
          <p className="text-caption text-text-muted mt-1">
            Usually same as the super-admin email above. The <strong>domain is derived from this</strong> automatically.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Project name</label>
            <input
              className="input"
              placeholder="e.g. Acme Onboarding"
              value={form.projectName}
              onChange={(e) => setForm({ ...form, projectName: e.target.value })}
            />
            <p className="text-caption text-text-muted mt-1">Which project this admin is used in.</p>
          </div>
          <div>
            <label className="label">Provider</label>
            <input
              className="input"
              placeholder="Who you bought this admin from"
              value={form.provider}
              onChange={(e) => setForm({ ...form, provider: e.target.value })}
            />
          </div>
        </div>

        <div>
          <label className="label">Project sheet (URL)</label>
          <input
            className="input"
            type="url"
            placeholder="https://docs.google.com/spreadsheets/d/…"
            value={form.projectSheet}
            onChange={(e) => setForm({ ...form, projectSheet: e.target.value })}
          />
          <p className="text-caption text-text-muted mt-1">Link to this project's sheet (optional).</p>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Total seats purchased *</label>
            <input
              className="input"
              type="number"
              min={0}
              value={form.totalLicenses}
              onChange={(e) => setForm({ ...form, totalLicenses: Number(e.target.value) })}
            />
            <p className="text-caption text-text-muted mt-1">
              Total seats on this Workspace. After saving, the system counts how many are already used.
            </p>
          </div>
          <div>
            <label className="label">Admin creation date</label>
            <input
              className="input"
              type="date"
              value={form.adminCreatedAt}
              onChange={(e) => setForm({ ...form, adminCreatedAt: e.target.value })}
            />
            <p className="text-caption text-text-muted mt-1">When this admin was created / purchased.</p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Password</label>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              placeholder="Admin account password"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            <p className="text-caption text-text-muted mt-1">
              Stored for your reference — only <strong>Admin</strong> and <strong>Super Admin</strong> can reveal it later.
            </p>
          </div>
          <div>
            <label className="label">Recovery email</label>
            <input
              className="input"
              type="email"
              autoComplete="off"
              placeholder="recovery@example.com"
              value={form.recoveryEmail}
              onChange={(e) => setForm({ ...form, recoveryEmail: e.target.value })}
            />
            <p className="text-caption text-text-muted mt-1">
              Google may ask for it when our admin signs in during a primary-domain swap.
            </p>
          </div>
        </div>

        <div className="flex justify-end gap-sm pt-md border-t border-border-base">
          <Link to="/admin-pools" className="btn-secondary">
            Cancel
          </Link>
          <button type="submit" className="btn-primary" disabled={create.isPending}>
            <span className={`material-symbols-outlined text-[18px] ${create.isPending ? "spinner" : ""}`}>
              add_circle
            </span>
            {create.isPending ? "Creating..." : "Create Admin Pool"}
          </button>
        </div>
      </form>
    </div>
  );
}
