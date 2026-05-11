import { Router } from "express";
import {
  getClientController,
  getClientSummaryController,
  listClientsController,
  lookupByDomainController,
  softDeleteClientController,
  updateClientController,
} from "./client.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const clientRouter = Router();

clientRouter.use(requireAuth);

clientRouter.get("/", requireRole("read_only"), asyncHandler(listClientsController));
clientRouter.get("/by-domain", requireRole("read_only"), asyncHandler(lookupByDomainController));
clientRouter.get("/:id", requireRole("read_only"), asyncHandler(getClientController));
clientRouter.get(
  "/:id/summary",
  requireRole("read_only"),
  asyncHandler(getClientSummaryController),
);
clientRouter.patch("/:id", requireRole("support"), asyncHandler(updateClientController));
clientRouter.delete("/:id", requireRole("admin"), asyncHandler(softDeleteClientController));
