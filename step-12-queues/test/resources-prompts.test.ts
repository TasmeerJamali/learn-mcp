import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SALES_ER_DIAGRAM } from "../src/schema-diagram";
import { withDb } from "./db-helpers";
import { connectUser, mcpClient } from "./helpers";

let client: Client;
beforeAll(async () => {
  const { accessToken } = await connectUser({ name: "Resources" });
  client = await mcpClient(accessToken);
}, 30_000);
afterAll(async () => {
  await client?.close();
});

describe("the ER diagram resource", () => {
  it("is listed and reads as the Mermaid diagram", async () => {
    const { resources } = await client.listResources();
    // The diagram, and step 9's three screens (each address ends in its page's hash; test/widgets.test.ts checks them).
    expect(resources.map((r) => r.uri.replace(/\.[0-9a-f]{12}\.html$/, ".html")).sort()).toEqual([
      "stockroom://schema/er-diagram",
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
    ]);
    const read = await client.readResource({ uri: "stockroom://schema/er-diagram" });
    expect(read.contents[0]).toMatchObject({ uri: "stockroom://schema/er-diagram", mimeType: "text/plain" });
    expect((read.contents[0] as { text: string }).text).toBe(SALES_ER_DIAGRAM);
  });

  it("matches the migrated database: every table it draws exists, and every link it draws is a real foreign key", async () => {
    const tables = [...SALES_ER_DIAGRAM.matchAll(/^\s{4}(\w+) \{$/gm)].map((m) => m[1]!);
    const links = [...SALES_ER_DIAGRAM.matchAll(/^\s{4}(\w+) \|\|--[|o]\{ (\w+) :/gm)].map((m) => [m[1]!, m[2]!] as const);
    expect(tables.sort()).toEqual(["categories", "customers", "import_rows", "imports", "order_items", "orders", "policy_documents", "policy_passages", "products"]);
    expect(links).toHaveLength(6);
    const foreignKeys = await withDb(async (db) => (await db.query<{ child: string; parent: string }>(
      `SELECT c.relname AS child, p.relname AS parent FROM pg_constraint AS con
       JOIN pg_class AS c ON c.oid = con.conrelid JOIN pg_class AS p ON p.oid = con.confrelid
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE con.contype = 'f' AND n.nspname = 'public'`,
    )).rows);
    for (const [parent, child] of links) {
      expect(foreignKeys, `${child} -> ${parent}`).toContainEqual({ child, parent });
    }
    // And no foreign key is missing from the drawing.
    expect(foreignKeys).toHaveLength(links.length);
  });
});

describe("the monthly_sales_review prompt", () => {
  it("is offered with a required month argument", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["monthly_sales_review"]);
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "month", required: true })]);
  });

  it("asks for that month's review through the sales tools", async () => {
    const prompt = await client.getPrompt({ name: "monthly_sales_review", arguments: { month: "2026-11" } });
    const text = (prompt.messages[0]?.content as { text: string }).text;
    expect(text).toContain("2026-11");
    expect(text).toContain("answer_business_question");
    expect(text).toContain("top_customers");
  });

  it("refuses a month that isn't YYYY-MM", async () => {
    await expect(client.getPrompt({ name: "monthly_sales_review", arguments: { month: "November" } })).rejects.toThrow();
    await expect(client.getPrompt({ name: "monthly_sales_review", arguments: { month: "2026-13" } })).rejects.toThrow();
  });
});
