import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { admins } from "../api/endpoints";
import PageHeader from "../components/PageHeader";
import StatusDot, { type DotTone } from "../components/StatusDot";
import { POOL_TYPE_HINT, POOL_TYPE_LABEL } from "../lib/poolIdentity";

const CSV_HEADER =
  "displayName,projectName,projectSheet,primaryEmail,password,impersonationEmail,totalLicenses,adminCreatedAt,provider,recoveryEmail,poolType";

// recoveryEmail and poolType are optional: the second row leaves both empty on purpose
// (its pool type is detected). The first row is a client's own workspace ("client"), the
// third a workspace on a sub-domain of one of our System Domains ("ours"). A sheet without
// the poolType column still imports: every row's type is then detected.
const EXAMPLE_CSV =
  CSV_HEADER +
  "\n" +
  "Pool-001,Acme Onboarding,https://docs.google.com/spreadsheets/d/abc123,admin@pool001.com,Str0ngPass!,admin@pool001.com,3,2026-01-15,Provider A,recovery@example.com,client\n" +
  "Pool-002,Beta Project,https://docs.google.com/spreadsheets/d/def456,admin@pool002.com,An0therPass!,admin@pool002.com,5,2026-02-01,Provider B,,\n" +
  "Pool-003,,,admin@pool003.our-system-domain.com,Thr33Pass!,admin@pool003.our-system-domain.com,4,2026-03-01,Provider A,recovery@example.com,ours\n";

type ImportRowStatus = Awaited<ReturnType<typeof admins.bulkImport>>["items"][number]["status"];

const ROW_STATUS: Record<ImportRowStatus, { tone: DotTone; label: string }> = {
  created: { tone: "success", label: "Created" },
  updated: { tone: "brand", label: "Updated" },
  skipped: { tone: "neutral", label: "Skipped" },
  failed: { tone: "danger", label: "Failed" },
};

const REQUIRED_COLUMNS = ["displayName", "primaryEmail", "impersonationEmail"];
const OPTIONAL_COLUMNS = [
  "projectName",
  "projectSheet",
  "password",
  "totalLicenses",
  "adminCreatedAt",
  "provider",
  "recoveryEmail",
  "poolType",
];

const COL = "rounded bg-bg-muted px-1.5 py-0.5 font-mono text-[12px] text-text-primary";

export default function BulkImportAdmins() {
  const qc = useQueryClient();
  const [csv, setCsv] = useState("");
  const [verify, setVerify] = useState(false);
  const [autoSync, setAutoSync] = useState(true);

  const importMutation = useMutation({
    mutationFn: () => admins.bulkImport(csv, { verify, autoSync }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-pools"] });
      // New pools start as "Not checked" in the Admin Pools audit counts.
      qc.invalidateQueries({ queryKey: ["pool-audit-summary"] });
    },
  });

  const downloadExample = () => {
    const blob = new Blob([EXAMPLE_CSV], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "admin-pools-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setCsv(String(reader.result ?? ""));
    reader.readAsText(file);
  };

  const result = importMutation.data;
  const updatedCount = result?.updated ?? 0;
  // The type each new pool was added as (the row's, or detected), when the API says so.
  const showType = !!result?.items.some((x) => x.poolType);
  const errorMsg = importMutation.error
    ? (importMutation.error as { response?: { data?: { message?: string } }; message: string })
        .response?.data?.message ??
      (importMutation.error as { message?: string }).message
    : null;

  return (
    <div>
      <PageHeader
        back={{ to: "/admin-pools", label: "Admin pools" }}
        title="Import admin pools"
        subtitle="Upload or paste a CSV with one admin pool per row"
      />

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[2fr_3fr]">
        <section className="card">
          <h2 className="text-h3 text-text-primary">CSV format</h2>
          <dl className="mt-4 flex flex-col gap-4">
            <div>
              <dt className="text-label text-text-secondary">Required columns</dt>
              <dd className="mt-1.5 flex flex-wrap gap-1.5">
                {REQUIRED_COLUMNS.map((c) => (
                  <code key={c} className={COL}>
                    {c}
                  </code>
                ))}
              </dd>
            </div>
            <div>
              <dt className="text-label text-text-secondary">Optional columns</dt>
              <dd className="mt-1.5 flex flex-wrap gap-1.5">
                {OPTIONAL_COLUMNS.map((c) => (
                  <code key={c} className={COL}>
                    {c}
                  </code>
                ))}
              </dd>
            </div>
          </dl>
          <div className="mt-4 flex flex-col gap-2 text-[13px] leading-5 text-text-secondary">
            <p>
              <code className="font-mono text-text-primary">domain</code> comes from{" "}
              <code className="font-mono text-text-primary">primaryEmail</code>, SKU and product use the
              defaults from settings, and the customer ID is filled in by the Google sync.{" "}
              <code className="font-mono text-text-primary">projectSheet</code> is a full URL and{" "}
              <code className="font-mono text-text-primary">adminCreatedAt</code> a date (YYYY-MM-DD).
            </p>
            <p>
              <code className="font-mono text-text-primary">totalLicenses</code> is the seats bought for
              the workspace. After the import, the system reads each new workspace in Google. In a
              client's workspace, the client's users, its admin included, and its domain are recorded
              under the row's project; the rest of the seats are free.
            </p>
            <p>
              <code className="font-mono text-text-primary">password</code> and{" "}
              <code className="font-mono text-text-primary">recoveryEmail</code> are the admin's. Fill both
              in for a client's workspace: when its client cancels, the system signs in as that admin to
              make our sub-domain primary, and Google may ask for the recovery email.
            </p>
            <p>
              <code className="font-mono text-text-primary">poolType</code> is{" "}
              <code className="font-mono text-text-primary">ours</code> for a workspace on our own
              sub-domain that holds only our admin, ready for a new client, or{" "}
              <code className="font-mono text-text-primary">client</code> for a client's workspace bought
              on the client's own domain (Client A), whose admin is the client's. Left empty, or with no
              such column, it is detected from the admin's domain: one of our System Domains or a
              sub-domain of one is ours.
            </p>
            <p>
              A row whose pool already exists (same primary email or domain) is skipped, except that a
              filled <code className="font-mono text-text-primary">recoveryEmail</code> is saved onto
              that pool.
            </p>
          </div>
          <button type="button" className="btn-secondary mt-5" onClick={downloadExample}>
            <span className="material-symbols-outlined text-text-muted">download</span>
            Download template
          </button>
        </section>

        <section className="card">
          <h2 className="text-h3 text-text-primary">Upload CSV</h2>
          <div className="mt-4">
            <label htmlFor="csv-file" className="label">
              CSV file
            </label>
            <input
              id="csv-file"
              type="file"
              accept=".csv,text/csv"
              className="block w-full rounded-lg border border-border-base bg-bg-surface p-1.5 text-[13px] text-text-secondary transition-colors duration-150 ease-out hover:border-border-strong file:mr-3 file:h-7 file:cursor-pointer file:rounded-md file:border file:border-solid file:border-border-base file:bg-bg-muted file:px-3 file:text-[13px] file:font-medium file:text-text-primary hover:file:bg-bg-app"
              onChange={handleFileUpload}
            />
          </div>
          <div className="mt-4">
            <label htmlFor="csv-text" className="label">
              Or paste the CSV
            </label>
            <textarea
              id="csv-text"
              className="input font-mono text-[13px] leading-5"
              rows={10}
              spellCheck={false}
              placeholder={CSV_HEADER}
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
            />
          </div>
          <div className="mt-4 flex flex-col gap-3">
            <label className="flex items-start gap-2.5 text-body text-text-primary">
              <input
                type="checkbox"
                checked={verify}
                onChange={(e) => setVerify(e.target.checked)}
                className="mt-1 accent-brand-primary"
              />
              <span>
                Verify DWD for each row before saving
                <span className="block text-caption text-text-muted">Slower: calls Google once per row</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-body text-text-primary">
              <input
                type="checkbox"
                checked={autoSync}
                onChange={(e) => setAutoSync(e.target.checked)}
                className="mt-1 accent-brand-primary"
              />
              <span>Sync license counts after the pools are created</span>
            </label>
          </div>

          {errorMsg && (
            <div className="mt-4 rounded-lg border border-danger/20 bg-danger-bg px-3 py-2.5 text-body text-status-failed-text">
              {errorMsg}
            </div>
          )}

          <div className="mt-5 flex justify-end">
            <button
              type="button"
              className="btn-primary"
              disabled={!csv.trim() || importMutation.isPending}
              onClick={() => importMutation.mutate()}
            >
              {importMutation.isPending && (
                <span className="material-symbols-outlined spinner">progress_activity</span>
              )}
              {importMutation.isPending ? "Importing…" : "Import"}
            </button>
          </div>
        </section>
      </div>

      {result && (
        <section className="card mt-6">
          <h2 className="text-h3 text-text-primary">Results</h2>
          <dl className="mt-4 flex flex-wrap gap-x-10 gap-y-4">
            <Stat label="Rows" value={result.total} />
            <Stat label="Created" value={result.created} />
            <Stat label="Updated" value={updatedCount} />
            <Stat label="Skipped" value={result.skipped} />
            <Stat label="Failed" value={result.failed} danger={result.failed > 0} />
          </dl>

          <div className="mt-5 max-h-96 overflow-auto rounded-lg border border-border-base">
            <table className="dense-table w-full border-collapse text-left">
              <thead className="sticky top-0 bg-bg-muted text-[12px] text-text-secondary">
                <tr>
                  <th className="w-16 px-4 py-2.5 text-right font-medium">Row</th>
                  <th className="px-4 py-2.5 font-medium">Domain</th>
                  <th className="px-4 py-2.5 font-medium">Status</th>
                  {showType && <th className="px-4 py-2.5 font-medium">Pool type</th>}
                  <th className="px-4 py-2.5 font-medium">Message</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-base text-body text-text-primary">
                {result.items.map((item, i) => {
                  const st: { tone: DotTone; label: string } = ROW_STATUS[item.status] ?? {
                    tone: "neutral",
                    label: item.status,
                  };
                  return (
                    <tr key={i} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                      <td className="px-4 py-2.5 text-right text-[13px] tabular-nums text-text-muted">
                        {item.row}
                      </td>
                      <td className="px-4 py-2.5 font-mono font-medium">{item.domain}</td>
                      <td className="px-4 py-2.5">
                        <StatusDot
                          tone={st.tone}
                          className={item.status === "failed" ? "text-status-failed-text" : ""}
                        >
                          {st.label}
                        </StatusDot>
                      </td>
                      {showType && (
                        <td className="px-4 py-2.5 text-[13px] text-text-secondary">
                          {item.poolType ? (
                            <span className="cursor-help" title={POOL_TYPE_HINT[item.poolType]}>
                              {POOL_TYPE_LABEL[item.poolType]}
                            </span>
                          ) : (
                            <span className="text-text-muted">—</span>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-2.5 text-[13px] text-text-secondary">{item.message ?? ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {updatedCount > 0 && (
            <p className="mt-3 text-caption text-text-muted">
              Recovery email saved on {updatedCount.toLocaleString()} existing pool
              {updatedCount === 1 ? "" : "s"}; nothing else on {updatedCount === 1 ? "it" : "them"} was
              changed
            </p>
          )}
          {autoSync && result.created > 0 && (
            <p className="mt-3 text-caption text-text-muted">
              License sync for {result.created.toLocaleString()} new pool{result.created === 1 ? "" : "s"}{" "}
              is queued and runs in the background
            </p>
          )}
          {(result.importQueued ?? 0) > 0 && (
            <p className="mt-3 text-caption text-text-muted">
              The users already in {result.importQueued === 1 ? "the new pool" : `the ${result.importQueued} new pools`}{" "}
              are being read in Google and recorded in the background, a client's admin among them; each pool
              shows them when it is done
            </p>
          )}
          <div className="mt-5 flex items-center gap-2">
            <Link to="/admin-pools" className="btn-secondary">
              Back to admin pools
            </Link>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                importMutation.reset();
                setCsv("");
              }}
            >
              Import another
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

function Stat({ label, value, danger }: { label: string; value: number; danger?: boolean }) {
  return (
    <div>
      <dt className="text-[13px] text-text-secondary">{label}</dt>
      <dd
        className={`mt-0.5 font-display text-[24px] font-medium leading-8 tabular-nums ${
          danger ? "text-status-failed-text" : "text-text-primary"
        }`}
      >
        {value.toLocaleString()}
      </dd>
    </div>
  );
}
