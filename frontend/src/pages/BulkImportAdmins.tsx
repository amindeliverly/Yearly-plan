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
  const errorMsg =
    importMutation.error
      ? (importMutation.error as { response?: { data?: { message?: string } }; message: string })
          .response?.data?.message ??
        (importMutation.error as { message?: string }).message
      : null;

  return (
    <div className="max-w-4xl">
      <Link to="/admin-pools" className="text-blue-600 text-sm hover:underline">
        ← Back to admin pools
      </Link>
      <h1 className="text-2xl font-semibold mt-2 mb-2">Bulk Import Admin Pools</h1>
      <p className="text-sm text-slate-600 mb-6">
        Upload or paste a CSV with one admin pool per row. Existing pools (matched by primary
        email or domain) will be skipped automatically.
      </p>

      <div className="card mb-6">
        <h2 className="text-base font-semibold mb-3">CSV format</h2>
        <p className="text-xs text-slate-600 mb-2">
          Required columns: <code>displayName, primaryEmail, domain, impersonationEmail</code>
        </p>
        <p className="text-xs text-slate-600 mb-3">
          Optional columns: <code>customerId, totalLicenses, skuId, productId, notes</code>
        </p>
        <button type="button" className="btn-secondary text-xs" onClick={downloadExample}>
          ⬇ Download example template
        </button>
      </div>

      <div className="card mb-6">
        <h2 className="text-base font-semibold mb-3">Upload CSV</h2>
        <div className="flex gap-3 mb-3">
          <input
            type="file"
            accept=".csv,text/csv"
            className="block w-full text-sm border border-slate-300 rounded p-2"
            onChange={handleFileUpload}
          />
        </div>
        <p className="text-xs text-slate-500 mb-2">…or paste CSV content directly:</p>
        <textarea
          className="input font-mono text-xs"
          rows={10}
          placeholder="displayName,primaryEmail,domain,impersonationEmail,..."
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
        />
        <div className="grid grid-cols-2 gap-3 mt-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={verify}
              onChange={(e) => setVerify(e.target.checked)}
            />
            Verify DWD before saving each (slower; calls Google for each row)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={autoSync}
              onChange={(e) => setAutoSync(e.target.checked)}
            />
            Auto-sync license count after creation
          </label>
        </div>

        <div className="flex justify-end mt-4">
          <button
            type="button"
            className="btn-primary"
            disabled={!csv.trim() || importMutation.isPending}
            onClick={() => importMutation.mutate()}
          >
            {importMutation.isPending ? "Importing..." : "Import"}
          </button>
        </div>

        {errorMsg && (
          <div className="bg-red-50 text-red-700 text-sm p-3 rounded mt-4">{errorMsg}</div>
        )}
      </div>

      {result && (
        <div className="card">
          <h2 className="text-base font-semibold mb-3">Results</h2>
          <div className="grid grid-cols-4 gap-3 mb-4">
            <Stat label="Total rows" value={result.total} />
            <Stat label="Created" value={result.created} tone="text-emerald-700" />
            <Stat label="Skipped" value={result.skipped} tone="text-slate-500" />
            <Stat label="Failed" value={result.failed} tone="text-red-700" />
          </div>

          <div className="overflow-x-auto max-h-96 border border-slate-200 rounded">
            <table className="w-full text-sm">
              <thead className="text-left text-slate-500 bg-slate-50 sticky top-0">
                <tr>
                  <th className="p-2">Row</th>
                  <th>Domain</th>
                  <th>Status</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {result.items.map((item, i) => (
                  <tr key={i} className="border-t border-slate-100">
                    <td className="p-2 font-mono text-xs">{item.row}</td>
                    <td className="font-mono text-xs">{item.domain}</td>
                    <td>
                      <span
                        className={`badge ${
                          item.status === "created"
                            ? "bg-emerald-100 text-emerald-700"
                            : item.status === "skipped"
                            ? "bg-slate-100 text-slate-500"
                            : "bg-red-100 text-red-700"
                        }`}
                      >
                        {item.status}
                      </span>
                    </td>
                    <td className="text-xs text-slate-600">{item.message ?? ""}</td>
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

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="card !p-3">
      <div className="text-xs uppercase text-slate-500">{label}</div>
      <div className={`text-2xl font-semibold mt-1 ${tone ?? ""}`}>{value}</div>
    </div>
  );
}
