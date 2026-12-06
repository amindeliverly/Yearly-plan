import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { systemDomains } from "../api/endpoints";
import ConfirmModal from "../components/ConfirmModal";
import { describeDnsAccount } from "../components/DnsAccountForm";
import PageHeader from "../components/PageHeader";
import RowActionsMenu from "../components/RowActionsMenu";
import StatusDot from "../components/StatusDot";
import { formatDateStrict } from "../lib/format";
import type { SystemDomain } from "../api/types";

const LINK =
  "text-text-primary underline decoration-border-strong underline-offset-2 transition-colors duration-150 ease-out hover:text-brand-primary hover:decoration-brand-primary";

const dnsAccountsLink = (label: string) => (
  <Link to="/dns-accounts" className={LINK}>
    {label}
  </Link>
);

const TH = "px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";

/**
 * Which of our DNS accounts holds the domain's zone, and is it live? The recycle adds
 * each pool's sub-domain verification record through that account, so only a "Ready"
 * domain can be used end to end.
 */
function DnsState({ dns }: { dns: SystemDomain["dns"] }) {
  if (!dns) return <span className="text-text-muted">—</span>;
  switch (dns.state) {
    case "active":
      return (
        <div>
          <StatusDot tone="success">Ready</StatusDot>
          <div className="mt-0.5 pl-3 text-caption text-text-muted">{describeDnsAccount(dns.account)}</div>
        </div>
      );
    case "pending": {
      const elsewhere = dns.zoneStatus === "external_ns";
      return (
        <div>
          <StatusDot
            tone="warning"
            title={
              elsewhere
                ? `${dns.account.providerLabel} holds the domain, but its nameservers point at another DNS host, so records added there have no effect.`
                : `${dns.account.providerLabel} has the domain but does not see its nameservers yet. After the nameservers are changed at the registrar, this can take a few hours.`
            }
            className="cursor-help"
          >
            {elsewhere ? "Nameservers point elsewhere" : "Waiting for nameservers"}
          </StatusDot>
          <div className="mt-0.5 pl-3 text-caption text-text-muted">
            {describeDnsAccount(dns.account)}
            {elsewhere ? `: point the nameservers at ${dns.account.providerLabel}` : ""}
          </div>
        </div>
      );
    }
    case "missing":
      return (
        <div>
          <StatusDot tone="danger" className="text-status-failed-text">
            Not in any DNS account
          </StatusDot>
          <div className="mt-0.5 pl-3 text-caption text-text-muted">
            Add the domain to one of the accounts, or add the account that holds it in{" "}
            {dnsAccountsLink("DNS accounts")}
          </div>
        </div>
      );
    case "not_configured":
      return (
        <div>
          <StatusDot tone="warning">No DNS account yet</StatusDot>
          <div className="mt-0.5 pl-3 text-caption text-text-muted">
            Add the one that holds this domain in {dnsAccountsLink("DNS accounts")}
          </div>
        </div>
      );
    case "error":
      return (
        <div>
          <StatusDot tone="danger" className="text-status-failed-text">
            Could not check
          </StatusDot>
          <div className="mt-0.5 line-clamp-3 max-w-xs break-words pl-3 text-caption text-status-failed-text" title={dns.error}>
            {dns.error}
          </div>
        </div>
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

  // Each load also re-checks which DNS account holds every domain's zone.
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
    <div>
      <PageHeader
        title="System domains"
        subtitle="Domains we own, used to recycle a pool after its client cancels"
        actions={
          <button
            type="button"
            className="btn-secondary"
            onClick={() => list.refetch()}
            disabled={list.isFetching}
          >
            <span className={`material-symbols-outlined text-text-muted ${rechecking ? "spinner" : ""}`}>
              refresh
            </span>
            {rechecking ? "Checking…" : "Check DNS again"}
          </button>
        }
      />

      <div className="mb-6 flex max-w-4xl gap-3 text-body text-text-secondary">
        <span className="material-symbols-outlined mt-px shrink-0 text-text-muted">info</span>
        <div className="flex flex-col gap-1.5">
          <p>
            When a client's own workspace is cancelled, the pool gets a permanent sub-domain of an active
            system domain (<span className="font-mono text-text-primary">avail-xxxx.&lt;domain&gt;</span>),
            made its primary, and a new admin of ours is created there, so the client's users and domains
            can be removed and the pool used again.
          </p>
          <p>
            A pool whose admin is on one of these domains, or on a sub-domain of one, is added as one of
            our pools, whether the domain is active or not. Disabling a domain only stops new recycles
            from using it.
          </p>
          <p>
            The domain's zone must be in one of our {dnsAccountsLink("DNS accounts")}, so the system can
            add the verification records for each sub-domain. Until a domain shows{" "}
            <span className="font-medium text-text-primary">Ready</span>, Google cannot verify its
            sub-domains.
          </p>
        </div>
      </div>

      <div className="card mb-6 !p-5">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            createMut.mutate();
          }}
        >
          <div className="min-w-[220px] flex-1">
            <label htmlFor="sd-domain" className="label">
              Domain
              <span className="req" aria-hidden>*</span>
            </label>
            <input
              id="sd-domain"
              className="input"
              placeholder="reachoutly-pool.com"
              value={form.domain}
              onChange={(e) => setForm({ ...form, domain: e.target.value })}
              required
            />
          </div>
          <div className="min-w-[180px] flex-1">
            <label htmlFor="sd-label" className="label">
              Label <span className="font-normal text-text-muted">(optional)</span>
            </label>
            <input
              id="sd-label"
              className="input"
              placeholder="Placeholder pool domain"
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
            />
          </div>
          <button className="btn-primary" disabled={!form.domain.trim() || createMut.isPending}>
            {createMut.isPending ? "Adding…" : "Add domain"}
          </button>
        </form>
        {error && !confirmDelete && (
          <div className="mt-3 text-[13px] text-status-failed-text">{error}</div>
        )}
      </div>

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="relative overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
              <tr>
                <th className={TH}>Domain</th>
                <th className={TH}>Label</th>
                <th className={TH}>DNS</th>
                <th className={TH}>Status</th>
                <th className={TH}>Added</th>
                <th className={`${TH} w-px`}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base text-body text-text-primary">
              {list.data?.items.map((d) => (
                <tr key={d.id} className="align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                  <td className={`${TD} font-mono font-medium`}>{d.domain}</td>
                  <td className={`${TD} text-text-secondary`}>
                    {d.label ?? <span className="text-text-muted">—</span>}
                  </td>
                  <td className={TD}>
                    <DnsState dns={d.dns} />
                  </td>
                  <td className={TD}>
                    {d.active ? (
                      <StatusDot tone="success">Active</StatusDot>
                    ) : (
                      <StatusDot tone="neutral" className="text-text-muted">
                        Disabled
                      </StatusDot>
                    )}
                  </td>
                  <td className={`${TD} whitespace-nowrap text-[13px] tabular-nums text-text-muted`}>
                    {formatDateStrict(d.createdAt)}
                  </td>
                  <td className={`${TD} !py-0.5`}>
                    <div className="flex justify-end">
                      <RowActionsMenu
                        ariaLabel={`Actions for ${d.domain}`}
                        actions={[
                          {
                            label: d.active ? "Disable" : "Enable",
                            icon: d.active ? "toggle_off" : "toggle_on",
                            disabled: toggleMut.isPending,
                            // The menu only greys a disabled item out; a keyboard press still
                            // reaches onClick, so skip it while a toggle is in flight.
                            onClick: () => {
                              if (!toggleMut.isPending) toggleMut.mutate({ id: d.id, active: !d.active });
                            },
                          },
                          {
                            label: "Delete",
                            icon: "delete",
                            tone: "danger",
                            onClick: () => {
                              setError(null);
                              setConfirmDelete(d);
                            },
                          },
                        ]}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list.isLoading && (
          <div className="py-10 text-center text-body text-text-muted">
            Loading domains and checking DNS…
          </div>
        )}
        {list.isError && (
          <div className="py-10 text-center text-body text-status-failed-text">
            Could not load system domains. Try again.
          </div>
        )}
        {list.isSuccess && list.data.items.length === 0 && (
          <div className="py-10 text-center">
            <div className="text-body text-text-primary">No system domains yet</div>
            <div className="mt-1 text-[13px] text-text-muted">
              Add one above so cancelled pools can be recycled
            </div>
          </div>
        )}
      </div>

      <ConfirmModal
        open={confirmDelete !== null}
        title={`Delete ${confirmDelete?.domain}?`}
        message={
          <p>
            New recycles will stop using this domain. Pools already moved to one of its sub-domains
            keep it, so leave its DNS where it is.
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
