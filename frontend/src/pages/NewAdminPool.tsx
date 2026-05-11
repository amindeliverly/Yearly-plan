import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { admins } from "../api/endpoints";

export default function NewAdminPool() {
  const navigate = useNavigate();
  const [form, setForm] = useState({
    displayName: "",
    primaryEmail: "",
    domain: "",
    impersonationEmail: "",
    customerId: "",
    totalLicenses: 20,
    skuId: "",
    notes: "",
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
        // Auto-fill domain, primary email, customer ID, and a default display name
        setForm((f) => ({
          ...f,
          domain: f.domain || data.customerDomain || "",
          primaryEmail: f.primaryEmail || f.impersonationEmail,
          customerId: f.customerId || data.customerId || "",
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
        ...form,
        customerId: form.customerId || undefined,
        notes: form.notes || undefined,
        skuId: form.skuId || undefined,
        totalLicenses: Number(form.totalLicenses),
      }),
    onSuccess: async (admin) => {
      try {
        await admins.verifyAndSync(admin.id);
      } catch {
        // ignore — admin saved, just sync didn't work
      }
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
    <div className="flex flex-col gap-lg max-w-2xl">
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

        <div className="grid grid-cols-2 gap-4">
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
              Usually same as super-admin email above.
            </p>
          </div>
          <div>
            <label className="label">Domain *</label>
            <input
              className="input"
              required
              placeholder="yourpool.com"
              value={form.domain}
              onChange={(e) => setForm({ ...form, domain: e.target.value })}
            />
            <p className="text-caption text-text-muted mt-1">
              Workspace's primary domain.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Total seats purchased *</label>
            <input
              className="input"
              type="number"
              min={0}
              value={form.totalLicenses}
              onChange={(e) =>
                setForm({ ...form, totalLicenses: Number(e.target.value) })
              }
            />
            <p className="text-caption text-text-muted mt-1">
              <strong>Total seats you purchased</strong> on this Workspace (not "free" — total).
              After saving, the system will call Google to count how many are <em>already in use</em>
              {" "}and compute Free = Total − Used.
            </p>
          </div>
          <div>
            <label className="label">Customer ID</label>
            <input
              className="input"
              placeholder="(auto-filled by Verify)"
              value={form.customerId}
              onChange={(e) => setForm({ ...form, customerId: e.target.value })}
            />
          </div>
        </div>

        <div>
          <label className="label">Workspace SKU (optional override)</label>
          <select
            className="input"
            value={form.skuId}
            onChange={(e) => setForm({ ...form, skuId: e.target.value })}
          >
            <option value="">Use system default</option>
            <option value="1010020027">Business Starter (1010020027)</option>
            <option value="1010020026">Business Standard (1010020026)</option>
            <option value="1010020025">Business Plus (1010020025)</option>
            <option value="1010020028">Enterprise Standard (1010020028)</option>
            <option value="1010020029">Enterprise Plus (1010020029)</option>
            <option value="Google-Apps-For-Business">G Suite Basic (legacy)</option>
            <option value="Google-Apps-Unlimited">G Suite Business (legacy)</option>
          </select>
          <p className="text-caption text-text-muted mt-1">
            Leave as "Use system default" unless this pool has a different Workspace plan than the global default.
          </p>
        </div>

        <div>
          <label className="label">Notes</label>
          <textarea
            className="input"
            rows={2}
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
          />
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
