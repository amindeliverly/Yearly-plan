import type { Request, Response } from "express";
import { z } from "zod";
import type { HandlerReply } from "../../lib/consoleJobs.js";
import {
  createProxy,
  createProxiesBulk,
  updateProxy,
  deleteProxy,
  listProxies,
  testProxy,
} from "./proxy.service.js";

const bulkSchema = z.object({ text: z.string().min(3).max(200_000) });

/** Add many proxies at once from pasted lines (see parseProxyLine for formats). */
/** A long list can take minutes, so it can run as a background job. */
export async function bulkCreateProxiesController(req: Request): Promise<HandlerReply> {
  const { text } = bulkSchema.parse(req.body);
  return { body: await createProxiesBulk(text) };
}

const createSchema = z.object({
  label: z.string().min(1),
  protocol: z.enum(["http", "https", "socks5"]).optional(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  username: z.string().optional(),
  password: z.string().optional(),
  active: z.boolean().optional(),
});

const updateSchema = createSchema.partial();

export async function listProxiesController(_req: Request, res: Response): Promise<void> {
  res.json({ items: await listProxies() });
}

export async function createProxyController(req: Request, res: Response): Promise<void> {
  const data = createSchema.parse(req.body);
  const p = await createProxy(data);
  const { password, ...safe } = p;
  res.status(201).json({ ...safe, hasPassword: Boolean(password) });
}

export async function updateProxyController(req: Request, res: Response): Promise<void> {
  const id = req.params.id;
  if (!id) { res.status(400).json({ message: "id required" }); return; }
  const data = updateSchema.parse(req.body);
  const p = await updateProxy(id, data);
  const { password, ...safe } = p;
  res.json({ ...safe, hasPassword: Boolean(password) });
}

export async function deleteProxyController(req: Request, res: Response): Promise<void> {
  const id = req.params.id;
  if (!id) { res.status(400).json({ message: "id required" }); return; }
  await deleteProxy(id);
  res.json({ ok: true });
}

export async function testProxyController(req: Request, res: Response): Promise<void> {
  const id = req.params.id;
  if (!id) { res.status(400).json({ message: "id required" }); return; }
  res.json(await testProxy(id));
}
