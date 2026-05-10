import { Router } from "express";
import {
  cancelOrderController,
  cancelOrderDomainController,
  cancelOrderUserController,
  createOrderController,
  getOrderController,
  listOrdersController,
  regenerateTokenController,
  retryOrderController,
  searchByDomainsController,
  verifyDomainController,
} from "./order.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const orderRouter = Router();

orderRouter.use(requireAuth);

orderRouter.get("/", requireRole("read_only"), asyncHandler(listOrdersController));
orderRouter.post("/", requireRole("support"), asyncHandler(createOrderController));
orderRouter.post("/search", requireRole("read_only"), asyncHandler(searchByDomainsController));
orderRouter.get("/:id", requireRole("read_only"), asyncHandler(getOrderController));
orderRouter.post("/:id/retry", requireRole("admin"), asyncHandler(retryOrderController));
orderRouter.post("/:id/cancel", requireRole("admin"), asyncHandler(cancelOrderController));
orderRouter.post(
  "/domains/:domainId/cancel",
  requireRole("admin"),
  asyncHandler(cancelOrderDomainController),
);
orderRouter.post(
  "/users/:userId/cancel",
  requireRole("support"),
  asyncHandler(cancelOrderUserController),
);
orderRouter.post(
  "/domains/:domainId/verify",
  requireRole("support"),
  asyncHandler(verifyDomainController),
);
orderRouter.post(
  "/domains/:domainId/regenerate-token",
  requireRole("support"),
  asyncHandler(regenerateTokenController),
);
