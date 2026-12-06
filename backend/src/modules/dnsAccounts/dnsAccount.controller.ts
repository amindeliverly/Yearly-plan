import type { Request, Response } from "express";
import { z } from "zod";
import {
  createDnsAccount,
  deleteDnsAccount,
  listDnsAccounts,
  listDnsProviders,
  lookupDnsDomain,
  testDnsAccount,
  updateDnsAccount,
  type DnsActor,
} from "./dnsAccount.service.js";

// Shapes only; the service checks the provider, its auth modes and required fields.
const credentialsSchema = z.record(z.string().max(4096)).refine((c) => Object.keys(c).length <= 20, {
  message: "too many fields",
});

const createSchema = z.object({
  provider: z.string().min(1).max(40),
  label: z.string().trim().min(1).max(80),
  authType: z.string().min(1).max(40).optional(),
  credentials: credentialsSchema,
  clientId: z.string().min(1).nullable().optional(),
  isDefault: z.boolean().optional(),
});

const updateSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  active: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  clientId: z.string().min(1).nullable().optional(),
  authType: z.string().min(1).max(40).optional(),
  credentials: credentialsSchema.optional(),
});

const lookupSchema = z.object({ domain: z.string().trim().min(3).max(253) });

function actorOf(req: Request): DnsActor {
  return { id: req.user?.sub ?? null, email: req.user?.email ?? null, ip: req.ip ?? null };
}

export async function listDnsProvidersController(_req: Request, res: Response): Promise<void> {
  res.json(listDnsProviders());
}

export async function listDnsAccountsController(_req: Request, res: Response): Promise<void> {
  res.json(await listDnsAccounts());
}

export async function createDnsAccountController(req: Request, res: Response): Promise<void> {
  const body = createSchema.parse(req.body);
  res.status(201).json(await createDnsAccount(body, actorOf(req)));
}

export async function updateDnsAccountController(req: Request, res: Response): Promise<void> {
  const body = updateSchema.parse(req.body);
  res.json(await updateDnsAccount(req.params.id!, body, actorOf(req)));
}

export async function testDnsAccountController(req: Request, res: Response): Promise<void> {
  res.json(await testDnsAccount(req.params.id!, actorOf(req)));
}

export async function deleteDnsAccountController(req: Request, res: Response): Promise<void> {
  res.json(await deleteDnsAccount(req.params.id!, actorOf(req)));
}

export async function lookupDnsDomainController(req: Request, res: Response): Promise<void> {
  const { domain } = lookupSchema.parse(req.body);
  res.json(await lookupDnsDomain(domain));
}
