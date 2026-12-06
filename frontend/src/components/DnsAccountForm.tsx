import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { dnsAccounts } from "../api/endpoints";
import type { DnsAccount, DnsAccountRef, DnsProviderInfo, DnsProviderKind } from "../api/types";
import { apiErrorMessage } from "../lib/apiError";
import Chip from "./Chip";

/**
 * The add-a-DNS-account form: provider, label, the provider's own credential fields and
 * setup notes, "Test and save". Used on the DNS accounts page and inline on New Order
 * ("Add client's key").
 */
export interface DnsAccountFormProps {
  providers: DnsProviderInfo[];
  /** preselected provider */
  initialProvider?: DnsProviderInfo["kind"];
  /** set when the key is a client's own (saved with clientId) */
  clientId?: string | null;
  /** the label until staff type one; a function follows the provider picked in the form */
  defaultLabel?: string | ((provider: DnsProviderInfo) => string | undefined);
  /** offer "Make it the default for this provider" (off on New Order) */
  allowDefault?: boolean;
  onSaved: (account: DnsAccount) => void;
  onCancel: () => void;
}

type CredentialMode = DnsProviderInfo["modes"][number];

/** The server's limit on an account's label (POST/PATCH /api/dns-accounts). */
export const DNS_LABEL_MAX = 80;

/** "Our Cloudflare", or "Acme (GoDaddy)" when the label doesn't already name the provider. */
export function describeDnsAccount(a: Pick<DnsAccountRef, "label" | "providerLabel">): string {
  return a.label.toLowerCase().includes(a.providerLabel.toLowerCase()) ? a.label : `${a.label} (${a.providerLabel})`;
}

/**
 * The chosen mode's fields, trimmed (a pasted key often carries a newline); empty optional
 * fields are left out. `complete` stays false while a required field is empty.
 */
export function collectCredentials(
  mode: CredentialMode | undefined,
  values: Record<string, string>,
): { credentials: Record<string, string>; complete: boolean } {
  const credentials: Record<string, string> = {};
  let complete = !!mode;
  for (const f of mode?.fields ?? []) {
    const v = (values[f.key] ?? "").trim();
    if (v) credentials[f.key] = v;
    else if (f.required) complete = false;
  }
  return { credentials, complete };
}

export function NotTestedChip() {
  return (
    <Chip
      tone="warning"
      title="Adding and removing records through this provider has not run live in ALMS yet. Check the first domain's records by hand."
    >
      Not tested yet
    </Chip>
  );
}

/** What the account owner must do before the key works, and the provider's API docs. */
export function ProviderSetupNotes({ provider }: { provider: DnsProviderInfo }) {
  return (
    <div className="flex gap-2.5 rounded-lg border border-border-base bg-bg-muted px-3 py-2.5 text-[13px] leading-5 text-text-secondary">
      <span className="material-symbols-outlined mt-px shrink-0 text-text-muted" aria-hidden>
        info
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        {provider.setup.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
        <a
          href={provider.docsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 self-start text-text-primary underline decoration-border-strong underline-offset-2 transition-colors duration-150 ease-out hover:text-brand-primary hover:decoration-brand-primary"
        >
          {provider.label} API docs
          <span className="material-symbols-outlined !text-[14px] text-text-muted" aria-hidden>
            open_in_new
          </span>
        </a>
      </div>
    </div>
  );
}

/**
 * The key type select (only when the provider has more than one) and the chosen type's
 * credential fields. Secret fields are password inputs; nothing here is ever prefilled
 * from the server, which never sends a secret back.
 */
export function CredentialFields({
  provider,
  modeId,
  onModeChange,
  values,
  onValueChange,
  disabled,
}: {
  provider: DnsProviderInfo;
  modeId: string | undefined;
  onModeChange: (id: string) => void;
  values: Record<string, string>;
  onValueChange: (key: string, value: string) => void;
  disabled?: boolean;
}) {
  const uid = useId();
  const mode = provider.modes.find((m) => m.id === modeId) ?? provider.modes[0];
  if (!mode) return null;
  return (
    <>
      {provider.modes.length > 1 && (
        <div>
          <label htmlFor={`${uid}-mode`} className="label">
            Key type
          </label>
          <select
            id={`${uid}-mode`}
            className="input"
            value={mode.id}
            onChange={(e) => onModeChange(e.target.value)}
            disabled={disabled}
          >
            {provider.modes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
      )}
      {mode.fields.map((f) => {
        const id = `${uid}-${mode.id}-${f.key}`;
        return (
          <div key={`${mode.id}-${f.key}`}>
            <label htmlFor={id} className="label">
              {f.label}
              {f.required ? (
                <span className="req" aria-hidden>
                  *
                </span>
              ) : (
                <span className="font-normal text-text-muted"> (optional)</span>
              )}
            </label>
            <input
              id={id}
              className="input"
              type={f.secret ? "password" : "text"}
              // new-password keeps the browser from filling in a saved login here
              autoComplete={f.secret ? "new-password" : "off"}
              spellCheck={false}
              required={f.required}
              placeholder={f.placeholder}
              value={values[f.key] ?? ""}
              onChange={(e) => onValueChange(f.key, e.target.value)}
              aria-describedby={f.help ? `${id}-help` : undefined}
              disabled={disabled}
            />
            {f.help && (
              <p id={`${id}-help`} className="mt-1.5 text-caption text-text-muted">
                {f.help}
              </p>
            )}
          </div>
        );
      })}
    </>
  );
}

export default function DnsAccountForm({
  providers,
  initialProvider,
  clientId,
  defaultLabel,
  allowDefault,
  onSaved,
  onCancel,
}: DnsAccountFormProps) {
  const qc = useQueryClient();
  const uid = useId();
  const [kind, setKind] = useState<DnsProviderKind | undefined>(initialProvider);
  const provider = providers.find((p) => p.kind === kind) ?? providers[0];
  const [modeId, setModeId] = useState<string | undefined>(undefined);
  const mode = provider?.modes.find((m) => m.id === modeId) ?? provider?.modes[0];
  const [values, setValues] = useState<Record<string, string>>({});
  // null until staff type a label: until then it follows the provider (or defaultLabel)
  const [label, setLabel] = useState<string | null>(null);
  const [makeDefault, setMakeDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const derivedLabel = typeof defaultLabel === "function" ? provider && defaultLabel(provider) : defaultLabel;
  // a long client name must not push the default past what the server accepts
  const shownLabel = label ?? (derivedLabel || (provider ? `${provider.label} account` : "")).slice(0, DNS_LABEL_MAX);
  const { credentials, complete } = collectCredentials(mode, values);

  const save = useMutation({
    mutationFn: () =>
      dnsAccounts.create({
        provider: provider!.kind,
        label: shownLabel.trim(),
        authType: mode!.id,
        credentials,
        ...(clientId ? { clientId } : {}),
        ...(allowDefault ? { isDefault: makeDefault } : {}),
      }),
    onSuccess: (account) => {
      // Don't keep the secret in memory once it is saved.
      setValues({});
      setError(null);
      qc.invalidateQueries({ queryKey: ["dns-accounts"] });
      onSaved(account);
    },
    // A 400 here is usually the provider refusing the key; the server's text says why.
    onError: (err) => setError(apiErrorMessage(err)),
  });

  if (!provider || !mode) {
    return <div className="text-body text-text-muted">Loading DNS providers…</div>;
  }

  const busy = save.isPending;
  const canSave = complete && shownLabel.trim().length > 0 && !busy;
  const submit = () => {
    if (canSave) {
      setError(null);
      save.mutate();
    }
  };

  return (
    // A div, not a form: New Order renders this inside its own <form>, and nested forms
    // are invalid. Enter in a field is caught here so it never submits the outer form.
    <div
      className="flex flex-col gap-4"
      onKeyDown={(e) => {
        const t = e.target as HTMLElement;
        if (e.key === "Enter" && t.tagName === "INPUT" && (t as HTMLInputElement).type !== "checkbox") {
          e.preventDefault();
          submit();
        }
      }}
    >
      <div>
        <label htmlFor={`${uid}-provider`} className="label">
          Provider
        </label>
        <div className="flex items-center gap-2">
          <select
            id={`${uid}-provider`}
            className="input flex-1"
            value={provider.kind}
            onChange={(e) => {
              setKind(e.target.value as DnsProviderKind);
              setModeId(undefined);
              // never carry a key typed for one provider over to another
              setValues({});
              setError(null);
            }}
            disabled={busy}
          >
            {providers.map((p) => (
              <option key={p.kind} value={p.kind}>
                {p.tested ? p.label : `${p.label} (not tested yet)`}
              </option>
            ))}
          </select>
          {!provider.tested && <NotTestedChip />}
        </div>
      </div>

      <ProviderSetupNotes provider={provider} />

      <CredentialFields
        provider={provider}
        modeId={mode.id}
        onModeChange={(id) => {
          setModeId(id);
          setError(null);
        }}
        values={values}
        onValueChange={(key, value) => setValues((v) => ({ ...v, [key]: value }))}
        disabled={busy}
      />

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
          value={shownLabel}
          onChange={(e) => setLabel(e.target.value)}
          disabled={busy}
        />
        <p className="mt-1.5 text-caption text-text-muted">How staff see this account, e.g. "Our Cloudflare"</p>
      </div>

      {allowDefault && (
        <div>
          <label className="inline-flex items-center gap-2 text-body text-text-primary">
            <input
              type="checkbox"
              className="h-4 w-4 accent-brand-primary"
              checked={makeDefault}
              onChange={(e) => setMakeDefault(e.target.checked)}
              disabled={busy}
            />
            Make it the default for {provider.label}
          </label>
          <p className="mt-1 pl-6 text-caption text-text-muted">
            The default account is asked first when ALMS looks for a domain's zone
          </p>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="break-words rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text"
        >
          {error}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="btn-primary" onClick={submit} disabled={!canSave}>
          {busy && <span className="material-symbols-outlined spinner">progress_activity</span>}
          {busy ? "Testing the key…" : "Test and save"}
        </button>
      </div>
    </div>
  );
}
