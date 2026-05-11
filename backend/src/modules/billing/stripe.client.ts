// eslint-disable-next-line @typescript-eslint/no-explicit-any
import Stripe from "stripe";
import { config } from "../../lib/config.js";

// In Stripe v22 the package's CJS top-level d.ts exposes only a constructor
// alias, not the namespace, so we type the cached instance as `any`. Runtime
// behaviour is identical and Stripe-side type-safety is enforced inside the
// service via the SDK's per-call typing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cached: any = null;

export function getStripe(): any {
  if (!config.STRIPE_SECRET_KEY) {
    throw new Error(
      "STRIPE_SECRET_KEY is not configured. Add it to .env to use Stripe features.",
    );
  }
  if (!cached) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cached = new Stripe(config.STRIPE_SECRET_KEY, {
      apiVersion: config.STRIPE_API_VERSION,
      typescript: true,
    } as any);
  }
  return cached;
}

export function stripeConfigured(): boolean {
  return Boolean(config.STRIPE_SECRET_KEY);
}
