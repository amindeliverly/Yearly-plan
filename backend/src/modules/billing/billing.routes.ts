import { Router } from "express";
import {
  billingDashboardCountsController,
  createOrRefreshPaymentLinkController,
  getOrderPaymentController,
  lifecycleDeleteOrderController,
  listFailedPaymentsController,
  listPendingBillsController,
  listSuspendedAccountsController,
  markManuallyPaidController,
  reactivateOrderController,
  suspendOrderController,
} from "./billing.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";
import { stripeConfigured } from "./stripe.client.js";

export const billingRouter = Router();

billingRouter.use(requireAuth);

/** Server-wide billing setup the dashboard needs before creating an order. */
billingRouter.get("/config", requireRole("read_only"), (_req, res) => {
  res.json({ stripeConfigured: stripeConfigured() });
});

billingRouter.get(
  "/orders/:orderId",
  requireRole("read_only"),
  asyncHandler(getOrderPaymentController),
);

billingRouter.post(
  "/orders/:orderId/stripe/payment-link",
  requireRole("support"),
  asyncHandler(createOrRefreshPaymentLinkController),
);

billingRouter.post(
  "/orders/:orderId/manual/paid",
  requireRole("support"),
  asyncHandler(markManuallyPaidController),
);

billingRouter.post(
  "/orders/:orderId/suspend",
  requireRole("admin"),
  asyncHandler(suspendOrderController),
);

billingRouter.post(
  "/orders/:orderId/reactivate",
  requireRole("admin"),
  asyncHandler(reactivateOrderController),
);

billingRouter.post(
  "/orders/:orderId/lifecycle-delete",
  requireRole("admin"),
  asyncHandler(lifecycleDeleteOrderController),
);

billingRouter.get(
  "/dashboard/counts",
  requireRole("read_only"),
  asyncHandler(billingDashboardCountsController),
);

billingRouter.get(
  "/dashboard/pending-bills",
  requireRole("read_only"),
  asyncHandler(listPendingBillsController),
);

billingRouter.get(
  "/dashboard/failed-payments",
  requireRole("read_only"),
  asyncHandler(listFailedPaymentsController),
);

billingRouter.get(
  "/dashboard/suspended",
  requireRole("read_only"),
  asyncHandler(listSuspendedAccountsController),
);
