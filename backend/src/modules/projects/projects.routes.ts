import { Router } from "express";
import {
  cancelProjectController,
  getProjectController,
  listProjectsController,
} from "./projects.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const projectsRouter = Router();

projectsRouter.use(requireAuth);

projectsRouter.get("/", requireRole("read_only"), asyncHandler(listProjectsController));
projectsRouter.get("/detail", requireRole("read_only"), asyncHandler(getProjectController));
projectsRouter.post("/cancel", requireRole("admin"), asyncHandler(cancelProjectController));
