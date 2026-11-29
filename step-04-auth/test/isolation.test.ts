/**
 * Tenant and user isolation: the checks a cross-tenant leak would fail.
 * Every test signs real users in through the OAuth flow and calls the real tools.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { noteKeyPrefix } from "../src/notes";
import { companiesOf, connectUser, type Connection, MCP_URL, mcpClient, ORIGIN, serverAuth, textOf, workerFetch } from "./helpers";

type NoteData = { id: string; account: string; text: string };

async function saveNote(accessToken: string, account: string, text: string): Promise<NoteData> {
  const client = await mcpClient(accessToken);
  const result = await client.callTool({ name: "create_note", arguments: { account, text } });
  await client.close();
  expect(result.isError).toBeFalsy();
  return result.structuredContent as NoteData;
}

/** Calls a tool and returns whether it failed and its text, whether the failure is a tool error or a protocol error. */
async function call(accessToken: string, name: string, args: Record<string, unknown> = {}) {
  const client = await mcpClient(accessToken);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, unknown> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  } finally {
    await client.close();
  }
}

/** Ali: admin of his own company. Bilal: his own company. Sana: a member of Ali's company, connected to it. */
let ali: Connection & { orgId: string };
let bilal: Connection & { orgId: string };
let sana: Connection & { orgId: string };

beforeAll(async () => {
  const a = await connectUser({ name: "Ali" });
  ali = { ...a, orgId: (await companiesOf(a.userId))[0]!.organizationId };
  const b = await connectUser({ name: "Bilal" });
  bilal = { ...b, orgId: (await companiesOf(b.userId))[0]!.organizationId };

  // Sana signs up (getting her own company), then Ali's company adds her as a member.
  const s = await connectUser({ name: "Sana" });
  await serverAuth().api.addMember({ body: { userId: s.userId, organizationId: ali.orgId, role: "member" } });
  // Now in two companies, she is asked which one to connect, and picks Ali's.
  const sanaInAli = await connectUser({ email: s.email, existing: true, chooseCompany: ali.orgId });
  sana = { ...sanaInAli, orgId: ali.orgId };
}, 60_000);

describe("users in different companies", () => {
  it("can't read, delete, list or attach each other's notes", async () => {
    const secret = await saveNote(ali.accessToken, "Karachi Foods", "Ali's private pricing for Karachi Foods.");

    const read = await call(bilal.accessToken, "get_note", { id: secret.id });
    expect(read.isError).toBe(true);
    expect(read.text).not.toContain("private pricing");

    const removed = await call(bilal.accessToken, "delete_note", { id: secret.id });
    expect(removed.isError).toBe(true);
    // Still there for Ali.
    expect(await env.NOTES.get(noteKeyPrefix(ali) + secret.id)).not.toBeNull();

    const listed = await call(bilal.accessToken, "list_notes", { account: "Karachi" });
    expect((listed.data as { notes: Array<{ id: string }> }).notes.map((n) => n.id)).not.toContain(secret.id);

    const client = await mcpClient(bilal.accessToken);
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).not.toContain(`note://${secret.id}`);
    const attached = await client.readResource({ uri: `note://${secret.id}` }).then(
      (r) => JSON.stringify(r),
      (e: unknown) => `refused: ${String(e)}`,
    );
    expect(attached).toMatch(/^refused/);
    expect(attached).not.toContain("private pricing");
    await client.close();
  });

  it("can't reach another company's notes by passing its ids as extra arguments", async () => {
    const secret = await saveNote(ali.accessToken, "Lahore Wholesale", "Only Ali should see this.");
    const forged = await call(bilal.accessToken, "get_note", { id: secret.id, orgId: ali.orgId, userId: ali.userId, org_id: ali.orgId });
    expect(forged.isError).toBe(true);
    expect(forged.text).not.toContain("Only Ali should see this.");
  });
});

describe("two people in the same company", () => {
  it("each see only their own notes", async () => {
    const alis = await saveNote(ali.accessToken, "Shared Account Traders", "Ali's note.");
    const sanas = await saveNote(sana.accessToken, "Shared Account Traders", "Sana's note.");

    const sanaList = await call(sana.accessToken, "list_notes", { account: "Shared Account" });
    const sanaIds = (sanaList.data as { notes: Array<{ id: string }> }).notes.map((n) => n.id);
    expect(sanaIds).toContain(sanas.id);
    expect(sanaIds).not.toContain(alis.id);

    expect((await call(sana.accessToken, "get_note", { id: alis.id })).isError).toBe(true);
    expect((await call(ali.accessToken, "get_note", { id: sanas.id })).isError).toBe(true);
  });

  it("stores every note under org:<company>:user:<user>:note:<id>, nothing else", async () => {
    const note = await saveNote(sana.accessToken, "Key Check Stores", "Where is this stored?");
    expect(await env.NOTES.get(`org:${ali.orgId}:user:${sana.userId}:note:${note.id}`, "json")).toMatchObject({ id: note.id });
    // Sana's note in Ali's company is not under her personal company or under Ali.
    const sanaPersonal = (await companiesOf(sana.userId)).find((c) => c.organizationId !== ali.orgId)!.organizationId;
    expect(await env.NOTES.get(`org:${sanaPersonal}:user:${sana.userId}:note:${note.id}`)).toBeNull();
    expect(await env.NOTES.get(`org:${ali.orgId}:user:${ali.userId}:note:${note.id}`)).toBeNull();

    const { keys } = await env.NOTES.list();
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key.name).toMatch(/^org:[A-Za-z0-9_-]+:user:[A-Za-z0-9_-]+:note:n_[0-9a-z]{17}$/);
  });
});

describe("the admin-only list_company_members tool", () => {
  it("refuses a member with a clear 403 error", async () => {
    const result = await call(sana.accessToken, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.text).toContain("403 Forbidden");
    expect(result.text).not.toContain(ali.email);
  });

  it("shows an admin their own company's members with roles, and nobody from other companies", async () => {
    const result = await call(ali.accessToken, "list_company_members");
    expect(result.isError).toBe(false);
    const data = result.data as { company: string; members: Array<{ email: string; role: string }> };
    expect(data.company).toBe("Ali's company");
    expect(data.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: ali.email, role: "admin" }), expect.objectContaining({ email: sana.email, role: "member" })]),
    );
    expect(data.members.map((m) => m.email)).not.toContain(bilal.email);
  });
});

describe("roles and memberships are checked on every request, not only at sign-in", () => {
  it("a promotion to admin works on the next call, with the same token", async () => {
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(sana.userId, ali.orgId).run();
    try {
      const result = await call(sana.accessToken, "list_company_members");
      expect(result.isError).toBe(false);
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(sana.userId, ali.orgId).run();
    }
    expect((await call(sana.accessToken, "list_company_members")).isError).toBe(true);
  });

  it("a removed member is refused at once (403), and can't refresh a token for that company", async () => {
    // A separate person, so removing them doesn't affect the other tests.
    const z = await connectUser({ name: "Zara" });
    await serverAuth().api.addMember({ body: { userId: z.userId, organizationId: ali.orgId, role: "member" } });
    const zara = await connectUser({ email: z.email, existing: true, chooseCompany: ali.orgId });
    expect((await call(zara.accessToken, "list_notes")).isError).toBe(false);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(zara.userId, ali.orgId).run();

    const response = await workerFetch(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${zara.accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");

    const refreshed = await workerFetch(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: zara.refreshToken!, client_id: zara.clientId, resource: MCP_URL.href }),
    });
    expect(refreshed.status).toBe(400);
    expect(await refreshed.text()).toContain("invalid_grant");
  });
});

describe("an admin removing a member", () => {
  it("deletes that member's consents and refresh tokens for the company, and the next call is refused", async () => {
    const o = await connectUser({ name: "Omar" });
    await serverAuth().api.addMember({ body: { userId: o.userId, organizationId: ali.orgId, role: "member" } });
    const omar = await connectUser({ email: o.email, existing: true, chooseCompany: ali.orgId });
    const stored = async (table: string) =>
      (await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "${table}" WHERE "userId" = ?1 AND "referenceId" = ?2`).bind(omar.userId, ali.orgId).first<{ n: number }>())!.n;
    expect(await stored("oauthConsent")).toBeGreaterThan(0);
    expect(await stored("oauthRefreshToken")).toBeGreaterThan(0);

    // Ali removes Omar through Better Auth's API, signed in as the company's admin.
    const removed = await ali.browser.post("/api/auth/organization/remove-member", { memberIdOrEmail: omar.email, organizationId: ali.orgId });
    expect(removed.status, JSON.stringify(removed.data)).toBe(200);

    expect(await stored("oauthConsent")).toBe(0);
    expect(await stored("oauthRefreshToken")).toBe(0);
    // Refused before any tool runs: connecting with his old token now gets a 403.
    await expect(call(omar.accessToken, "list_notes")).rejects.toThrow(/403/);
    // His personal company is untouched.
    expect((await companiesOf(omar.userId)).map((c) => c.organizationId)).not.toContain(ali.orgId);
    expect(await companiesOf(omar.userId)).toHaveLength(1);
  });

  it("a member can't remove anyone", async () => {
    const attempt = await sana.browser.post("/api/auth/organization/remove-member", { memberIdOrEmail: ali.email, organizationId: ali.orgId });
    expect(attempt.status).toBeGreaterThanOrEqual(400);
    expect((await companiesOf(ali.userId)).map((c) => c.organizationId)).toContain(ali.orgId);
  });
});

describe("choosing a company while connecting", () => {
  it("won't let someone pick a company they don't belong to", async () => {
    const outsider = await connectUser({ name: "Outsider" });
    const result = await outsider.browser.post("/api/auth/organization/set-active", { organizationId: ali.orgId });
    expect(result.status).toBeGreaterThanOrEqual(400);
  });

  it("asks a person in two companies which one to connect", async () => {
    const companies = await companiesOf(sana.userId);
    expect(companies).toHaveLength(2);
    // connectUser asserts the company page appeared and that the chosen company is in the token.
    const claims = JSON.parse(atob((sana.accessToken.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.org_id).toBe(ali.orgId);
  });
});
