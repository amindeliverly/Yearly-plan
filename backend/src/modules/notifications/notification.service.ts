import nodemailer from "nodemailer";
import { config } from "../../lib/config.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/database.js";

const transporter = config.SMTP_HOST
  ? nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_PORT === 465,
      auth: config.SMTP_USER && config.SMTP_PASS
        ? { user: config.SMTP_USER, pass: config.SMTP_PASS }
        : undefined,
    })
  : null;

export interface SendEmailOpts {
  to: string;
  subject: string;
  text?: string;
  html?: string;
  ruleId?: string;
  entityType?: string;
  entityId?: string;
}

export async function sendEmail(opts: SendEmailOpts): Promise<void> {
  if (!transporter) {
    logger.warn({ to: opts.to, subject: opts.subject }, "SMTP not configured — email skipped");
    await logNotification({ ...opts, channel: "email", status: "suppressed" });
    return;
  }
  try {
    await transporter.sendMail({
      from: config.SMTP_FROM ?? config.SMTP_USER,
      to: opts.to,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
    });
    await logNotification({ ...opts, channel: "email", status: "sent" });
  } catch (err) {
    logger.error({ err, to: opts.to }, "email send failed");
    await logNotification({ ...opts, channel: "email", status: "failed" });
  }
}

export interface SendSlackOpts {
  text: string;
  ruleId?: string;
  entityType?: string;
  entityId?: string;
}

export async function sendSlack(opts: SendSlackOpts): Promise<void> {
  if (!config.SLACK_WEBHOOK_URL) {
    return;
  }
  try {
    const res = await fetch(config.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: opts.text }),
    });
    const ok = res.ok;
    await logNotification({
      to: "slack",
      subject: opts.text.slice(0, 100),
      channel: "slack",
      status: ok ? "sent" : "failed",
      ruleId: opts.ruleId,
      entityType: opts.entityType,
      entityId: opts.entityId,
    });
  } catch (err) {
    logger.error({ err }, "slack send failed");
  }
}

interface LogOpts {
  to: string;
  subject?: string;
  text?: string;
  html?: string;
  channel: string;
  status: "sent" | "failed" | "suppressed";
  ruleId?: string;
  entityType?: string;
  entityId?: string;
}

async function logNotification(opts: LogOpts): Promise<void> {
  try {
    await prisma.notificationLog.create({
      data: {
        ruleId: opts.ruleId ?? null,
        entityType: opts.entityType ?? null,
        entityId: opts.entityId ?? null,
        channel: opts.channel,
        recipient: opts.to,
        subject: opts.subject ?? null,
        body: opts.text ?? opts.html ?? null,
        status: opts.status,
      },
    });
  } catch (err) {
    logger.error({ err }, "notification log write failed");
  }
}

/**
 * Send the same message to all rules of the given type.
 */
export async function broadcastToRule(
  ruleType: "low_license_threshold" | "renewal_reminder" | "job_failure",
  subject: string,
  body: string,
  metadata?: { entityType?: string; entityId?: string },
): Promise<void> {
  const rules = await prisma.notificationRule.findMany({
    where: { ruleType, isActive: true },
  });

  for (const rule of rules) {
    const channels = rule.channels as { email?: boolean; slack?: boolean };
    const recipients = (rule.recipients as string[]) ?? [];

    if (channels.email) {
      for (const recipient of recipients) {
        await sendEmail({
          to: recipient,
          subject,
          text: body,
          ruleId: rule.id,
          entityType: metadata?.entityType,
          entityId: metadata?.entityId,
        });
      }
    }
    if (channels.slack) {
      await sendSlack({
        text: `*${subject}*\n${body}`,
        ruleId: rule.id,
        entityType: metadata?.entityType,
        entityId: metadata?.entityId,
      });
    }
  }
}
