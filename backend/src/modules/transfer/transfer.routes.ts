import { Router } from "express";
import { transferController } from "./transfer.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const transferRouter = Router();

transferRouter.use(requireAuth);
transferRouter.post("/", requireRole("admin"), asyncHandler(transferController));
