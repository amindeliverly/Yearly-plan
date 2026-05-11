import { Router } from "express";
import {
  createEmployeeController,
  deactivateEmployeeController,
  deleteEmployeeController,
  getEmployeeController,
  listEmployeesController,
  updateEmployeeController,
} from "./employees.controller.js";
import { requireAuth, requireRole } from "../auth/auth.middleware.js";
import { asyncHandler } from "../../lib/asyncHandler.js";

export const employeesRouter = Router();

employeesRouter.use(requireAuth);

employeesRouter.get("/", requireRole("read_only"), asyncHandler(listEmployeesController));
employeesRouter.get("/:id", requireRole("read_only"), asyncHandler(getEmployeeController));

employeesRouter.post("/", requireRole("admin"), asyncHandler(createEmployeeController));
employeesRouter.patch("/:id", requireRole("admin"), asyncHandler(updateEmployeeController));
employeesRouter.post("/:id/deactivate", requireRole("admin"), asyncHandler(deactivateEmployeeController));
employeesRouter.delete("/:id", requireRole("super_admin"), asyncHandler(deleteEmployeeController));
