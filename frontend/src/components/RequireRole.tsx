import { Navigate } from "react-router-dom";
import { usePermission, type StaffRole } from "../hooks/usePermission";

interface Props {
  min: StaffRole;
  children: React.ReactNode;
  /** Where to redirect if user lacks permission. Defaults to "/". */
  redirectTo?: string;
}

export default function RequireRole({ min, children, redirectTo = "/" }: Props) {
  const { hasRole, isLoading, role } = usePermission();
  if (isLoading) return null;
  if (!role) return <Navigate to="/login" replace />;
  if (!hasRole(min)) return <Navigate to={redirectTo} replace />;
  return <>{children}</>;
}
