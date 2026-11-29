/**
 * Who is calling: the signed-in user, the company they chose when they
 * connected, and their role in that company.
 *
 * The user and the company come from the access token, after its signature,
 * issuer, audience and expiry have been checked (requireMcpAuth in index.ts).
 * The role is read from the membership table in D1 on every request, so a
 * removed member or a changed role takes effect at once, not when the token
 * expires. Nothing here is ever taken from a tool argument.
 */
import { ORG_CLAIM, type Role } from "./auth";

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
}

/** Better Auth ids: letters, digits, "-" or "_". Anything else is refused before it reaches a query or a key. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type IdentityResult = { ok: true; identity: Identity } | { ok: false; reason: string };

/** Builds the caller's identity from verified token claims and their current membership. */
export async function identityFor(db: D1Database, claims: Record<string, unknown>): Promise<IdentityResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || !ID_PATTERN.test(userId) || typeof orgId !== "string" || !ID_PATTERN.test(orgId)) {
    return { ok: false, reason: "This connection has no company in its token. Disconnect and connect again to choose your company." };
  }
  const role = await currentRole(db, userId, orgId);
  if (!role) {
    return { ok: false, reason: "You're no longer a member of the company you connected with. Disconnect and connect again to choose a company." };
  }
  return { ok: true, identity: { userId, orgId, role } };
}

/** The user's role in the company right now, or null if they aren't a member. */
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2 LIMIT 1`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  // Better Auth can store several roles as "admin,member"; admin wins, anything unknown is refused.
  const roles = row.role.split(",").map((r) => r.trim());
  if (roles.includes("admin")) return "admin";
  if (roles.includes("member")) return "member";
  return null;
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
