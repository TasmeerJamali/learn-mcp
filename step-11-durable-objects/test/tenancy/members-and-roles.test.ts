/**
 * Membership and role, checked on every request (step 07, prompt 3), and the
 * admin tools that change them (prompt 5): invite_member, remove_member,
 * update_company_settings and list_my_companies.
 */
import type { Client as McpClient } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../db-helpers";
import { companiesOf, connectUser, type Connection, MCP_URL, mcpClient, textOf, uniqueEmail, workerFetch } from "../helpers";

let admin: Connection & { orgId: string };
let adminClient: McpClient;

async function call(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  }
}

/** Status of a bare tools/list with this token: 200 while it may work in the company, 403 once it may not. */
const statusWith = async (token: string) =>
  (
    await workerFetch(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
  ).status;

/** A person with their own account, then added to the admin's company and connected to it. */
async function memberOfAdminCompany(name: string, role: "member" | "admin" = "member") {
  const person = await connectUser({ name });
  const invited = await call(adminClient, "invite_member", { email: person.email, role });
  expect(invited.data?.outcome).toBe("added");
  const connected = await connectUser({ email: person.email, existing: true, chooseCompany: admin.orgId });
  return { ...connected, orgId: admin.orgId };
}

beforeAll(async () => {
  const a = await connectUser({ name: "Admin Ayesha" });
  admin = { ...a, orgId: (await companiesOf(a.userId))[0]!.organizationId };
  await seedCompany(admin.orgId);
  adminClient = await mcpClient(admin.accessToken);
}, 60_000);

afterAll(async () => {
  await adminClient?.close();
});

describe("invite_member", () => {
  it("adds someone who already has an account; they then pick the company when connecting and see its data", async () => {
    const bilal = await memberOfAdminCompany("Bilal");
    const client = await mcpClient(bilal.accessToken);
    try {
      const orders = await call(client, "list_orders", { page_size: 1 });
      expect(orders.isError).toBe(false);
      const companies = await call(client, "list_my_companies");
      expect(companies.data?.companies).toHaveLength(2);
      expect(companies.data?.companies.find((c: { current: boolean }) => c.current)).toMatchObject({ name: "Admin Ayesha's company", role: "member" });
      expect(companies.text).toContain("disconnect and connect again");
    } finally {
      await client.close();
    }
  });

  it("invites an email with no account yet; signing up with it joins the company", async () => {
    const email = uniqueEmail("newhire");
    const invited = await call(adminClient, "invite_member", { email });
    expect(invited.data).toMatchObject({ outcome: "invited", role: "member" });
    expect((await call(adminClient, "invite_member", { email })).data?.outcome).toBe("already_invited");
    const newHire = await connectUser({ email, name: "New Hire", chooseCompany: admin.orgId });
    const companies = await companiesOf(newHire.userId);
    expect(companies.map((c) => c.organizationId)).toContain(admin.orgId);
    expect(companies.find((c) => c.organizationId === admin.orgId)?.role).toBe("member");
  });

  it("is refused for a member (403), and adds nobody", async () => {
    const sana = await memberOfAdminCompany("Sana");
    const client = await mcpClient(sana.accessToken);
    try {
      const outsider = uniqueEmail("outsider");
      const tried = await call(client, "invite_member", { email: outsider, role: "admin" });
      expect(tried.isError).toBe(true);
      expect(tried.text).toContain("403 Forbidden");
      const pending = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "email" = ?1`).bind(outsider).first<{ n: number }>();
      expect(pending?.n).toBe(0);
    } finally {
      await client.close();
    }
  });
});

describe("remove_member", () => {
  it("removes someone; their very next call is refused (403), with the token they already have", async () => {
    const zara = await memberOfAdminCompany("Zara");
    expect(await statusWith(zara.accessToken)).toBe(200);
    const removed = await call(adminClient, "remove_member", { email: zara.email });
    expect(removed.data).toMatchObject({ outcome: "removed" });
    expect(await statusWith(zara.accessToken)).toBe(403);
    const refresh = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "oauthRefreshToken" WHERE "userId" = ?1 AND "referenceId" = ?2`).bind(zara.userId, admin.orgId).first<{ n: number }>();
    expect(refresh?.n).toBe(0);
  });

  it("answers the same for someone in another company as for an email that exists nowhere, and changes neither", async () => {
    const elsewhere = await connectUser({ name: "Elsewhere" });
    const theirs = await call(adminClient, "remove_member", { email: elsewhere.email });
    const nowhere = await call(adminClient, "remove_member", { email: "ghost@nowhere.example" });
    expect(theirs.isError).toBe(true);
    expect(theirs.text.replace(elsewhere.email, "<email>")).toBe(nowhere.text.replace("ghost@nowhere.example", "<email>"));
    expect(await companiesOf(elsewhere.userId)).toHaveLength(1);
  });

  it("cancels a pending invitation, refuses to remove yourself, and is refused for members", async () => {
    const email = uniqueEmail("cancelled");
    await call(adminClient, "invite_member", { email });
    expect((await call(adminClient, "remove_member", { email })).data?.outcome).toBe("invitation_cancelled");
    const self = await call(adminClient, "remove_member", { email: admin.email });
    expect(self.isError).toBe(true);
    expect(self.text).toContain("can't remove yourself");
    const omar = await memberOfAdminCompany("Omar");
    const client = await mcpClient(omar.accessToken);
    try {
      const tried = await call(client, "remove_member", { email: admin.email });
      expect(tried.text).toContain("403 Forbidden");
      expect((await companiesOf(admin.userId)).map((c) => c.organizationId)).toContain(admin.orgId);
    } finally {
      await client.close();
    }
  });
});

describe("roles are read on every request", () => {
  it("a demoted admin loses the admin tools on the next call, with the same token", async () => {
    const deputy = await memberOfAdminCompany("Deputy", "admin");
    const client = await mcpClient(deputy.accessToken);
    try {
      expect((await call(client, "update_company_settings", { fiscal_year_start: 1 })).isError).toBe(false);
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(deputy.userId, admin.orgId).run();
      const after = await call(client, "update_company_settings", { fiscal_year_start: 4 });
      expect(after.isError).toBe(true);
      expect(after.text).toContain("403 Forbidden");
      expect((await call(client, "get_company_settings")).data).toMatchObject({ fiscal_year_start: 1 });
    } finally {
      await client.close();
    }
  });

  it("update_company_settings checks its input and keeps what isn't changed", async () => {
    const bad = await call(adminClient, "update_company_settings", { currency: "XYZ" });
    expect(bad.isError).toBe(true);
    const nothing = await call(adminClient, "update_company_settings", {});
    expect(nothing.text).toContain("Nothing to change");
    const before = (await call(adminClient, "get_company_settings")).data!;
    const after = (await call(adminClient, "update_company_settings", { sales_threshold: 25_000 })).data!;
    expect(after).toMatchObject({ currency: before.currency, fiscal_year_start: before.fiscal_year_start, sales_threshold: 25_000 });
  });
});
