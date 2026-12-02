import { Router } from "express";
import {
  listMigrationsController,
  getMigrationController,
  retryMigrationTaskController,
} from "./migration.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const migrationsRouter = Router();

migrationsRouter.use(requireAuth);

migrationsRouter.get("/", requireRole("support"), asyncHandler(listMigrationsController));
migrationsRouter.get("/:id", requireRole("support"), asyncHandler(getMigrationController));
migrationsRouter.post(
  "/tasks/:taskId/retry",
  requireRole("admin"),
  asyncHandler(retryMigrationTaskController),
);
