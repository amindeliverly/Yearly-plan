import { Routes, Route, Navigate } from "react-router-dom";
import Layout from "./components/Layout";
import RequireAuth from "./components/RequireAuth";
import Login from "./pages/Login";
import LicenseInventory from "./pages/LicenseInventory";
import AdminPools from "./pages/AdminPools";
import AdminPoolDetail from "./pages/AdminPoolDetail";
import NewAdminPool from "./pages/NewAdminPool";
import EditAdminPool from "./pages/EditAdminPool";
import BulkImportAdmins from "./pages/BulkImportAdmins";
import DomainHealth from "./pages/DomainHealth";
import Orders from "./pages/Orders";
import OrderDetail from "./pages/OrderDetail";
import NewOrder from "./pages/NewOrder";
import DomainSearch from "./pages/DomainSearch";
import ClientList from "./pages/ClientList";
import ClientDetail from "./pages/ClientDetail";
import CancelClient from "./pages/CancelClient";
import TransferClient from "./pages/TransferClient";
import JobQueue, { JobDetail } from "./pages/JobQueue";
import AuditLog from "./pages/AuditLog";
import Renewals from "./pages/Renewals";

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/auth/callback" element={<Login />} />
      <Route element={<RequireAuth />}>
        <Route element={<Layout />}>
          <Route index element={<LicenseInventory />} />
          <Route path="admin-pools" element={<AdminPools />} />
          <Route path="admin-pools/new" element={<NewAdminPool />} />
          <Route path="admin-pools/bulk-import" element={<BulkImportAdmins />} />
          <Route path="admin-pools/:id" element={<AdminPoolDetail />} />
          <Route path="admin-pools/:id/edit" element={<EditAdminPool />} />
          <Route path="domain-health" element={<DomainHealth />} />
          <Route path="orders" element={<Orders />} />
          <Route path="orders/new" element={<NewOrder />} />
          <Route path="orders/:id" element={<OrderDetail />} />
          <Route path="domain-search" element={<DomainSearch />} />
          <Route path="clients" element={<ClientList />} />
          <Route path="clients/:id" element={<ClientDetail />} />
          <Route path="cancel" element={<CancelClient />} />
          <Route path="transfer" element={<TransferClient />} />
          <Route path="jobs" element={<JobQueue />} />
          <Route path="jobs/:id" element={<JobDetail />} />
          <Route path="audit" element={<AuditLog />} />
          <Route path="renewals" element={<Renewals />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Route>
    </Routes>
  );
}
