/**
 * Who is calling, resolved once per request into the tenant context
 * (src/tenant.ts) that every tool, resource and prompt receives.
 *
 * The user and the company come from the access token, after its signature,
 * issuer, audience and expiry have been checked (requireMcpAuth in index.ts).
 * The role, the tier and the company's database come from D1 in one query on
 * every request, so a removed member, a demoted admin or a company moved to its
 * own database takes effect on the very next call, not when the token expires.
 * Nothing here is ever taken from a tool argument.
 */
import { ORG_CLAIM } from "./auth";
import { newRequestId, type Role, type TenantContext, type Tier } from "./tenant";

/** Kept for the code from earlier steps: the caller is the tenant context. */
export type Identity = TenantContext;

/** Better Auth ids: letters, digits, "-" or "_". Anything else is refused before it reaches a query or a key. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type IdentityResult = { ok: true; identity: TenantContext } | { ok: false; reason: string };

/** The membership, role and tier lookup: one row, or none if the user isn't a member. */
export const MEMBERSHIP_SQL = `SELECT m."role" AS role, t."tier" AS tier, t."databaseBinding" AS database
  FROM "member" m LEFT JOIN "tenants" t ON t."organizationId" = m."organizationId"
  WHERE m."userId" = ?1 AND m."organizationId" = ?2 LIMIT 1`;

/** Builds the tenant context from verified token claims and the company's current state in D1. */
export async function identityFor(db: D1Database, claims: Record<string, unknown>): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || !ID_PATTERN.test(userId) || typeof orgId !== "string" || !ID_PATTERN.test(orgId)) {
    return { ok: false, reason: "This connection has no company in its token. Disconnect and connect again to choose your company." };
  }
  const row = await db.prepare(MEMBERSHIP_SQL).bind(userId, orgId).first<{ role: string; tier: string | null; database: string | null }>();
  const role = row ? roleFrom(row.role) : null;
  if (!row || !role) {
    return { ok: false, reason: "You're no longer a member of the company you connected with. Disconnect and connect again to choose a company." };
  }
  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return {
    ok: true,
    identity: { orgId, userId, role, tier, database: tier === "dedicated" && row.database ? row.database : "HYPERDRIVE", requestId: newRequestId() },
  };
}

/** Better Auth can store several roles as "admin,member"; admin wins, anything unknown is refused. */
function roleFrom(stored: string): Role | null {
  const roles = stored.split(",").map((r) => r.trim());
  if (roles.includes("admin")) return "admin";
  if (roles.includes("member")) return "member";
  return null;
}

/** The user's role in the company right now, or null if they aren't a member. */
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db.prepare(`SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1`).bind(userId, orgId).first<{ role: string }>();
  return row ? roleFrom(row.role) : null;
}

export interface CompanyMember {
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

/** One company's name and members, for the admin-only list_company_members tool. */
export async function listCompanyMembers(db: D1Database, orgId: string): Promise<{ company: string; members: CompanyMember[] }> {
  const company = await db.prepare(`SELECT "name" FROM "organization" WHERE "id" = ?1`).bind(orgId).first<{ name: string }>();
  const { results } = await db
    .prepare(
      `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ?1
       ORDER BY m."createdAt" LIMIT 200`,
    )
    .bind(orgId)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return {
    company: company?.name ?? "your company",
    members: results.map((m) => ({ name: m.name, email: m.email, role: m.role, joinedAt: new Date(m.joinedAt).toISOString() })),
  };
}

export interface MyCompany {
  name: string;
  role: string;
  tier: Tier;
  current: boolean;
}

/** Every company the user belongs to, for list_my_companies: names and roles only, never another company's data. */
export async function companiesOfUser(db: D1Database, ctx: TenantContext): Promise<MyCompany[]> {
  const { results } = await db
    .prepare(
      `SELECT o."id" AS id, o."name" AS name, m."role" AS role, coalesce(t."tier", 'shared') AS tier
       FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
       LEFT JOIN "tenants" t ON t."organizationId" = o."id"
       WHERE m."userId" = ?1 ORDER BY o."name" LIMIT 50`,
    )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string; tier: string }>();
  return results.map((r) => ({ name: r.name, role: r.role, tier: r.tier === "dedicated" ? "dedicated" : "shared", current: r.id === ctx.orgId }));
}
