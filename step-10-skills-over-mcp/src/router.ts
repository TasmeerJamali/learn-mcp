/**
 * The tenant router: which database a company's queries go to.
 *
 * Shared-tier companies use the shared Hyperdrive config (HYPERDRIVE) in front
 * of the shared Neon database, where row-level security keeps them apart. An
 * enterprise company on the dedicated tier uses its own Hyperdrive config in
 * front of its own Neon database, named in the tenants table. Either way the
 * same forTenant runs the same SQL with the company set, so no tool knows, or
 * needs to know, which tier it is serving.
 */
import { env } from "cloudflare:workers";
import type { TenantContext } from "./tenant";

/** The binding names a tenant may be routed to: Hyperdrive configs declared in wrangler.jsonc. */
const BINDING = /^HYPERDRIVE(?:_[A-Z0-9]+)*$/;

/** The connection string of the Hyperdrive config that serves this company. */
export function databaseFor(ctx: Pick<TenantContext, "database" | "orgId">, bindings: Record<string, unknown> = env as never): string {
  if (!BINDING.test(ctx.database)) throw new Error("The company's database binding isn't a Hyperdrive binding name.");
  const hyperdrive = bindings[ctx.database] as { connectionString?: string } | undefined;
  if (!hyperdrive?.connectionString) {
    // A tenants row naming a binding this Worker doesn't have: refuse rather than fall back to the shared database.
    throw new Error(`The Hyperdrive binding ${ctx.database} isn't configured on this Worker.`);
  }
  return hyperdrive.connectionString;
}
