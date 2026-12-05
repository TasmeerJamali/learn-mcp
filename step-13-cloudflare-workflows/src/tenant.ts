/**
 * The tenant module: who is calling, for which company, with which rights, and
 * where that company's data lives, resolved once per request and handed to
 * every tool, resource and prompt. Later steps reuse its helpers for KV keys,
 * Durable Object names and background messages.
 *
 * Where each part comes from:
 *   - orgId, userId: the verified access token (src/identity.ts). The user chose
 *     the company when connecting, and a token speaks for that one company for
 *     its whole life. No tool, resource or prompt takes a company or user id.
 *   - role: the membership table in D1, read on every request, so a removed
 *     member or a demoted admin loses access on the very next call.
 *   - tier and database: the tenants table in D1 (shared by default).
 *   - requestId: made here, for logs and for background work.
 */

export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  /** The Hyperdrive binding that reaches this company's database: HYPERDRIVE for the shared tier. */
  database: string;
  requestId: string;
}

/** What background work carries: enough to re-check the person's rights before acting (steps 12 to 16). */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const PART = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * A KV key (or cache key) for this company: `org:<orgId>:<part>:<part>...`.
 * Every key starts with the company, so no lookup can land on another's.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ID.test(ctx.orgId)) throw new Error("tenantKey needs the company id from the verified token.");
  if (!parts.length || !parts.every((part) => PART.test(part))) throw new Error("tenantKey parts are letters, digits, '.', '_' and '-'.");
  return ["org", ctx.orgId, ...parts].join(":");
}

/** A Durable Object name for this company (step 11): the same shape as tenantKey. */
export const tenantObjectName = (ctx: Pick<TenantContext, "orgId">, ...parts: string[]) => tenantKey(ctx, ...parts);

/** The envelope a queue message, Workflow run, task or event carries (steps 12 to 15). */
export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

/** A short random id for one request, for logs and envelopes. */
export const newRequestId = () => crypto.randomUUID();
