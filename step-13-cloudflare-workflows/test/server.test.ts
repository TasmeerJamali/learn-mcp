import type { Client } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../src/sales";
import { seedCompany } from "./db-helpers";
import { companiesOf, connectUser, mcpClient, textOf } from "./helpers";

type Era = "modern" | "legacy";

// The tool list and its contracts, as one signed-in user whose company has the
// demo sales. Answers are checked in sales.test.ts, isolation in isolation.test.ts.
let token: string;
beforeAll(async () => {
  const connection = await connectUser({ name: "Server Tests" });
  token = connection.accessToken;
  await seedCompany((await companiesOf(connection.userId))[0]!.organizationId);
}, 30_000);

/** "modern" speaks the 2026-07-28 protocol; "legacy" the 2025 initialize handshake. */
const connect = (era: Era = "modern"): Promise<Client> => mcpClient(token, era);

describe.each<Era>(["modern", "legacy"])("the sales server (%s protocol)", (era) => {
  it("lists the twenty-seven tools, with annotations that match what each one does", async () => {
    const client = await connect(era);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_settings",
      "get_import_status",
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);
    const writes: Record<string, { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean }> = {
      create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      update_company_settings: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    };
    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(100);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      // The tools that change something say how; everything else only reads.
      const expected = writes[tool.name] ?? { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
      expect(tool.annotations, tool.name).toMatchObject({ ...expected, openWorldHint: false });
    }
    await client.close();
  });

  it("answers a question end to end", async () => {
    const client = await connect(era);
    const result = await client.callTool({ name: "answer_business_question", arguments: { question: "top_products", limit: 3 } });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { rows: unknown[] }).rows).toHaveLength(3);
    expect(textOf(result)).toContain("Top products by revenue");
    await client.close();
  });
});

describe("the tools' inputs leave no room for SQL", () => {
  it("answer_business_question takes a question from a fixed list of ten, two dates and a number, nothing else", async () => {
    const client = await connect();
    const tool = (await client.listTools()).tools.find((t) => t.name === "answer_business_question")!;
    const properties = tool.inputSchema.properties as Record<string, { enum?: string[]; pattern?: string; type?: string }>;
    expect(Object.keys(properties).sort()).toEqual(["from", "limit", "question", "to"]);
    expect(properties.question?.enum).toEqual(QUESTION_NAMES);
    expect(QUESTION_NAMES).toHaveLength(10);
    expect(properties.from?.pattern).toBeTruthy();
    expect(properties.limit?.type).toBe("integer");
    // Every question is named in the description, so the model knows what each one answers.
    for (const name of QUESTION_NAMES) expect(tool.description).toContain(name);
    await client.close();
  });

  it("compare_designs takes one comparison from a fixed list; describe_schema takes nothing", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const compare = tools.find((t) => t.name === "compare_designs")!;
    expect((compare.inputSchema.properties as Record<string, { enum?: string[] }>).comparison?.enum).toEqual(COMPARISON_NAMES);
    expect(Object.keys(tools.find((t) => t.name === "describe_schema")!.inputSchema.properties ?? {})).toEqual([]);
    await client.close();
  });
});

describe("protection against DNS rebinding", () => {
  // With a valid token, so the request gets past sign-in and reaches the MCP handler's Host check.
  const post = (host?: string) => {
    const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream" });
    headers.set("authorization", `Bearer ${token}`);
    if (host) headers.set("host", host);
    return exports.default.fetch(
      new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
    );
  };

  it("refuses a request whose Host header names another site", async () => {
    expect((await post("evil.example")).status).toBe(403);
  });

  it("refuses a request with no Host header", async () => {
    expect((await post()).status).toBe(403);
  });
});

describe("other paths", () => {
  it("answers / with a short plain-text pointer to /mcp", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("/mcp");
  });

  it("returns 404 for unknown paths", async () => {
    const response = await exports.default.fetch(new Request("http://localhost/nope"));
    expect(response.status).toBe(404);
  });
});
