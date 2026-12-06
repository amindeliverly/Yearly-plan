// Test stand-in for backend/src/modules/admins/primaryDomainAutomation.service.ts (the
// Playwright "Change primary domain" automation; Google has no API for it). The QA
// harness redirects every import of that module here (module.registerHooks), for this
// build and for the older builds the rollback sections load. What a swap does is decided
// by globalThis.__qaPrimarySwap, which the harness sets: it signs in to the fake Google
// with the pool's stored console credentials and flips the workspace's primary domain.
export type ProxyConfig = { server: string; username?: string; password?: string };
export type SwapStatus = "swapped" | "waiting_verification" | "blocked" | "error";
export type VerifySwapResult = { status: SwapStatus; message: string; shots: string[]; finalUrl?: string };
export type PrimaryDomainResult = { ok: boolean; message: string; shots: string[]; finalUrl?: string };

type Swap = (adminAccountId: string, subdomain: string, proxy?: ProxyConfig | null) => Promise<VerifySwapResult>;

function swap(): Swap | null {
  return ((globalThis as any).__qaPrimarySwap as Swap | undefined) ?? null;
}

export async function verifyAndMakePrimaryForAdmin(
  adminAccountId: string,
  subdomain: string,
  proxy?: ProxyConfig | null,
): Promise<VerifySwapResult> {
  const s = swap();
  if (!s) return { status: "error", message: "TEST: no fake browser installed", shots: [] };
  return s(adminAccountId, subdomain, proxy);
}

export async function changePrimaryDomainForAdmin(
  adminAccountId: string,
  newPrimaryDomain: string,
  proxy?: ProxyConfig | null,
): Promise<PrimaryDomainResult> {
  const r = await verifyAndMakePrimaryForAdmin(adminAccountId, newPrimaryDomain, proxy);
  return { ok: r.status === "swapped", message: r.message, shots: r.shots };
}

export async function verifyAndMakePrimary(): Promise<VerifySwapResult> {
  return { status: "error", message: "TEST: not used", shots: [] };
}

export async function changePrimaryDomain(): Promise<PrimaryDomainResult> {
  return { ok: false, message: "TEST: not used", shots: [] };
}
