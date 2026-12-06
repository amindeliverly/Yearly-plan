import { Routes, Route, Navigate } from "react-router-dom";
import Layout from "./components/Layout";
import RequireAuth from "./components/RequireAuth";
import RequireRole from "./components/RequireRole";
import Login from "./pages/Login";
import LicenseInventory from "./pages/LicenseInventory";
import AdminPools from "./pages/AdminPools";
import AdminPoolDetail from "./pages/AdminPoolDetail";
import NewAdminPool from "./pages/NewAdminPool";
import EditAdminPool from "./pages/EditAdminPool";
import BulkImportAdmins from "./pages/BulkImportAdmins";
import DomainHealth from "./pages/DomainHealth";
import Staff from "./pages/Staff";
import Permissions from "./pages/Permissions";
import SystemDomains from "./pages/SystemDomains";
import DnsAccounts from "./pages/DnsAccounts";
import Settings from "./pages/Settings";
import Employees from "./pages/Employees";
import BillingDashboard from "./pages/BillingDashboard";
import Orders from "./pages/Orders";
import OrderDetail from "./pages/OrderDetail";
import NewOrder from "./pages/NewOrder";
import DomainSearch from "./pages/DomainSearch";
import ClientList from "./pages/ClientList";
import ClientDetail from "./pages/ClientDetail";
import Projects from "./pages/Projects";
import ProjectDetail from "./pages/ProjectDetail";
import CancelClient from "./pages/CancelClient";
import TransferClient from "./pages/TransferClient";
import JobQueue, { JobDetail } from "./pages/JobQueue";
import AuditLog from "./pages/AuditLog";
import Renewals from "./pages/Renewals";
import Migrations from "./pages/Migrations";
import MigrationDetail from "./pages/MigrationDetail";
import Proxies from "./pages/Proxies";

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/auth/callback" element={<Login />} />
      <Route element={<RequireAuth />}>
        <Route element={<Layout />}>
          <Route index element={<LicenseInventory />} />
          <Route path="admin-pools" element={<AdminPools />} />
          <Route
            path="admin-pools/new"
            element={<RequireRole min="admin"><NewAdminPool /></RequireRole>}
          />
          <Route
            path="admin-pools/bulk-import"
            element={<RequireRole min="admin"><BulkImportAdmins /></RequireRole>}
          />
          <Route path="admin-pools/:id" element={<AdminPoolDetail />} />
          <Route
            path="admin-pools/:id/edit"
            element={<RequireRole min="admin"><EditAdminPool /></RequireRole>}
          />
          <Route path="domain-health" element={<DomainHealth />} />
          <Route path="staff" element={<Staff />} />
          <Route
            path="system-domains"
            element={<RequireRole min="admin"><SystemDomains /></RequireRole>}
          />
          <Route
            path="dns-accounts"
            element={<RequireRole min="support"><DnsAccounts /></RequireRole>}
          />
          <Route
            path="settings"
            element={<RequireRole min="admin"><Settings /></RequireRole>}
          />
          <Route path="permissions" element={<Permissions />} />
          <Route path="employees" element={<Employees />} />
          <Route path="billing/pending" element={<BillingDashboard tab="pending-bills" />} />
          <Route path="billing/failed" element={<BillingDashboard tab="failed-payments" />} />
          <Route path="billing/suspended" element={<BillingDashboard tab="suspended" />} />
          <Route path="orders" element={<Orders />} />
          <Route
            path="orders/new"
            element={<RequireRole min="support"><NewOrder /></RequireRole>}
          />
          <Route path="orders/:id" element={<OrderDetail />} />
          <Route path="domain-search" element={<DomainSearch />} />
          <Route path="clients" element={<ClientList />} />
          <Route path="clients/:id" element={<ClientDetail />} />
          <Route path="projects" element={<Projects />} />
          <Route path="projects/:name" element={<ProjectDetail />} />
          <Route
            path="cancel"
            element={<RequireRole min="support"><CancelClient /></RequireRole>}
          />
          <Route
            path="transfer"
            element={<RequireRole min="admin"><TransferClient /></RequireRole>}
          />
          <Route path="migrations" element={<Migrations />} />
          <Route path="migrations/:id" element={<MigrationDetail />} />
          <Route path="proxies" element={<RequireRole min="admin"><Proxies /></RequireRole>} />
          <Route path="jobs" element={<JobQueue />} />
          <Route path="jobs/:id" element={<JobDetail />} />
          <Route
            path="audit"
            element={<RequireRole min="support"><AuditLog /></RequireRole>}
          />
          <Route path="renewals" element={<Renewals />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Route>
    </Routes>
  );
}
