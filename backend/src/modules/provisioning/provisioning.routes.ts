import { Router } from "express";
import {
  cancelDeprovisionController,
  deprovisionController,
  getJobController,
  listJobsController,
  provisionController,
} from "./provisioning.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const provisioningRouter = Router();

provisioningRouter.use(requireAuth);

provisioningRouter.post("/provision", requireRole("support"), asyncHandler(provisionController));
provisioningRouter.post("/deprovision", requireRole("support"), asyncHandler(deprovisionController));
provisioningRouter.post(
  "/jobs/:jobId/cancel",
  requireRole("support"),
  asyncHandler(cancelDeprovisionController),
);
provisioningRouter.get("/jobs", requireRole("read_only"), asyncHandler(listJobsController));
provisioningRouter.get("/jobs/:id", requireRole("read_only"), asyncHandler(getJobController));
