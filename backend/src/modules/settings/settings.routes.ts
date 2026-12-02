import { Router } from "express";
import { getSettingsController, updateSettingsController } from "./settings.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const settingsRouter = Router();

settingsRouter.use(requireAuth);

settingsRouter.get("/", requireRole("support"), asyncHandler(getSettingsController));
settingsRouter.patch("/", requireRole("admin"), asyncHandler(updateSettingsController));
