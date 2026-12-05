/**
 * Search by meaning (step 08): rules split into passages, answers that cite or
 * abstain, each company's own rules, product search, admin-only documents, and
 * the embedder's checks. The tests use the deterministic test embedder
 * (EMBEDDER=test), so they need no network; it matches shared words, which is
 * enough to prove the wiring, the citations and the isolation.
 */
import type { Client as McpClient } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkVectors, DIMENSIONS, embed, testEmbedding } from "../src/embed";
import { splitRules } from "../src/search";
import { copyDemoCompany } from "../src/seed";
import { seedCompany, withDb, withOwner } from "./db-helpers";
import { companiesOf, connectUser, type Connection, mcpClient, serverAuth, textOf } from "./helpers";

let a: Connection & { orgId: string; client: McpClient };
let b: Connection & { orgId: string; client: McpClient };

async function call(client: McpClient, name: string, args: Record<string, unknown> = {}) {
  try {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: textOf(result), data: result.structuredContent as Record<string, any> | undefined };
  } catch (error) {
    return { isError: true, text: String(error), data: undefined };
  }
}

beforeAll(async () => {
  const ua = await connectUser({ name: "Policies A" });
  const ub = await connectUser({ name: "Policies B" });
  const orgA = (await companiesOf(ua.userId))[0]!.organizationId;
  const orgB = (await companiesOf(ub.userId))[0]!.organizationId;
  await seedCompany(orgA); // policy set a: new customers get at most 3%
  await withOwner((db) => copyDemoCompany(db, orgB, { policies: "b" })); // policy set b: new customers up to 12%
  a = { ...ua, orgId: orgA, client: await mcpClient(ua.accessToken) };
  b = { ...ub, orgId: orgB, client: await mcpClient(ub.accessToken) };
}, 90_000);

afterAll(async () => {
  await a?.client.close();
  await b?.client.close();
});

describe("splitRules", () => {
  it("makes one passage per numbered rule, takes the title, and ignores everything else", () => {
    const { title, rules } = splitRules("# Delivery\n\n1. Orders before noon ship the same day.\n2) Delivery is free over Rs 20,000.\nA note that isn't a rule.");
    expect(title).toBe("Delivery");
    expect(rules).toEqual(["Orders before noon ship the same day.", "Delivery is free over Rs 20,000."]);
  });

  it("takes every line as a rule when nothing is numbered, and refuses empty, oversized and overlong documents", () => {
    expect(splitRules("Ship daily.\nNo deliveries on Fridays.").rules).toHaveLength(2);
    expect(() => splitRules("# Only a title")).toThrow(/no rules/);
    expect(() => splitRules(Array.from({ length: 41 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n"))).toThrow(/limit is 40/);
    expect(() => splitRules(`1. ${"x".repeat(1001)}`)).toThrow(/longer than 1000/);
  });
});

describe("search_sales_policy", () => {
  it("answers from the company's own rules and cites document and rule", async () => {
    const result = await call(a.client, "search_sales_policy", { question: "can a new customer get a discount on the first order" });
    expect(result.isError, result.text).toBe(false);
    expect(result.data?.abstained).toBe(false);
    expect(result.data?.passages[0]).toMatchObject({ document_id: "discounts", line: 3, title: "Discounts" });
    expect(result.data?.passages[0].content).toContain("at most 3%");
    expect(result.text).toContain("(discounts, rule 3)");
  });

  it("each company gets its own rule for the same question", async () => {
    const question = "can a new customer get a discount on the first order";
    const fromB = await call(b.client, "search_sales_policy", { question });
    expect(fromB.data?.passages[0]).toMatchObject({ document_id: "discounts", line: 3 });
    expect(fromB.data?.passages[0].content).toContain("up to 12%");
    expect(JSON.stringify(fromB.data)).not.toContain("at most 3%");
  });

  it("abstains when nothing is close enough, and tells the model to say so", async () => {
    const result = await call(a.client, "search_sales_policy", { question: "what colour is the company logo" });
    expect(result.data).toMatchObject({ abstained: true, passages: [] });
    expect(result.data?.message).toContain("don't cover this");
  });

  it("never returns another company's passage, even for its exact words", async () => {
    const added = await call(b.client, "add_policy_document", {
      document_id: "warehouse",
      title: "Warehouse",
      text: "1. Saffron and cardamom are kept in the locked spice cage.\n2. Forklift keys stay with the shift supervisor.",
    });
    expect(added.isError, added.text).toBe(false);
    const own = await call(b.client, "search_sales_policy", { question: "where are saffron and cardamom kept, the locked spice cage" });
    expect(own.data?.passages[0]).toMatchObject({ document_id: "warehouse", line: 1 });
    const other = await call(a.client, "search_sales_policy", { question: "where are saffron and cardamom kept, the locked spice cage" });
    expect(JSON.stringify(other.data)).not.toContain("spice cage");
    expect(JSON.stringify(other.data)).not.toContain("warehouse");
  });
});

describe("find_products", () => {
  it("finds products by what they are for", async () => {
    const result = await call(a.client, "find_products", { query: "liquid that cuts grease on plates and pans" });
    expect(result.isError, result.text).toBe(false);
    expect(result.data?.products[0]).toMatchObject({ name: "Dishwashing Liquid 500ml", sku: "HHD-301", match: "meaning" });
  });

  it("matches a product code exactly and puts it first: codes have no meaning to embed", async () => {
    const result = await call(a.client, "find_products", { query: "do we stock grc-105?" });
    expect(result.data?.products[0]).toMatchObject({ sku: "GRC-105", name: "Cooking Oil 1L", match: "code", similarity: null });
  });

  it("only searches the caller's own products", async () => {
    await withDb((db) =>
      db.query(
        `INSERT INTO products (org_id, product_id, category_id, name, list_price, description, sku, description_embedding)
         VALUES ($1, 990, 1, 'Ice Box Cooler 20L', 9500, 'Insulated ice box cooler that keeps vaccines and drinks cold for two days.', 'CLD-990', $2::vector)`,
        [b.orgId, `[${testEmbedding("Insulated ice box cooler that keeps vaccines and drinks cold for two days.").join(",")}]`],
      ),
    );
    const fromB = await call(b.client, "find_products", { query: "something for keeping vaccines cold" });
    expect(fromB.data?.products[0]).toMatchObject({ name: "Ice Box Cooler 20L" });
    const fromA = await call(a.client, "find_products", { query: "something for keeping vaccines cold CLD-990" });
    expect(JSON.stringify(fromA.data)).not.toContain("Ice Box Cooler");
  });
});

describe("add_policy_document", () => {
  it("replaces the earlier version of a document in one go", async () => {
    const first = await call(a.client, "add_policy_document", { document_id: "delivery", title: "Delivery", text: "1. We deliver Monday to Saturday.\n2. Same-day delivery before noon." });
    expect(first.data).toMatchObject({ passages: 2, replaced: false });
    const second = await call(a.client, "add_policy_document", { document_id: "delivery", title: "Delivery", text: "1. We deliver every day except Friday." });
    expect(second.data).toMatchObject({ passages: 1, replaced: true });
    const rows = await withDb(async (db) => (await db.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery' ORDER BY line", [a.orgId])).rows);
    expect(rows).toEqual([{ line: 1, content: "We deliver every day except Friday." }]);
  });

  it("refuses members, a bad id and a document that is too large", async () => {
    const member = await connectUser({ name: "Member M" });
    await serverAuth().api.addMember({ body: { userId: member.userId, organizationId: a.orgId, role: "member" } });
    const asMember = await connectUser({ email: member.email, existing: true, chooseCompany: a.orgId });
    const client = await mcpClient(asMember.accessToken);
    try {
      const refused = await call(client, "add_policy_document", { document_id: "sneaky", title: "Sneaky", text: "1. Everything is free." });
      expect(refused.text).toContain("403 Forbidden");
      // Members may still search.
      expect((await call(client, "search_sales_policy", { question: "unopened items returned within days with invoice" })).isError).toBe(false);
    } finally {
      await client.close();
    }
    expect((await call(a.client, "add_policy_document", { document_id: "Bad Id!", title: "X", text: "1. Rule." })).isError).toBe(true);
    const big = await call(a.client, "add_policy_document", {
      document_id: "huge",
      title: "Huge",
      text: Array.from({ length: 45 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n"),
    });
    expect(big.text).toContain("limit is 40");
  });
});

describe("the embedder's checks", () => {
  it("the test embedder is deterministic and gives unit vectors of 1,024 numbers", () => {
    const v = testEmbedding("Opened items can be returned if faulty.");
    expect(v).toHaveLength(DIMENSIONS);
    expect(v).toEqual(testEmbedding("Opened items can be returned if faulty."));
    expect(Math.sqrt(v.reduce((s, x) => s + x * x, 0))).toBeCloseTo(1, 6);
    expect(testEmbedding("")).toHaveLength(DIMENSIONS);
  });

  it("fails loudly on a wrong number of vectors or a vector of the wrong size", async () => {
    expect(() => checkVectors([[1, 2, 3]], 1)).toThrow(/1024 numbers/);
    expect(() => checkVectors([], 1)).toThrow(/0 vectors for 1/);
    expect(() => checkVectors(undefined, 1)).toThrow(/no vectors/);
    const broken = { run: async () => ({ data: [new Array(768).fill(0.1)] }) };
    await expect(embed({ AI: broken }, ["hello"])).rejects.toThrow(/1024 numbers/);
    await expect(embed({}, ["hello"])).rejects.toThrow(/AI binding is missing/);
  });
});
