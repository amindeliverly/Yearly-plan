import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { proxies } from "../api/endpoints";
import Chip, { type ChipTone } from "../components/Chip";
import { usePermission } from "../hooks/usePermission";
import type { Proxy } from "../api/types";

const STATUS_TONE: Record<string, ChipTone> = { ok: "success", failed: "danger", unknown: "neutral" };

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
      setTestResult((m) => ({ ...m, [id]: r.ok ? `✓ ${r.egressIp}` : `✗ ${r.error ?? "failed"}` }));
      invalidate();
    },
  });

  const applyPaste = () => {
    const parsed = parsePasted(paste.trim());
    if (parsed) setForm((f) => ({ ...f, ...parsed }));
  };

  return (
    <div className="flex flex-col gap-lg max-w-5xl">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">Proxies</h1>
        <p className="text-body text-text-secondary mt-1">
          Egress IPs for the browser automation. Google blocks automated sign-in from datacenter IPs,
          so each pool routes its Chrome through a <strong>residential/mobile</strong> proxy.
          Passwords are stored write-only.
        </p>
        <p className="text-caption text-text-muted mt-1 flex items-center gap-1">
          <span className="material-symbols-outlined text-[16px]">info</span>
          Pools pick a proxy automatically (the least recently used active one) the first time they
          need one, and keep it.
        </p>
      </div>

      {/* Add proxy */}
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
        <h2 className="text-h3 font-h3 text-text-primary">Add a proxy</h2>
        <div className="flex gap-sm items-end">
          <div className="flex-1">
            <label className="label">Quick paste (host:port or host:port:user:pass or user:pass@host:port)</label>
            <input className="input" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="1.2.3.4:8080:user:pass" />
          </div>
          <button type="button" className="btn-secondary" onClick={applyPaste}>Parse</button>
        </div>
        <div className="grid grid-cols-6 gap-sm">
          <div className="col-span-2">
            <label className="label">Label</label>
            <input className="input" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} placeholder="optional" />
          </div>
          <div>
            <label className="label">Protocol</label>
            <select className="input" value={form.protocol} onChange={(e) => setForm({ ...form, protocol: e.target.value })}>
              <option value="http">http</option>
              <option value="socks5">socks5</option>
            </select>
          </div>
          <div className="col-span-2">
            <label className="label">Host</label>
            <input className="input" value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} />
          </div>
          <div>
            <label className="label">Port</label>
            <input className="input" type="number" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} />
          </div>
          <div className="col-span-3">
            <label className="label">Username (optional)</label>
            <input className="input" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
          </div>
          <div className="col-span-3">
            <label className="label">Password (optional)</label>
            <input className="input" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          </div>
        </div>
        {error && <div className="text-caption text-status-failed-text">{error}</div>}
        <div>
          <button className="btn-primary" onClick={() => create.mutate()} disabled={create.isPending || !form.host || !form.port}>
            {create.isPending ? "Adding…" : "Add proxy"}
          </button>
        </div>
      </div>

      {/* Add many (admin only, like the rest of this page) */}
      {perm.isAdmin && (
        <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg flex flex-col gap-md">
          <div>
            <h2 className="text-h3 font-h3 text-text-primary">Add many</h2>
            <p className="text-caption text-text-secondary mt-1">
              One proxy per line:{" "}
              <code className="font-mono text-text-primary">host:port</code>,{" "}
              <code className="font-mono text-text-primary">host:port:user:pass</code> or{" "}
              <code className="font-mono text-text-primary">protocol://user:pass@host:port</code>{" "}
              (http, https or socks5). Lines starting with{" "}
              <code className="font-mono text-text-primary">#</code> are ignored. Proxies already
              added are skipped.
            </p>
          </div>
          <textarea
            className="input font-mono text-caption"
            rows={6}
            spellCheck={false}
            placeholder={BULK_PLACEHOLDER}
            value={bulkText}
            onChange={(e) => setBulkText(e.target.value)}
          />
          {bulkError && <div className="text-caption text-status-failed-text">{bulkError}</div>}
          <div>
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setBulkResult(null);
                setBulkError(null);
                bulkAdd.mutate(bulkText);
              }}
              disabled={bulkAdd.isPending || bulkLineCount === 0}
            >
              <span className={`material-symbols-outlined text-[18px] ${bulkAdd.isPending ? "spinner" : ""}`}>
                playlist_add
              </span>
              {bulkAdd.isPending
                ? "Adding…"
                : bulkLineCount > 0
                  ? `Add ${bulkLineCount} prox${bulkLineCount === 1 ? "y" : "ies"}`
                  : "Add proxies"}
            </button>
          </div>

          {bulkResult && (
            <div className="flex flex-col gap-sm border-t border-border-base pt-md">
              <div className="flex flex-wrap items-center gap-xs">
                <Chip tone="success" icon="check_circle">{bulkResult.report.created} created</Chip>
                <Chip tone="dimmed" title="Already added: same host, port and user">
                  {bulkResult.report.skipped} skipped
                </Chip>
                <Chip tone={bulkResult.report.failed > 0 ? "danger" : "neutral"}>
                  {bulkResult.report.failed} failed
                </Chip>
              </div>
              {bulkFailed.length > 0 && (
                <>
                  <div className="border border-border-base rounded-lg overflow-hidden">
                    <table className="w-full text-body">
                      <thead>
                        <tr className="text-left text-caption text-text-muted border-b border-border-base">
                          <th className="px-md py-sm font-medium">Line</th>
                          <th className="px-md py-sm font-medium">Text</th>
                          <th className="px-md py-sm font-medium">Problem</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bulkFailed.map((it) => (
                          <tr key={it.line} className="border-b border-border-base last:border-0">
                            <td className="px-md py-sm font-mono text-caption">{it.line}</td>
                            <td className="px-md py-sm font-mono text-caption break-all">
                              {bulkResult.lines[it.line - 1] ?? ""}
                            </td>
                            <td className="px-md py-sm text-caption text-status-failed-text">
                              {it.message ?? "failed"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-caption text-text-muted">
                    The failed lines are left in the box above. Fix them and add again.
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* List */}
      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden">
        <table className="w-full text-body">
          <thead>
            <tr className="text-left text-caption text-text-muted border-b border-border-base">
              <th className="px-md py-sm font-medium">Proxy</th>
              <th className="px-md py-sm font-medium">Status</th>
              <th className="px-md py-sm font-medium">Egress IP</th>
              <th className="px-md py-sm font-medium">Pools</th>
              <th className="px-md py-sm font-medium">Active</th>
              <th className="px-md py-sm font-medium"></th>
            </tr>
          </thead>
          <tbody>
            {q.isLoading && (
              <tr><td colSpan={6} className="px-md py-lg text-center text-text-muted">Loading...</td></tr>
            )}
            {q.isError && (
              <tr><td colSpan={6} className="px-md py-lg text-center text-status-failed-text">Could not load the proxies. Reload the page to try again.</td></tr>
            )}
            {q.data?.items.length === 0 && (
              <tr><td colSpan={6} className="px-md py-lg text-center text-text-muted">No proxies yet — add one above.</td></tr>
            )}
            {q.data?.items.map((p) => (
              <tr key={p.id} className="border-b border-border-base last:border-0">
                <td className="px-md py-sm">
                  <div className="font-medium text-text-primary">{p.label}</div>
                  <div className="text-caption text-text-muted font-mono">
                    {p.protocol}://{p.host}:{p.port}{p.username ? ` · ${p.username}${p.hasPassword ? ":•••" : ""}` : ""}
                  </div>
                </td>
                <td className="px-md py-sm">
                  <Chip tone={STATUS_TONE[p.status] ?? "neutral"}>{p.status}</Chip>
                  {testResult[p.id] && <div className="text-caption text-text-muted mt-0.5">{testResult[p.id]}</div>}
                  {p.status === "failed" && p.lastError && <div className="text-caption text-status-failed-text mt-0.5">{p.lastError}</div>}
                </td>
                <td className="px-md py-sm font-mono text-caption">{p.egressIp ?? "—"}</td>
                <td className="px-md py-sm">{p.pools}</td>
                <td className="px-md py-sm">
                  <button
                    className={`text-caption font-medium ${p.active ? "text-status-active-text" : "text-text-muted"}`}
                    onClick={() => toggle.mutate(p)}
                  >
                    {p.active ? "Active" : "Disabled"}
                  </button>
                </td>
                <td className="px-md py-sm text-right whitespace-nowrap">
                  <button className="btn-secondary text-caption mr-sm" onClick={() => test.mutate(p.id)} disabled={test.isPending}>
                    {test.isPending && test.variables === p.id ? "Testing…" : "Test"}
                  </button>
                  <button className="text-caption text-status-failed-text" onClick={() => { if (confirm(`Delete proxy ${p.label}?`)) remove.mutate(p.id); }}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
