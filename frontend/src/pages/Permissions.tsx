type Role = "super_admin" | "admin" | "support" | "read_only";

interface PermissionRow {
  category: string;
  action: string;
  super_admin: boolean;
  admin: boolean;
  support: boolean;
  read_only: boolean;
}

const PERMISSIONS: PermissionRow[] = [
  // View
  { category: "View", action: "License Inventory dashboard", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Admin Pools list & details + history", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Orders list & details", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Clients list & details", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Domain Health (with DNS check)", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Multi-domain search", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Job Queue", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Activity / Audit log", super_admin: true, admin: true, support: true, read_only: false },
  { category: "View", action: "Renewals calendar", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Staff list (read-only)", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Permissions matrix (this page)", super_admin: true, admin: true, support: true, read_only: true },

  // Order ops
  { category: "Orders", action: "Create new order", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Orders", action: "Cancel single user from order", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Orders", action: "Verify domain (DNS) + regenerate token", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Orders", action: "Cancel whole domain (all users + remove)", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Orders", action: "Cancel whole order", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Orders", action: "Retry failed users in order", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Orders", action: "Detect domain across pools", super_admin: true, admin: true, support: true, read_only: false },

  // Client ops
  { category: "Clients", action: "Update client info (name/phone/etc.)", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Clients", action: "Soft-delete client (legacy)", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Clients", action: "Transfer client to own admin pool", super_admin: true, admin: true, support: false, read_only: false },

  // License ops
  { category: "Licenses", action: "Sync one admin's licenses", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Licenses", action: "Sync ALL admin pools (bulk)", super_admin: true, admin: true, support: false, read_only: false },

  // Admin pool mgmt
  { category: "Admin Pools", action: "Verify DWD on existing pool", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Admin Pools", action: "Verify-and-sync pool", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Admin Pools", action: "Edit pool settings (display name, SKU, license count)", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Admin Pools", action: "Add new admin pool (single)", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Admin Pools", action: "Bulk import admin pools (CSV)", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Admin Pools", action: "Decommission admin pool", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Admin Pools", action: "Hard-delete admin pool (no active references)", super_admin: true, admin: false, support: false, read_only: false },

  // Subscriptions
  { category: "Subscriptions", action: "Create subscription", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Subscriptions", action: "Renew subscription", super_admin: true, admin: true, support: false, read_only: false },

  // Notifications
  { category: "Notifications", action: "View notification rules + log", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Notifications", action: "Edit notification rules", super_admin: true, admin: false, support: false, read_only: false },

  // Staff mgmt
  { category: "Staff", action: "Add new staff", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Staff", action: "Edit staff role / activate / deactivate", super_admin: true, admin: false, support: false, read_only: false },
];

export default function Permissions() {
  const grouped = groupBy(PERMISSIONS, (p) => p.category);

  return (
    <div className="flex flex-col gap-lg max-w-6xl">
      <div>
        <h1 className="text-display font-display text-text-primary tracking-tight">
          Permission Matrix
        </h1>
        <p className="text-body text-text-secondary mt-1">
          What each role can do. Roles are hierarchical:{" "}
          <code className="font-mono text-text-primary">super_admin</code> &gt;{" "}
          <code className="font-mono text-text-primary">admin</code> &gt;{" "}
          <code className="font-mono text-text-primary">support</code> &gt;{" "}
          <code className="font-mono text-text-primary">read_only</code>.
        </p>
      </div>

      <div className="bg-bg-surface border border-border-base rounded-xl shadow-sm p-lg">
        <h2 className="text-h3 font-h3 text-text-primary mb-md">Roles at a glance</h2>
        <div className="flex flex-col gap-sm">
          <RoleSummary
            role="super_admin"
            color="bg-info-bg text-status-pending-text border-info/20"
            blurb="Full system access. Manages admin pools (add/decommission/delete), notification rules, and team members. The owner / system administrator."
          />
          <RoleSummary
            role="admin"
            color="bg-brand-primary/10 text-brand-primary border-brand-primary/20"
            blurb="Day-to-day operations: order/domain cancellation, client transfer, license sync. Cannot add/decommission admin pools or manage staff."
          />
          <RoleSummary
            role="support"
            color="bg-success-bg text-status-active-text border-success/20"
            blurb="Customer-facing operations: create orders, verify domains, cancel single users, sync individual admin licenses. Cannot cancel whole orders/domains."
          />
          <RoleSummary
            role="read_only"
            color="bg-bg-muted text-text-secondary border-border-base"
            blurb="View-only across the system. Useful for accountants, reporting staff."
          />
        </div>
      </div>

      <div className="flex flex-col gap-lg">
        {Object.entries(grouped).map(([category, rows]) => (
          <div
            key={category}
            className="bg-bg-surface border border-border-base rounded-xl shadow-sm overflow-hidden"
          >
            <div className="px-lg py-md border-b border-border-base">
              <h3 className="text-h3 font-h3 text-text-primary">{category}</h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse dense-table">
                <thead className="bg-bg-muted text-label text-text-secondary">
                  <tr>
                    <th className="px-md py-sm font-medium w-2/5">Action</th>
                    <th className="px-md py-sm font-medium text-center">super_admin</th>
                    <th className="px-md py-sm font-medium text-center">admin</th>
                    <th className="px-md py-sm font-medium text-center">support</th>
                    <th className="px-md py-sm font-medium text-center">read_only</th>
                  </tr>
                </thead>
                <tbody className="text-body text-text-primary divide-y divide-border-base">
                  {rows.map((p) => (
                    <tr key={p.action} className="hover:bg-bg-app transition-colors">
                      <td className="px-md py-sm">{p.action}</td>
                      <td className="px-md py-sm text-center">{check(p.super_admin)}</td>
                      <td className="px-md py-sm text-center">{check(p.admin)}</td>
                      <td className="px-md py-sm text-center">{check(p.support)}</td>
                      <td className="px-md py-sm text-center">{check(p.read_only)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function check(allowed: boolean) {
  return allowed ? (
    <span className="material-symbols-outlined text-status-active-text text-[18px]">check_circle</span>
  ) : (
    <span className="text-text-muted">—</span>
  );
}

function RoleSummary({ role, color, blurb }: { role: Role; color: string; blurb: string }) {
  return (
    <div className="flex items-baseline gap-sm">
      <span
        className={`inline-flex items-center px-2 py-0.5 rounded text-caption border font-mono ${color}`}
      >
        {role}
      </span>
      <span className="text-body text-text-secondary">{blurb}</span>
    </div>
  );
}

function groupBy<T, K extends string>(arr: T[], fn: (x: T) => K): Record<K, T[]> {
  const out = {} as Record<K, T[]>;
  for (const x of arr) {
    const k = fn(x);
    (out[k] ??= []).push(x);
  }
  return out;
}
