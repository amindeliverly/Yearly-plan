import type { Request, Response } from "express";
import { z } from "zod";
import { enqueueProvision } from "./provisioningEngine.js";
import {
  cancelDeprovision,
  enqueueDeprovision,
} from "./deprovisioningEngine.js";
import { prisma } from "../../lib/database.js";

const provisionSchema = z.object({
  fullName: z.string().min(1),
  email: z.string().email(),
  primaryDomain: z.string().min(1),
  companyName: z.string().optional(),
  phone: z.string().optional(),
  subscriptionType: z.string().min(1),
  seatsPurchased: z.number().int().min(1).optional(),
  costPerSeat: z.number().min(0).optional(),
  billingCycle: z.enum(["monthly", "yearly"]).optional(),
});

const deprovisionSchema = z.object({
  domain: z.string().min(1),
  reason: z.string().optional(),
});

export async function provisionController(req: Request, res: Response): Promise<void> {
  const data = provisionSchema.parse(req.body);
  const result = await enqueueProvision({
    ...data,
    initiatedBy: req.user?.sub,
    initiatedByEmail: req.user?.email,
  });
  res.status(202).json(result);
}

export async function deprovisionController(req: Request, res: Response): Promise<void> {
  const data = deprovisionSchema.parse(req.body);
  const result = await enqueueDeprovision({
    ...data,
    initiatedBy: req.user?.sub,
    initiatedByEmail: req.user?.email,
  });
  res.status(202).json(result);
}

export async function cancelDeprovisionController(req: Request, res: Response): Promise<void> {
  await cancelDeprovision(req.params.jobId!, req.user?.sub, req.user?.email);
  res.json({ ok: true });
}

export async function listJobsController(req: Request, res: Response): Promise<void> {
  const status = req.query.status as string | undefined;
  const jobType = req.query.jobType as string | undefined;
  const limit = Math.min(Number(req.query.limit ?? 50), 500);

  const jobs = await prisma.provisioningJob.findMany({
    where: {
      ...(status && { status: status as never }),
      ...(jobType && { jobType: jobType as never }),
    },
    include: { client: { select: { id: true, fullName: true, primaryDomain: true } } },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
  res.json(jobs);
}

export async function getJobController(req: Request, res: Response): Promise<void> {
  const job = await prisma.provisioningJob.findUnique({
    where: { id: req.params.id! },
    include: { client: true },
  });
  if (!job) {
    res.status(404).json({ error: "job not found" });
    return;
  }
  res.json(job);
}
