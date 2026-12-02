import { Fragment } from "react";
import PageHeader from "../components/PageHeader";

type Role = "super_admin" | "admin" | "support" | "read_only";

interface PermissionRow {
  category: string;
  action: string;
  super_admin: boolean;
  admin: boolean;
  support: boolean;
  read_only: boolean;
}

const ROLES: { key: Role; label: string; blurb: string }[] = [
  {
    key: "super_admin",
    label: "Super admin",
    blurb:
      "Full system access. Manages admin pools (add, decommission, delete), notification rules and team members. For the owner or system administrator.",
  },
  {
    key: "admin",
    label: "Admin",
    blurb:
      "Day-to-day operations: order and domain cancellation, client transfer, license sync. Cannot add or decommission admin pools or manage staff.",
  },
  {
    key: "support",
    label: "Support",
    blurb:
      "Customer-facing operations: create orders, verify domains, cancel single users, sync one pool's licenses. Cannot cancel whole orders or domains.",
  },
  {
    key: "read_only",
    label: "Read only",
    blurb: "View-only across the system, for accountants and reporting staff.",
  },
];

const PERMISSIONS: PermissionRow[] = [
  // View
  { category: "View", action: "License inventory dashboard", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Admin pools list, details and history", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Orders list and details", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Clients list and details", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Domain health, with DNS check", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Multi-domain search", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Job queue", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Activity log", super_admin: true, admin: true, support: true, read_only: false },
  { category: "View", action: "Renewals calendar", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Staff list, read only", super_admin: true, admin: true, support: true, read_only: true },
  { category: "View", action: "Permissions (this page)", super_admin: true, admin: true, support: true, read_only: true },

  // Order ops
  { category: "Orders", action: "Create a new order", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Orders", action: "Cancel one user in an order", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Orders", action: "Verify a domain's DNS and regenerate its token", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Orders", action: "Cancel a whole domain (all its users, then the domain)", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Orders", action: "Cancel a whole order", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Orders", action: "Retry failed users in an order", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Orders", action: "Detect a domain across pools", super_admin: true, admin: true, support: true, read_only: false },

  // Client ops
  { category: "Clients", action: "Update client details (name, phone and so on)", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Clients", action: "Soft-delete a client (legacy)", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Clients", action: "Transfer a client to their own admin pool", super_admin: true, admin: true, support: false, read_only: false },

  // License ops
  { category: "Licenses", action: "Sync one pool's licenses", super_admin: true, admin: true, support: true, read_only: false },
  { category: "Licenses", action: "Sync all admin pools at once", super_admin: true, admin: true, support: false, read_only: false },

  // Admin pool mgmt
  { category: "Admin pools", action: "Verify DWD on an existing pool", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Admin pools", action: "Verify and sync a pool", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Admin pools", action: "Edit pool settings (display name, SKU, license count)", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Admin pools", action: "Add one admin pool", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Admin pools", action: "Import admin pools from a CSV", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Admin pools", action: "Decommission an admin pool", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Admin pools", action: "Hard delete an admin pool (no active references)", super_admin: true, admin: false, support: false, read_only: false },

  // Subscriptions
  { category: "Subscriptions", action: "Create a subscription", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Subscriptions", action: "Renew a subscription", super_admin: true, admin: true, support: false, read_only: false },

  // Notifications
  { category: "Notifications", action: "View notification rules and log", super_admin: true, admin: true, support: false, read_only: false },
  { category: "Notifications", action: "Edit notification rules", super_admin: true, admin: false, support: false, read_only: false },

  // Staff mgmt
  { category: "Staff", action: "Add staff", super_admin: true, admin: false, support: false, read_only: false },
  { category: "Staff", action: "Change a staff role, activate or deactivate", super_admin: true, admin: false, support: false, read_only: false },
];

const CELL = "border-b border-border-base px-4 py-2.5";

export default function Permissions() {
  const grouped = groupBy(PERMISSIONS, (p) => p.category);

  return (
    <div>
      <PageHeader
        title="Permissions"
        subtitle="What each role can do; every role includes everything the roles below it can do"
      />

      <section className="card">
        <h2 className="text-h3 text-text-primary">Roles</h2>
        <dl className="mt-4 grid grid-cols-[112px_1fr] gap-x-6 gap-y-3 text-body">
          {ROLES.map((r) => (
            <Fragment key={r.key}>
              <dt className="font-medium text-text-primary">{r.label}</dt>
              <dd className="text-text-secondary">{r.blurb}</dd>
            </Fragment>
          ))}
        </dl>
      </section>

      <section className="mt-6 rounded-xl border border-border-base bg-bg-surface">
        <table className="dense-table w-full border-separate border-spacing-0 text-left">
          <thead className="text-[12px] text-text-secondary">
            <tr>
              <th className={`${CELL} sticky top-0 z-10 rounded-tl-xl bg-bg-muted font-medium`}>
                Action
              </th>
              {ROLES.map((r, i) => (
                <th
                  key={r.key}
                  className={`${CELL} sticky top-0 z-10 w-28 bg-bg-muted text-center font-medium ${
                    i === ROLES.length - 1 ? "rounded-tr-xl" : ""
                  }`}
                >
                  {r.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="text-body text-text-primary [&>tr:last-child>td]:border-b-0">
            {Object.entries(grouped).map(([category, rows]) => (
              <Fragment key={category}>
                <tr>
                  <th
                    colSpan={ROLES.length + 1}
                    scope="colgroup"
                    className={`${CELL} !pb-2 !pt-5 text-body font-medium text-text-primary`}
                  >
                    {category}
                  </th>
                </tr>
                {rows.map((p) => (
                  <tr key={p.action} className="transition-colors duration-150 ease-out hover:bg-bg-muted/60">
                    <td className={CELL}>{p.action}</td>
                    {ROLES.map((r) => (
                      <td key={r.key} className={`${CELL} text-center`}>
                        {check(p[r.key])}
                      </td>
                    ))}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function check(allowed: boolean) {
  return allowed ? (
    <>
      <span aria-hidden className="material-symbols-outlined text-text-secondary">
        check
      </span>
      <span className="sr-only">Allowed</span>
    </>
  ) : (
    <>
      <span aria-hidden className="text-text-muted/50">
        —
      </span>
      <span className="sr-only">Not allowed</span>
    </>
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
