import { Router } from "express";
import { requireAuth } from "../auth/auth.middleware.js";
import { jobStatusHandler } from "../../lib/consoleJobs.js";

/** Background jobs of long console calls (see lib/consoleJobs.ts). */
export const jobsRouter = Router();
jobsRouter.use(requireAuth);
jobsRouter.get("/:id", jobStatusHandler);
