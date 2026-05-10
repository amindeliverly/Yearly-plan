import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { clearToken } from "../api/client";
import { useQuery } from "@tanstack/react-query";
import { auth } from "../api/endpoints";

const NAV = [
  { to: "/", label: "License Inventory" },
  { to: "/admin-pools", label: "Admin Pools" },
  { to: "/orders", label: "Orders" },
  { to: "/orders/new", label: "+ New Order" },
  { to: "/clients", label: "Clients" },
  { to: "/domain-health", label: "Domain Health" },
  { to: "/domain-search", label: "Domain Search" },
  { to: "/cancel", label: "Cancel by Domain" },
  { to: "/transfer", label: "Transfer" },
  { to: "/jobs", label: "Job Queue" },
  { to: "/audit", label: "Activity" },
  { to: "/renewals", label: "Renewals" },
];

export default function Layout() {
  const navigate = useNavigate();
  const { data: user } = useQuery({ queryKey: ["me"], queryFn: auth.me });

  const logout = () => {
    clearToken();
    navigate("/login");
  };

  return (
    <div className="min-h-screen flex">
      <aside className="w-64 bg-slate-900 text-slate-100 flex flex-col">
        <div className="p-6 border-b border-slate-800">
          <h1 className="text-lg font-semibold">Admin & License</h1>
          <p className="text-xs text-slate-400 mt-1">Workspace Manager</p>
        </div>
        <nav className="flex-1 p-3 space-y-1">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === "/"}
              className={({ isActive }) =>
                `block px-3 py-2 rounded text-sm transition ${
                  isActive
                    ? "bg-slate-700 text-white"
                    : "text-slate-300 hover:bg-slate-800 hover:text-white"
                }`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="p-4 border-t border-slate-800 text-xs">
          <div className="text-slate-300">{user?.email ?? ""}</div>
          <div className="text-slate-500 mb-2">{user?.role ?? ""}</div>
          <button
            onClick={logout}
            className="text-slate-400 hover:text-white underline"
          >
            Sign out
          </button>
        </div>
      </aside>
      <main className="flex-1 overflow-y-auto p-8">
        <Outlet />
      </main>
    </div>
  );
}
