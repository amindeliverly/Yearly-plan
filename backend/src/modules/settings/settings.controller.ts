import type { Request, Response } from "express";
import { z } from "zod";
import { listSettings, setSetting } from "./settings.service.js";

const updateSchema = z.object({
  cancel_grace_days: z.union([z.string(), z.number()]).optional(),
  cloudflare_api_email: z.string().optional(),
  cloudflare_api_key: z.string().optional(),
  migration_concurrency: z.union([z.string(), z.number()]).optional(),
  // the DMARC record written for a new order domain that has none; must start with v=DMARC1
  dmarc_template: z.string().max(500).optional(),
});

export async function getSettingsController(_req: Request, res: Response): Promise<void> {
  res.json(await listSettings());
}

export async function updateSettingsController(req: Request, res: Response): Promise<void> {
  const body = updateSchema.parse(req.body);
  if (body.cancel_grace_days !== undefined) {
    const n = Math.floor(Number(body.cancel_grace_days));
    if (!Number.isFinite(n) || n < 0) {
      res.status(400).json({ message: "cancel_grace_days must be a non-negative number" });
      return;
    }
    await setSetting("cancel_grace_days", String(n));
  }
  if (body.dmarc_template !== undefined) {
    // setSetting refuses a value that is not a DMARC record (400)
    await setSetting("dmarc_template", body.dmarc_template);
  }
  if (body.cloudflare_api_email !== undefined) {
    await setSetting("cloudflare_api_email", body.cloudflare_api_email.trim());
  }
  if (body.migration_concurrency !== undefined) {
    const n = Math.floor(Number(body.migration_concurrency));
    if (!Number.isFinite(n) || n < 1 || n > 32) {
      res.status(400).json({ message: "migration_concurrency must be between 1 and 32" });
      return;
    }
    await setSetting("migration_concurrency", String(n));
  }
  // Only overwrite the key when a real new value is supplied — ignore the
  // redacted "__set__" placeholder echoed back from the UI, and blanks.
  if (
    body.cloudflare_api_key !== undefined &&
    body.cloudflare_api_key !== "" &&
    body.cloudflare_api_key !== "__set__"
  ) {
    await setSetting("cloudflare_api_key", body.cloudflare_api_key.trim());
  }
  res.json(await listSettings());
}
