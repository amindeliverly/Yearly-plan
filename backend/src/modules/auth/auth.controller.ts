import type { Request, Response } from "express";
import { getGoogleAuthUrl, handleGoogleCallback } from "./auth.service.js";
import { config } from "../../lib/config.js";
import { writeAudit } from "../audit/audit.service.js";

export async function loginRedirect(_req: Request, res: Response): Promise<void> {
  const url = getGoogleAuthUrl();
  res.redirect(url);
}

export async function loginCallback(req: Request, res: Response): Promise<void> {
  const code = String(req.query.code ?? "");
  if (!code) {
    res.status(400).json({ error: "missing code parameter" });
    return;
  }
  const { token, user } = await handleGoogleCallback(code);
  await writeAudit({
    eventType: "staff.logged_in",
    actorType: "staff",
    actorId: user.id,
    actorEmail: user.email,
    payload: { role: user.role },
    ip: req.ip,
    userAgent: req.headers["user-agent"],
  });
  const redirectUrl = `${config.FRONTEND_URL}/auth/callback#token=${encodeURIComponent(token)}`;
  res.redirect(redirectUrl);
}

export async function me(req: Request, res: Response): Promise<void> {
  res.json({ user: req.user });
}
