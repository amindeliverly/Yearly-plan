import { Router } from "express";
import {
  bulkImportController,
  createAdminController,
  decommissionAdminController,
  detectDomainController,
  getAdminController,
  getUsageController,
  hardDeleteAdminController,
  listAdminsController,
  listWorkspaceUsersController,
  revealPasswordController,
  updateAdminController,
  verifyAdminController,
  verifyAndSyncController,
} from "./admin.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const adminRouter = Router();

adminRouter.use(requireAuth);

adminRouter.get("/", requireRole("read_only"), asyncHandler(listAdminsController));
adminRouter.post("/detect-domain", requireRole("support"), asyncHandler(detectDomainController));
adminRouter.post("/verify", requireRole("admin"), asyncHandler(verifyAdminController));
adminRouter.get("/:id", requireRole("read_only"), asyncHandler(getAdminController));
// Password reveal — admin + super_admin only (support/read_only blocked).
adminRouter.get("/:id/password", requireRole("admin"), asyncHandler(revealPasswordController));
// Live Google Workspace users for this admin pool.
adminRouter.get("/:id/workspace-users", requireRole("read_only"), asyncHandler(listWorkspaceUsersController));
adminRouter.post("/", requireRole("super_admin"), asyncHandler(createAdminController));
adminRouter.post("/bulk-import", requireRole("super_admin"), asyncHandler(bulkImportController));
adminRouter.patch("/:id", requireRole("admin"), asyncHandler(updateAdminController));
adminRouter.post("/:id/verify-and-sync", requireRole("admin"), asyncHandler(verifyAndSyncController));
adminRouter.post(
  "/:id/decommission",
  requireRole("super_admin"),
  asyncHandler(decommissionAdminController),
);
adminRouter.delete(
  "/:id",
  requireRole("super_admin"),
  asyncHandler(hardDeleteAdminController),
);
adminRouter.get(
  "/:id/usage",
  requireRole("read_only"),
  asyncHandler(getUsageController),
);
adminRouter.post(
  "/usage",
  requireRole("read_only"),
  asyncHandler(getUsageController),
);
