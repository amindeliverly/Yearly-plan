import crypto from "node:crypto";
import { config } from "./config.js";

/**
 * Encrypts secrets stored in the database (DNS-account and tool credentials) with
 * AES-256-GCM under DATA_ENCRYPTION_KEY. Stored form: "v1:" + base64(iv | tag | data).
 * There is no plaintext fallback: without the key, sealing and opening throw.
 */

const PREFIX = "v1:";

export class SecretBoxError extends Error {}

let cachedKey: Buffer | null = null;

function key(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = (config.DATA_ENCRYPTION_KEY ?? process.env.DATA_ENCRYPTION_KEY ?? "").trim();
  if (!raw) {
    throw new SecretBoxError(
      "DATA_ENCRYPTION_KEY is not set on the server, so saved keys cannot be encrypted or read. Add it to the backend's environment.",
    );
  }
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new SecretBoxError("DATA_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64).");
  cachedKey = buf;
  return buf;
}

/** True when DATA_ENCRYPTION_KEY is set and valid. */
export function secretBoxReady(): boolean {
  try {
    key();
    return true;
  } catch {
    return false;
  }
}

export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

export function open(sealed: string): string {
  if (!sealed.startsWith(PREFIX)) throw new SecretBoxError("not a sealed value");
  const raw = Buffer.from(sealed.slice(PREFIX.length), "base64");
  if (raw.length < 28) throw new SecretBoxError("sealed value is too short");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  try {
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretBoxError("a saved key could not be decrypted (DATA_ENCRYPTION_KEY changed?)");
  }
}

export function sealJson(value: unknown): string {
  return seal(JSON.stringify(value));
}

export function openJson<T>(sealed: string): T {
  return JSON.parse(open(sealed)) as T;
}
