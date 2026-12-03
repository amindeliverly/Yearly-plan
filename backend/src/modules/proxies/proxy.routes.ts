import { Router } from "express";
import {
  listProxiesController,
  createProxyController,
  updateProxyController,
  deleteProxyController,
  testProxyController,
  bulkCreateProxiesController,
} from "./proxy.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";
import { longRunning } from "../../lib/consoleJobs.js";

export const proxiesRouter = Router();

proxiesRouter.use(requireAuth);

proxiesRouter.get("/", requireRole("admin"), asyncHandler(listProxiesController));
proxiesRouter.post("/", requireRole("admin"), asyncHandler(createProxyController));
proxiesRouter.post("/bulk", requireRole("admin"), longRunning("proxy-bulk", bulkCreateProxiesController));
proxiesRouter.patch("/:id", requireRole("admin"), asyncHandler(updateProxyController));
proxiesRouter.delete("/:id", requireRole("admin"), asyncHandler(deleteProxyController));
proxiesRouter.post("/:id/test", requireRole("admin"), asyncHandler(testProxyController));
