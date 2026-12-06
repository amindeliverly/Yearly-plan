import { Router } from "express";
import {
  createDnsAccountController,
  deleteDnsAccountController,
  listDnsAccountsController,
  listDnsProvidersController,
  lookupDnsDomainController,
  testDnsAccountController,
  updateDnsAccountController,
} from "./dnsAccount.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const dnsAccountsRouter = Router();

dnsAccountsRouter.use(requireAuth);

dnsAccountsRouter.get("/providers", requireRole("support"), asyncHandler(listDnsProvidersController));
dnsAccountsRouter.get("/", requireRole("support"), asyncHandler(listDnsAccountsController));
dnsAccountsRouter.post("/", requireRole("admin"), asyncHandler(createDnsAccountController));
dnsAccountsRouter.post("/lookup", requireRole("support"), asyncHandler(lookupDnsDomainController));
dnsAccountsRouter.patch("/:id", requireRole("admin"), asyncHandler(updateDnsAccountController));
dnsAccountsRouter.post("/:id/test", requireRole("admin"), asyncHandler(testDnsAccountController));
dnsAccountsRouter.delete("/:id", requireRole("admin"), asyncHandler(deleteDnsAccountController));
