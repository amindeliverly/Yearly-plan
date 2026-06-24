import type { Request, Response } from "express";
import { z } from "zod";
import { getProjectByName, listProjects } from "./projects.service.js";

const listSchema = z.object({ search: z.string().optional() });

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
