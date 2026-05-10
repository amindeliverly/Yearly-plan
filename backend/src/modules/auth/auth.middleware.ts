import type { Request, Response, NextFunction } from "express";
import type { StaffRole } from "@prisma/client";
import { verifyToken, type JwtPayload } from "./auth.service.js";
import { ForbiddenError, UnauthorizedError } from "../../lib/errors.js";

declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
    }
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    throw new UnauthorizedError("Missing bearer token");
  }
  const token = header.slice("Bearer ".length).trim();
  req.user = verifyToken(token);
  next();
}

const ROLE_HIERARCHY: Record<StaffRole, number> = {
  read_only: 0,
  support: 1,
  admin: 2,
  super_admin: 3,
};

export function requireRole(minRole: StaffRole) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      throw new UnauthorizedError("Authentication required");
    }
    if (ROLE_HIERARCHY[req.user.role] < ROLE_HIERARCHY[minRole]) {
      throw new ForbiddenError(
        `Role '${req.user.role}' insufficient — requires '${minRole}' or higher`,
      );
    }
    next();
  };
}
