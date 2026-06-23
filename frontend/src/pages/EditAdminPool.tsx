import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { admins } from "../api/endpoints";

export default function EditAdminPool() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const admin = useQuery({
    queryKey: ["admin-pool", id],
    queryFn: () => admins.get(id!),
  });

  const [form, setForm] = useState({
    displayName: "",
    impersonationEmail: "",
    projectName: "",
    projectSheet: "",
    password: "",
    provider: "",
    adminCreatedAt: "",
    totalLicenses: 20,
    status: "active" as "active" | "suspended" | "decommissioned",
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (admin.data) {
      setForm({
        displayName: admin.data.display_name,
        impersonationEmail: admin.data.impersonation_email,
        projectName: admin.data.project_name ?? "",
        projectSheet: admin.data.project_sheet ?? "",
        password: "",
        provider: admin.data.provider ?? "",
        adminCreatedAt: admin.data.admin_created_at
          ? admin.data.admin_created_at.slice(0, 10)
          : "",
        totalLicenses: admin.data.total_licenses,
        status: admin.data.status,
      });
    }
  }, [admin.data]);

  const save = useMutation({
    mutationFn: () =>
      admins.update(id!, {
        displayName: form.displayName,
        impersonationEmail: form.impersonationEmail,
        projectName: form.projectName,
        projectSheet: form.projectSheet,
        provider: form.provider,
        adminCreatedAt: form.adminCreatedAt,
        // only send password when the field was filled in (blank keeps existing)
        password: form.password || undefined,
        totalLicenses: Number(form.totalLicenses),
        status: form.status,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
      navigate("/admin-pools");
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
    },
  });

  if (admin.isLoading) return <div className="text-text-muted">Loading...</div>;
  if (!admin.data) return <div className="text-text-muted">Not found</div>;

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
          Edit: {admin.data.display_name}
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Domain: <code className="font-mono text-text-primary">{admin.data.domain}</code> · Primary email:{" "}
          <code className="font-mono text-text-primary">{admin.data.primary_email}</code>
        </p>
        <p className="text-caption text-text-muted">
          (Domain and primary email cannot be changed.)
        </p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          save.mutate();
        }}
        className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md"
      >
        {error && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">
            {error}
          </div>
        )}

        <div>
          <label className="label">Display name</label>
          <input
            className="input"
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
          />
        </div>

        <div>
          <label className="label">Impersonation email</label>
          <input
            className="input"
            type="email"
            value={form.impersonationEmail}
            onChange={(e) => setForm({ ...form, impersonationEmail: e.target.value })}
          />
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
        </div>

        <div className="grid grid-cols-3 gap-4">
          <div>
            <label className="label">Total licenses</label>
            <input
              className="input"
              type="number"
              min={0}
              value={form.totalLicenses}
              onChange={(e) => setForm({ ...form, totalLicenses: Number(e.target.value) })}
            />
          </div>
          <div>
            <label className="label">Admin creation date</label>
            <input
              className="input"
              type="date"
              value={form.adminCreatedAt}
              onChange={(e) => setForm({ ...form, adminCreatedAt: e.target.value })}
            />
          </div>
          <div>
            <label className="label">Status</label>
            <select
              className="input"
              value={form.status}
              onChange={(e) => setForm({ ...form, status: e.target.value as never })}
            >
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="decommissioned">Decommissioned</option>
            </select>
          </div>
        </div>

        <div>
          <label className="label">Password</label>
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="Leave blank to keep current password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
          <p className="text-caption text-text-muted mt-1">
            Only <strong>Admin</strong> and <strong>Super Admin</strong> can reveal the stored password.
          </p>
        </div>

        <div className="flex justify-end gap-sm pt-md border-t border-border-base">
          <Link to="/admin-pools" className="btn-secondary">
            Cancel
          </Link>
          <button className="btn-primary" disabled={save.isPending}>
            <span className={`material-symbols-outlined text-[18px] ${save.isPending ? "spinner" : ""}`}>
              save
            </span>
            {save.isPending ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </form>
    </div>
  );
}
