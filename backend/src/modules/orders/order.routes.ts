import { Router } from "express";
import {
  bulkCancelPreviewController,
  cancelOrderController,
  cancelOrderDomainController,
  cancelOrderUserController,
  createOrderController,
  getOrderController,
  getOrderProgressController,
  latestOrderForClientController,
  listOrdersController,
  regenerateTokenController,
  replaceDomainMxController,
  retryDomainRecordsController,
  retryOrderController,
  searchByDomainsController,
  updateOrderController,
  verifyDomainController,
} from "./order.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const orderRouter = Router();

orderRouter.use(requireAuth);

orderRouter.get("/", requireRole("read_only"), asyncHandler(listOrdersController));
orderRouter.post("/", requireRole("support"), asyncHandler(createOrderController));
orderRouter.post("/search", requireRole("read_only"), asyncHandler(searchByDomainsController));
// before "/:id": what a bulk cancel (ticked orders, a client's or a project's) would do
orderRouter.post("/cancel-preview", requireRole("admin"), asyncHandler(bulkCancelPreviewController));
orderRouter.get(
  "/latest-for-client/:clientId",
  requireRole("support"),
  asyncHandler(latestOrderForClientController),
);
orderRouter.get("/:id", requireRole("read_only"), asyncHandler(getOrderController));
orderRouter.get("/:id/progress", requireRole("read_only"), asyncHandler(getOrderProgressController));
orderRouter.patch("/:id", requireRole("admin"), asyncHandler(updateOrderController));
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
// A new order domain's DNS records for Google mail (domainRecords.service.ts)
orderRouter.post(
  "/:orderId/domains/:domainId/records/mx/replace",
  requireRole("support"),
  asyncHandler(replaceDomainMxController),
);
orderRouter.post(
  "/:orderId/domains/:domainId/records/retry",
  requireRole("support"),
  asyncHandler(retryDomainRecordsController),
);
