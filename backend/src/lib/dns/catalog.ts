import type { DnsProviderKind } from "./types.js";

/**
 * What each provider needs to connect, and what staff must know first. The API serves
 * this list (GET /api/dns-accounts/providers) so the add-account form renders each
 * provider's own fields. This is the only place that knows the credential shapes.
 */

export interface CredentialField {
  key: string;
  label: string;
  /** a secret is write-only: never returned, masked in the hint */
  secret: boolean;
  required: boolean;
  placeholder?: string;
  help?: string;
}

export interface CredentialMode {
  /** stored as credentials.authType when a provider has more than one mode */
  id: string;
  label: string;
  fields: CredentialField[];
}

export interface ProviderInfo {
  kind: DnsProviderKind;
  label: string;
  /** "Proven" = record writes ran live through ALMS; "Not tested" until then */
  tested: boolean;
  modes: CredentialMode[];
  /** what the account owner must do before the key works */
  setup: string[];
  /** shortest TTL the provider accepts, seconds */
  minTtl: number;
  docsUrl: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    kind: "cloudflare",
    label: "Cloudflare",
    tested: true,
    modes: [
      {
        id: "token",
        label: "API token",
        fields: [
          { key: "apiToken", label: "API token", secret: true, required: true, help: "A token with Zone › DNS › Edit and Zone › Zone › Read for the zones it should manage." },
        ],
      },
      {
        id: "global_key",
        label: "Global API key",
        fields: [
          { key: "email", label: "Account email", secret: false, required: true, placeholder: "name@company.com" },
          { key: "apiKey", label: "Global API key", secret: true, required: true },
        ],
      },
    ],
    setup: ["The domain's nameservers must point at Cloudflare for its records to take effect."],
    minTtl: 60,
    docsUrl: "https://developers.cloudflare.com/fundamentals/api/get-started/create-token/",
  },
  {
    kind: "godaddy",
    label: "GoDaddy",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API key",
        fields: [
          { key: "apiKey", label: "API key", secret: false, required: true },
          { key: "apiSecret", label: "API secret", secret: true, required: true },
        ],
      },
    ],
    setup: [
      "Create a Production key (not OTE) at developer.godaddy.com/keys.",
      "GoDaddy opens its Domains API only to accounts that meet its rule (enough domains in the account, or a Domain Pro plan); other accounts get “access denied” (403) on every call, even with a valid key.",
      "The domain must use GoDaddy's nameservers (…domaincontrol.com) for its records to take effect.",
    ],
    minTtl: 600,
    docsUrl: "https://developer.godaddy.com/doc/endpoint/domains",
  },
  {
    kind: "namecheap",
    label: "Namecheap",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API key",
        fields: [
          { key: "username", label: "Namecheap username", secret: false, required: true },
          { key: "apiKey", label: "API key", secret: true, required: true },
          {
            key: "clientIp",
            label: "Whitelisted server IP",
            secret: false,
            required: true,
            placeholder: "203.0.113.10",
            help: "Our server's public IPv4 address, exactly as whitelisted in Namecheap. Namecheap refuses calls from any other address.",
          },
        ],
      },
    ],
    setup: [
      "Turn on API access in Profile › Tools › Namecheap API Access (Namecheap requires 20+ domains, or a $50 balance, or $50 spent in the last 2 years).",
      "Whitelist our server's public IPv4 address there, and enter the same address as “Whitelisted server IP”.",
      "The domain must use Namecheap DNS (BasicDNS or PremiumDNS). Namecheap saves a domain's host records as one list, so each change re-reads it and writes every record back.",
    ],
    minTtl: 60,
    docsUrl: "https://www.namecheap.com/support/api/intro/",
  },
  {
    kind: "porkbun",
    label: "Porkbun",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API key",
        fields: [
          { key: "apiKey", label: "API key", secret: false, required: true },
          { key: "secretApiKey", label: "Secret API key", secret: true, required: true },
        ],
      },
    ],
    setup: [
      "Create the key at porkbun.com/account/api.",
      "Turn on “API Access” for each domain in Domain Management; it is off by default and record changes fail until it is on.",
      "The domain must use Porkbun's nameservers for its records to take effect.",
    ],
    minTtl: 600,
    docsUrl: "https://porkbun.com/api/json/v3/documentation",
  },
  {
    kind: "spaceship",
    label: "Spaceship",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API key",
        fields: [
          { key: "apiKey", label: "API key", secret: false, required: true },
          { key: "apiSecret", label: "API secret", secret: true, required: true },
        ],
      },
    ],
    setup: [
      "Create the key in Spaceship › API Manager with the domains read and DNS records read + write scopes.",
      "The domain must use Spaceship's nameservers (launch1/launch2.spaceship.net) for its records to take effect.",
    ],
    minTtl: 60,
    docsUrl: "https://docs.spaceship.dev/",
  },
  {
    kind: "dynadot",
    label: "Dynadot",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API key",
        fields: [{ key: "apiKey", label: "API key", secret: true, required: true, help: "The API3 key from Tools › API." }],
      },
    ],
    setup: [
      "Create the key in Tools › API and add our server's IP to its allow list (takes about 10 minutes).",
      "Regular accounts allow one request at a time per key; ALMS queues its calls to that key.",
      "The domain must use Dynadot DNS (a parked domain switches to Dynadot DNS on its first record). Domains on other nameservers or set to forwarding are left alone.",
      "Dynadot keeps one TTL for the whole domain, and removing a record rewrites the domain's record list.",
    ],
    minTtl: 60,
    docsUrl: "https://www.dynadot.com/domain/api-commands",
  },
  {
    kind: "namesilo",
    label: "NameSilo",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API key",
        fields: [{ key: "apiKey", label: "API key", secret: true, required: true, help: "From Account › API Manager, created with “read-only” off." }],
      },
    ],
    setup: [
      "Create the key in Account › API Manager. Leave “Generate key for read-only access” off: a read-only key verifies but can't add records.",
      "If the key is limited to IP addresses there, add our server's IP. Keys of sub-accounts don't work with the API.",
      "The domain must use NameSilo's nameservers (ns1-3.dnsowl.com) for its records to take effect.",
      "NameSilo's shortest TTL is one hour.",
    ],
    minTtl: 3600,
    docsUrl: "https://www.namesilo.com/api-reference",
  },
  {
    kind: "namecom",
    label: "Name.com",
    tested: false,
    modes: [
      {
        id: "key",
        label: "API token",
        fields: [
          { key: "username", label: "Name.com username", secret: false, required: true, help: "The account's login name (not the “-test” sandbox one)." },
          { key: "apiToken", label: "API token", secret: true, required: true, help: "The production token, not the test token." },
        ],
      },
    ],
    setup: [
      "Create a production token at name.com/account/settings/api. The test token only works on Name.com's sandbox.",
      "If the account uses two-step verification, also turn on API access in its security settings.",
      "The domain must use Name.com's nameservers for its records to take effect.",
      "Name.com allows 20 requests a second and 3,000 an hour per account.",
    ],
    minTtl: 300,
    docsUrl: "https://www.name.com/api-docs",
  },
  {
    kind: "gandi",
    label: "Gandi",
    tested: false,
    modes: [
      {
        id: "pat",
        label: "Personal access token",
        fields: [
          {
            key: "token",
            label: "Personal access token",
            secret: true,
            required: true,
            help: "Needs “Manage domain name technical configurations”; add “See and renew domain names” so ALMS can tell whether the nameservers point at LiveDNS.",
          },
        ],
      },
    ],
    setup: [
      "Create a personal access token in the Gandi admin for the organization that owns the domains. The old API key (“Apikey”) is not supported.",
      "A token expires on the date chosen when it was made: put a new one here before then.",
      "The domain must use Gandi LiveDNS nameservers for its records to take effect.",
      "Gandi keeps the records of one name and type as one set: each change rewrites that set. ALMS keeps the other values and reads the set back to check.",
    ],
    minTtl: 300,
    docsUrl: "https://api.gandi.net/docs/livedns/",
  },
  {
    kind: "dnsimple",
    label: "DNSimple",
    tested: false,
    modes: [
      {
        id: "token",
        label: "Account token",
        fields: [
          { key: "token", label: "Account access token", secret: true, required: true, help: "From the account's Access tokens page in DNSimple." },
          {
            key: "accountId",
            label: "Account ID",
            secret: false,
            required: false,
            help: "Found on its own for an account token. Needed for a user token that reaches several accounts.",
          },
        ],
      },
    ],
    setup: [
      "Needs a DNSimple plan with API access. Use an account access token; a user token works only for one account, or with the Account ID filled in.",
      "The domain must use DNSimple's nameservers for its records to take effect.",
      "DNSimple allows 2,400 API requests an hour per token.",
    ],
    minTtl: 60,
    docsUrl: "https://developer.dnsimple.com/v2/",
  },
];

export function providerInfo(kind: DnsProviderKind): ProviderInfo {
  const p = PROVIDERS.find((x) => x.kind === kind);
  if (!p) throw new Error(`unknown DNS provider ${kind}`);
  return p;
}
