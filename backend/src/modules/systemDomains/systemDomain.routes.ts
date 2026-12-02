import { Router } from "express";
import {
  createSystemDomainController,
  deleteSystemDomainController,
  listSystemDomainsController,
  setSystemDomainActiveController,
} from "./systemDomain.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const systemDomainsRouter = Router();

systemDomainsRouter.use(requireAuth);

systemDomainsRouter.get("/", requireRole("support"), asyncHandler(listSystemDomainsController));
systemDomainsRouter.post("/", requireRole("admin"), asyncHandler(createSystemDomainController));
systemDomainsRouter.patch(
  "/:id/active",
  requireRole("admin"),
  asyncHandler(setSystemDomainActiveController),
);
systemDomainsRouter.delete(
  "/:id",
  requireRole("admin"),
  asyncHandler(deleteSystemDomainController),
);
