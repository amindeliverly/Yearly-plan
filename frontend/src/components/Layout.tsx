import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { clearToken } from "../api/client";
import { useQuery } from "@tanstack/react-query";
import { auth, billing } from "../api/endpoints";

type StaffRole = "super_admin" | "admin" | "support" | "read_only";

interface NavItem {
  to: string;
  label: string;
  icon: string;
  minRole?: StaffRole;
  badgeKey?: "pendingBills" | "failedPayments" | "suspendedAccounts";
}

interface NavSection {
  heading?: string;
  items: NavItem[];
}

const ROLE_RANK: Record<StaffRole, number> = {
  read_only: 0,
  support: 1,
  admin: 2,
  super_admin: 3,
};

const SECTIONS: NavSection[] = [
  {
    heading: "Core Services",
    items: [
      { to: "/", label: "License Inventory", icon: "inventory_2" },
      { to: "/admin-pools", label: "Admin Pools", icon: "groups" },
      { to: "/orders", label: "Orders", icon: "receipt_long" },
      { to: "/orders/new", label: "New Order", icon: "add_circle", minRole: "support" },
    ],
  },
  {
    heading: "Operations Hub",
    items: [
      { to: "/clients", label: "Clients", icon: "person_search" },
      { to: "/projects", label: "Projects", icon: "folder_open" },
      { to: "/domain-health", label: "Domain Health", icon: "monitor_heart" },
      { to: "/domain-search", label: "Domain Search", icon: "search" },
    ],
  },
  {
    heading: "Workflows",
    items: [
      { to: "/cancel", label: "Cancel by Domain", icon: "block", minRole: "support" },
      { to: "/transfer", label: "Transfer", icon: "swap_horiz", minRole: "admin" },
      { to: "/migrations", label: "Migrations", icon: "sync_alt", minRole: "support" },
      { to: "/jobs", label: "Job Queue", icon: "queue" },
    ],
  },
  {
    heading: "Subscriptions",
    items: [{ to: "/renewals", label: "Renewals", icon: "autorenew" }],
  },
  {
    heading: "Financials",
    items: [
      { to: "/billing/pending", label: "Pending Bills", icon: "schedule", badgeKey: "pendingBills" },
      { to: "/billing/failed", label: "Failed Payments", icon: "credit_card_off", badgeKey: "failedPayments" },
      { to: "/billing/suspended", label: "Suspended Accounts", icon: "block", badgeKey: "suspendedAccounts" },
    ],
  },
  {
    heading: "System Setup",
    items: [
      { to: "/employees", label: "Employees", icon: "groups_2" },
      { to: "/system-domains", label: "System Domains", icon: "dns", minRole: "admin" },
      { to: "/proxies", label: "Proxies", icon: "vpn_lock", minRole: "admin" },
      { to: "/settings", label: "Settings", icon: "settings", minRole: "admin" },
      { to: "/audit", label: "Activity", icon: "timeline", minRole: "support" },
      { to: "/staff", label: "Staff", icon: "badge", minRole: "super_admin" },
      { to: "/permissions", label: "Permissions", icon: "shield" },
    ],
  },
];

function userRank(role: string | undefined): number {
  return role && role in ROLE_RANK ? ROLE_RANK[role as StaffRole] : -1;
}

function avatarInitials(email: string | undefined): string {
  if (!email) return "?";
  return email.slice(0, 2).toUpperCase();
}

export default function Layout() {
  const navigate = useNavigate();
  const { data: user } = useQuery({ queryKey: ["me"], queryFn: auth.me });
  const { data: counts } = useQuery({
    queryKey: ["billing-counts"],
    queryFn: billing.dashboardCounts,
    refetchInterval: 60_000,
  });

  const logout = () => {
    clearToken();
    navigate("/login");
  };

  const rank = userRank(user?.role);
  const visibleSections = SECTIONS.map((section) => ({
    ...section,
    items: section.items.filter(
      (item) => !item.minRole || rank >= ROLE_RANK[item.minRole],
    ),
  })).filter((section) => section.items.length > 0);

  return (
    <div className="min-h-screen">
      <aside className="fixed left-0 top-0 h-full w-sidebar-width bg-[#0F172A] flex flex-col py-lg z-20 border-r border-slate-800">
        <div className="px-md mb-xl">
          <div className="flex items-center gap-sm">
            <div className="w-8 h-8 bg-brand-primary rounded flex items-center justify-center text-white">
              <span
                className="material-symbols-outlined text-[20px]"
                style={{ fontVariationSettings: "'FILL' 1" }}
              >
                terminal
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-white font-semibold text-[16px] leading-tight">
                Admin Console
              </span>
              <span className="text-slate-400 text-caption">License Management</span>
            </div>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-xs space-y-1">
          {visibleSections.map((section, idx) => (
            <div key={section.heading ?? `section-${idx}`}>
              {section.heading && (
                <div className="pt-md pb-xs px-md text-[10px] uppercase tracking-wider text-slate-500 font-bold">
                  {section.heading}
                </div>
              )}
              {section.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  end={item.to === "/"}
                  className={({ isActive }) =>
                    `flex items-center gap-sm px-md py-sm rounded-lg transition-colors group ${
                      isActive
                        ? "text-white bg-slate-800/70 border-l-2 border-brand-primary pl-[14px]"
                        : "text-slate-400 hover:bg-slate-800 hover:text-white"
                    }`
                  }
                >
                  <span className="material-symbols-outlined text-[20px]">
                    {item.icon}
                  </span>
                  <span className="text-label flex-1">{item.label}</span>
                  {item.badgeKey && counts && counts[item.badgeKey] > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[20px] h-[20px] px-1 rounded-full bg-danger text-white text-[10px] font-bold">
                      {counts[item.badgeKey]}
                    </span>
                  )}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="mt-auto px-md pt-lg border-t border-slate-800">
          <div className="flex items-center gap-sm px-xs py-sm">
            <div className="w-8 h-8 rounded-full bg-brand-primary text-white flex items-center justify-center text-caption font-semibold border border-slate-700">
              {avatarInitials(user?.email)}
            </div>
            <div className="flex flex-col min-w-0 flex-1">
              <span className="text-white text-label truncate">
                {user?.email ?? ""}
              </span>
              <span className="text-slate-500 text-caption uppercase">
                {user?.role?.replace("_", " ") ?? ""}
              </span>
            </div>
            <button
              onClick={logout}
              title="Sign out"
              className="text-slate-400 hover:text-white transition-colors"
            >
              <span className="material-symbols-outlined text-[20px]">logout</span>
            </button>
          </div>
        </div>
      </aside>

      <main className="ml-sidebar-width min-h-screen flex flex-col bg-gradient-to-b from-brand-primary/[0.06] via-bg-app to-bg-app">
        <div className="flex-1 p-xl w-full">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
