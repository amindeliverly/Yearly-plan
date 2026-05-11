import { Router } from "express";
import {
  createStaffController,
  deactivateStaffController,
  getStaffController,
  listStaffController,
  updateStaffController,
} from "./staff.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const staffRouter = Router();

staffRouter.use(requireAuth);

// Read: any logged-in staff can list (useful for "see who manages what")
staffRouter.get("/", requireRole("read_only"), asyncHandler(listStaffController));
staffRouter.get("/:id", requireRole("read_only"), asyncHandler(getStaffController));

// Writes: super_admin only
staffRouter.post("/", requireRole("super_admin"), asyncHandler(createStaffController));
staffRouter.patch("/:id", requireRole("super_admin"), asyncHandler(updateStaffController));
staffRouter.delete("/:id", requireRole("super_admin"), asyncHandler(deactivateStaffController));
