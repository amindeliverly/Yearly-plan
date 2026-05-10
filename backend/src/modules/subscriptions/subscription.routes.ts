import { Router } from "express";
import {
  createController,
  listController,
  renewController,
} from "./subscription.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const subscriptionRouter = Router();

subscriptionRouter.use(requireAuth);

subscriptionRouter.get("/", requireRole("read_only"), asyncHandler(listController));
subscriptionRouter.post("/", requireRole("admin"), asyncHandler(createController));
subscriptionRouter.post("/:id/renew", requireRole("admin"), asyncHandler(renewController));
