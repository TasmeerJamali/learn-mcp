/**
 * Checks added after the second-AI review: /mcp's token checks tested one claim
 * at a time with tokens signed by this server's own key, storage failures that
 * must become tool errors, and one membership per person per company.
 */
import { env } from "cloudflare:workers";
import { Client as PgClient } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companiesOf, connectUser, type Connection, MCP_URL, mcpClient, ORIGIN, serverAuth, textOf, workerFetch } from "./helpers";

let user: Connection & { orgId: string };
beforeAll(async () => {
  const c = await connectUser({ name: "Hardening" });
  user = { ...c, orgId: (await companiesOf(c.userId))[0]!.organizationId };
}, 30_000);

afterEach(() => {
  vi.restoreAllMocks();
});

/** A JWT signed with this server's real signing key, with exactly the claims given. */
async function mint(claims: Record<string, unknown>): Promise<string> {
  const { token } = await serverAuth().api.signJWT({ body: { payload: claims } });
  return token;
}

const now = () => Math.floor(Date.now() / 1000);
const goodClaims = () => ({
  sub: user.userId,
  aud: [MCP_URL.href],
  iss: `${ORIGIN}/api/auth`,
  azp: user.clientId,
  org_id: user.orgId,
  scope: "openid profile email offline_access",
  iat: now(),
  exp: now() + 300,
});

const statusWith = async (token: string) =>
  (
    await workerFetch(MCP_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
  ).status;

describe("/mcp checks every claim of the token", () => {
  it("accepts a correctly signed token with the right claims (the control for the tests below)", async () => {
    const client = await mcpClient(await mint(goodClaims()));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("describe_schema");
    await client.close();
  });

  it("refuses a token for another audience", async () => {
    expect(await statusWith(await mint({ ...goodClaims(), aud: ["https://other.example.com/mcp"] }))).toBe(401);
  });

  it("refuses a token from another issuer", async () => {
    expect(await statusWith(await mint({ ...goodClaims(), iss: "https://evil.example.com" }))).toBe(401);
  });

  it("refuses an expired token", async () => {
    expect(await statusWith(await mint({ ...goodClaims(), iat: now() - 3600, exp: now() - 60 }))).toBe(401);
  });

  it("refuses a token that doesn't name the client it was issued to", async () => {
    const { azp: _azp, ...withoutClient } = goodClaims();
    expect(await statusWith(await mint(withoutClient))).toBe(401);
  });

  it("refuses a valid token for a company the user isn't in (403), so even a correctly signed claim isn't trusted alone", async () => {
    const other = await connectUser({ name: "Other Company" });
    const otherOrg = (await companiesOf(other.userId))[0]!.organizationId;
    expect(await statusWith(await mint({ ...goodClaims(), org_id: otherOrg }))).toBe(403);
  });
});

describe("storage failures become tool errors, not crashes", () => {
  it("the sales tools say to try again, without any details, when Postgres is unreachable or fails", async () => {
    const client = await mcpClient(user.accessToken);
    vi.spyOn(PgClient.prototype, "connect").mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.7:5432 for user owner, secret-marker-7f3a"));
    const unreachable = await client.callTool({ name: "describe_schema", arguments: {} });
    expect(unreachable.isError).toBe(true);
    expect(textOf(unreachable)).toContain("couldn't be reached");
    expect(textOf(unreachable)).toContain("Try again");
    expect(textOf(unreachable)).not.toContain("secret-marker-7f3a");
    expect(textOf(unreachable)).not.toContain("10.0.0.7");

    const query = PgClient.prototype.query;
    vi.spyOn(PgClient.prototype, "query").mockImplementation(function (this: PgClient, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].includes("FROM order_items")) {
        return Promise.reject(Object.assign(new Error("Key (email)=(someone@shop.example) already exists"), { code: "23505" }));
      }
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    const failed = await client.callTool({ name: "answer_business_question", arguments: { question: "top_customers" } });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("returned an error");
    expect(textOf(failed)).not.toContain("someone@shop.example");
    await client.close();
  });

  it("list_company_members says to try again when D1 fails", async () => {
    const client = await mcpClient(user.accessToken);
    const prepare = env.AUTH_DB.prepare.bind(env.AUTH_DB);
    vi.spyOn(env.AUTH_DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes(`FROM "organization" WHERE "id"`)) throw new Error("D1 unavailable");
      return prepare(sql);
    });
    const result = await client.callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Try again");
    await client.close();
  });

  it("refuses with 503, not a crash, when the membership check itself can't run", async () => {
    const prepare = env.AUTH_DB.prepare.bind(env.AUTH_DB);
    vi.spyOn(env.AUTH_DB, "prepare").mockImplementation((sql: string) => {
      if (sql.includes(`FROM "member" m LEFT JOIN "tenants"`)) throw new Error("D1 unavailable");
      return prepare(sql);
    });
    expect(await statusWith(user.accessToken)).toBe(503);
  });
});

describe("one membership per person per company", () => {
  it("the database refuses a second membership row for the same person and company", async () => {
    const insert = () =>
      env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`)
        .bind(crypto.randomUUID(), user.orgId, user.userId, new Date().toISOString())
        .run();
    await expect(insert()).rejects.toThrow(/UNIQUE/i);
    expect(await companiesOf(user.userId)).toHaveLength(1);
  });
});
