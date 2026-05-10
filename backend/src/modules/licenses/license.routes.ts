import { Router } from "express";
import {
  getHistoryController,
  getStatusController,
  summaryController,
  syncAllController,
  syncOneController,
} from "./license.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const licenseRouter = Router();

licenseRouter.use(requireAuth);

licenseRouter.get("/summary", requireRole("read_only"), asyncHandler(summaryController));
licenseRouter.get("/admin/:id", requireRole("read_only"), asyncHandler(getStatusController));
licenseRouter.get("/admin/:id/history", requireRole("read_only"), asyncHandler(getHistoryController));
licenseRouter.post("/admin/:id/sync", requireRole("support"), asyncHandler(syncOneController));
licenseRouter.post("/sync-all", requireRole("admin"), asyncHandler(syncAllController));
