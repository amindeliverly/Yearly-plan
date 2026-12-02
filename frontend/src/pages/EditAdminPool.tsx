import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { admins } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot from "../components/StatusDot";

const OPTIONAL = <span className="font-normal text-text-muted">(optional)</span>;
const HELP = "mt-1.5 text-caption text-text-muted";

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
        displayName: admin.data.displayName,
        impersonationEmail: admin.data.impersonationEmail,
        projectName: admin.data.projectName ?? "",
        projectSheet: admin.data.projectSheet ?? "",
        password: "",
        provider: admin.data.provider ?? "",
        adminCreatedAt: admin.data.adminCreatedAt ? admin.data.adminCreatedAt.slice(0, 10) : "",
        totalLicenses: admin.data.totalLicenses,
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

  // Browser-automation credentials — saved independently of the main form.
  const [creds, setCreds] = useState({ consoleEmail: "", recoveryEmail: "", consolePassword: "" });
  const [credSaved, setCredSaved] = useState(false);
  useEffect(() => {
    if (admin.data) {
      setCreds({
        consoleEmail: admin.data.consoleEmail ?? "",
        recoveryEmail: admin.data.recoveryEmail ?? "",
        consolePassword: "",
      });
    }
  }, [admin.data]);
  const credSave = useMutation({
    mutationFn: () =>
      admins.update(id!, {
        consoleEmail: creds.consoleEmail.trim(),
        recoveryEmail: creds.recoveryEmail.trim(),
        ...(creds.consolePassword.trim() ? { consolePassword: creds.consolePassword.trim() } : {}),
      }),
    onSuccess: () => {
      setCredSaved(true);
      setCreds((c) => ({ ...c, consolePassword: "" }));
      qc.invalidateQueries({ queryKey: ["admin-pool", id] });
      setTimeout(() => setCredSaved(false), 2000);
    },
    onError: (err: { response?: { data?: { message?: string } }; message: string }) =>
      setError(err.response?.data?.message ?? err.message),
  });

  if (admin.isLoading) return <div className="py-10 text-body text-text-muted">Loading pool…</div>;
  if (!admin.data) return <div className="py-10 text-body text-text-muted">Pool not found</div>;

  return (
    <div className="max-w-3xl">
      <PageHeader
        back={{ to: "/admin-pools", label: "Admin pools" }}
        title={`Edit ${admin.data.displayName}`}
        subtitle="Pool settings, and the sign-in the browser automation uses"
      />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          save.mutate();
        }}
        className="card flex flex-col gap-5"
      >
        <h2 className="text-h3 text-text-primary">Pool settings</h2>

        {error && (
          <div className="rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
            {error}
          </div>
        )}

        <div>
          <dl className="grid grid-cols-2 gap-4">
            <div>
              <dt className="text-label text-text-secondary">Domain</dt>
              <dd className="mt-1 font-mono text-body text-text-primary">{admin.data.domain}</dd>
            </div>
            <div>
              <dt className="text-label text-text-secondary">Primary email</dt>
              <dd className="mt-1 font-mono text-body text-text-primary">{admin.data.primaryEmail}</dd>
            </div>
          </dl>
          <p className={HELP}>Domain and primary email cannot be changed</p>
        </div>

        <div className="border-t border-border-base" />

        <div>
          <label htmlFor="ep-display" className="label">
            Display name
            <span className="req" aria-hidden>*</span>
          </label>
          <input
            id="ep-display"
            className="input"
            required
            value={form.displayName}
            onChange={(e) => setForm({ ...form, displayName: e.target.value })}
          />
        </div>

        <div>
          <label htmlFor="ep-impersonation" className="label">
            Impersonation email
            <span className="req" aria-hidden>*</span>
          </label>
          <input
            id="ep-impersonation"
            className="input"
            type="email"
            required
            value={form.impersonationEmail}
            onChange={(e) => setForm({ ...form, impersonationEmail: e.target.value })}
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="ep-project" className="label">
              Project name
            </label>
            <input
              id="ep-project"
              className="input"
              placeholder="Acme Onboarding"
              value={form.projectName}
              onChange={(e) => setForm({ ...form, projectName: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="ep-provider" className="label">
              Provider
            </label>
            <input
              id="ep-provider"
              className="input"
              placeholder="Who you bought this admin from"
              value={form.provider}
              onChange={(e) => setForm({ ...form, provider: e.target.value })}
            />
          </div>
        </div>

        <div>
          <label htmlFor="ep-sheet" className="label">
            Project sheet URL
          </label>
          <input
            id="ep-sheet"
            className="input"
            type="url"
            placeholder="https://docs.google.com/spreadsheets/d/…"
            value={form.projectSheet}
            onChange={(e) => setForm({ ...form, projectSheet: e.target.value })}
          />
        </div>

        <div className="grid grid-cols-3 gap-4">
          <div>
            <label htmlFor="ep-seats" className="label">
              Total licenses
              <span className="req" aria-hidden>*</span>
            </label>
            <input
              id="ep-seats"
              className="input tabular-nums"
              type="number"
              min={0}
              required
              value={form.totalLicenses}
              onChange={(e) => setForm({ ...form, totalLicenses: Number(e.target.value) })}
            />
          </div>
          <div>
            <label htmlFor="ep-created" className="label">
              Admin creation date
            </label>
            <input
              id="ep-created"
              className="input"
              type="date"
              value={form.adminCreatedAt}
              onChange={(e) => setForm({ ...form, adminCreatedAt: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="ep-status" className="label">
              Status
            </label>
            <select
              id="ep-status"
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
          <label htmlFor="ep-password" className="label">
            Password
          </label>
          <input
            id="ep-password"
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder="Leave blank to keep the current password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
          />
          <p className={HELP}>Only admins and super admins can reveal the stored password</p>
        </div>

        <div className="flex justify-end gap-2 border-t border-border-base pt-5">
          <Link to="/admin-pools" className="btn-secondary">
            Cancel
          </Link>
          <button className="btn-primary" disabled={save.isPending}>
            {save.isPending && <span className="material-symbols-outlined spinner">progress_activity</span>}
            {save.isPending ? "Saving…" : "Save changes"}
          </button>
        </div>
      </form>

      <section className="card mt-6 flex flex-col gap-5">
        <div>
          <h2 className="text-h3 text-text-primary">Browser sign-in</h2>
          <p className="mt-1 text-[13px] leading-5 text-text-secondary">
            Used to sign in to the Google Admin console for the primary-domain swap when a client
            cancels. The login email and password default to the impersonation email and the stored
            password above; fill these in only to override them. The console password is write-only.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="ep-console-email" className="label">
              Console login email {OPTIONAL}
            </label>
            <input
              id="ep-console-email"
              className="input"
              placeholder="Defaults to the impersonation email"
              value={creds.consoleEmail}
              onChange={(e) => setCreds({ ...creds, consoleEmail: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="ep-recovery" className="label">
              Recovery email
            </label>
            <input
              id="ep-recovery"
              className="input"
              placeholder="For Google's verify-it's-you checks"
              value={creds.recoveryEmail}
              onChange={(e) => setCreds({ ...creds, recoveryEmail: e.target.value })}
            />
          </div>
        </div>
        <div>
          <label htmlFor="ep-console-password" className="label">
            Console password {OPTIONAL}
          </label>
          <input
            id="ep-console-password"
            type="password"
            autoComplete="new-password"
            className="input"
            placeholder="Leave blank to use the stored account password"
            value={creds.consolePassword}
            onChange={(e) => setCreds({ ...creds, consolePassword: e.target.value })}
          />
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setError(null);
              credSave.mutate();
            }}
            disabled={credSave.isPending}
          >
            {credSave.isPending ? "Saving…" : "Save sign-in details"}
          </button>
          {credSaved && (
            <StatusDot tone="success" className="text-text-secondary">
              Saved
            </StatusDot>
          )}
        </div>
      </section>
    </div>
  );
}
