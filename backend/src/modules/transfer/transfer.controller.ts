import type { Request, Response } from "express";
import { z } from "zod";
import { enqueueTransfer } from "./transfer.service.js";

const schema = z.object({
  clientId: z.string().uuid(),
  targetAdminId: z.string().uuid(),
});

export async function transferController(req: Request, res: Response): Promise<void> {
  const data = schema.parse(req.body);
  const result = await enqueueTransfer({
    ...data,
    initiatedBy: req.user?.sub,
    initiatedByEmail: req.user?.email,
  });
  res.status(202).json(result);
}
