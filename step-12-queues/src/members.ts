/**
 * invite_member and remove_member: company admins manage their own company's
 * people from Claude or ChatGPT.
 *
 * Better Auth's organization endpoints expect a signed-in browser session, not
 * the connector's OAuth token, so these write through Better Auth's database
 * adapter instead, inside the tenant context: the company is always ctx.orgId
 * (from the verified token), the caller's admin role was read from D1 on this
 * request, and a target outside the company gets the same answer as one who
 * doesn't exist at all.
 */
import type { Auth } from "./auth";
import type { Role, TenantContext } from "./tenant";

/** How long an invitation waits for its person to sign up. */
export const INVITATION_DAYS = 7;

export class MemberError extends Error {
  override name = "MemberError";
}

interface UserRow {
  id: string;
  email: string;
  name: string;
}
interface MemberRow {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
}
interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date | string;
}

export type InviteResult = { outcome: "added" | "invited" | "already_member" | "already_invited"; email: string; role: Role };

export async function inviteMember(auth: Auth, ctx: TenantContext, email: string, role: Role): Promise<InviteResult> {
  const { adapter } = await auth.$context;
  const address = email.trim().toLowerCase();
  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: address }] });
  if (user) {
    const existing = await adapter.findOne<MemberRow>({
      model: "member",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "userId", value: user.id },
      ],
    });
    if (existing) return { outcome: "already_member", email: address, role: existing.role as Role };
    await adapter.create({ model: "member", data: { organizationId: ctx.orgId, userId: user.id, role, createdAt: new Date() } });
    return { outcome: "added", email: address, role };
  }
  const pending = await adapter.findOne<InvitationRow>({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });
  if (pending && new Date(pending.expiresAt).getTime() > Date.now()) return { outcome: "already_invited", email: address, role: (pending.role ?? "member") as Role };
  await adapter.create({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: address,
      role,
      status: "pending",
      expiresAt: new Date(Date.now() + INVITATION_DAYS * 86_400_000),
      createdAt: new Date(),
      inviterId: ctx.userId,
    },
  });
  return { outcome: "invited", email: address, role };
}

export type RemoveResult = { outcome: "removed" | "invitation_cancelled"; email: string };

export async function removeMember(auth: Auth, ctx: TenantContext, email: string): Promise<RemoveResult> {
  const { adapter } = await auth.$context;
  const address = email.trim().toLowerCase();
  const notHere = new MemberError(`No one with the email "${address}" is a member of your company or invited to it. Check the address with list_company_members.`);
  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: address }] });
  if (user?.id === ctx.userId) throw new MemberError("You can't remove yourself. Ask another admin of your company to do it.");
  const membership = user
    ? await adapter.findOne<MemberRow>({
        model: "member",
        where: [
          { field: "organizationId", value: ctx.orgId },
          { field: "userId", value: user.id },
        ],
      })
    : null;
  if (membership && user) {
    await adapter.delete({ model: "member", where: [{ field: "id", value: membership.id }] });
    // Their stored consents and refresh tokens for this company go too; /mcp
    // already refuses them on the next call, because it checks membership every time.
    for (const model of ["oauthRefreshToken", "oauthConsent"]) {
      await adapter.deleteMany({
        model,
        where: [
          { field: "userId", value: user.id },
          { field: "referenceId", value: ctx.orgId },
        ],
      });
    }
    return { outcome: "removed", email: address };
  }
  const cancelled = await adapter.deleteMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: address },
      { field: "status", value: "pending" },
    ],
  });
  if (cancelled > 0) return { outcome: "invitation_cancelled", email: address };
  throw notHere;
}

/**
 * Called when someone signs up: every pending, unexpired invitation for their
 * email becomes a membership, and the invitation is marked accepted.
 */
export async function acceptInvitations(auth: Auth, user: { id: string; email: string }): Promise<number> {
  const { adapter } = await auth.$context;
  const invitations = await adapter.findMany<InvitationRow>({
    model: "invitation",
    where: [
      { field: "email", value: user.email.toLowerCase() },
      { field: "status", value: "pending" },
    ],
  });
  let accepted = 0;
  for (const invitation of invitations) {
    if (new Date(invitation.expiresAt).getTime() <= Date.now()) continue;
    await adapter.create({ model: "member", data: { organizationId: invitation.organizationId, userId: user.id, role: invitation.role ?? "member", createdAt: new Date() } });
    await adapter.update({ model: "invitation", where: [{ field: "id", value: invitation.id }], update: { status: "accepted" } });
    accepted += 1;
  }
  return accepted;
}
