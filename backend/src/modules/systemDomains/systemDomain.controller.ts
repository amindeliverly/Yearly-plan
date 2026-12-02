import type { Request, Response } from "express";
import { z } from "zod";
import {
  createSystemDomain,
  deleteSystemDomain,
  listSystemDomains,
  setSystemDomainActive,
} from "./systemDomain.service.js";

const createSchema = z.object({
  domain: z.string().min(3),
  label: z.string().optional(),
  notes: z.string().optional(),
});
const activeSchema = z.object({ active: z.boolean() });

export async function listSystemDomainsController(_req: Request, res: Response): Promise<void> {
  res.json(await listSystemDomains());
}

export async function createSystemDomainController(req: Request, res: Response): Promise<void> {
  const body = createSchema.parse(req.body);
  res.status(201).json(await createSystemDomain(body));
}

export async function setSystemDomainActiveController(req: Request, res: Response): Promise<void> {
  const { active } = activeSchema.parse(req.body);
  res.json(await setSystemDomainActive(req.params.id!, active));
}

export async function deleteSystemDomainController(req: Request, res: Response): Promise<void> {
  res.json(await deleteSystemDomain(req.params.id!));
}
