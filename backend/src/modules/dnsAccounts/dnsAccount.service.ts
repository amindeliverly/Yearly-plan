import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/database.js";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { secretBoxReady, sealJson, openJson } from "../../lib/secretBox.js";
import { PROVIDERS, providerInfo, type CredentialMode, type ProviderInfo } from "../../lib/dns/catalog.js";
import { isDnsProviderKind, type DnsCredentials, type DnsProviderKind } from "../../lib/dns/types.js";
import { createDnsProvider } from "../../lib/dns/registry.js";
import { dnsAccountRef } from "../../lib/dns/refs.js";
import { tail4 } from "../../lib/dns/util.js";
import {
  LEGACY_SETTINGS_ACCOUNT_ID,
  importSettingsCloudflareAccount,
  loadDnsAccount,
} from "../../lib/dns/accounts.js";
import { invalidateDnsCache, lookupDomain } from "../../lib/dns/resolve.js";
import { writeAudit } from "../audit/audit.service.js";
import { setSetting } from "../settings/settings.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// DNS accounts: keys for any DNS provider, ours or a client's own. Every key is
// tested with the provider before it is saved, saved only encrypted (secretBox) and
// never returned. Each provider keeps exactly one default among its active accounts.
// ─────────────────────────────────────────────────────────────────────────────

/** Who made the change (for the audit log). */
export interface DnsActor {
  id?: string | null;
  email?: string | null;
  ip?: string | null;
}

/** The API's view of an account (frontend DnsAccount): never any credential. */
export interface DnsAccountView {
  id: string;
  label: string;
  provider: DnsProviderKind;
  providerLabel: string;
  hint: string | null;
  authType: string | null;
  clientId: string | null;
  clientName: string | null;
  isDefault: boolean;
  active: boolean;
  lastCheckedAt: string | null;
  lastCheckOk: boolean | null;
  lastError: string | null;
  createdAt: string;
  domainsInUse: number;
  tested: boolean;
}

export interface CreateDnsAccountInput {
  provider: string;
  label: string;
  authType?: string | null;
  credentials: Record<string, unknown>;
  clientId?: string | null;
  isDefault?: boolean;
}

export interface UpdateDnsAccountInput {
  label?: string;
  active?: boolean;
  isDefault?: boolean;
  clientId?: string | null;
  authType?: string | null;
  credentials?: Record<string, unknown>;
}

export const ENCRYPTION_MISSING_MESSAGE = "DATA_ENCRYPTION_KEY is not set on the server";

const LABEL_MAX = 80;
// Postgres advisory-lock namespace for the one-default-per-provider rule.
const DEFAULT_LOCK_PREFIX = "dns-account-default:";

// A host name: labels of letters, digits and hyphens, at least one dot.
const HOSTNAME_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

/** Order domains still on an order (not cancelled or removed) count as "in use". */
const IN_USE_WHERE: Prisma.OrderDomainWhereInput = { status: { not: "cancelled" }, removedAt: null };

// ── Providers ────────────────────────────────────────────────────────────────

/** The catalog as the add-account form needs it (frontend DnsProviderInfo). */
export function listDnsProviders() {
  return PROVIDERS.map((p) => ({
    kind: p.kind,
    label: p.label,
    tested: p.tested,
    modes: p.modes.map((m) => ({
      id: m.id,
      label: m.label,
      fields: m.fields.map((f) => ({
        key: f.key,
        label: f.label,
        secret: f.secret,
        required: f.required,
        ...(f.placeholder !== undefined && { placeholder: f.placeholder }),
        ...(f.help !== undefined && { help: f.help }),
      })),
    })),
    setup: [...p.setup],
    minTtl: p.minTtl,
    docsUrl: p.docsUrl,
  }));
}

// ── Reads ────────────────────────────────────────────────────────────────────

type AccountRow = Prisma.DnsAccountGetPayload<{ include: { client: { select: { fullName: true } } } }>;

function toView(row: AccountRow, domainsInUse: number): DnsAccountView {
  const ref = dnsAccountRef(row);
  let tested = false;
  try {
    tested = providerInfo(ref.provider).tested;
  } catch {
    // a provider no longer in the catalog: shown as not tested
  }
  return {
    ...ref,
    hint: row.hint,
    authType: row.authType,
    clientId: row.clientId,
    clientName: row.client?.fullName ?? null,
    isDefault: row.isDefault,
    active: row.active,
    lastCheckedAt: row.lastCheckedAt ? row.lastCheckedAt.toISOString() : null,
    lastCheckOk: row.lastCheckOk,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    domainsInUse,
    tested,
  };
}

async function countDomainsInUse(id: string): Promise<number> {
  return prisma.orderDomain.count({ where: { ...IN_USE_WHERE, dnsAccountId: id } });
}

/** One account as the API returns it. */
export async function getDnsAccountView(id: string): Promise<DnsAccountView> {
  const row = await prisma.dnsAccount.findUnique({ where: { id }, include: { client: { select: { fullName: true } } } });
  if (!row) throw new NotFoundError("DNS account");
  return toView(row, await countDomainsInUse(id));
}

/** Every account, grouped by provider (catalog order), the default first, then oldest first. */
export async function listDnsAccounts(): Promise<{ items: DnsAccountView[]; encryptionReady: boolean }> {
  const [rows, usage] = await Promise.all([
    prisma.dnsAccount.findMany({ include: { client: { select: { fullName: true } } } }),
    prisma.orderDomain.groupBy({
      by: ["dnsAccountId"],
      where: { ...IN_USE_WHERE, dnsAccountId: { not: null } },
      _count: { _all: true },
    }),
  ]);
  const inUse = new Map(usage.map((u) => [u.dnsAccountId, u._count._all]));
  const order = (kind: string) => {
    const i = PROVIDERS.findIndex((p) => p.kind === kind);
    return i === -1 ? PROVIDERS.length : i;
  };
  rows.sort(
    (a, b) =>
      order(a.provider) - order(b.provider) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );
  return {
    items: rows.map((r) => toView(r, inUse.get(r.id) ?? 0)),
    encryptionReady: secretBoxReady(),
  };
}

// ── Validation ───────────────────────────────────────────────────────────────

function assertEncryptionReady(): void {
  if (!secretBoxReady()) throw new AppError(503, "ENCRYPTION_NOT_READY", ENCRYPTION_MISSING_MESSAGE);
}

function cleanLabel(label: string): string {
  const l = label.trim();
  if (!l) throw new ValidationError("label: give the account a name");
  if (l.length > LABEL_MAX) throw new ValidationError(`label: at most ${LABEL_MAX} characters`);
  return l;
}

function modeFor(info: ProviderInfo, authType: string | null | undefined): CredentialMode {
  if (!authType) return info.modes[0]!;
  const mode = info.modes.find((m) => m.id === authType);
  if (!mode) {
    throw new ValidationError(
      `authType: ${info.label} accepts ${info.modes.map((m) => `"${m.id}"`).join(" or ")}`,
    );
  }
  return mode;
}

/**
 * Keep only the mode's own fields, trimmed; every required one must be filled. Unknown
 * keys are dropped so nothing but the catalog's fields is ever stored.
 */
function cleanCredentials(mode: CredentialMode, raw: Record<string, unknown>): DnsCredentials {
  const out: DnsCredentials = {};
  for (const f of mode.fields) {
    const v = raw[f.key];
    const s = typeof v === "string" ? v.trim() : "";
    if (s) out[f.key] = s;
    else if (f.required) throw new ValidationError(`credentials.${f.key}: ${f.label} is required`);
  }
  return out;
}

async function assertClientExists(clientId: string | null | undefined): Promise<void> {
  if (!clientId) return;
  const c = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true } });
  if (!c) throw new ValidationError("clientId: no such client");
}

/** A provider's message with any credential value cut out (an API may echo what it was sent). */
function scrub(text: string, creds: DnsCredentials | null): string {
  let out = text;
  for (const v of Object.values(creds ?? {})) {
    if (v && v.length >= 4) out = out.split(v).join("[hidden]");
  }
  return out.length > 500 ? `${out.slice(0, 497)}...` : out;
}

/**
 * Test the key with the provider (one cheap read). Never throws. The adapter gets the
 * mode id as authType, as lib/dns/accounts.ts builds it for a saved row, so the key is
 * tested the way it will be used.
 */
async function verifyCredentials(
  kind: DnsProviderKind,
  mode: CredentialMode,
  creds: DnsCredentials,
): Promise<{ ok: true; identity?: string } | { ok: false; error: string }> {
  try {
    const r = await createDnsProvider(kind, { ...creds, authType: mode.id }).verify();
    if (r.ok) return { ok: true, identity: r.identity?.trim() || undefined };
    return { ok: false, error: scrub(r.error?.trim() || "the provider refused the key", creds) };
  } catch (e) {
    return { ok: false, error: scrub((e as Error).message || String(e), creds) };
  }
}

/** "ops@deliverly.ai · key …a1b2": whose key it is, with the last 4 characters of its main secret. */
function makeHint(mode: CredentialMode, creds: DnsCredentials, identity: string | undefined, label: string): string {
  const main = mode.fields.find((f) => f.secret && creds[f.key]) ?? mode.fields.find((f) => creds[f.key]);
  return `${identity || label} · key ${tail4(main ? creds[main.key] : undefined)}`;
}

function verifyFailed(info: ProviderInfo, error: string): AppError {
  return new AppError(400, "DNS_KEY_REJECTED", `${info.label} did not accept the key: ${error}`);
}

// ── Default per provider ─────────────────────────────────────────────────────

/**
 * Leave exactly one default among the provider's active accounts of OUR OWN (none when it
 * has none): a client's key is never the default, because auto-detect and New Order try
 * the default first and a client's account must not become our fallback. `prefer` becomes the default when it is active; `avoid` keeps it
 * only when no other active account exists. Otherwise the current default stays, or the
 * oldest active account takes over. The caller holds lockProvider() for the whole
 * transaction, so two requests can't both make a "first" account the default.
 */
async function settleDefault(
  tx: Prisma.TransactionClient,
  provider: string,
  opts: { prefer?: string | null; avoid?: string | null } = {},
): Promise<void> {
  const rows = await tx.dnsAccount.findMany({
    where: { provider },
    select: { id: true, active: true, isDefault: true, clientId: true },
    orderBy: { createdAt: "asc" },
  });
  const active = rows.filter((r) => r.active && r.clientId === null);
  const others = active.filter((r) => r.id !== opts.avoid);
  const keep =
    active.find((r) => r.id === opts.prefer)?.id ??
    others.find((r) => r.isDefault)?.id ??
    others[0]?.id ??
    active[0]?.id ??
    null;
  for (const r of rows) {
    const want = r.id === keep;
    if (r.isDefault !== want) await tx.dnsAccount.update({ where: { id: r.id }, data: { isDefault: want } });
  }
}

/**
 * Serialise default changes per provider. Taken first in each write transaction, before
 * any row is touched: taking it after a row lock could deadlock with settleDefault.
 */
async function lockProvider(tx: Prisma.TransactionClient, provider: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${DEFAULT_LOCK_PREFIX + provider}))`;
}

// ── Audit ────────────────────────────────────────────────────────────────────

async function audit(
  eventType: string,
  actor: DnsActor,
  account: { id: string; label: string; provider: string },
  extra?: Record<string, unknown>,
): Promise<void> {
  await writeAudit({
    eventType,
    actorType: "staff",
    actorId: actor.id ?? null,
    actorEmail: actor.email ?? null,
    targetType: "dns_account",
    targetId: account.id,
    targetLabel: account.label,
    ip: actor.ip ?? null,
    payload: { id: account.id, label: account.label, provider: account.provider, ...(extra ?? {}) },
  });
}

// ── Writes ───────────────────────────────────────────────────────────────────

/**
 * Add an account: the key is tested with the provider first and saved only when it
 * works. The provider's first account becomes its default.
 */
export async function createDnsAccount(input: CreateDnsAccountInput, actor: DnsActor): Promise<DnsAccountView> {
  if (!isDnsProviderKind(input.provider)) throw new ValidationError(`provider: unknown DNS provider "${input.provider}"`);
  const kind = input.provider;
  const info = providerInfo(kind);
  const label = cleanLabel(input.label);
  const mode = modeFor(info, input.authType);
  const creds = cleanCredentials(mode, input.credentials ?? {});
  await assertClientExists(input.clientId);
  assertEncryptionReady();

  const check = await verifyCredentials(kind, mode, creds);
  if (!check.ok) throw verifyFailed(info, check.error);

  // The old Settings key is only used while the table is empty: save it as an account
  // before this one makes the table non-empty, so it is never silently dropped.
  await importSettingsCloudflareAccount().catch((err) =>
    logger.warn({ err: (err as Error).message }, "dns accounts: importing the Settings Cloudflare key failed"),
  );

  const sealed = sealJson(creds);
  const row = await prisma.$transaction(async (tx) => {
    await lockProvider(tx, kind);
    const created = await tx.dnsAccount.create({
      data: {
        provider: kind,
        label,
        credentials: sealed,
        authType: mode.id,
        hint: makeHint(mode, creds, check.identity, label),
        clientId: input.clientId || null,
        isDefault: false,
        active: true,
        lastCheckedAt: new Date(),
        lastCheckOk: true,
        lastError: null,
        createdById: actor.id ?? null,
      },
    });
    await settleDefault(tx, kind, { prefer: input.isDefault ? created.id : null });
    return created;
  });
  invalidateDnsCache();
  await audit("dns_account.created", actor, row, { clientId: row.clientId, authType: row.authType });
  return getDnsAccountView(row.id);
}

/**
 * Change an account. authType + credentials replace the key (tested first). Turning
 * off, or un-defaulting, the default hands the default to another active account of
 * the same provider when there is one.
 */
export async function updateDnsAccount(
  id: string,
  input: UpdateDnsAccountInput,
  actor: DnsActor,
): Promise<DnsAccountView> {
  const row = await prisma.dnsAccount.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("DNS account");
  if (!isDnsProviderKind(row.provider)) throw new ValidationError(`this account's provider "${row.provider}" is no longer supported`);
  const kind = row.provider;
  const info = providerInfo(kind);

  const data: Prisma.DnsAccountUncheckedUpdateInput = {};
  const changes: Record<string, unknown> = {};
  if (input.label !== undefined) {
    const label = cleanLabel(input.label);
    if (label !== row.label) {
      data.label = label;
      changes.label = label;
    }
  }
  if (input.clientId !== undefined && (input.clientId || null) !== row.clientId) {
    await assertClientExists(input.clientId);
    data.clientId = input.clientId || null;
    changes.clientId = data.clientId;
  }
  if (input.active !== undefined && input.active !== row.active) {
    data.active = input.active;
    changes.active = input.active;
  }
  const willBeActive = input.active ?? row.active;
  if (input.isDefault === true && !willBeActive) {
    throw new ValidationError("isDefault: turn the account on before making it the default");
  }
  const willBeClients = input.clientId !== undefined ? !!input.clientId : row.clientId !== null;
  if (input.isDefault === true && willBeClients) {
    throw new ValidationError("isDefault: a client's key can't be the default; only our own accounts can");
  }

  let keyReplaced = false;
  if (input.credentials !== undefined) {
    const mode = modeFor(info, input.authType ?? row.authType);
    const creds = cleanCredentials(mode, input.credentials);
    assertEncryptionReady();
    const check = await verifyCredentials(kind, mode, creds);
    if (!check.ok) throw verifyFailed(info, check.error);
    data.credentials = sealJson(creds);
    data.authType = mode.id;
    data.hint = makeHint(mode, creds, check.identity, (data.label as string | undefined) ?? row.label);
    data.lastCheckedAt = new Date();
    data.lastCheckOk = true;
    data.lastError = null;
    keyReplaced = true;
  } else if (input.authType !== undefined && input.authType !== null && input.authType !== row.authType) {
    throw new ValidationError("credentials: send the new key together with authType");
  }

  const defaultChange = input.isDefault !== undefined && input.isDefault !== row.isDefault;
  if (Object.keys(data).length === 0 && !defaultChange) return getDnsAccountView(id);

  await prisma.$transaction(async (tx) => {
    await lockProvider(tx, kind);
    if (Object.keys(data).length > 0) await tx.dnsAccount.update({ where: { id }, data });
    await settleDefault(tx, kind, {
      prefer: input.isDefault === true ? id : null,
      avoid: input.isDefault === false ? id : null,
    });
  });
  invalidateDnsCache();

  const after = await getDnsAccountView(id);
  if (after.isDefault !== row.isDefault) changes.isDefault = after.isDefault;
  if (Object.keys(changes).length > 0) await audit("dns_account.updated", actor, after, { changes });
  if (keyReplaced) await audit("dns_account.key_replaced", actor, after, { authType: after.authType });
  return after;
}

/** Test the saved key again and store the result. */
export async function testDnsAccount(id: string, actor: DnsActor): Promise<DnsAccountView> {
  const row = await prisma.dnsAccount.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("DNS account");
  assertEncryptionReady();

  let ok = false;
  let error: string | null = null;
  const loaded = await loadDnsAccount(id);
  if (!loaded) {
    error = "the saved key could not be decrypted (DATA_ENCRYPTION_KEY changed?); replace the key";
  } else {
    let creds: DnsCredentials | null = null;
    try {
      creds = openJson<DnsCredentials>(row.credentials);
    } catch {
      // only used to scrub the message
    }
    try {
      const r = await loaded.adapter.verify();
      ok = r.ok;
      if (!r.ok) error = scrub(r.error?.trim() || "the provider refused the key", creds);
    } catch (e) {
      error = scrub((e as Error).message || String(e), creds);
    }
  }

  await prisma.dnsAccount.update({
    where: { id },
    data: { lastCheckedAt: new Date(), lastCheckOk: ok, lastError: error },
  });
  invalidateDnsCache();
  await audit("dns_account.tested", actor, row, { ok, ...(error && { error }) });
  return getDnsAccountView(id);
}

/**
 * Delete an account. Refused while order domains still use it (turn it off instead).
 * Deleting the account imported from Settings also blanks the Settings key, or the
 * legacy fallback and the startup import would bring it back.
 */
export async function deleteDnsAccount(id: string, actor: DnsActor): Promise<{ ok: true }> {
  const row = await prisma.dnsAccount.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("DNS account");
  const inUse = await countDomainsInUse(id);
  if (inUse > 0) {
    throw new ConflictError(
      `${row.label} still holds the DNS of ${inUse} order domain${inUse === 1 ? "" : "s"}. Turn it off instead, or delete it once those domains are cancelled.`,
    );
  }
  if (id === LEGACY_SETTINGS_ACCOUNT_ID) {
    await setSetting("cloudflare_api_email", "");
    await setSetting("cloudflare_api_key", "");
  }
  await prisma.$transaction(async (tx) => {
    await lockProvider(tx, row.provider);
    await tx.dnsAccount.delete({ where: { id } });
    await settleDefault(tx, row.provider);
  });
  invalidateDnsCache();
  await audit("dns_account.deleted", actor, row, { wasDefault: row.isDefault });
  return { ok: true };
}

// ── Lookup ───────────────────────────────────────────────────────────────────

/** Which accounts hold a domain's zone (asks every active account). */
export async function lookupDnsDomain(domain: string) {
  const d = domain.trim().toLowerCase().replace(/\.$/, "");
  if (d.length > 253 || !HOSTNAME_RE.test(d)) throw new ValidationError(`domain: "${domain}" is not a valid domain name`);
  return lookupDomain(d);
}
