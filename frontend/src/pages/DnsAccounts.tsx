import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { clients, dnsAccounts } from "../api/endpoints";
import Chip from "../components/Chip";
import ConfirmModal from "../components/ConfirmModal";
import DnsAccountForm, {
  CredentialFields,
  DNS_LABEL_MAX,
  NotTestedChip,
  ProviderSetupNotes,
  collectCredentials,
  describeDnsAccount,
} from "../components/DnsAccountForm";
import PageHeader from "../components/PageHeader";
import RowActionsMenu, { type RowAction } from "../components/RowActionsMenu";
import StatusDot, { type DotTone } from "../components/StatusDot";
import Truncate from "../components/Truncate";
import { usePermission } from "../hooks/usePermission";
import { apiErrorMessage } from "../lib/apiError";
import { formatDateTime, formatTimeAgo, plural } from "../lib/format";
import type { DnsAccount, DnsAccountList, DnsAccountPatch, DnsProviderInfo } from "../api/types";

const TH = "px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";
const COLS = 6;

const ERROR_BOX =
  "break-words rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text";

/** A zone's state as one provider sees it (lib/dns DnsZone.status). */
const ZONE_STATUS: Record<string, { tone: DotTone; label: string; title: string }> = {
  active: {
    tone: "success",
    label: "Live",
    title: "This provider's nameservers serve the domain, so records added here take effect",
  },
  pending: {
    tone: "warning",
    label: "Waiting for nameservers",
    title: "The zone is there, but the domain's nameservers do not point at this provider yet",
  },
  external_ns: {
    tone: "warning",
    label: "Nameservers point elsewhere",
    title: "The account holds the domain, but its nameservers point at another DNS host, so records added here have no effect",
  },
  unknown: {
    tone: "neutral",
    label: "Nameservers not known",
    title: "The provider's API does not say whether its nameservers serve the domain",
  },
};

function zoneStatus(s: string) {
  return ZONE_STATUS[s] ?? { tone: "neutral" as const, label: s, title: s };
}

/** A centered dialog over the scrim, like the Employees form. */
function Dialog({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children: ReactNode }) {
  const titleId = useId();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-border-base bg-bg-surface p-6 shadow-[0_8px_24px_rgba(14,20,28,0.08)]"
      >
        <h2 id={titleId} className="text-h3 text-text-primary">
          {title}
        </h2>
        {subtitle && <p className="mt-1 text-body text-text-secondary">{subtitle}</p>}
        <div className="mt-5">{children}</div>
      </div>
    </div>
  );
}

/** The last key test: working, failed (with the provider's reason) or never run. */
function CheckStatus({ a, testing }: { a: DnsAccount; testing: boolean }) {
  if (testing) {
    return (
      <span className="inline-flex items-center gap-1.5 text-[13px] text-text-secondary">
        <span className="material-symbols-outlined spinner !text-[14px] text-text-muted">progress_activity</span>
        Testing…
      </span>
    );
  }
  const checked = a.lastCheckedAt && (
    <div className="mt-0.5 text-caption text-text-muted" title={formatDateTime(a.lastCheckedAt)}>
      Checked {formatTimeAgo(a.lastCheckedAt)}
    </div>
  );
  if (a.lastCheckOk === true) {
    return (
      <div>
        <StatusDot tone="success">Working</StatusDot>
        {checked}
      </div>
    );
  }
  if (a.lastCheckOk === false) {
    return (
      <div>
        <StatusDot tone="danger" title={a.lastError ?? undefined} className="text-status-failed-text">
          Failed
        </StatusDot>
        {a.lastError && (
          <div className="mt-0.5 line-clamp-3 max-w-xs break-words text-caption text-status-failed-text" title={a.lastError}>
            {a.lastError}
          </div>
        )}
        {checked}
      </div>
    );
  }
  return (
    <StatusDot tone="neutral" className="text-text-muted">
      Never checked
    </StatusDot>
  );
}

type PickedClient = { id: string; name: string };

/** Search clients by name, email or domain; null means the key is ours. */
function ClientPicker({ value, onChange }: { value: PickedClient | null; onChange: (c: PickedClient | null) => void }) {
  const uid = useId();
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  // Wait for a pause in typing before asking the server.
  useEffect(() => {
    const t = setTimeout(() => setTerm(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);
  const q = useQuery({
    queryKey: ["clients", { search: term, limit: 8 }],
    queryFn: () => clients.list({ search: term, limit: 8 }),
    enabled: term.length >= 2,
  });

  return (
    <div>
      <div className="label">Client</div>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-border-base px-3 py-2">
        {value ? (
          <span className="min-w-0 truncate text-body text-text-primary">{value.name}</span>
        ) : (
          <span className="text-body text-text-muted">None: the key is ours</span>
        )}
        {value && (
          <button type="button" className="btn-secondary h-7 px-2.5 text-[13px]" onClick={() => onChange(null)}>
            Make it ours
          </button>
        )}
      </div>
      <label htmlFor={`${uid}-search`} className="label mt-3">
        {value ? "Change to another client" : "The key is a client's"}
      </label>
      <input
        id={`${uid}-search`}
        className="input"
        placeholder="Search by name, email or domain"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        autoComplete="off"
      />
      {term.length >= 2 && (
        <div className="mt-2 overflow-hidden rounded-lg border border-border-base">
          {q.isLoading && <div className="px-3 py-2 text-[13px] text-text-muted">Searching…</div>}
          {q.isError && <div className="px-3 py-2 text-[13px] text-status-failed-text">{apiErrorMessage(q.error)}</div>}
          {q.data?.items.length === 0 && <div className="px-3 py-2 text-[13px] text-text-muted">No client matches</div>}
          <div className="divide-y divide-border-base">
            {q.data?.items.map((c) => {
              const name = c.companyName || c.fullName;
              return (
                <button
                  key={c.id}
                  type="button"
                  className="flex w-full items-baseline justify-between gap-3 px-3 py-2 text-left transition-colors duration-150 ease-out hover:bg-bg-muted"
                  onClick={() => {
                    onChange({ id: c.id, name });
                    setSearch("");
                    setTerm("");
                  }}
                >
                  <span className="truncate text-body text-text-primary">{name}</span>
                  <span className="shrink-0 font-mono text-caption text-text-muted">{c.primaryDomain}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function EditAccountDialog({ account, onClose }: { account: DnsAccount; onClose: () => void }) {
  const qc = useQueryClient();
  const uid = useId();
  const [label, setLabel] = useState(account.label);
  const [client, setClient] = useState<PickedClient | null>(
    account.clientId ? { id: account.clientId, name: account.clientName ?? "Client" } : null,
  );
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => dnsAccounts.update(account.id, { label: label.trim(), clientId: client?.id ?? null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dns-accounts"] });
      onClose();
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });

  return (
    <Dialog title={`Edit ${account.label}`} subtitle="Rename the account, or mark whose key it is">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (label.trim() && !save.isPending) save.mutate();
        }}
      >
        <div>
          <label htmlFor={`${uid}-label`} className="label">
            Label
            <span className="req" aria-hidden>
              *
            </span>
          </label>
          <input
            id={`${uid}-label`}
            className="input"
            required
            maxLength={DNS_LABEL_MAX}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <ClientPicker value={client} onChange={setClient} />
        {error && (
          <div role="alert" className={ERROR_BOX}>
            {error}
          </div>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={save.isPending}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={!label.trim() || save.isPending}>
            {save.isPending ? "Saving…" : "Save changes"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ReplaceKeyDialog({
  account,
  provider,
  onClose,
}: {
  account: DnsAccount;
  provider: DnsProviderInfo;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [modeId, setModeId] = useState<string | undefined>(account.authType ?? undefined);
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const mode = provider.modes.find((m) => m.id === modeId) ?? provider.modes[0];
  const { credentials, complete } = collectCredentials(mode, values);
  const save = useMutation({
    mutationFn: () => dnsAccounts.update(account.id, { authType: mode.id, credentials }),
    onSuccess: () => {
      setValues({});
      qc.invalidateQueries({ queryKey: ["dns-accounts"] });
      onClose();
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });
  const busy = save.isPending;

  return (
    <Dialog
      title={`Replace the key for ${account.label}`}
      subtitle={`The new key is tested with ${provider.label} first. If the test fails, the old key stays.`}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (complete && !busy) {
            setError(null);
            save.mutate();
          }
        }}
      >
        <ProviderSetupNotes provider={provider} />
        <CredentialFields
          provider={provider}
          modeId={mode?.id}
          onModeChange={(id) => {
            setModeId(id);
            setError(null);
          }}
          values={values}
          onValueChange={(key, value) => setValues((v) => ({ ...v, [key]: value }))}
          disabled={busy}
        />
        {error && (
          <div role="alert" className={ERROR_BOX}>
            {error}
          </div>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={!complete || busy}>
            {busy && <span className="material-symbols-outlined spinner">progress_activity</span>}
            {busy ? "Testing the key…" : "Test and save"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Which accounts hold a domain's zone: every active account is asked. */
function FindDomain() {
  const uid = useId();
  const [domain, setDomain] = useState("");
  const lookup = useMutation({ mutationFn: (d: string) => dnsAccounts.lookup(d) });
  const r = lookup.data;

  return (
    <section className="card mb-6 !p-5">
      <h2 className="text-h3 text-text-primary">Find a domain</h2>
      <p className="mt-1 text-[13px] leading-5 text-text-secondary">
        Asks every active account whether it holds the domain's zone
      </p>
      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const d = domain.trim().toLowerCase();
          if (d && !lookup.isPending) lookup.mutate(d);
        }}
      >
        <div className="min-w-[240px] max-w-md flex-1">
          <label htmlFor={`${uid}-domain`} className="label">
            Domain
          </label>
          <input
            id={`${uid}-domain`}
            className="input font-mono"
            placeholder="client-domain.com"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <button type="submit" className="btn-secondary" disabled={!domain.trim() || lookup.isPending}>
          {lookup.isPending && (
            <span className="material-symbols-outlined spinner text-text-muted">progress_activity</span>
          )}
          {lookup.isPending ? "Asking every account…" : "Find"}
        </button>
      </form>

      {lookup.isError && (
        <div role="alert" className={`mt-4 ${ERROR_BOX}`}>
          {apiErrorMessage(lookup.error)}
        </div>
      )}

      {r && !lookup.isPending && (
        <div className="mt-4">
          {r.matches.length === 0 && (
            <p className="text-body text-text-primary">
              No account holds the zone of <span className="font-mono">{r.domain}</span>
              {r.errors.length > 0 && <span className="text-text-secondary">, among the accounts that answered</span>}
            </p>
          )}
          {(r.matches.length > 0 || r.errors.length > 0) && (
            <div className="overflow-hidden rounded-lg border border-border-base">
              <table className="w-full text-left text-[13px]">
                <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
                  <tr>
                    <th className="px-3 py-2 font-medium">Account</th>
                    <th className="px-3 py-2 font-medium">Zone</th>
                    <th className="px-3 py-2 font-medium">State</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-base">
                  {r.matches.map((m) => {
                    const st = zoneStatus(m.zoneStatus);
                    return (
                      <tr key={`m-${m.account.id}`} className="align-top">
                        <td className="px-3 py-2 text-text-primary">{describeDnsAccount(m.account)}</td>
                        <td className="px-3 py-2 font-mono text-text-primary">{m.zoneName}</td>
                        <td className="px-3 py-2">
                          <StatusDot tone={st.tone} title={st.title} className="cursor-help">
                            {st.label}
                          </StatusDot>
                        </td>
                      </tr>
                    );
                  })}
                  {r.errors.map((e) => (
                    <tr key={`e-${e.account.id}`} className="align-top">
                      <td className="px-3 py-2 text-text-primary">{describeDnsAccount(e.account)}</td>
                      <td className="px-3 py-2 text-text-muted">—</td>
                      <td className="px-3 py-2">
                        <StatusDot tone="danger" className="text-status-failed-text">
                          Could not ask
                        </StatusDot>
                        <div className="mt-0.5 max-w-md break-words text-caption text-status-failed-text">{e.error}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export default function DnsAccounts() {
  const qc = useQueryClient();
  const perm = usePermission();
  const list = useQuery({ queryKey: ["dns-accounts"], queryFn: () => dnsAccounts.list() });
  // The catalog only changes with a deploy.
  const providers = useQuery({
    queryKey: ["dns-providers"],
    queryFn: () => dnsAccounts.providers(),
    staleTime: Infinity,
  });

  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<DnsAccount | null>(null);
  const [replacing, setReplacing] = useState<DnsAccount | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DnsAccount | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState<DnsAccount | null>(null);
  // One line under a row's status: a just-added account, or a row action that failed.
  const [rowNotes, setRowNotes] = useState<Record<string, { tone: "success" | "danger"; text: string }>>({});
  const note = (id: string, tone: "success" | "danger", text: string) =>
    setRowNotes((m) => ({ ...m, [id]: { tone, text } }));
  const clearNote = (id: string) =>
    setRowNotes((m) => {
      if (!(id in m)) return m;
      const next = { ...m };
      delete next[id];
      return next;
    });

  const invalidate = () => qc.invalidateQueries({ queryKey: ["dns-accounts"] });

  const test = useMutation({
    mutationFn: (id: string) => dnsAccounts.test(id),
    onMutate: (id) => clearNote(id),
    onSuccess: (acc, id) => {
      // Show the result at once; the refetch brings the rest of the list up to date.
      qc.setQueryData<DnsAccountList>(["dns-accounts"], (old) =>
        old ? { ...old, items: old.items.map((x) => (x.id === acc.id ? acc : x)) } : old,
      );
      if (acc.lastCheckOk) note(id, "success", "Test passed");
      invalidate();
    },
    onError: (err, id) => {
      note(id, "danger", apiErrorMessage(err));
      invalidate();
    },
  });
  const patch = useMutation({
    mutationFn: ({ id, data }: { id: string; data: DnsAccountPatch }) => dnsAccounts.update(id, data),
    onMutate: ({ id }) => clearNote(id),
    onSuccess: () => {
      setConfirmDisable(null);
      invalidate();
    },
    onError: (err, { id }) => {
      setConfirmDisable(null);
      note(id, "danger", apiErrorMessage(err));
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => dnsAccounts.remove(id),
    onSuccess: () => {
      setConfirmDelete(null);
      invalidate();
    },
    // 409: open order domains still use it; the server's text says to disable it instead.
    onError: (err) => setDeleteError(apiErrorMessage(err)),
  });

  const encryptionReady = list.data?.encryptionReady ?? true;
  const providerByKind = useMemo(
    () => new Map((providers.data ?? []).map((p) => [p.kind, p] as const)),
    [providers.data],
  );

  // One group per provider, by name; the default first, then active ones, then by label.
  const groups = useMemo(() => {
    const byKind = new Map<string, DnsAccount[]>();
    for (const a of list.data?.items ?? []) {
      const g = byKind.get(a.provider);
      if (g) g.push(a);
      else byKind.set(a.provider, [a]);
    }
    return [...byKind.values()]
      .map((items) =>
        [...items].sort(
          (x, y) =>
            Number(y.isDefault) - Number(x.isDefault) ||
            Number(y.active) - Number(x.active) ||
            x.label.localeCompare(y.label),
        ),
      )
      .sort((x, y) => x[0].providerLabel.localeCompare(y[0].providerLabel));
  }, [list.data]);

  const rowActions = (a: DnsAccount): RowAction[] => {
    const busy = patch.isPending || test.isPending;
    return [
      {
        label: "Test now",
        icon: "network_check",
        disabled: busy,
        // The menu only greys a disabled item out; a keyboard press still reaches onClick.
        onClick: () => {
          if (!busy) test.mutate(a.id);
        },
      },
      // A client's key is never the default: the default is asked first for every domain.
      ...(!a.isDefault && a.active && !a.clientId
        ? [
            {
              label: "Make default",
              icon: "star",
              disabled: busy,
              onClick: () => {
                if (!busy) patch.mutate({ id: a.id, data: { isDefault: true } });
              },
            },
          ]
        : []),
      { label: "Rename or change client", icon: "edit", onClick: () => setEditing(a) },
      {
        label: "Replace key",
        icon: "key",
        disabled: !encryptionReady || !providerByKind.has(a.provider),
        title: encryptionReady ? undefined : "The server is missing DATA_ENCRYPTION_KEY",
        onClick: () => {
          if (encryptionReady && providerByKind.has(a.provider)) setReplacing(a);
        },
      },
      {
        label: a.active ? "Disable" : "Enable",
        icon: a.active ? "toggle_off" : "toggle_on",
        disabled: busy,
        onClick: () => {
          if (busy) return;
          if (a.active && a.domainsInUse > 0) setConfirmDisable(a);
          else patch.mutate({ id: a.id, data: { active: !a.active } });
        },
      },
      {
        label: "Delete",
        icon: "delete",
        tone: "danger",
        onClick: () => {
          setDeleteError(null);
          setConfirmDelete(a);
        },
      },
    ];
  };

  return (
    <div>
      <PageHeader
        title="DNS accounts"
        subtitle="Provider keys used to add Google's verification records to domains"
        actions={
          perm.isAdmin && (
            <button
              type="button"
              className="btn-primary"
              onClick={() => setAdding(true)}
              disabled={!encryptionReady || !providers.data || !list.data}
              title={encryptionReady ? undefined : "The server is missing DATA_ENCRYPTION_KEY"}
            >
              <span className="material-symbols-outlined">add</span>
              Add account
            </button>
          )
        }
      />

      {!encryptionReady && (
        <div
          role="status"
          className="mb-6 flex max-w-4xl gap-2 rounded-lg border border-warning/30 bg-warning-bg px-4 py-3 text-body text-status-warning-text"
        >
          <span className="material-symbols-outlined mt-px shrink-0" aria-hidden>
            warning
          </span>
          <div>
            <div className="font-medium">Keys cannot be saved yet</div>
            <p className="mt-1 text-caption">
              The server is missing DATA_ENCRYPTION_KEY, which encrypts every saved key. Add it to the
              backend's environment and restart the server, then add accounts here.
            </p>
          </div>
        </div>
      )}

      {perm.isAdmin && providers.isError && (
        <div role="alert" className={`mb-6 max-w-4xl ${ERROR_BOX}`}>
          Could not load the list of DNS providers, so accounts cannot be added or changed.{" "}
          {apiErrorMessage(providers.error)}
        </div>
      )}

      <div className="mb-6 flex max-w-4xl gap-3 text-body text-text-secondary">
        <span className="material-symbols-outlined mt-px shrink-0 text-text-muted">info</span>
        <div className="flex flex-col gap-1.5">
          <p>
            Google's verification record for each order domain, and for each recycle sub-domain of a{" "}
            <Link
              to="/system-domains"
              className="text-text-primary underline decoration-border-strong underline-offset-2 transition-colors duration-150 ease-out hover:text-brand-primary hover:decoration-brand-primary"
            >
              system domain
            </Link>
            , is added through the account that holds the domain's zone. Every active account is asked,
            and a provider's default account is asked first.
          </p>
          <p>
            Keys are tested with the provider before they are saved, stored encrypted and never shown
            again. An account that open order domains use cannot be deleted; disable it instead.
          </p>
        </div>
      </div>

      <FindDomain />

      <div className="overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="relative overflow-x-auto">
          <table className="dense-table w-full border-collapse text-left">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
              <tr>
                <th className={TH}>Account</th>
                <th className={TH}>Key</th>
                <th className={TH}>Client</th>
                <th className={TH}>Status</th>
                <th className={`${TH} text-right`}>Domains in use</th>
                <th className={`${TH} w-px`}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            {groups.map((items) => {
              const first = items[0];
              return (
                <tbody key={first.provider} className="divide-y divide-border-base border-b border-border-base text-body text-text-primary last:border-b-0">
                  <tr className="bg-bg-muted/50">
                    <td colSpan={COLS} className="px-4 py-2">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-text-primary">{first.providerLabel}</span>
                        <span className="text-caption text-text-muted">{plural(items.length, "account")}</span>
                        {!first.tested && <NotTestedChip />}
                      </div>
                    </td>
                  </tr>
                  {items.map((a) => {
                    const p = providerByKind.get(a.provider);
                    const modeLabel =
                      p && p.modes.length > 1 ? p.modes.find((m) => m.id === a.authType)?.label : undefined;
                    const rowNote = rowNotes[a.id];
                    return (
                      <tr key={a.id} className="align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                        <td className={TD}>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={`font-medium ${a.active ? "text-text-primary" : "text-text-muted"}`}>
                              {a.label}
                            </span>
                            {a.isDefault && <Chip>Default</Chip>}
                            {!a.active && <Chip tone="dimmed">Disabled</Chip>}
                          </div>
                        </td>
                        <td className={TD}>
                          {a.hint ? (
                            <Truncate className="max-w-[280px] text-[13px] text-text-secondary">{a.hint}</Truncate>
                          ) : (
                            <span className="text-text-muted">—</span>
                          )}
                          {modeLabel && <div className="text-caption text-text-muted">{modeLabel}</div>}
                        </td>
                        <td className={TD}>
                          {a.clientId ? (
                            <Link
                              to={`/clients/${a.clientId}`}
                              className="text-text-primary transition-colors duration-150 ease-out hover:text-brand-primary"
                            >
                              {a.clientName ?? "Client"}
                            </Link>
                          ) : (
                            <span className="text-text-muted">Ours</span>
                          )}
                        </td>
                        <td className={TD}>
                          <CheckStatus a={a} testing={test.isPending && test.variables === a.id} />
                          {rowNote && (
                            <div
                              className={`mt-0.5 max-w-xs break-words text-caption ${
                                rowNote.tone === "danger" ? "text-status-failed-text" : "text-text-muted"
                              }`}
                            >
                              {rowNote.text}
                            </div>
                          )}
                        </td>
                        <td className={`${TD} text-right tabular-nums ${a.domainsInUse ? "" : "text-text-muted"}`}>
                          {a.domainsInUse.toLocaleString()}
                        </td>
                        <td className={`${TD} !py-0.5`}>
                          {perm.isAdmin && (
                            <div className="flex justify-end">
                              <RowActionsMenu ariaLabel={`Actions for ${a.label}`} actions={rowActions(a)} />
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              );
            })}
          </table>
        </div>
        {list.isLoading && <div className="py-10 text-center text-body text-text-muted">Loading DNS accounts…</div>}
        {list.isError && (
          <div className="py-10 text-center text-body text-status-failed-text">
            Could not load DNS accounts. {apiErrorMessage(list.error)}
          </div>
        )}
        {list.isSuccess && list.data.items.length === 0 && (
          <div className="py-10 text-center">
            <div className="text-body text-text-primary">No DNS accounts yet</div>
            <div className="mt-1 text-[13px] text-text-muted">
              {perm.isAdmin
                ? "Add the Cloudflare account that holds our zones, then any registrar accounts"
                : "An admin adds them"}
            </div>
          </div>
        )}
      </div>

      {adding && providers.data && (
        <Dialog title="Add a DNS account" subtitle="The key is tested with the provider before it is saved">
          <DnsAccountForm
            providers={providers.data}
            allowDefault
            onSaved={(acc) => {
              setAdding(false);
              note(acc.id, "success", "Added: the key passed the test");
            }}
            onCancel={() => setAdding(false)}
          />
        </Dialog>
      )}

      {editing && <EditAccountDialog account={editing} onClose={() => setEditing(null)} />}

      {replacing && providerByKind.get(replacing.provider) && (
        <ReplaceKeyDialog
          account={replacing}
          provider={providerByKind.get(replacing.provider)!}
          onClose={() => setReplacing(null)}
        />
      )}

      <ConfirmModal
        open={confirmDisable !== null}
        title={`Disable ${confirmDisable?.label}?`}
        message={
          <p>
            {plural(confirmDisable?.domainsInUse ?? 0, "open order domain")}{" "}
            {confirmDisable?.domainsInUse === 1 ? "uses" : "use"} this account. ALMS stops using it, so
            their verification records can't be added or removed through it until it is enabled again.
          </p>
        }
        confirmLabel="Disable"
        busy={patch.isPending}
        onConfirm={() => {
          if (confirmDisable) patch.mutate({ id: confirmDisable.id, data: { active: false } });
        }}
        onClose={() => setConfirmDisable(null)}
      />

      <ConfirmModal
        open={confirmDelete !== null}
        title={`Delete ${confirmDelete?.label}?`}
        message={
          <p>
            The key is removed from ALMS. Records already added at {confirmDelete?.providerLabel} stay
            there.
            {(confirmDelete?.domainsInUse ?? 0) > 0 &&
              ` ${plural(confirmDelete?.domainsInUse ?? 0, "open order domain")} still ${
                confirmDelete?.domainsInUse === 1 ? "uses" : "use"
              } it, so the server will refuse: disable it instead.`}
          </p>
        }
        confirmLabel="Delete"
        busy={remove.isPending}
        errorMessage={deleteError}
        onConfirm={() => {
          if (confirmDelete) remove.mutate(confirmDelete.id);
        }}
        onClose={() => setConfirmDelete(null)}
      />
    </div>
  );
}
