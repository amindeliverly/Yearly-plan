import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import Papa from "papaparse";
import { admins, clients, orders } from "../api/endpoints";

interface UserDraft {
  emailPrefix: string;
  fullName: string;
  password?: string;
}
interface DomainDraft {
  domain: string;
  adminAccountId: string;
  detectInfo?: {
    matches: Array<{ adminId: string; displayName: string; verified: boolean }>;
    errors: number;
    scanned: number;
  };
}

type UserMode = "template" | "csv";
type PasswordMode = "auto" | "common";

interface CsvRow {
  domain: string;
  emailPrefix: string;
  fullName: string;
  password?: string;
}

export default function NewOrder() {
  const navigate = useNavigate();

  // Step 1 — Client
  const [clientMode, setClientMode] = useState<"existing" | "new">("new");
  const [clientId, setClientId] = useState("");
  const [clientSearch, setClientSearch] = useState("");
  const [newClient, setNewClient] = useState({ fullName: "", email: "", companyName: "", phone: "" });

  // Step 2 — Plan & Billing
  const [meta, setMeta] = useState({
    subscriptionType: "Google Workspace Business Starter",
    billingCycle: "yearly" as "monthly" | "yearly",
    costPerSeat: 0,
    currency: "USD",
    numberOfDomains: 1,
    accountsPerDomain: 1,
    notes: "",
  });

  // Step 3 — Domains & Users
  const [userMode, setUserMode] = useState<UserMode>("template");
  const [domainsDraft, setDomainsDraft] = useState<DomainDraft[]>([
    { domain: "", adminAccountId: "" },
  ]);
  const [templateUsers, setTemplateUsers] = useState<UserDraft[]>([
    { emailPrefix: "", fullName: "", password: "" },
  ]);
  const [passwordMode, setPasswordMode] = useState<PasswordMode>("auto");
  const [commonPassword, setCommonPassword] = useState("");

  // CSV mode state
  const [csvRows, setCsvRows] = useState<CsvRow[]>([]);
  const [csvErrors, setCsvErrors] = useState<string[]>([]);

  const [error, setError] = useState<string | null>(null);

  // Sync domain count and template-user count from Step 2 fields
  useEffect(() => {
    if (userMode !== "template") return;
    const target = Math.max(1, meta.numberOfDomains);
    setDomainsDraft((prev) => {
      if (prev.length === target) return prev;
      const next = [...prev];
      while (next.length < target) next.push({ domain: "", adminAccountId: "" });
      while (next.length > target) next.pop();
      return next;
    });
    const userTarget = Math.max(1, meta.accountsPerDomain);
    setTemplateUsers((prev) => {
      if (prev.length === userTarget) return prev;
      const next = [...prev];
      while (next.length < userTarget) next.push({ emailPrefix: "", fullName: "" });
      while (next.length > userTarget) next.pop();
      return next;
    });
  }, [userMode, meta.numberOfDomains, meta.accountsPerDomain]);

  const adminList = useQuery({
    queryKey: ["admins-for-order"],
    queryFn: () => admins.list({ status: "active", orderBy: "free_licenses_desc", limit: 1000 }),
  });

  const clientList = useQuery({
    queryKey: ["clients", "for-order", clientSearch],
    queryFn: () => clients.list({ search: clientSearch, limit: 20 }),
    enabled: clientMode === "existing",
  });

  const detect = useMutation({
    mutationFn: ({ domain }: { domain: string; di: number }) => admins.detectDomain(domain),
    onSuccess: (data, vars) => {
      setDomainsDraft((prev) =>
        prev.map((d, idx) =>
          idx === vars.di
            ? {
                ...d,
                detectInfo: { matches: data.matches, errors: data.errors.length, scanned: data.scannedPools },
                adminAccountId: data.matches[0]?.adminId ?? d.adminAccountId,
              }
            : d,
        ),
      );
    },
  });

  // ────────────────────────────────────────────────────────────────────
  // Build the final domains[] payload from the chosen mode
  // ────────────────────────────────────────────────────────────────────
  const builtDomains = useMemo(() => {
    if (userMode === "csv") {
      const grouped = new Map<string, { adminAccountId: string; users: UserDraft[] }>();
      const adminLookup = new Map(domainsDraft.map((d) => [d.domain.toLowerCase(), d.adminAccountId]));
      for (const row of csvRows) {
        const key = row.domain.toLowerCase();
        if (!grouped.has(key)) {
          grouped.set(key, {
            adminAccountId: adminLookup.get(key) ?? "",
            users: [],
          });
        }
        grouped.get(key)!.users.push({
          emailPrefix: row.emailPrefix,
          fullName: row.fullName,
          password: row.password,
        });
      }
      return [...grouped.entries()].map(([domain, v]) => ({
        domain: domain.toLowerCase(),
        adminAccountId: v.adminAccountId || undefined,
        users: v.users.map((u) => ({
          emailPrefix: u.emailPrefix.toLowerCase(),
          fullName: u.fullName,
          ...(u.password ? { password: u.password } : {}),
        })),
      }));
    }
    // template mode
    return domainsDraft.map((d) => ({
      domain: d.domain.toLowerCase(),
      adminAccountId: d.adminAccountId || undefined,
      users: templateUsers.map((u) => ({
        emailPrefix: u.emailPrefix.toLowerCase(),
        fullName: u.fullName,
        ...(passwordMode === "common" && commonPassword
          ? { password: commonPassword }
          : u.password
          ? { password: u.password }
          : {}),
      })),
    }));
  }, [userMode, domainsDraft, templateUsers, csvRows, passwordMode, commonPassword]);

  const totalSeats = useMemo(() => {
    return builtDomains.reduce((s, d) => s + d.users.length, 0);
  }, [builtDomains]);

  const totalPrice = totalSeats * (meta.costPerSeat || 0);

  // ────────────────────────────────────────────────────────────────────
  const submit = useMutation({
    mutationFn: () =>
      orders.create({
        ...(clientMode === "existing" ? { clientId } : { newClient }),
        subscriptionType: meta.subscriptionType,
        billingCycle: meta.billingCycle,
        costPerSeat: meta.costPerSeat || undefined,
        currency: meta.currency,
        notes: meta.notes || undefined,
        domains: builtDomains,
      }),
    onSuccess: (data) => navigate(`/orders/${data.order.id}`),
    onError: (err: { response?: { data?: { message?: string } }; message: string }) => {
      setError(err.response?.data?.message ?? err.message);
    },
  });

  // ────────────────────────────────────────────────────────────────────
  // CSV handling
  // ────────────────────────────────────────────────────────────────────
  const downloadExampleCsv = () => {
    const csv =
      "domain,emailPrefix,fullName,password\n" +
      "site1.com,alice,Alice Johnson,Permanent#Pass1\n" +
      "site1.com,bob,Bob Smith,\n" +
      "site2.com,carol,Carol Diaz,\n";
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "users-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCsvUpload = (file: File) => {
    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        const errs: string[] = [];
        const rows: CsvRow[] = [];
        results.data.forEach((row, i) => {
          const domain = (row.domain ?? "").trim();
          const emailPrefix = (row.emailPrefix ?? "").trim();
          const fullName = (row.fullName ?? "").trim();
          const password = (row.password ?? "").trim();
          if (!domain || !emailPrefix || !fullName) {
            errs.push(`Row ${i + 2}: missing required field (domain/emailPrefix/fullName)`);
            return;
          }
          if (password && password.length < 8) {
            errs.push(`Row ${i + 2} (${emailPrefix}@${domain}): password must be at least 8 chars`);
            return;
          }
          rows.push({ domain, emailPrefix, fullName, password: password || undefined });
        });
        setCsvErrors(errs);
        setCsvRows(rows);
        // Auto-create the domains list for admin pool selection
        const uniqueDomains = [...new Set(rows.map((r) => r.domain.toLowerCase()))];
        setDomainsDraft(uniqueDomains.map((d) => ({ domain: d, adminAccountId: "" })));
      },
      error: (err) => setCsvErrors([err.message]),
    });
  };

  // ────────────────────────────────────────────────────────────────────
  // Validation + submit
  // ────────────────────────────────────────────────────────────────────
  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (clientMode === "existing" && !clientId) {
      setError("Select a client");
      return;
    }
    if (clientMode === "new" && (!newClient.fullName || !newClient.email)) {
      setError("New client needs full name and email");
      return;
    }

    if (passwordMode === "common" && commonPassword && commonPassword.length < 8) {
      setError("Common password must be at least 8 characters");
      return;
    }

    if (builtDomains.length === 0) {
      setError("Add at least one domain");
      return;
    }
    for (const d of builtDomains) {
      if (!d.domain) {
        setError("All domains must have a name");
        return;
      }
      if (d.users.length === 0) {
        setError(`Domain ${d.domain} has no users`);
        return;
      }
      for (const u of d.users) {
        if (!u.emailPrefix || !u.fullName) {
          setError(`Each user must have email prefix and full name (in domain ${d.domain})`);
          return;
        }
      }
    }
    submit.mutate();
  };

  // ────────────────────────────────────────────────────────────────────
  return (
    <div className="max-w-4xl">
      <Link to="/orders" className="text-blue-600 text-sm hover:underline">← Back to orders</Link>
      <h1 className="text-2xl font-semibold mt-2 mb-6">New Order</h1>

      <form onSubmit={onSubmit} className="space-y-6">
        {error && <div className="bg-red-50 text-red-700 text-sm p-3 rounded">{error}</div>}

        {/* ─── Step 1: Client ─── */}
        <div className="card">
          <h2 className="text-lg font-semibold mb-3">1. Client</h2>
          <div className="flex gap-3 mb-3">
            <button type="button" onClick={() => setClientMode("new")} className={clientMode === "new" ? "btn-primary" : "btn-secondary"}>New Client</button>
            <button type="button" onClick={() => setClientMode("existing")} className={clientMode === "existing" ? "btn-primary" : "btn-secondary"}>Existing Client</button>
          </div>

          {clientMode === "new" ? (
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Full name *</label><input className="input" required value={newClient.fullName} onChange={(e) => setNewClient({ ...newClient, fullName: e.target.value })} /></div>
              <div><label className="label">Email *</label><input className="input" type="email" required value={newClient.email} onChange={(e) => setNewClient({ ...newClient, email: e.target.value })} /></div>
              <div><label className="label">Company</label><input className="input" value={newClient.companyName} onChange={(e) => setNewClient({ ...newClient, companyName: e.target.value })} /></div>
              <div><label className="label">Phone</label><input className="input" value={newClient.phone} onChange={(e) => setNewClient({ ...newClient, phone: e.target.value })} /></div>
            </div>
          ) : (
            <div>
              <input className="input mb-2" placeholder="Search existing clients..." value={clientSearch} onChange={(e) => setClientSearch(e.target.value)} />
              <select className="input" value={clientId} onChange={(e) => setClientId(e.target.value)}>
                <option value="">— select client —</option>
                {clientList.data?.items.map((c) => (
                  <option key={c.id} value={c.id}>{c.fullName} ({c.email}) {c.companyName ? `· ${c.companyName}` : ""}</option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* ─── Step 2: Plan & Billing ─── */}
        <div className="card">
          <h2 className="text-lg font-semibold mb-3">2. Plan & Billing</h2>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label">Plan *</label>
              <input className="input" required value={meta.subscriptionType} onChange={(e) => setMeta({ ...meta, subscriptionType: e.target.value })} />
            </div>
            <div>
              <label className="label">Billing</label>
              <select className="input" value={meta.billingCycle} onChange={(e) => setMeta({ ...meta, billingCycle: e.target.value as "monthly" | "yearly" })}>
                <option value="yearly">Yearly</option>
                <option value="monthly">Monthly</option>
              </select>
            </div>
            <div>
              <label className="label">Cost per seat</label>
              <input className="input" type="number" step="0.01" min={0} value={meta.costPerSeat} onChange={(e) => setMeta({ ...meta, costPerSeat: Number(e.target.value) })} />
            </div>
            <div>
              <label className="label">Currency</label>
              <input className="input" maxLength={3} value={meta.currency} onChange={(e) => setMeta({ ...meta, currency: e.target.value.toUpperCase() })} />
            </div>
            <div>
              <label className="label">Number of domains *</label>
              <input className="input" type="number" min={1} value={meta.numberOfDomains} onChange={(e) => setMeta({ ...meta, numberOfDomains: Math.max(1, Number(e.target.value)) })} disabled={userMode === "csv"} />
              {userMode === "csv" && <p className="text-xs text-slate-500 mt-1">Driven by CSV in CSV mode.</p>}
            </div>
            <div>
              <label className="label">Accounts per domain *</label>
              <input className="input" type="number" min={1} value={meta.accountsPerDomain} onChange={(e) => setMeta({ ...meta, accountsPerDomain: Math.max(1, Number(e.target.value)) })} disabled={userMode === "csv"} />
              {userMode === "csv" && <p className="text-xs text-slate-500 mt-1">Driven by CSV in CSV mode.</p>}
            </div>
          </div>

          {/* Pricing preview */}
          <div className="bg-blue-50 border border-blue-200 rounded p-3 mt-4 text-sm">
            <div className="flex justify-between">
              <span className="text-slate-700">
                {userMode === "csv"
                  ? `${builtDomains.length} domain${builtDomains.length === 1 ? "" : "s"} · ${totalSeats} seats (from CSV)`
                  : `${meta.numberOfDomains} × ${meta.accountsPerDomain} = ${meta.numberOfDomains * meta.accountsPerDomain} seats`}
              </span>
              <span className="font-semibold text-blue-900">
                {meta.currency} {totalPrice.toFixed(2)} / {meta.billingCycle === "yearly" ? "year" : "month"}
              </span>
            </div>
          </div>

          <div className="mt-3">
            <label className="label">Notes</label>
            <textarea className="input" rows={2} value={meta.notes} onChange={(e) => setMeta({ ...meta, notes: e.target.value })} />
          </div>
        </div>

        {/* ─── Step 3: Domains, Admin Pools & Users ─── */}
        <div className="card">
          <div className="flex items-baseline justify-between mb-3">
            <h2 className="text-lg font-semibold">3. Domains, Admin Pools & Users</h2>
            <div className="text-sm text-slate-500">Total: <span className="font-semibold text-slate-900">{totalSeats}</span> seat{totalSeats === 1 ? "" : "s"} · {builtDomains.length} domain{builtDomains.length === 1 ? "" : "s"}</div>
          </div>

          {/* Mode toggle */}
          <div className="flex gap-2 mb-4 border-b border-slate-200">
            <button type="button" onClick={() => setUserMode("template")} className={`px-3 py-2 text-sm font-medium border-b-2 transition ${userMode === "template" ? "border-blue-600 text-blue-600" : "border-transparent text-slate-500 hover:text-slate-900"}`}>
              Template (same users on all domains)
            </button>
            <button type="button" onClick={() => setUserMode("csv")} className={`px-3 py-2 text-sm font-medium border-b-2 transition ${userMode === "csv" ? "border-blue-600 text-blue-600" : "border-transparent text-slate-500 hover:text-slate-900"}`}>
              CSV (custom users per domain)
            </button>
          </div>

          {userMode === "template" ? (
            <div className="space-y-4">
              {/* Password mode */}
              <div className="bg-slate-50 rounded p-3 text-sm">
                <div className="flex gap-4">
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={passwordMode === "auto"} onChange={() => setPasswordMode("auto")} />
                    Auto-generate temp password (force change at first login)
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" checked={passwordMode === "common"} onChange={() => setPasswordMode("common")} />
                    Set common permanent password
                  </label>
                </div>
                {passwordMode === "common" && (
                  <input
                    className="input mt-2"
                    type="text"
                    placeholder="Min 8 characters"
                    value={commonPassword}
                    onChange={(e) => setCommonPassword(e.target.value)}
                  />
                )}
              </div>

              {/* Domain inputs */}
              <div>
                <h3 className="text-sm font-medium mb-2">Domains ({domainsDraft.length})</h3>
                <div className="space-y-2">
                  {domainsDraft.map((d, di) => (
                    <div key={di} className="border border-slate-200 rounded p-3 space-y-2">
                      <div className="flex items-baseline gap-2">
                        <input
                          className="input flex-1"
                          placeholder={`Domain ${di + 1} (e.g. site${di + 1}.com)`}
                          value={d.domain}
                          onChange={(e) =>
                            setDomainsDraft(domainsDraft.map((x, idx) => (idx === di ? { ...x, domain: e.target.value } : x)))
                          }
                        />
                        <button
                          type="button"
                          className="btn-secondary text-xs"
                          disabled={!d.domain || detect.isPending}
                          onClick={() => detect.mutate({ domain: d.domain, di })}
                        >
                          Detect
                        </button>
                      </div>
                      {d.detectInfo && d.detectInfo.matches.length > 0 && (
                        <div className="text-xs bg-emerald-50 text-emerald-800 p-2 rounded">
                          Found in: {d.detectInfo.matches.map((m) => m.displayName).join(", ")}
                        </div>
                      )}
                      <select
                        className="input text-sm"
                        value={d.adminAccountId}
                        onChange={(e) =>
                          setDomainsDraft(domainsDraft.map((x, idx) => (idx === di ? { ...x, adminAccountId: e.target.value } : x)))
                        }
                      >
                        <option value="">Auto-pick admin pool (most free)</option>
                        {adminList.data?.items.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.display_name} — {a.domain} ({a.free_licenses ?? a.total_licenses} free)
                            {d.detectInfo?.matches.find((m) => m.adminId === a.id) ? " ✓ has this domain" : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              {/* Template users */}
              <div>
                <h3 className="text-sm font-medium mb-2">
                  Template users — these {templateUsers.length} user{templateUsers.length === 1 ? "" : "s"} will be created on EACH of {domainsDraft.length} domain{domainsDraft.length === 1 ? "" : "s"}
                </h3>
                <div className="space-y-2">
                  {templateUsers.map((u, ui) => (
                    <div key={ui} className="flex items-baseline gap-2">
                      <input
                        className="input flex-1"
                        placeholder="email-prefix"
                        value={u.emailPrefix}
                        onChange={(e) =>
                          setTemplateUsers(templateUsers.map((x, idx) => (idx === ui ? { ...x, emailPrefix: e.target.value } : x)))
                        }
                      />
                      <input
                        className="input flex-1"
                        placeholder="Full name"
                        value={u.fullName}
                        onChange={(e) =>
                          setTemplateUsers(templateUsers.map((x, idx) => (idx === ui ? { ...x, fullName: e.target.value } : x)))
                        }
                      />
                    </div>
                  ))}
                </div>
                <p className="text-xs text-slate-500 mt-2">
                  Adjust "Accounts per domain" in Step 2 to add or remove user rows.
                </p>
              </div>
            </div>
          ) : (
            // CSV mode
            <div className="space-y-3">
              <div className="bg-slate-50 rounded p-3 text-sm">
                <div className="font-medium mb-2">Upload a CSV with these columns:</div>
                <code className="block bg-white p-2 rounded text-xs">
                  domain,emailPrefix,fullName,password
                </code>
                <p className="text-xs text-slate-600 mt-2">
                  Each row = one user. Group rows by domain. The <code>password</code> column is optional —
                  empty means auto-generated temporary password (force change at first login).
                  If filled, it becomes a permanent password.
                </p>
                <button type="button" className="btn-secondary mt-2 text-xs" onClick={downloadExampleCsv}>
                  ⬇ Download example CSV
                </button>
              </div>

              <input
                type="file"
                accept=".csv,text/csv"
                className="block w-full text-sm border border-slate-300 rounded p-2"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleCsvUpload(f);
                }}
              />

              {csvErrors.length > 0 && (
                <div className="bg-red-50 text-red-700 text-xs p-3 rounded">
                  {csvErrors.map((e, i) => <div key={i}>{e}</div>)}
                </div>
              )}

              {csvRows.length > 0 && (
                <>
                  <div className="text-sm">
                    <strong>{csvRows.length}</strong> users across <strong>{builtDomains.length}</strong> domains parsed.
                  </div>

                  <div>
                    <h3 className="text-sm font-medium mb-2">Assign admin pool per domain</h3>
                    <div className="space-y-2">
                      {domainsDraft.map((d, di) => (
                        <div key={di} className="flex items-center gap-2 text-sm">
                          <span className="font-mono w-48">{d.domain}</span>
                          <select
                            className="input text-sm flex-1"
                            value={d.adminAccountId}
                            onChange={(e) =>
                              setDomainsDraft(domainsDraft.map((x, idx) => (idx === di ? { ...x, adminAccountId: e.target.value } : x)))
                            }
                          >
                            <option value="">Auto-pick</option>
                            {adminList.data?.items.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.display_name} — {a.domain} ({a.free_licenses ?? a.total_licenses} free)
                              </option>
                            ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="overflow-x-auto max-h-64 border border-slate-200 rounded">
                    <table className="w-full text-xs">
                      <thead className="text-left text-slate-500 bg-slate-50 sticky top-0">
                        <tr>
                          <th className="p-2">Domain</th>
                          <th>Email</th>
                          <th>Name</th>
                          <th>Password</th>
                        </tr>
                      </thead>
                      <tbody>
                        {csvRows.slice(0, 100).map((r, i) => (
                          <tr key={i} className="border-t border-slate-100">
                            <td className="p-2 font-mono">{r.domain}</td>
                            <td className="font-mono">{r.emailPrefix}@{r.domain}</td>
                            <td>{r.fullName}</td>
                            <td>{r.password ? "✓ permanent" : "auto-generated"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {csvRows.length > 100 && (
                      <div className="p-2 text-xs text-slate-500 text-center">
                        Showing first 100 of {csvRows.length} rows...
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-3 pb-8">
          <Link to="/orders" className="btn-secondary">Cancel</Link>
          <button type="submit" className="btn-primary" disabled={submit.isPending}>
            {submit.isPending ? "Creating..." : `Create order (${totalSeats} users)`}
          </button>
        </div>
      </form>
    </div>
  );
}
