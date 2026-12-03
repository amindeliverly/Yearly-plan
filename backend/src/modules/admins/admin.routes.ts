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
  listPoolCandidatesController,
  listPoolEventsController,
  listWorkspaceUsersController,
  revealPasswordController,
  rotatePoolController,
  updateAdminController,
  verifyAdminController,
  verifyAndSyncController,
} from "./admin.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";
import { longRunning } from "../../lib/consoleJobs.js";

export const adminRouter = Router();

adminRouter.use(requireAuth);

adminRouter.get("/", requireRole("read_only"), asyncHandler(listAdminsController));
adminRouter.post("/detect-domain", requireRole("support"), longRunning("detect-domain", detectDomainController));
adminRouter.post("/verify", requireRole("admin"), asyncHandler(verifyAdminController));
// Pools a client can be placed in (New Order picker). Must stay above "/:id".
adminRouter.get("/candidates", requireRole("support"), asyncHandler(listPoolCandidatesController));
adminRouter.get("/:id", requireRole("read_only"), asyncHandler(getAdminController));
// Password reveal — admin + super_admin only (support/read_only blocked).
adminRouter.get("/:id/password", requireRole("admin"), asyncHandler(revealPasswordController));
// Live Google Workspace users for this admin pool.
adminRouter.get("/:id/workspace-users", requireRole("read_only"), asyncHandler(listWorkspaceUsersController));
adminRouter.get("/:id/events", requireRole("read_only"), asyncHandler(listPoolEventsController));
adminRouter.post("/:id/rotate-placeholder", requireRole("admin"), asyncHandler(rotatePoolController));
adminRouter.post("/", requireRole("admin"), asyncHandler(createAdminController));
adminRouter.post("/bulk-import", requireRole("admin"), longRunning("bulk-import", bulkImportController));
adminRouter.patch("/:id", requireRole("admin"), asyncHandler(updateAdminController));
adminRouter.post("/:id/verify-and-sync", requireRole("admin"), asyncHandler(verifyAndSyncController));
adminRouter.post(
  "/:id/decommission",
  requireRole("admin"),
  asyncHandler(decommissionAdminController),
);
adminRouter.delete(
  "/:id",
  requireRole("admin"),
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
