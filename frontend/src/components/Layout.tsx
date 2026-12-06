import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { clearToken } from "../api/client";
import { useQuery } from "@tanstack/react-query";
import { auth, billing } from "../api/endpoints";
import Wordmark from "./Wordmark";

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
    heading: "Pools and orders",
    items: [
      { to: "/", label: "License inventory", icon: "inventory_2" },
      { to: "/admin-pools", label: "Admin pools", icon: "groups" },
      { to: "/orders", label: "Orders", icon: "receipt_long" },
      { to: "/orders/new", label: "New order", icon: "add_circle", minRole: "support" },
    ],
  },
  {
    heading: "Clients",
    items: [
      { to: "/clients", label: "Clients", icon: "person_search" },
      { to: "/projects", label: "Projects", icon: "folder_open" },
      { to: "/domain-health", label: "Domain health", icon: "monitor_heart" },
      { to: "/domain-search", label: "Domain search", icon: "search" },
    ],
  },
  {
    heading: "Workflows",
    items: [
      { to: "/cancel", label: "Cancel by domain", icon: "block", minRole: "support" },
      { to: "/transfer", label: "Transfer", icon: "swap_horiz", minRole: "admin" },
      { to: "/migrations", label: "Migrations", icon: "sync_alt", minRole: "support" },
      { to: "/jobs", label: "Job queue", icon: "queue" },
      { to: "/renewals", label: "Renewals", icon: "autorenew" },
    ],
  },
  {
    heading: "Billing",
    items: [
      { to: "/billing/pending", label: "Pending bills", icon: "schedule", badgeKey: "pendingBills" },
      { to: "/billing/failed", label: "Failed payments", icon: "credit_card_off", badgeKey: "failedPayments" },
      { to: "/billing/suspended", label: "Suspended accounts", icon: "pause_circle", badgeKey: "suspendedAccounts" },
    ],
  },
  {
    heading: "Setup",
    items: [
      { to: "/employees", label: "Employees", icon: "groups_2" },
      { to: "/system-domains", label: "System domains", icon: "dns", minRole: "admin" },
      { to: "/dns-accounts", label: "DNS accounts", icon: "key", minRole: "support" },
      { to: "/proxies", label: "Proxies", icon: "vpn_lock", minRole: "admin" },
      { to: "/settings", label: "Settings", icon: "settings", minRole: "admin" },
      { to: "/audit", label: "Activity", icon: "timeline", minRole: "support" },
      { to: "/staff", label: "Staff", icon: "badge", minRole: "super_admin" },
      { to: "/permissions", label: "Permissions", icon: "shield" },
    ],
  },
];

const ROLE_LABEL: Record<string, string> = {
  super_admin: "Super admin",
  admin: "Admin",
  support: "Support",
  read_only: "Read only",
};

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

  // The nav is taller than most laptop screens. While there are items below
  // the fold, fade its bottom edge so it reads as "scroll for more".
  const navRef = useRef<HTMLElement>(null);
  const navListRef = useRef<HTMLDivElement>(null);
  const [moreBelow, setMoreBelow] = useState(false);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const update = () => setMoreBelow(nav.scrollTop + nav.clientHeight < nav.scrollHeight - 4);
    update();
    nav.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(nav);
    if (navListRef.current) ro.observe(navListRef.current);
    return () => {
      nav.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, []);

  return (
    <div className="min-h-screen bg-bg-app">
      <aside className="fixed inset-y-0 left-0 z-20 flex w-sidebar-width flex-col bg-bg-sidebar">
        <div className="px-6 pb-3 pt-5">
          <Wordmark className="h-[19px] w-auto text-white" />
          <div className="mt-2 text-[13px] text-white/50">Admin console</div>
        </div>

        <nav
          ref={navRef}
          className={`flex-1 overflow-y-auto px-3 pb-4 ${
            moreBelow ? "[mask-image:linear-gradient(to_bottom,#000_calc(100%-48px),transparent)]" : ""
          }`}
        >
          <div ref={navListRef}>
            {visibleSections.map((section, idx) => (
              <div key={section.heading ?? `section-${idx}`} className="mt-4 first:mt-1">
                {section.heading && (
                  <div className="mb-1 px-3 text-[12px] leading-4 text-white/40">{section.heading}</div>
                )}
                <div className="flex flex-col gap-0.5">
                  {section.items.map((item) => {
                    const count = item.badgeKey && counts ? counts[item.badgeKey] : 0;
                    return (
                      <NavLink
                        key={item.to}
                        to={item.to}
                        end={item.to === "/" || item.to === "/orders"}
                        className={({ isActive }) =>
                          `group flex h-8 items-center gap-2.5 rounded-lg px-3 text-[14px] transition-colors duration-150 ease-out ${
                            isActive
                              ? "bg-white/[0.08] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                              : "text-white/60 hover:bg-white/[0.04] hover:text-white/90"
                          }`
                        }
                      >
                        {({ isActive }) => (
                          <>
                            <span
                              className={`material-symbols-outlined w-[18px] ${
                                isActive ? "text-[#6E9BFF]" : "text-white/45 group-hover:text-white/70"
                              }`}
                            >
                              {item.icon}
                            </span>
                            <span className="flex-1 truncate">{item.label}</span>
                            {count > 0 && (
                              <span
                                className={`text-[12px] tabular-nums ${
                                  item.badgeKey === "failedPayments" ? "text-[#FF9C9C]" : "text-white/50"
                                }`}
                              >
                                {count}
                              </span>
                            )}
                          </>
                        )}
                      </NavLink>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </nav>

        <div className="border-t border-white/[0.08] px-3 py-3">
          <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/10 text-[12px] font-medium text-white/85">
              {avatarInitials(user?.email)}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13px] text-white/85">{user?.email ?? ""}</span>
              <span className="text-[12px] text-white/45">{ROLE_LABEL[user?.role ?? ""] ?? ""}</span>
            </div>
            <button
              onClick={logout}
              title="Sign out"
              aria-label="Sign out"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-white/45 transition-colors duration-150 ease-out hover:bg-white/[0.06] hover:text-white"
            >
              <span className="material-symbols-outlined">logout</span>
            </button>
          </div>
        </div>
      </aside>

      <main className="ml-sidebar-width min-h-screen">
        <div className="mx-auto w-full max-w-[1600px] px-8 py-8">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
