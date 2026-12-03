import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { admins } from "../api/endpoints";
import type { PoolType, VerifyAdminResult } from "../api/types";
import PageHeader from "../components/PageHeader";
import StatusDot, { DOT_CLASS } from "../components/StatusDot";

const OPTIONAL = <span className="font-normal text-text-muted">(optional)</span>;
/** A field a client's own workspace needs when its client cancels (the browser step). */
const NEEDED_FOR_CANCEL = <span className="font-normal text-text-muted">(needed when the client cancels)</span>;
const HELP = "mt-1.5 text-caption text-text-muted";

/**
 * The two pool types (lib/poolIdentity.ts), as staff choose one after Verify DWD: the
 * title and one line on what the system then does with the pool.
 */
const POOL_TYPE_OPTIONS: Array<{ value: PoolType; name: string; title: string; detail: string }> = [
  {
    value: "ours",
    name: "Ours",
    title: "our own sub-domain, ready for a new client",
    detail: "The workspace sits on one of our domains and holds only our admin.",
  },
  {
    value: "client",
    name: "Client A's workspace",
    title: "bought on the client's own domain",
    detail:
      "The admin is the client's and the system works through it. The client's users, its admin included, and its domain are recorded under the pool's project.",
  },
];

/** What Verify DWD answered, for the super-admin email it was asked about. */
type VerifyState =
  | (Pick<VerifyAdminResult, "customerId" | "customerDomain" | "detectedPoolType" | "poolTypeReason"> & {
      ok: true;
      email: string;
    })
  | { ok: false; email: string; error: string; hint?: string };

/** Why picking against the detected type needs care: what each wrong pick would cause. */
const AGAINST_DETECTED: Record<PoolType, string> = {
  ours: "It was detected as a client's workspace. Pick Ours only if it sits on one of our domains and holds nothing of any client: an Ours pool is offered to new clients.",
  client:
    "It was detected as ours. Pick Client A's workspace only if it was bought on a client's own domain and this admin is the client's.",
};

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
  const [verifyState, setVerifyState] = useState<VerifyState | null>(null);
  // Chosen after Verify DWD, preselected from the detected type. null: not chosen, and the
  // server decides from the admin's domain when the pool is created.
  const [poolType, setPoolType] = useState<PoolType | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only an answer about the email in the field counts: one that comes back after the email
  // was changed is about another workspace, and so is its pool type.
  const verifyResult = verifyState && verifyState.email === form.impersonationEmail ? verifyState : null;
  const chosenType = verifyResult?.ok ? poolType : null;

  const verify = useMutation({
    mutationFn: (email: string) => admins.verify(email),
    onSuccess: (data, email) => {
      if (!data.ok) {
        setVerifyState({ ok: false, email, error: data.error ?? "Verification failed", hint: data.hint });
        return;
      }
      setVerifyState({
        ok: true,
        email,
        customerId: data.customerId,
        customerDomain: data.customerDomain,
        detectedPoolType: data.detectedPoolType,
        poolTypeReason: data.poolTypeReason,
      });
      setPoolType(data.detectedPoolType ?? null);
      // Auto-fill primary email + a default display name (domain is derived from the email)
      setForm((f) => ({
        ...f,
        primaryEmail: f.primaryEmail || email,
        displayName: f.displayName || `Pool — ${data.customerDomain ?? email}`,
      }));
    },
    onError: (err: { response?: { data?: { error?: string; hint?: string } }; message: string }, email) => {
      setVerifyState({
        ok: false,
        email,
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
        // Only a type chosen for the verified admin; left out, the server detects it.
        ...(chosenType ? { poolType: chosenType } : {}),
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
        subtitle="Verify the workspace's super admin first; its pool type and the other fields are filled in for you"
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
                  // a type is chosen for the verified admin only
                  setVerifyState(null);
                  setPoolType(null);
                }}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={!form.impersonationEmail || verify.isPending}
                onClick={() => verify.mutate(form.impersonationEmail)}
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
            {verifyResult?.ok && (
              <PoolTypeChoice
                value={poolType}
                detected={verifyResult.detectedPoolType ?? null}
                reason={verifyResult.poolTypeReason ?? null}
                onChange={setPoolType}
              />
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
                {chosenType === "ours"
                  ? "Seats bought for this workspace. Our admin's seat counts as free: it is freed when a client comes."
                  : chosenType === "client"
                    ? "Seats bought for this workspace. After saving, the system reads it in Google and records the client's users, its admin included; the rest are free."
                    : "Seats bought for this workspace. After saving, the system reads it in Google and records the users already in it; the rest are free."}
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
                Password {chosenType === "client" ? NEEDED_FOR_CANCEL : OPTIONAL}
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
              <p className={HELP}>
                {chosenType === "client"
                  ? "The system signs in as this admin to make our sub-domain primary. Only admins and super admins can reveal it."
                  : "Stored for reference; only admins and super admins can reveal it"}
              </p>
            </div>
            <div>
              <label htmlFor="np-recovery" className="label">
                Recovery email {chosenType === "client" ? NEEDED_FOR_CANCEL : OPTIONAL}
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
                Google may ask for it when the system signs in as this admin to change the primary domain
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

/**
 * "Pool type", shown once Verify DWD works: preselected from the type the server
 * detected, with its reason as a hint. A pick against the detected type says what it causes.
 */
function PoolTypeChoice({
  value,
  detected,
  reason,
  onChange,
}: {
  value: PoolType | null;
  detected: PoolType | null;
  reason: string | null;
  onChange: (next: PoolType) => void;
}) {
  const against = detected !== null && value !== null && value !== detected;
  let hint: string;
  if (detected === null) {
    hint = "Not detected. Pick one, or leave it and the system decides from the admin's domain.";
  } else if (reason) {
    hint = `Detected: ${reason}`;
  } else {
    hint = `Detected as ${detected === "ours" ? "ours" : "a client's workspace"} from the admin's domain`;
  }
  return (
    <fieldset className="mt-5">
      <legend className="label">Pool type</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {POOL_TYPE_OPTIONS.map((o) => {
          const checked = value === o.value;
          return (
            <label
              key={o.value}
              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors duration-150 ease-out ${
                checked ? "border-brand-primary bg-brand-soft" : "border-border-base hover:border-border-strong"
              }`}
            >
              <input
                type="radio"
                name="np-pool-type"
                value={o.value}
                checked={checked}
                onChange={() => onChange(o.value)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-brand-primary"
              />
              <span className="min-w-0">
                <span className="block text-body text-text-primary">
                  <span className="font-medium">{o.name}</span>: {o.title}
                </span>
                <span className="mt-0.5 block text-caption text-text-muted">{o.detail}</span>
              </span>
            </label>
          );
        })}
      </div>
      <p className={`${HELP} break-words`}>{hint}</p>
      {against && (
        <p role="status" className="mt-1.5 flex items-start gap-2 text-caption text-status-warning-text">
          <span className="flex h-4 shrink-0 items-center" aria-hidden>
            <span className={`h-1.5 w-1.5 rounded-full ${DOT_CLASS.warning}`} />
          </span>
          {AGAINST_DETECTED[value]}
        </p>
      )}
    </fieldset>
  );
}
