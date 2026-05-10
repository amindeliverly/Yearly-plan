import { OAuth2Client } from "google-auth-library";
import jwt from "jsonwebtoken";
import { config } from "../../lib/config.js";
import { prisma } from "../../lib/database.js";
import { UnauthorizedError } from "../../lib/errors.js";
import type { StaffRole } from "@prisma/client";

const oauthClient = new OAuth2Client(
  config.GOOGLE_OAUTH_CLIENT_ID,
  config.GOOGLE_OAUTH_CLIENT_SECRET,
  config.GOOGLE_OAUTH_REDIRECT_URI,
);

export interface JwtPayload {
  sub: string;
  email: string;
  role: StaffRole;
}

export function getGoogleAuthUrl(state?: string): string {
  return oauthClient.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["openid", "email", "profile"],
    state,
  });
}

export async function handleGoogleCallback(code: string): Promise<{
  token: string;
  user: { id: string; email: string; role: StaffRole; fullName: string | null };
}> {
  const { tokens } = await oauthClient.getToken(code);
  if (!tokens.id_token) {
    throw new UnauthorizedError("Google did not return an id_token");
  }

  const ticket = await oauthClient.verifyIdToken({
    idToken: tokens.id_token,
    audience: config.GOOGLE_OAUTH_CLIENT_ID,
  });
  const payload = ticket.getPayload();
  if (!payload?.email) {
    throw new UnauthorizedError("Email not present in Google token");
  }

  const staff = await prisma.staffUser.findUnique({
    where: { email: payload.email.toLowerCase() },
  });
  if (!staff || !staff.isActive) {
    throw new UnauthorizedError(
      `Email ${payload.email} is not authorized as staff`,
    );
  }

  await prisma.staffUser.update({
    where: { id: staff.id },
    data: {
      lastLoginAt: new Date(),
      fullName: staff.fullName ?? payload.name ?? null,
    },
  });

  const token = signToken({
    sub: staff.id,
    email: staff.email,
    role: staff.role,
  });

  return {
    token,
    user: {
      id: staff.id,
      email: staff.email,
      role: staff.role,
      fullName: staff.fullName,
    },
  };
}

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, config.JWT_SECRET, {
    expiresIn: config.JWT_EXPIRES_IN,
  } as jwt.SignOptions);
}

export function verifyToken(token: string): JwtPayload {
  try {
    return jwt.verify(token, config.JWT_SECRET) as JwtPayload;
  } catch {
    throw new UnauthorizedError("Invalid or expired token");
  }
}
