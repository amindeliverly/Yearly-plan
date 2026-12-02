import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { systemDomains } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import Chip from "../components/Chip";
import type { SystemDomain } from "../api/types";

const settingsLink = (label: string) => (
  <Link to="/settings" className="text-brand-primary hover:underline">
    {label}
  </Link>
);

/**
 * The domain's zone state in the Cloudflare account saved in Settings. The recycle
 * adds each pool's sub-domain verification record through that account, so only a
 * "Ready" domain can be used end to end.
 */
function CloudflareState({ cf }: { cf: SystemDomain["cloudflare"] }) {
  if (!cf) return <span className="text-text-muted">—</span>;
  switch (cf.state) {
    case "active":
      return (
        <Chip tone="success" icon="check_circle" className="whitespace-nowrap">
          Ready
        </Chip>
      );
    case "pending":
      return (
        <div>
          <Chip
            tone="warning"
            icon="schedule"
            className="whitespace-nowrap"
            title="Cloudflare has the domain but does not see its nameservers yet. After the nameservers are changed at the registrar, this can take a few hours."
          >
            Waiting for nameservers
          </Chip>
          <div className="text-caption text-text-muted mt-0.5">
            Cloudflare status: {cf.zoneStatus}
          </div>
        </div>
      );
    case "missing":
      return (
        <div>
          <Chip tone="danger" icon="error" className="whitespace-nowrap">
            Not in the Cloudflare account saved in Settings
          </Chip>
          <div className="text-caption text-text-muted mt-0.5">
            Add the domain to that account, or check the login in {settingsLink("Settings")}.
          </div>
        </div>
      );
    case "not_configured":
      return (
        <div>
          <Chip tone="warning" icon="key_off" className="whitespace-nowrap">
            Cloudflare login not set in Settings
          </Chip>
          <div className="text-caption mt-0.5">{settingsLink("Open Settings")}</div>
        </div>
      );
    case "error":
      return (
        <Chip tone="danger" icon="error" className="whitespace-nowrap cursor-help" title={cf.error}>
          Check failed
        </Chip>
      );
    default:
      return <span className="text-text-muted">—</span>;
  }
}

export default function SystemDomains() {
  const qc = useQueryClient();
  const [form, setForm] = useState({ domain: "", label: "" });
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<SystemDomain | null>(null);

  // Each load also re-checks every domain's Cloudflare state.
  const list = useQuery({ queryKey: ["system-domains"], queryFn: () => systemDomains.list() });

  const onError = (err: { response?: { data?: { message?: string } }; message: string }) =>
    setError(err.response?.data?.message ?? err.message);
  const invalidate = () => qc.invalidateQueries({ queryKey: ["system-domains"] });

  const createMut = useMutation({
    mutationFn: () =>
      systemDomains.create({
        domain: form.domain.trim().toLowerCase(),
        label: form.label.trim() || undefined,
      }),
    onSuccess: () => {
      setForm({ domain: "", label: "" });
      setError(null);
      invalidate();
    },
    onError,
  });
  const toggleMut = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      systemDomains.setActive(id, active),
    onSuccess: invalidate,
    onError,
  });
  const deleteMut = useMutation({
    mutationFn: (id: string) => systemDomains.remove(id),
    onSuccess: () => {
      setConfirmDelete(null);
      invalidate();
    },
    onError,
  });

  const rechecking = list.isFetching && !list.isLoading;

  return (
    <div className="flex flex-col gap-lg">
      <div className="flex items-end justify-between gap-md">
        <div>
          <h1 className="text-display font-display text-text-primary tracking-tight">System Domains</h1>
          <p className="text-body text-text-secondary mt-1 max-w-3xl">
            A system domain is our own domain. When a client cancels, each of their pools gets a
            permanent sub-domain of it (<code className="font-mono">avail-xxxx.&lt;domain&gt;</code>)
            and our admin moves there, so the client's domain can be removed and the pool used again.
          </p>
        </div>
        <button
          type="button"
          className="btn-secondary whitespace-nowrap"
          onClick={() => list.refetch()}
          disabled={list.isFetching}
        >
          <span className={`material-symbols-outlined text-[18px] ${rechecking ? "spinner" : ""}`}>
            refresh
          </span>
          {rechecking ? "Checking..." : "Check Cloudflare again"}
        </button>
      </div>

      <div className="bg-info-bg border border-info/20 text-status-pending-text text-body p-md rounded-lg flex gap-sm">
        <span className="material-symbols-outlined text-[18px] flex-shrink-0">info</span>
        <span>
          The domain's DNS must be in the Cloudflare account saved in{" "}
          <Link to="/settings" className="font-medium underline">
            Settings
          </Link>
          , so the system can add the verification records for each sub-domain. Until a domain shows{" "}
          <strong>Ready</strong>, Google cannot verify its sub-domains.
        </span>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-md">
        <form
          className="flex flex-wrap items-end gap-sm"
          onSubmit={(e) => {
            e.preventDefault();
            createMut.mutate();
          }}
        >
          <div className="flex-1 min-w-[220px]">
            <label className="label">Domain *</label>
            <input
              className="input"
              placeholder="reachoutly-pool.com"
              value={form.domain}
              onChange={(e) => setForm({ ...form, domain: e.target.value })}
              required
            />
          </div>
          <div className="flex-1 min-w-[180px]">
            <label className="label">Label (optional)</label>
            <input
              className="input"
              placeholder="Placeholder pool domain"
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
            />
          </div>
          <button className="btn-primary" disabled={!form.domain.trim() || createMut.isPending}>
            <span className="material-symbols-outlined text-[18px]">add</span>
            {createMut.isPending ? "Adding..." : "Add domain"}
          </button>
        </form>
        {error && !confirmDelete && (
          <div className="mt-sm text-caption text-status-failed-text">{error}</div>
        )}
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse dense-table">
            <thead className="bg-bg-muted text-label text-text-secondary">
              <tr>
                <th className="px-md py-sm font-medium">Domain</th>
                <th className="px-md py-sm font-medium">Label</th>
                <th className="px-md py-sm font-medium">Cloudflare</th>
                <th className="px-md py-sm font-medium">Status</th>
                <th className="px-md py-sm font-medium">Added</th>
                <th className="px-md py-sm font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="text-body text-text-primary divide-y divide-border-base">
              {list.data?.items.map((d) => (
                <tr key={d.id} className="hover:bg-bg-app transition-colors">
                  <td className="px-md py-sm font-mono font-medium">{d.domain}</td>
                  <td className="px-md py-sm text-text-secondary">{d.label ?? "—"}</td>
                  <td className="px-md py-sm">
                    <CloudflareState cf={d.cloudflare} />
                  </td>
                  <td className="px-md py-sm">
                    <Chip tone={d.active ? "success" : "dimmed"}>
                      {d.active ? "active" : "disabled"}
                    </Chip>
                  </td>
                  <td className="px-md py-sm text-caption text-text-muted">
                    {new Date(d.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-md py-sm text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-sm">
                      <button
                        className="text-caption text-brand-primary hover:underline"
                        onClick={() => toggleMut.mutate({ id: d.id, active: !d.active })}
                        disabled={toggleMut.isPending}
                      >
                        {d.active ? "Disable" : "Enable"}
                      </button>
                      <button
                        className="text-caption text-danger hover:underline"
                        onClick={() => {
                          setError(null);
                          setConfirmDelete(d);
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-xl text-center text-text-muted">Loading and checking Cloudflare...</div>
        )}
        {list.isError && (
          <div className="py-xl text-center text-status-failed-text">
            Could not load system domains. Try again.
          </div>
        )}
        {list.isSuccess && list.data.items.length === 0 && (
          <div className="py-xl text-center text-text-muted">
            No system domains yet. Add one above so cancelled pools can be recycled.
          </div>
        )}
      </div>

      <ConfirmModal
        open={confirmDelete !== null}
        title={`Delete ${confirmDelete?.domain}?`}
        message={
          <p>
            New recycles will stop using this domain. Pools already moved to one of its sub-domains
            keep it, so leave its DNS in Cloudflare.
          </p>
        }
        confirmLabel="Delete"
        busy={deleteMut.isPending}
        errorMessage={error}
        onConfirm={() => {
          if (confirmDelete) deleteMut.mutate(confirmDelete.id);
        }}
        onClose={() => setConfirmDelete(null)}
      />
    </div>
  );
}
