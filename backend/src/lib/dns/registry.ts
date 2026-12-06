import type { DnsCredentials, DnsProvider, DnsProviderKind } from "./types.js";
import { CloudflareProvider } from "./providers/cloudflare.js";
import { GoDaddyProvider } from "./providers/godaddy.js";
import { NamecheapProvider } from "./providers/namecheap.js";
import { PorkbunProvider } from "./providers/porkbun.js";
import { SpaceshipProvider } from "./providers/spaceship.js";
import { DynadotProvider } from "./providers/dynadot.js";
import { NameSiloProvider } from "./providers/namesilo.js";
import { NameComProvider } from "./providers/namecom.js";
import { GandiProvider } from "./providers/gandi.js";
import { DNSimpleProvider } from "./providers/dnsimple.js";

/** Build the adapter for a provider from its decrypted credentials (keys from catalog.ts). */
export function createDnsProvider(kind: DnsProviderKind, creds: DnsCredentials): DnsProvider {
  switch (kind) {
    case "cloudflare":
      return new CloudflareProvider(creds);
    case "godaddy":
      return new GoDaddyProvider(creds);
    case "namecheap":
      return new NamecheapProvider(creds);
    case "porkbun":
      return new PorkbunProvider(creds);
    case "spaceship":
      return new SpaceshipProvider(creds);
    case "dynadot":
      return new DynadotProvider(creds);
    case "namesilo":
      return new NameSiloProvider(creds);
    case "namecom":
      return new NameComProvider(creds);
    case "gandi":
      return new GandiProvider(creds);
    case "dnsimple":
      return new DNSimpleProvider(creds);
  }
}
