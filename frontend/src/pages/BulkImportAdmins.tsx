import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { admins } from "../api/endpoints";

const EXAMPLE_CSV =
  "displayName,primaryEmail,domain,impersonationEmail,customerId,totalLicenses,skuId,productId,notes\n" +
  "Pool-001,admin@pool001.com,pool001.com,admin@pool001.com,,3,1010020027,Google-Apps,\n" +
  "Pool-002,admin@pool002.com,pool002.com,admin@pool002.com,C03ab12cd,5,1010020027,Google-Apps,Q2 batch\n" +
  "Pool-003,admin@pool003.com,pool003.com,admin@pool003.com,,3,,,\n";

export default function BulkImportAdmins() {
  const qc = useQueryClient();
  const [csv, setCsv] = useState("");
  const [verify, setVerify] = useState(false);
  const [autoSync, setAutoSync] = useState(true);

  const importMutation = useMutation({
    mutationFn: () => admins.bulkImport(csv, { verify, autoSync }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-pools"] }),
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
  const errorMsg = importMutation.error
    ? (importMutation.error as { response?: { data?: { message?: string } }; message: string })
        .response?.data?.message ??
      (importMutation.error as { message?: string }).message
    : null;

  return (
    <div className="flex flex-col gap-lg max-w-4xl">
      <Link
        to="/admin-pools"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to admin pools
      </Link>
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Bulk Import Admin Pools
        </h1>
        <p className="text-body text-text-secondary mt-1">
          Upload or paste a CSV with one admin pool per row. Existing pools (matched by primary
          email or domain) will be skipped automatically.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <h2 className="text-h3 font-h3 text-text-primary mb-sm">CSV format</h2>
        <p className="text-caption text-text-secondary mb-1">
          Required columns:{" "}
          <code className="font-mono text-text-primary">
            displayName, primaryEmail, domain, impersonationEmail
          </code>
        </p>
        <p className="text-caption text-text-secondary mb-md">
          Optional columns:{" "}
          <code className="font-mono text-text-primary">
            customerId, totalLicenses, skuId, productId, notes
          </code>
        </p>
        <button type="button" className="btn-secondary" onClick={downloadExample}>
          <span className="material-symbols-outlined text-[18px]">download</span>
          Download example template
        </button>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <h2 className="text-h3 font-h3 text-text-primary mb-md">Upload CSV</h2>
        <div className="flex gap-sm mb-sm">
          <input
            type="file"
            accept=".csv,text/csv"
            className="block w-full text-body border border-border-base rounded-lg p-2 file:mr-3 file:py-1 file:px-3 file:rounded file:border-0 file:bg-brand-primary file:text-white file:cursor-pointer hover:file:bg-brand-primary-hover"
            onChange={handleFileUpload}
          />
        </div>
        <p className="text-caption text-text-muted mb-1">…or paste CSV content directly:</p>
        <textarea
          className="input font-mono text-caption"
          rows={10}
          placeholder="displayName,primaryEmail,domain,impersonationEmail,..."
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
        />
        <div className="grid grid-cols-2 gap-sm mt-md">
          <label className="flex items-center gap-2 text-body text-text-primary">
            <input
              type="checkbox"
              checked={verify}
              onChange={(e) => setVerify(e.target.checked)}
              className="accent-brand-primary"
            />
            Verify DWD before saving each (slower; calls Google for each row)
          </label>
          <label className="flex items-center gap-2 text-body text-text-primary">
            <input
              type="checkbox"
              checked={autoSync}
              onChange={(e) => setAutoSync(e.target.checked)}
              className="accent-brand-primary"
            />
            Auto-sync license count after creation
          </label>
        </div>

        <div className="flex justify-end mt-md">
          <button
            type="button"
            className="btn-primary"
            disabled={!csv.trim() || importMutation.isPending}
            onClick={() => importMutation.mutate()}
          >
            <span
              className={`material-symbols-outlined text-[18px] ${importMutation.isPending ? "spinner" : ""}`}
            >
              upload
            </span>
            {importMutation.isPending ? "Importing..." : "Import"}
          </button>
        </div>

        {errorMsg && (
          <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg mt-md">
            {errorMsg}
          </div>
        )}
      </div>

      {result && (
        <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
          <h2 className="text-h3 font-h3 text-text-primary mb-md">Results</h2>
          <div className="grid grid-cols-4 gap-sm mb-md">
            <Stat label="Total rows" value={result.total} />
            <Stat label="Created" value={result.created} tone="success" />
            <Stat label="Skipped" value={result.skipped} tone="muted" />
            <Stat label="Failed" value={result.failed} tone="danger" />
          </div>

          <div className="overflow-x-auto max-h-96 border border-border-base rounded-lg">
            <table className="w-full text-left border-collapse">
              <thead className="bg-bg-muted text-label text-text-secondary sticky top-0">
                <tr>
                  <th className="px-md py-sm font-medium">Row</th>
                  <th className="px-md py-sm font-medium">Domain</th>
                  <th className="px-md py-sm font-medium">Status</th>
                  <th className="px-md py-sm font-medium">Message</th>
                </tr>
              </thead>
              <tbody className="text-body text-text-primary divide-y divide-border-base">
                {result.items.map((item, i) => (
                  <tr key={i}>
                    <td className="px-md py-sm font-mono text-caption">{item.row}</td>
                    <td className="px-md py-sm font-mono text-caption">{item.domain}</td>
                    <td className="px-md py-sm">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded text-caption border ${
                          item.status === "created"
                            ? "bg-success-bg text-status-active-text border-success/20"
                            : item.status === "skipped"
                              ? "bg-bg-muted text-text-muted border-border-base"
                              : "bg-danger-bg text-status-failed-text border-danger/20"
                        }`}
                      >
                        {item.status}
                      </span>
                    </td>
                    <td className="px-md py-sm text-caption text-text-secondary">
                      {item.message ?? ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: "success" | "danger" | "muted";
}) {
  const valueColor =
    tone === "success"
      ? "text-status-active-text"
      : tone === "danger"
        ? "text-status-failed-text"
        : tone === "muted"
          ? "text-text-muted"
          : "text-text-primary";
  return (
    <div className="bg-bg-surface border border-border-base rounded-lg p-md">
      <div className="text-caption uppercase tracking-wider text-text-muted">{label}</div>
      <div className={`text-h2 font-display mt-1 ${valueColor}`}>{value}</div>
    </div>
  );
}
