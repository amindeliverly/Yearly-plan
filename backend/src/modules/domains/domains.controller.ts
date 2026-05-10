import type { Request, Response } from "express";
import { z } from "zod";
import { checkDomainsDns, listAllDomains } from "./domains.service.js";

export async function listAllDomainsController(_req: Request, res: Response): Promise<void> {
  const items = await listAllDomains();
  res.json({ items });
}

const checkSchema = z.object({
  domains: z.array(z.string().min(1)).min(1).max(500),
});

export async function checkDnsController(req: Request, res: Response): Promise<void> {
  const { domains } = checkSchema.parse(req.body);
  const results = await checkDomainsDns(domains);
  res.json({ results });
}
