import type { Request, Response } from "express";
import { z } from "zod";
import { getProjectByName, listProjects } from "./projects.service.js";
import { cancelProjectByName } from "../orders/orderCancellation.service.js";

const listSchema = z.object({ search: z.string().optional() });
const cancelSchema = z.object({ projectName: z.string().min(1) });

export async function listProjectsController(req: Request, res: Response): Promise<void> {
  const q = listSchema.parse(req.query);
  res.json(await listProjects(q));
}

export async function getProjectController(req: Request, res: Response): Promise<void> {
  // name comes via query param (not a path segment) so free-text names with
  // spaces or slashes don't break Express single-segment routing.
  const name = String(req.query.name ?? "");
  res.json(await getProjectByName(name));
}

export async function cancelProjectController(req: Request, res: Response): Promise<void> {
  const { projectName } = cancelSchema.parse(req.body);
  const result = await cancelProjectByName(projectName, {
    actorId: req.user?.sub,
    actorEmail: req.user?.email,
  });
  res.json(result);
}
