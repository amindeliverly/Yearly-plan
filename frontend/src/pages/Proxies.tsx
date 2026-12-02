import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { proxies } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import RowActionsMenu from "../components/RowActionsMenu";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { usePermission } from "../hooks/usePermission";
import type { Proxy } from "../api/types";

const STATUS: Record<string, { tone: DotTone; label: string }> = {
  ok: { tone: "success", label: "Working" },
  failed: { tone: "danger", label: "Failed" },
  unknown: { tone: "neutral", label: "Not tested" },
};

type BulkReport = Awaited<ReturnType<typeof proxies.bulkAdd>>;

const BULK_PLACEHOLDER = [
  "# one proxy per line",
  "1.2.3.4:8080",
  "1.2.3.4:8080:user:pass",
  "socks5://user:pass@gate.example.com:7000",
].join("\n");

// Same split as the server, so its 1-based line numbers point at these lines.
const splitLines = (text: string) => text.split(/\r?\n/);

/** Lines the server will try to add: not blank and not a # comment. */
const countProxyLines = (text: string) =>
  splitLines(text).filter((l) => l.trim() && !l.trim().startsWith("#")).length;

function parsePasted(v: string): { host: string; port: string; username: string; password: string } | null {
  // host:port  |  host:port:user:pass  |  user:pass@host:port
  const at = v.includes("@") ? v.split("@") : null;
  if (at && at.length === 2) {
    const [cred, hp] = at;
    const [username, password] = cred.split(":");
    const [host, port] = hp.split(":");
    if (host && port) return { host, port, username: username ?? "", password: password ?? "" };
  }
  const parts = v.split(":");
  if (parts.length === 2) return { host: parts[0], port: parts[1], username: "", password: "" };
  if (parts.length === 4) return { host: parts[0], port: parts[1], username: parts[2], password: parts[3] };
  return null;
}

const TH = "px-4 py-2.5 font-medium";
const TD = "px-4 py-2.5";
const CODE = "font-mono text-text-primary";

export default function Proxies() {
  const qc = useQueryClient();
  const perm = usePermission();
  const q = useQuery({ queryKey: ["proxies"], queryFn: () => proxies.list() });
  const [form, setForm] = useState({ label: "", protocol: "http", host: "", port: "", username: "", password: "" });
  const [paste, setPaste] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<string, string>>({});
  const [bulkText, setBulkText] = useState("");
  const [bulkError, setBulkError] = useState<string | null>(null);
  // The report plus the exact lines that were sent, to show each failed line's text.
  const [bulkResult, setBulkResult] = useState<{ report: BulkReport; lines: string[] } | null>(null);

  const invalidate = () => qc.invalidateQueries({ queryKey: ["proxies"] });

  const bulkAdd = useMutation({
    mutationFn: (text: string) => proxies.bulkAdd(text),
    onSuccess: (report, text) => {
      const lines = splitLines(text);
      setBulkResult({ report, lines });
      setBulkError(null);
      // Leave only the failed lines in the box so they can be fixed and sent again.
      setBulkText(
        report.items
          .filter((it) => it.status === "failed")
          .map((it) => lines[it.line - 1] ?? "")
          .join("\n"),
      );
      invalidate();
    },
    onError: (e: {
      code?: string;
      response?: { data?: { message?: string; error?: string } };
      message: string;
    }) => {
      // Some lines may have been added before the error.
      invalidate();
      if (e.code === "ECONNABORTED" || e.code === "ETIMEDOUT") {
        setBulkError(
          "The server did not answer in time. It may still be adding them: check the list below in a minute, then send the rest again (proxies already added are skipped).",
        );
      } else if (e.response?.data?.error === "VALIDATION_ERROR") {
        setBulkError("The text must be between 3 and 200,000 characters.");
      } else {
        setBulkError(e.response?.data?.message ?? e.message);
      }
    },
  });
  const bulkLineCount = countProxyLines(bulkText);
  const bulkFailed = bulkResult?.report.items.filter((it) => it.status === "failed") ?? [];

  const create = useMutation({
    mutationFn: () =>
      proxies.create({
        label: form.label || `${form.host}:${form.port}`,
        protocol: form.protocol,
        host: form.host.trim(),
        port: Number(form.port),
        username: form.username.trim() || undefined,
        password: form.password || undefined,
      }),
    onSuccess: () => {
      setForm({ label: "", protocol: "http", host: "", port: "", username: "", password: "" });
      setPaste("");
      setError(null);
      invalidate();
    },
    onError: (e: { response?: { data?: { message?: string } }; message: string }) =>
      setError(e.response?.data?.message ?? e.message),
  });

  const toggle = useMutation({
    mutationFn: (p: Proxy) => proxies.update(p.id, { active: !p.active }),
    onSuccess: invalidate,
  });
  const remove = useMutation({ mutationFn: (id: string) => proxies.remove(id), onSuccess: invalidate });
  const test = useMutation({
    mutationFn: (id: string) => proxies.test(id),
    onSuccess: (r, id) => {
      setTestResult((m) => ({
        ...m,
        [id]: r.ok ? `Test passed, egress ${r.egressIp}` : `Test failed: ${r.error ?? "no answer"}`,
      }));
      invalidate();
    },
  });

  const applyPaste = () => {
    const parsed = parsePasted(paste.trim());
    if (parsed) setForm((f) => ({ ...f, ...parsed }));
  };

  return (
    <div>
      <PageHeader title="Proxies" subtitle="Residential and mobile egress IPs for the browser automation" />

      <div className="mb-6 flex max-w-4xl gap-3 text-body text-text-secondary">
        <span className="material-symbols-outlined mt-px shrink-0 text-text-muted">info</span>
        <p>
          Google blocks automated sign-in from datacenter IPs, so each pool routes its Chrome through
          a residential or mobile proxy. A pool picks one automatically the first time it needs one
          (the least recently used active proxy) and keeps it. Passwords are stored write-only.
        </p>
      </div>

      <div className={`grid items-start gap-6 ${perm.isAdmin ? "lg:grid-cols-2" : "max-w-2xl"}`}>
        {/* Add proxy */}
        <section className="card flex flex-col gap-4">
          <h2 className="text-h3 text-text-primary">Add a proxy</h2>
          <div>
            <label htmlFor="px-paste" className="label">
              Quick paste
            </label>
            <div className="flex gap-2">
              <input
                id="px-paste"
                className="input flex-1 font-mono"
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                placeholder="1.2.3.4:8080:user:pass"
              />
              <button type="button" className="btn-secondary" onClick={applyPaste}>
                Fill fields
              </button>
            </div>
            <p className="mt-1.5 text-caption text-text-muted">
              host:port, host:port:user:pass or user:pass@host:port
            </p>
          </div>
          <div className="grid grid-cols-4 gap-3">
            <div className="col-span-4">
              <label htmlFor="px-label" className="label">
                Label <span className="font-normal text-text-muted">(optional)</span>
              </label>
              <input
                id="px-label"
                className="input"
                value={form.label}
                onChange={(e) => setForm({ ...form, label: e.target.value })}
                placeholder="Defaults to host:port"
              />
            </div>
            <div>
              <label htmlFor="px-protocol" className="label">
                Protocol
              </label>
              <select
                id="px-protocol"
                className="input"
                value={form.protocol}
                onChange={(e) => setForm({ ...form, protocol: e.target.value })}
              >
                <option value="http">HTTP</option>
                <option value="socks5">SOCKS5</option>
              </select>
            </div>
            <div className="col-span-2">
              <label htmlFor="px-host" className="label">
                Host
                <span className="req" aria-hidden>*</span>
              </label>
              <input
                id="px-host"
                className="input font-mono"
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
              />
            </div>
            <div>
              <label htmlFor="px-port" className="label">
                Port
                <span className="req" aria-hidden>*</span>
              </label>
              <input
                id="px-port"
                className="input font-mono"
                type="number"
                value={form.port}
                onChange={(e) => setForm({ ...form, port: e.target.value })}
              />
            </div>
            <div className="col-span-2">
              <label htmlFor="px-user" className="label">
                Username <span className="font-normal text-text-muted">(optional)</span>
              </label>
              <input
                id="px-user"
                className="input"
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
              />
            </div>
            <div className="col-span-2">
              <label htmlFor="px-pass" className="label">
                Password <span className="font-normal text-text-muted">(optional)</span>
              </label>
              <input
                id="px-pass"
                className="input"
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
              />
            </div>
          </div>
          {error && <div className="text-[13px] text-status-failed-text">{error}</div>}
          <div>
            <button
              className="btn-primary"
              onClick={() => create.mutate()}
              disabled={create.isPending || !form.host || !form.port}
            >
              {create.isPending ? "Adding…" : "Add proxy"}
            </button>
          </div>
        </section>

        {/* Add many (admin only, like the rest of this page) */}
        {perm.isAdmin && (
          <section className="card flex flex-col gap-4">
            <div>
              <h2 className="text-h3 text-text-primary">Add many</h2>
              <p className="mt-1 text-[13px] leading-5 text-text-secondary">
                One proxy per line: <code className={CODE}>host:port</code>,{" "}
                <code className={CODE}>host:port:user:pass</code> or{" "}
                <code className={CODE}>protocol://user:pass@host:port</code> (http, https or socks5).
                Lines starting with <code className={CODE}>#</code> are ignored, and proxies already
                added are skipped.
              </p>
            </div>
            <textarea
              className="input font-mono text-[13px] leading-5"
              rows={7}
              spellCheck={false}
              aria-label="Proxies, one per line"
              placeholder={BULK_PLACEHOLDER}
              value={bulkText}
              onChange={(e) => setBulkText(e.target.value)}
            />
            {bulkError && <div className="text-[13px] text-status-failed-text">{bulkError}</div>}
            <div>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setBulkResult(null);
                  setBulkError(null);
                  bulkAdd.mutate(bulkText);
                }}
                disabled={bulkAdd.isPending || bulkLineCount === 0}
              >
                {bulkAdd.isPending && (
                  <span className="material-symbols-outlined spinner text-text-muted">progress_activity</span>
                )}
                {bulkAdd.isPending
                  ? "Adding…"
                  : bulkLineCount > 0
                    ? `Add ${bulkLineCount.toLocaleString()} prox${bulkLineCount === 1 ? "y" : "ies"}`
                    : "Add proxies"}
              </button>
            </div>

            {bulkResult && (
              <div className="flex flex-col gap-3 border-t border-border-base pt-4">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1 tabular-nums">
                  <StatusDot tone="success">{bulkResult.report.created.toLocaleString()} created</StatusDot>
                  <StatusDot tone="neutral" title="Already added: same host, port and user">
                    {bulkResult.report.skipped.toLocaleString()} skipped
                  </StatusDot>
                  <StatusDot
                    tone={bulkResult.report.failed > 0 ? "danger" : "neutral"}
                    className={bulkResult.report.failed > 0 ? "text-status-failed-text" : ""}
                  >
                    {bulkResult.report.failed.toLocaleString()} failed
                  </StatusDot>
                </div>
                {bulkFailed.length > 0 && (
                  <>
                    <div className="overflow-hidden rounded-lg border border-border-base">
                      <table className="w-full text-left text-[13px]">
                        <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
                          <tr>
                            <th className="w-14 px-3 py-2 text-right font-medium">Line</th>
                            <th className="px-3 py-2 font-medium">Text</th>
                            <th className="px-3 py-2 font-medium">Problem</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-base">
                          {bulkFailed.map((it) => (
                            <tr key={it.line} className="align-top">
                              <td className="px-3 py-2 text-right tabular-nums text-text-muted">{it.line}</td>
                              <td className="break-all px-3 py-2 font-mono text-text-primary">
                                {bulkResult.lines[it.line - 1] ?? ""}
                              </td>
                              <td className="px-3 py-2 text-status-failed-text">{it.message ?? "failed"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <p className="text-caption text-text-muted">
                      The failed lines are back in the box above; fix them and add again
                    </p>
                  </>
                )}
              </div>
            )}
          </section>
        )}
      </div>

      {/* List */}
      <div className="mt-6 overflow-hidden rounded-xl border border-border-base bg-bg-surface">
        <div className="relative overflow-x-auto">
          <table className="w-full text-left text-body">
            <thead className="border-b border-border-base bg-bg-muted text-[12px] text-text-secondary">
              <tr>
                <th className={TH}>Proxy</th>
                <th className={TH}>Status</th>
                <th className={TH}>Egress IP</th>
                <th className={`${TH} text-right`}>Pools</th>
                <th className={TH}>Active</th>
                <th className={`${TH} w-px`}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-base">
              {q.isLoading && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-text-muted">
                    Loading proxies…
                  </td>
                </tr>
              )}
              {q.isError && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-status-failed-text">
                    Could not load the proxies. Reload the page to try again.
                  </td>
                </tr>
              )}
              {q.data?.items.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center">
                    <div className="text-text-primary">No proxies yet</div>
                    <div className="mt-1 text-[13px] text-text-muted">Add one above</div>
                  </td>
                </tr>
              )}
              {q.data?.items.map((p) => {
                const st = STATUS[p.status] ?? { tone: "neutral" as const, label: p.status };
                return (
                  <tr key={p.id} className="align-top transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                    <td className={TD}>
                      <div className="font-medium text-text-primary">{p.label}</div>
                      <div className="font-mono text-caption text-text-muted">
                        {p.protocol}://{p.host}:{p.port}
                        {p.username ? ` · ${p.username}${p.hasPassword ? ":•••" : ""}` : ""}
                      </div>
                    </td>
                    <td className={TD}>
                      <StatusDot
                        tone={st.tone}
                        className={p.status === "failed" ? "text-status-failed-text" : "text-text-primary"}
                      >
                        {st.label}
                      </StatusDot>
                      {testResult[p.id] && (
                        <div className="mt-0.5 text-caption text-text-muted">{testResult[p.id]}</div>
                      )}
                      {p.status === "failed" && p.lastError && (
                        <div className="mt-0.5 max-w-xs text-caption text-status-failed-text">{p.lastError}</div>
                      )}
                    </td>
                    <td className={`${TD} font-mono text-[13px] text-text-secondary`}>
                      {p.egressIp ?? <span className="text-text-muted">—</span>}
                    </td>
                    <td className={`${TD} text-right tabular-nums`}>{p.pools.toLocaleString()}</td>
                    <td className={TD}>
                      {p.active ? (
                        <StatusDot tone="success" className="text-text-primary">
                          Active
                        </StatusDot>
                      ) : (
                        <StatusDot tone="neutral" className="text-text-muted">
                          Disabled
                        </StatusDot>
                      )}
                    </td>
                    <td className={`${TD} !py-1.5 whitespace-nowrap`}>
                      <div className="flex items-center justify-end gap-1">
                        <button
                          className="btn-secondary h-7 px-2.5 text-[13px]"
                          onClick={() => test.mutate(p.id)}
                          disabled={test.isPending}
                        >
                          {test.isPending && test.variables === p.id ? "Testing…" : "Test"}
                        </button>
                        <RowActionsMenu
                          ariaLabel={`Actions for ${p.label}`}
                          actions={[
                            {
                              label: p.active ? "Disable" : "Enable",
                              icon: p.active ? "toggle_off" : "toggle_on",
                              onClick: () => toggle.mutate(p),
                            },
                            {
                              label: "Delete",
                              icon: "delete",
                              tone: "danger",
                              onClick: () => {
                                if (confirm(`Delete proxy ${p.label}?`)) remove.mutate(p.id);
                              },
                            },
                          ]}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
