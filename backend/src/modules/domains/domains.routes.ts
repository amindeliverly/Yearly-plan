import { Router } from "express";
import { checkDnsController, listAllDomainsController } from "./domains.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const domainsRouter = Router();

domainsRouter.use(requireAuth);

domainsRouter.get("/", requireRole("read_only"), asyncHandler(listAllDomainsController));
domainsRouter.post("/check-dns", requireRole("read_only"), asyncHandler(checkDnsController));
