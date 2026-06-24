import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import Papa from "papaparse";
import { admins, clients, employees, orders } from "../api/endpoints";
import type { ManualPaymentGateway, PaymentMethod } from "../api/types";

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

  // Step 2b — Sales context
  const [sales, setSales] = useState({
    platform: "",
    groupName: "",
    groupLink: "",
    dealClosedById: "",
  });

  // Step 2c — Payment method
  const [payment, setPayment] = useState<{
    method: PaymentMethod;
    manualGateway: ManualPaymentGateway | "";
    manualInfo: string;
    manuallyPaid: boolean;
  }>({
    method: "stripe",
    manualGateway: "",
    manualInfo: "",
    manuallyPaid: false,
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

  const employeeList = useQuery({
    queryKey: ["employees", "for-order"],
    queryFn: () => employees.list({ active: true }),
  });

  // Auto-fill plan + cost from existing client's latest order
  useEffect(() => {
    if (clientMode !== "existing" || !clientId) return;
    let cancelled = false;
    orders.latestForClient(clientId).then((r) => {
      if (cancelled || !r.order) return;
      setMeta((m) => ({
        ...m,
        subscriptionType: r.order!.subscriptionType,
        costPerSeat: r.order!.costPerSeat ? Number(r.order!.costPerSeat) : 0,
        currency: r.order!.currency,
        billingCycle: "monthly",
      }));
      setPayment((p) => ({ ...p, method: r.order!.paymentMethod }));
      if (r.order!.platform) {
        setSales((s) => ({ ...s, platform: r.order!.platform ?? "" }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [clientMode, clientId]);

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
        platform: sales.platform || undefined,
        groupName: sales.groupName || undefined,
        groupLink: sales.groupLink || undefined,
        dealClosedById: sales.dealClosedById || undefined,
        paymentMethod: payment.method,
        ...(payment.method === "manual" && {
          manualPaymentGateway: payment.manualGateway || undefined,
          manualBillingInfo: payment.manualInfo || undefined,
          manuallyPaid: payment.manuallyPaid,
        }),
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
    <div className="flex flex-col gap-md">
      <Link
        to="/orders"
        className="text-caption text-text-secondary hover:text-brand-primary inline-flex items-center gap-1 w-fit"
      >
        <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        Back to orders
      </Link>
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">New Order</h1>
        <p className="text-body text-text-secondary mt-1">
          Create a new client order with domains, users, and admin pool assignment.
        </p>
      </div>

      {/* Step progress bar */}
      <div className="flex items-center px-2 mb-1">
        {[1, 2, 3, 4].map((n) => (
          <div key={n} className="flex items-center flex-1">
            <div
              className={`w-8 h-8 rounded-full flex items-center justify-center text-label font-semibold shrink-0 ${
                n === 1
                  ? "bg-brand-primary text-white"
                  : n === 2
                    ? "border-2 border-brand-primary bg-brand-primary/10 text-brand-primary"
                    : "border border-border-base bg-bg-surface text-text-muted"
              }`}
            >
              {n}
            </div>
            <div className="flex-1 h-px bg-border-base mx-3" />
          </div>
        ))}
        <div className="w-8 h-8 rounded-full border border-border-base bg-bg-surface text-text-muted flex items-center justify-center shrink-0">
          <span className="material-symbols-outlined text-[18px]">more_horiz</span>
        </div>
      </div>

      <form onSubmit={onSubmit} className="flex flex-col gap-md">
        {error && <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-body p-md rounded-lg">{error}</div>}

        <div className="xl:columns-3 gap-md [&>div]:mb-md [&>div]:break-inside-avoid">
        {/* ─── Step 1: Client ─── */}
        <div className="card-accent p-md">
          <div className="section-head"><span className="step-badge">1</span>Client</div>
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
        <div className="card-accent p-md">
          <div className="section-head"><span className="step-badge">2</span>Plan & Billing</div>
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
              {userMode === "csv" && <p className="text-caption text-text-muted mt-1">Driven by CSV in CSV mode.</p>}
            </div>
            <div>
              <label className="label">Accounts per domain *</label>
              <input className="input" type="number" min={1} value={meta.accountsPerDomain} onChange={(e) => setMeta({ ...meta, accountsPerDomain: Math.max(1, Number(e.target.value)) })} disabled={userMode === "csv"} />
              {userMode === "csv" && <p className="text-caption text-text-muted mt-1">Driven by CSV in CSV mode.</p>}
            </div>
          </div>

          {/* Pricing preview */}
          <div className="bg-info-bg border border-info/20 rounded-lg p-md mt-md text-body">
            <div className="flex justify-between">
              <span className="text-text-secondary">
                {userMode === "csv"
                  ? `${builtDomains.length} domain${builtDomains.length === 1 ? "" : "s"} · ${totalSeats} seats (from CSV)`
                  : `${meta.numberOfDomains} × ${meta.accountsPerDomain} = ${meta.numberOfDomains * meta.accountsPerDomain} seats`}
              </span>
              <span className="font-semibold text-status-pending-text">
                {meta.currency} {totalPrice.toFixed(2)} / {meta.billingCycle === "yearly" ? "year" : "month"}
              </span>
            </div>
          </div>

          <div className="mt-3">
            <label className="label">Notes</label>
            <textarea className="input" rows={2} value={meta.notes} onChange={(e) => setMeta({ ...meta, notes: e.target.value })} />
          </div>
        </div>

        {/* ─── Step 2b: Sales context ─── */}
        <div className="card-accent p-md">
          <div className="section-head">
            <span className="material-symbols-outlined text-brand-primary text-[20px]">groups</span>
            Sales Context
          </div>
          <div className="grid grid-cols-2 gap-sm">
            <div>
              <label className="label">Platform</label>
              <input
                className="input"
                placeholder="e.g. Facebook, Instagram, WhatsApp"
                value={sales.platform}
                onChange={(e) => setSales({ ...sales, platform: e.target.value })}
              />
            </div>
            <div>
              <label className="label">Group / Source name</label>
              <input
                className="input"
                placeholder="e.g. Marketing Pros Group"
                value={sales.groupName}
                onChange={(e) => setSales({ ...sales, groupName: e.target.value })}
              />
            </div>
            <div className="col-span-2">
              <label className="label">Group link</label>
              <input
                className="input"
                placeholder="https://..."
                value={sales.groupLink}
                onChange={(e) => setSales({ ...sales, groupLink: e.target.value })}
              />
            </div>
            <div className="col-span-2">
              <label className="label">Deal closed by</label>
              <select
                className="input"
                value={sales.dealClosedById}
                onChange={(e) => setSales({ ...sales, dealClosedById: e.target.value })}
              >
                <option value="">— select employee —</option>
                {employeeList.data?.items.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.fullName}
                    {emp.role ? ` · ${emp.role}` : ""}
                  </option>
                ))}
              </select>
              {(employeeList.data?.items.length ?? 0) === 0 && (
                <p className="text-caption text-text-muted mt-1">
                  No employees yet — add them in the Employees page first.
                </p>
              )}
            </div>
          </div>
        </div>

        {/* ─── Step 2c: Payment method ─── */}
        <div className="card-accent p-md">
          <div className="section-head">
            <span className="material-symbols-outlined text-brand-primary text-[20px]">payments</span>
            Payment Method
          </div>
          <div className="flex gap-sm mb-md">
            <button
              type="button"
              onClick={() => setPayment({ ...payment, method: "stripe" })}
              className={
                payment.method === "stripe"
                  ? "btn-primary"
                  : "btn-secondary"
              }
            >
              <span className="material-symbols-outlined text-[18px]">credit_card</span>
              Stripe (default)
            </button>
            <button
              type="button"
              onClick={() => setPayment({ ...payment, method: "manual" })}
              className={
                payment.method === "manual"
                  ? "btn-primary"
                  : "btn-secondary"
              }
            >
              <span className="material-symbols-outlined text-[18px]">account_balance</span>
              Manual
            </button>
          </div>

          {payment.method === "stripe" && (
            <p className="text-caption text-text-secondary">
              A Stripe payment link will be auto-generated after the order is created. The link
              and "Copy link" button appear on the order detail page.
            </p>
          )}

          {payment.method === "manual" && (
            <div className="flex flex-col gap-sm">
              <div>
                <label className="label">Payment gateway *</label>
                <select
                  className="input"
                  value={payment.manualGateway}
                  onChange={(e) =>
                    setPayment({
                      ...payment,
                      manualGateway: e.target.value as ManualPaymentGateway | "",
                    })
                  }
                >
                  <option value="">— select gateway —</option>
                  <option value="bank">Bank transfer</option>
                  <option value="wise">Wise</option>
                  <option value="others">Others</option>
                </select>
              </div>
              <div>
                <label className="label">Billing info / instructions</label>
                <textarea
                  className="input font-mono"
                  rows={4}
                  placeholder={
                    "e.g.\nAccount name: ABC Co.\nIBAN: ...\nReference: ORD-2026-0142"
                  }
                  value={payment.manualInfo}
                  onChange={(e) => setPayment({ ...payment, manualInfo: e.target.value })}
                />
              </div>
              <label className="flex items-center gap-2 text-body text-text-primary">
                <input
                  type="checkbox"
                  checked={payment.manuallyPaid}
                  onChange={(e) =>
                    setPayment({ ...payment, manuallyPaid: e.target.checked })
                  }
                  className="accent-brand-primary"
                />
                Already paid (client paid upfront)
              </label>
            </div>
          )}
        </div>

        {/* ─── Step 3: Domains, Admin Pools & Users ─── */}
        <div className="card-accent p-md">
          <div className="flex items-baseline justify-between mb-3">
            <div className="section-head mb-0"><span className="step-badge">3</span>Domains, Admin Pools & Users</div>
            <div className="text-body text-text-secondary">Total: <span className="font-semibold text-text-primary">{totalSeats}</span> seat{totalSeats === 1 ? "" : "s"} · {builtDomains.length} domain{builtDomains.length === 1 ? "" : "s"}</div>
          </div>

          {/* Mode toggle */}
          <div className="flex gap-sm mb-md border-b border-border-base">
            <button type="button" onClick={() => setUserMode("template")} className={`px-3 py-2 text-sm font-medium border-b-2 transition ${userMode === "template" ? "border-brand-primary text-brand-primary" : "border-transparent text-text-muted hover:text-text-primary"}`}>
              Template (same users on all domains)
            </button>
            <button type="button" onClick={() => setUserMode("csv")} className={`px-3 py-2 text-sm font-medium border-b-2 transition ${userMode === "csv" ? "border-brand-primary text-brand-primary" : "border-transparent text-text-muted hover:text-text-primary"}`}>
              CSV (custom users per domain)
            </button>
          </div>

          {userMode === "template" ? (
            <div className="space-y-4">
              {/* Password mode */}
              <div className="bg-bg-app rounded-lg p-md text-body">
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
                    <div key={di} className="border border-border-base rounded-lg p-md space-y-sm">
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
                        <div className="text-caption bg-success-bg text-status-active-text p-sm rounded">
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
                <p className="text-caption text-text-muted mt-2">
                  Adjust "Accounts per domain" in Step 2 to add or remove user rows.
                </p>
              </div>
            </div>
          ) : (
            // CSV mode
            <div className="space-y-3">
              <div className="bg-bg-app rounded-lg p-md text-body">
                <div className="font-medium mb-2">Upload a CSV with these columns:</div>
                <code className="block bg-white p-2 rounded text-xs">
                  domain,emailPrefix,fullName,password
                </code>
                <p className="text-caption text-text-secondary mt-2">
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
                className="block w-full text-body border border-border-base rounded-lg p-2 file:mr-3 file:py-1 file:px-3 file:rounded file:border-0 file:bg-brand-primary file:text-white file:cursor-pointer hover:file:bg-brand-primary-hover"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleCsvUpload(f);
                }}
              />

              {csvErrors.length > 0 && (
                <div className="bg-danger-bg border border-danger/20 text-status-failed-text text-caption p-md rounded-lg">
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

                  <div className="overflow-x-auto max-h-64 border border-border-base rounded-lg">
                    <table className="w-full text-xs">
                      <thead className="bg-bg-muted text-label text-text-secondary sticky top-0">
                        <tr>
                          <th className="p-2">Domain</th>
                          <th>Email</th>
                          <th>Name</th>
                          <th>Password</th>
                        </tr>
                      </thead>
                      <tbody>
                        {csvRows.slice(0, 100).map((r, i) => (
                          <tr key={i} className="border-t border-border-base">
                            <td className="p-2 font-mono">{r.domain}</td>
                            <td className="font-mono">{r.emailPrefix}@{r.domain}</td>
                            <td>{r.fullName}</td>
                            <td>{r.password ? "✓ permanent" : "auto-generated"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {csvRows.length > 100 && (
                      <div className="p-2 text-caption text-text-muted text-center">
                        Showing first 100 of {csvRows.length} rows...
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        </div>

        <div className="sticky bottom-3 mt-md flex items-center justify-between gap-md bg-bg-surface/95 backdrop-blur border border-border-base rounded-xl shadow-lg px-md py-sm">
          <div className="flex items-center gap-2 text-body min-w-0">
            <span className="material-symbols-outlined text-brand-primary">receipt_long</span>
            <span className="text-text-secondary hidden sm:inline">Total Order:</span>
            <span className="font-semibold text-text-primary truncate">
              {totalSeats} user{totalSeats === 1 ? "" : "s"}, {builtDomains.length} domain
              {builtDomains.length === 1 ? "" : "s"}
            </span>
            <span className="text-text-muted">·</span>
            <span className="font-semibold text-brand-primary whitespace-nowrap">
              {meta.currency} {totalPrice.toFixed(2)} / {meta.billingCycle === "yearly" ? "year" : "mo"}
            </span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <Link to="/orders" className="btn-secondary">Cancel</Link>
            <button type="submit" className="btn-primary" disabled={submit.isPending}>
              <span className="material-symbols-outlined text-[18px]">
                {submit.isPending ? "progress_activity" : "check_circle"}
              </span>
              {submit.isPending ? "Creating..." : `Create order (${totalSeats} users)`}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
