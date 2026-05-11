import { useQuery } from "@tanstack/react-query";
import { auth } from "../api/endpoints";
import type { StaffRole } from "../api/types";

const ROLE_RANK: Record<StaffRole, number> = {
  read_only: 0,
  support: 1,
  admin: 2,
  super_admin: 3,
};

/**
 * Returns the current user's role and helpers to gate UI elements.
 *
 * Usage:
 *   const { role, hasRole, isSuperAdmin } = usePermission();
 *   {hasRole("admin") && <button>Cancel order</button>}
 */
export function usePermission() {
  const me = useQuery({ queryKey: ["me"], queryFn: auth.me, staleTime: 5 * 60 * 1000 });
  const role = me.data?.role;
  const rank = role ? ROLE_RANK[role] : -1;

  const hasRole = (min: StaffRole) => rank >= ROLE_RANK[min];

  return {
    role,
    isLoading: me.isLoading,
    hasRole,
    isReadOnly: role === "read_only",
    isSupport: hasRole("support"),
    isAdmin: hasRole("admin"),
    isSuperAdmin: hasRole("super_admin"),
  };
}

export type { StaffRole };
