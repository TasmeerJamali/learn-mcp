/**
 * Step 08: Stockroom's sales server with search by meaning (pgvector): answers
 * from each company's own policies that cite their rule or abstain, and products
 * found by what they are for, on the step 07 multi-tenant base.
 *
 * - /mcp needs an access token issued by this Worker's own OAuth server
 *   (Better Auth on D1, src/auth.ts). Without a valid one it answers 401 with a
 *   pointer to its protected-resource metadata, which is how Claude and
 *   ChatGPT find where to sign the user in.
 * - Each request gets a fresh McpServer built for one caller, the tenant context
 *   (src/tenant.ts): user and company from the verified token; role, tier and
 *   the company's database from D1, read on every request (src/identity.ts).
 * - The tenant router (src/router.ts) sends shared-tier companies to the shared
 *   Hyperdrive config and an enterprise company to its own; no tool knows which.
 * - Every tool reaches Postgres through forTenant (src/db.ts): one transaction
 *   for the caller's company, through Hyperdrive, as the least-privilege
 *   stockroom_app role, with row-level security on every table as a second guard
 *   behind the org_id filter in each fixed query (src/sales.ts, src/orders.ts).
 *   The model never sends SQL.
 * - /api/auth/* and /.well-known/* are Better Auth's endpoints; /sign-in,
 *   /select-company and /consent are the pages people see while connecting.
 */
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, ResourceNotFoundError, ResourceTemplate, type AuthInfo } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { AUTH_BASE_PATH, createAuth, MCP_PATH, readAuthSettings, type Auth } from "./auth";
import { DatabaseError, forTenant, InputError, type Query, type TransactionOptions } from "./db";
import { companiesOfUser, identityFor, listCompanyMembers, type Identity } from "./identity";
import { inviteMember, MemberError, removeMember } from "./members";
import { createOrder, getOrder, listOrders, ORDER_NO_PATTERN, orderNotFound, salesSummary, SUMMARY_GROUPS } from "./orders";
import { assetResponse, isPagePath, pageResponse } from "./pages";
import {
  answerAsText,
  answerQuestion,
  compareDesigns,
  COMPARISON_NAMES,
  COMPARISONS,
  comparisonAsText,
  describeSchema,
  QUESTION_NAMES,
  QUESTIONS,
  schemaAsText,
} from "./sales";
import { SALES_ER_DIAGRAM } from "./schema-diagram";
import { CURRENCIES, readSettings, settingsKey, writeSettings } from "./settings";
import { ABSTAIN_BELOW, embed, embedderOf } from "./embed";
import { DOCUMENT_ID, DocumentError, findProducts, replaceDocument, searchPolicies, splitRules } from "./search";
import { displaySettings, orderForm, orderFormText, registerWidgets, showsWidget } from "./widgets";
import { PLAYBOOK_LIMITS, readPlaybook, writePlaybook, type PlaybookList } from "./playbook";
import { PLAYBOOK_SKILL, playbookSkill, SKILLS_INSTRUCTIONS, skillUri, stockroomSkills } from "./skills";
import { checkDraftChange, draftAsText, viewDraft } from "./draft";
import { consumeDeadLetter, consumeImportMessage, IMPORT_LIMITS, IMPORT_REFUSE_SQL, importMessages, importStatus, parseOrderCsv, startImport } from "./imports";
import { envelopeOf } from "./tenant";
import { APPROVAL_EVENT, findReportRun, REPORT_INSERT_SQL, REPORT_START_FAILED_SQL, reportSummary } from "./sales-report";

// The Workflow class, exported from the main module so the runtime can run it (step 13).
export { SalesReportWorkflow } from "./sales-report";
import { DRAFT_MAX_LINES, DRAFT_MAX_QUANTITY, DRAFT_TTL_MS, userStateName, WRITE_LIMIT, type Draft } from "./user-state";

// The Durable Object class, exported from the main module so the runtime can create it (step 11).
export { UserState } from "./user-state";

const SERVER_INFO = { name: "stockroom-sales", version: "13.0.0" };

/** The settings couldn't be loaded from Postgres (the tool says to try again). */
class SettingsUnavailable extends Error {}

/** A tool error the model can act on: what went wrong and what to do next. */
const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

/**
 * Runs one tool call's queries as one transaction for the caller's company
 * (forTenant). A mistake in the input becomes a tool error that says how to fix
 * it; a database problem becomes one that says to try again. Neither ever
 * carries the database's own error text, which can quote rows.
 */
async function withSales<T>(
  caller: Identity,
  work: (query: Query) => Promise<T>,
  options: TransactionOptions = { readOnly: true },
): Promise<{ ok: true; value: T } | { ok: false; error: ReturnType<typeof toolError> }> {
  try {
    return { ok: true, value: await forTenant({ orgId: caller.orgId, database: caller.database }, work, options) };
  } catch (error) {
    if (error instanceof InputError || error instanceof DatabaseError) return { ok: false, error: toolError(error.message) };
    console.error("sales tool failed", error instanceof Error ? error.name : typeof error);
    return { ok: false, error: toolError("Something went wrong on the server, so nothing was changed. Try again in a moment.") };
  }
}

/** YYYY-MM-DD, and a real day (no 2026-02-30). */
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the form YYYY-MM-DD, for example 2026-11-30.")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "That day doesn't exist.");

const value = z.union([z.string(), z.number(), z.null()]);
const rows = z.array(z.record(z.string(), value));
/** How a screen shows the company's money: its currency, and the order total that counts as a big sale (0: none). */
const displayOutput = z.object({ currency: z.string(), big_sale: z.number() });

const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].summary})`).join("; ");
const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name]})`).join("; ");

/**
 * Builds a server for one caller. Every tool, resource and prompt below closes
 * over `caller`, so there is no way for a request to reach another company's
 * data, and no tool takes a user, company or role as an argument.
 */
export function createServer(caller: Identity): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: SKILLS_INSTRUCTIONS });
  const readOnlyTool = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  /**
   * The caller's own UserState object (step 11): named from the verified company
   * and user, never from tool input. A new object is created in eastern North
   * America, beside the Worker (smart placement) and the databases, rather than
   * near whoever calls first: each draft call reaches it several times.
   */
  const userState = () => env.USER_STATE.get(env.USER_STATE.idFromName(userStateName(caller)), { locationHint: "enam" });

  /**
   * Every write tool starts here: it counts one more write in the caller's last
   * minute, or stops the call with a recoverable error that says when to try
   * again. If the count can't be checked, nothing is written (it fails closed).
   */
  async function overLimit(): Promise<ReturnType<typeof toolError> | null> {
    let hit: Awaited<ReturnType<ReturnType<typeof userState>["hit"]>>;
    try {
      hit = await userState().hit();
    } catch {
      return toolError("Stockroom couldn't check your rate limit just now, so nothing was changed. Try again in a moment.");
    }
    if (hit.allowed) return null;
    const seconds = Math.max(1, Math.ceil(hit.retryAfterMs / 1000));
    return toolError(
      `Rate limit: you have made ${WRITE_LIMIT} changes in the last minute, the most Stockroom allows one user, so nothing was changed. ` +
        `Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
    );
  }

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Explains how your company's sales data is organized: the tables (customers, categories, products, orders, " +
        "order_items, and staging.flat_sales, the spreadsheet the data was imported from), their columns, primary and " +
        "foreign keys, unique and check constraints, how many rows your company has in each, and the dates your sales " +
        "history covers. Use it to explain the design, or to see which period has data before answering a question. " +
        "It returns the structure only, no rows of data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            purpose: z.string(),
            rowsInYourCompany: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), required: z.boolean() })),
            primaryKey: z.string(),
            foreignKeys: z.array(z.string()),
            unique: z.array(z.string()),
            checks: z.array(z.string()),
          }),
        ),
        salesHistory: z.object({ firstOrder: z.string().nullable(), lastOrder: z.string().nullable(), orders: z.number() }),
      }),
      annotations: readOnlyTool,
    },
    async () => {
      const result = await withSales(caller, (query) => describeSchema(query, caller.orgId));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: schemaAsText(result.value) }], structuredContent: { ...result.value } };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about your company's sales, from its normalized tables: " +
        `${questionList}. ` +
        "To limit the period, give from and to as YYYY-MM-DD (both days included), for example the first and last day " +
        "of last month; leave both out to use all of your sales history (describe_schema shows which dates have data). " +
        "limit sets how many rows the ranked questions return. Amounts are in your company's currency. It can only " +
        "answer these questions; for anything else, use the closest one and say what it doesn't cover.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        from: day.optional().describe("First day of the period, YYYY-MM-DD. Leave out to start at the first sale."),
        to: day.optional().describe("Last day of the period, YYYY-MM-DD, included. Leave out to end at the latest sale."),
        limit: z.number().int().min(1).max(50).default(10).describe("Rows for ranked questions (top products, best customers...), 1 to 50. Defaults to 10."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        rows,
      }),
      annotations: readOnlyTool,
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The period starts (${from}) after it ends (${to}). Swap them, or check the dates.`);
      }
      const result = await withSales(caller, (query) => answerQuestion(query, caller.orgId, { question, from, to, limit }));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: answerAsText(result.value) }], structuredContent: { ...result.value } };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Shows why the sales data was normalized: runs the same question against the original flat spreadsheet " +
        "(staging.flat_sales) and the normalized tables, and lists every difference with the anomaly behind it, such " +
        "as a customer stored with two cities, a category spelled two ways, or a cell holding two products. Use it when " +
        "someone asks why the old spreadsheet gave odd or different answers, or why the database is designed this way. " +
        `Comparisons: ${comparisonList}.`,
      inputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES).describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.string(),
        flat: rows,
        normalized: rows,
        findings: z.array(z.string()),
      }),
      annotations: readOnlyTool,
    },
    async ({ comparison }) => {
      const result = await withSales(caller, (query) => compareDesigns(query, caller.orgId, comparison));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: comparisonAsText(result.value) }], structuredContent: { ...result.value } };
    },
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Shows your company's orders in a table, newest first, one page at a time: each order's number, date, customer, " +
        "city, number of lines, units and total. In apps that show screens, the user can open an order's lines and load " +
        "the next page in the table. Use it when the user wants to see or find orders (\"show me last month's orders\", " +
        "\"orders from Khan\"). Filter by period (from and to, YYYY-MM-DD, both days included), by customer (part of a " +
        "name or email) or by product (orders that include it). When there are more, the reply has a next_cursor: pass " +
        "it back as cursor, with the same filters, for the next page. For totals, trends or a chart, use " +
        "get_sales_summary; to enter a new order, open_order_form.",
      inputSchema: z.object({
        from: day.optional().describe("First day, YYYY-MM-DD."),
        to: day.optional().describe("Last day, YYYY-MM-DD, included."),
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name or email, any case."),
        product: z.string().trim().min(1).max(100).optional().describe("Part of a product's name: only orders that include it."),
        page_size: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Defaults to 20."),
        cursor: z.string().min(1).max(200).optional().describe("The next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_no: z.string(),
            order_date: z.string(),
            customer: z.string(),
            customer_email: z.string(),
            city: z.string(),
            lines: z.number(),
            units: z.number(),
            total: z.number(),
          }),
        ),
        next_cursor: z.string().nullable(),
        // For the table: the filters to page with, and how the company shows money.
        filters: z.object({
          from: z.string().nullable(),
          to: z.string().nullable(),
          customer: z.string().nullable(),
          product: z.string().nullable(),
          page_size: z.number(),
        }),
        display: displayOutput,
      }),
      annotations: readOnlyTool,
      _meta: showsWidget("orders-table"),
    },
    async ({ from, to, customer, product, page_size, cursor }) => {
      if (from && to && from > to) return toolError(`The period starts (${from}) after it ends (${to}). Swap them, or check the dates.`);
      const result = await withSales(caller, async (query) => ({
        ...(await listOrders(query, caller.orgId, { from, to, customer, product }, page_size, cursor)),
        display: await displaySettings(query, caller.orgId),
      }));
      if (!result.ok) return result.error;
      const { orders, next_cursor } = result.value;
      const lines = orders.map((o) => `- ${o.order_no}, ${o.order_date}, ${o.customer} (${o.city}): ${o.lines} lines, ${o.units} units, total ${o.total.toLocaleString("en-US")}`);
      const heading = orders.length ? `${orders.length} order${orders.length === 1 ? "" : "s"}, newest first:` : "No orders match.";
      // The cursor goes in the text as well as structuredContent: some clients (claude.ai) show the model only the text.
      const more = next_cursor ? `\nMore orders match: call list_orders again with the same filters and cursor "${next_cursor}".` : "";
      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null, page_size };
      return { content: [{ type: "text", text: [heading, ...lines].join("\n") + more }], structuredContent: { ...result.value, filters } };
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Charts your company's sales totals for a period, grouped by month, product or customer: the period's orders, " +
        "units and revenue, then one row per month (every month) or per product or customer (the top ones, up to " +
        "limit). In apps that show screens it draws a chart the user can regroup, with a table view. Use it for totals, " +
        "trends and rankings (\"how did sales go this year?\", \"top products last month\", \"chart revenue by month\"). " +
        "Give from and to as YYYY-MM-DD, or leave them out for all of your sales history. To see the orders " +
        "themselves, use list_orders.",
      inputSchema: z.object({
        group_by: z.enum(SUMMARY_GROUPS).describe("month, product or customer."),
        from: day.optional().describe("First day, YYYY-MM-DD."),
        to: day.optional().describe("Last day, YYYY-MM-DD, included."),
        limit: z.number().int().min(1).max(50).default(10).describe("For product or customer: how many of the top ones, 1 to 50. Defaults to 10."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        totals: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }),
        rows,
        // For the chart: the limit to regroup with, and how the company shows money.
        limit: z.number(),
        display: displayOutput,
      }),
      annotations: readOnlyTool,
      _meta: showsWidget("sales-chart"),
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) return toolError(`The period starts (${from}) after it ends (${to}). Swap them, or check the dates.`);
      const result = await withSales(caller, async (query) => ({
        ...(await salesSummary(query, caller.orgId, { group_by, from, to, limit })),
        display: await displaySettings(query, caller.orgId),
      }));
      if (!result.ok) return result.error;
      const { totals, rows: grouped } = result.value;
      const period = from || to ? `${from ?? "the first sale"} to ${to ?? "the latest sale"}` : "all of your sales history";
      const lines = grouped.map((row) => `- ${Object.values(row).join(", ")}`);
      const text = [`Sales for ${period}: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue.toLocaleString("en-US")}. By ${group_by}:`, ...lines].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { ...result.value, limit } };
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open an order form",
      description:
        "Opens a form in the chat where the user enters a new order: choose the customer, the products and their " +
        "quantities, see the estimated total, and press Record order. Use it when the user wants to enter, place or " +
        "prepare an order themselves, asks for an order form, or hasn't given every detail yet; fill in whatever they " +
        "already said (customer, products, quantities, date). It only opens the form: nothing is recorded until the " +
        "user presses Record order, which records it with create_order. In apps that show no screens, ask for the " +
        "details and use create_order instead.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(200).optional().describe("The customer, if the user named one: their email, or part of their name."),
        order_date: day.optional().describe("The order's date, YYYY-MM-DD, if the user gave one. The form starts at today otherwise."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(120).describe("A product's name or code (like GRC-105)."),
              quantity: z.number().int().min(1).max(10_000).describe("How many, 1 to 10,000."),
            }),
          )
          .max(20)
          .optional()
          .describe("The products and quantities the user already gave, to fill in."),
      }),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
        products: z.array(z.object({ name: z.string(), sku: z.string().nullable(), list_price: z.number(), category: z.string() })),
        truncated: z.object({ customers: z.boolean(), products: z.boolean() }),
        prefill: z.object({
          customer_email: z.string().nullable(),
          order_date: z.string().nullable(),
          items: z.array(z.object({ product: z.string(), quantity: z.number() })),
        }),
        unmatched: z.object({ customer: z.string().nullable(), products: z.array(z.string()) }),
        display: displayOutput,
      }),
      // It only reads: the order is recorded by create_order, from the form, when the user presses Record order.
      annotations: readOnlyTool,
      _meta: showsWidget("order-form"),
    },
    async ({ customer, order_date, items }) => {
      const result = await withSales(caller, (query) => orderForm(query, caller.orgId, { customer, order_date, items }));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: orderFormText(result.value) }], structuredContent: { ...result.value } };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Record an order",
      description:
        "Records a new order for one of your company's existing customers, with one or more of its existing products. " +
        "Each line's price is the product's current list price, set by the server, and the order and its lines are " +
        "saved together or not at all. It always adds a new order (calling it twice records two), so confirm the " +
        "customer, products and quantities with the user first. Use the customer's email and the exact product names; " +
        "if one isn't found, the error says what to check. When the user would rather fill the order in themselves, " +
        "or hasn't given the customer, products and quantities yet, use open_order_form instead.",
      inputSchema: z.object({
        customer_email: z.string().trim().toLowerCase().email().max(200).describe("The customer's email, as stored (find it with list_orders)."),
        order_date: day.optional().describe("The order's date, YYYY-MM-DD. Defaults to today."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(120).describe("The product's exact name, for example \"Sugar 1kg\"."),
              quantity: z.number().int().min(1).max(10_000).describe("How many, a whole number from 1 to 10,000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("One line per product, 1 to 20 lines."),
      }),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ line_no: z.number(), product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() })),
        total: z.number(),
      }),
      // Adds a row; never changes or removes one. Not idempotent: each call is a new order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, order_date, items }) => {
      const limited = await overLimit();
      if (limited) return limited;
      const date = order_date ?? new Date().toISOString().slice(0, 10);
      const latest = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      if (date > latest) return toolError(`An order can't be dated in the future (${date}). Leave order_date out to use today.`);
      if (date < "2000-01-01") return toolError(`${date} is too far back for an order. Check the year.`);
      const result = await withSales(caller, (query) => createOrder(query, caller.orgId, { customer_email, order_date: date, items }), { readOnly: false });
      if (!result.ok) return result.error;
      const order = result.value;
      const lines = order.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.unit_price.toLocaleString("en-US")} = ${l.amount.toLocaleString("en-US")}`);
      return {
        content: [{ type: "text", text: [`Recorded ${order.order_no} for ${order.customer}, dated ${order.order_date}, total ${order.total.toLocaleString("en-US")}:`, ...lines].join("\n") }],
        structuredContent: { ...order },
      };
    },
  );

  // ---- Step 11: a draft order, built over several calls in the caller's own UserState object.
  const draftOutput = z.object({
    customer: z.object({ name: z.string(), email: z.string() }).nullable(),
    order_date: z.string().nullable(),
    lines: z.array(z.object({ product: z.string(), quantity: z.number(), list_price: z.number(), amount: z.number() })),
    estimated_total: z.number(),
    updated_at: z.string().nullable(),
    expires_at: z.string().nullable(),
    submitting: z.boolean(),
  });

  /** The draft with the customer's name and today's list prices, read in the caller's own transaction. */
  async function draftReply(draft: Draft | null, lead: string) {
    const result = await withSales(caller, (query) => viewDraft(query, caller.orgId, draft, DRAFT_TTL_MS));
    if (!result.ok) return result.error;
    return { content: [{ type: "text" as const, text: [lead, draftAsText(result.value)].filter(Boolean).join("\n") }], structuredContent: { ...result.value } };
  }

  const unavailable = (what: string) => toolError(`Your draft couldn't be ${what} just now, so nothing changed. Try again in a moment.`);

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description:
        "Builds a draft order over several messages, kept for you alone until it is submitted: sets the draft's customer " +
        "(by email) and date when given, and adds products and quantities (a product already on it gets the quantities " +
        "added up). Products are checked against your company's own, by exact name or code (like GRC-103); prices are " +
        "set when it is submitted. Nothing is ordered until submit_draft, and a draft is cleared after a day without " +
        "changes. Use it when the user builds an order bit by bit; to record a complete order in one go, use create_order.",
      inputSchema: z.object({
        customer_email: z.string().trim().toLowerCase().email().max(200).optional().describe("The customer's email, as stored. Replaces the draft's customer."),
        order_date: day.optional().describe("The order's date, YYYY-MM-DD. Leave it out for the day the draft is submitted."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(120).describe("A product's exact name or code, like \"Sugar 1kg\" or GRC-103."),
              quantity: z.number().int().min(1).max(DRAFT_MAX_QUANTITY).describe(`How many to add, 1 to ${DRAFT_MAX_QUANTITY.toLocaleString("en-US")}.`),
            }),
          )
          .min(1)
          .max(DRAFT_MAX_LINES)
          .optional()
          .describe(`Products to add, at most ${DRAFT_MAX_LINES} different ones on a draft.`),
      }),
      outputSchema: draftOutput,
      // Adds to the user's draft; adding the same product again adds to its quantity (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, order_date, items }) => {
      const limited = await overLimit();
      if (limited) return limited;
      if (customer_email === undefined && order_date === undefined && !items) return toolError("Nothing to add: give customer_email, order_date or items.");
      const latest = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      if (order_date && order_date > latest) return toolError(`An order can't be dated in the future (${order_date}). Leave order_date out to use the day it is submitted.`);
      if (order_date && order_date < "2000-01-01") return toolError(`${order_date} is too far back for an order. Check the year.`);
      const checked = await withSales(caller, (query) => checkDraftChange(query, caller.orgId, { customer_email, order_date, items }));
      if (!checked.ok) return checked.error;
      if (!checked.value.ok) return toolError(checked.value.error);
      let saved: Awaited<ReturnType<ReturnType<typeof userState>["addToDraft"]>>;
      try {
        saved = await userState().addToDraft(checked.value.change);
      } catch {
        return unavailable("saved");
      }
      if (!saved.ok) return toolError(saved.error);
      return draftReply(saved.draft, "Added to your draft. Nothing is ordered until submit_draft.");
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show my draft order",
      description:
        "Shows your draft order: its customer, date, products and quantities, an estimated total at today's list prices, " +
        "and when it will be cleared if nobody changes it. Only you see your draft; nothing in it is ordered yet.",
      inputSchema: z.object({}),
      outputSchema: draftOutput,
      annotations: readOnlyTool,
    },
    async () => {
      let draft: Draft | null;
      try {
        draft = await userState().getDraft();
      } catch {
        return unavailable("read");
      }
      return draftReply(draft, "");
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear my draft order",
      description: "Throws your draft order away without ordering anything, for when the user wants to start over. Nothing else changes.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      // Removes the draft; clearing an empty draft again changes nothing.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const limited = await overLimit();
      if (limited) return limited;
      let result: Awaited<ReturnType<ReturnType<typeof userState>["clearDraft"]>>;
      try {
        result = await userState().clearDraft();
      } catch {
        return unavailable("cleared");
      }
      if (!result.ok) return toolError(result.error);
      return {
        content: [{ type: "text", text: result.cleared ? "Cleared your draft order. Nothing was ordered." : "There was no draft to clear." }],
        structuredContent: { cleared: result.cleared },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit my draft order",
      description:
        "Records your draft order, exactly as create_order does: the server sets each price from the current list price and " +
        "saves the order and its lines together or not at all. The draft is cleared only once the order is saved; if " +
        "something is wrong, the draft stays as it was, to fix and submit again. It always records a new order, so " +
        "confirm the draft with the user first (view_draft).",
      inputSchema: z.object({}),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ line_no: z.number(), product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() })),
        total: z.number(),
      }),
      // Adds an order and uses up the draft; each call is a new order (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      const limited = await overLimit();
      if (limited) return limited;
      const stub = userState();
      let begun: Awaited<ReturnType<typeof stub.beginSubmit>>;
      try {
        begun = await stub.beginSubmit();
      } catch {
        return unavailable("read");
      }
      if (!begun.ok) return toolError(begun.error);
      const { id, draft } = begun;
      // Hand the draft back: cleared once the order is saved, released unchanged when it isn't.
      const finish = async (saved: boolean) => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            await stub.finishSubmit(id, saved);
            return true;
          } catch {
            // Try once more.
          }
        }
        return false;
      };
      if (!draft.customer_email) {
        await finish(false);
        return toolError("The draft has no customer yet: add one with add_to_draft (customer_email). Nothing was ordered.");
      }
      const date = draft.order_date ?? new Date().toISOString().slice(0, 10);
      const result = await withSales(
        caller,
        (query) => createOrder(query, caller.orgId, { customer_email: draft.customer_email!, order_date: date, items: draft.items }),
        { readOnly: false },
      );
      if (!result.ok) {
        await finish(false);
        const said = result.error.content[0]?.text ?? "The order couldn't be saved.";
        return toolError(`${said} The draft is kept as it was: change it with add_to_draft or clear_draft, then submit it again.`);
      }
      const order = result.value;
      const cleared = await finish(true);
      const lines = order.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.unit_price.toLocaleString("en-US")} = ${l.amount.toLocaleString("en-US")}`);
      const after = cleared ? "The draft is cleared." : "The order is saved, but the draft couldn't be cleared: clear it with clear_draft so it isn't submitted twice.";
      return {
        content: [{ type: "text", text: [`Recorded ${order.order_no} for ${order.customer}, dated ${order.order_date}, total ${order.total.toLocaleString("en-US")}:`, ...lines, after].join("\n") }],
        structuredContent: { ...order },
      };
    },
  );

  // ---- Step 12: bulk order imports, run in the background on a queue.
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV",
      description:
        "Imports many orders at once from CSV text, in the background. The first line must name the columns " +
        "order_date,customer_email,product,quantity (any order); each row after it becomes one order of one product, " +
        `priced from the current list price. At most ${IMPORT_LIMITS.rows.toLocaleString("en-US")} rows and ` +
        `${IMPORT_LIMITS.characters.toLocaleString("en-US")} characters. It checks the header and size, queues the rows ` +
        "and answers at once with an import id; rows that can't be imported (an unknown customer or product, a bad date) " +
        "are reported, not guessed at. Follow it with get_import_status. Only an admin of the company can import, and " +
        "each call records new orders, so confirm the file with the user first.",
      inputSchema: z.object({
        csv: z.string().min(1).max(IMPORT_LIMITS.characters).describe("The CSV text, header first: order_date,customer_email,product,quantity."),
      }),
      outputSchema: z.object({ import_id: z.string(), rows: z.number(), batches: z.number() }),
      // Adds orders (in the background); not destructive, and each call is a new import (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      const limited = await overLimit();
      if (limited) return limited;
      // The role was read from D1 for this request; the queue consumer reads it again before writing.
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can import orders, and your role here is member. Ask one of your company's admins.");
      }
      const parsed = parseOrderCsv(csv);
      if (!parsed.ok) return toolError(parsed.error);
      const importId = crypto.randomUUID();
      const messages = importMessages(envelopeOf(caller), importId, parsed.rows);
      const started = await withSales(caller, (query) => startImport(query, caller, importId, parsed.rows.length, messages.length), { readOnly: false });
      if (!started.ok) return started.error;
      try {
        await env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body, contentType: "json" as const })));
      } catch {
        await withSales(caller, (query) => query(IMPORT_REFUSE_SQL, [caller.orgId, importId, "The rows couldn't be queued, so nothing was imported. Try again."]), { readOnly: false });
        return toolError("The import couldn't be queued just now, so nothing was imported. Try again in a moment.");
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Import ${importId} started: ${parsed.rows.length} rows in ${messages.length} batch${messages.length === 1 ? "" : "es"}, running in the background. ` +
              "Check on it with get_import_status; rows that can't be imported will be listed there with the reason.",
          },
        ],
        structuredContent: { import_id: importId, rows: parsed.rows.length, batches: messages.length },
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an import",
      description:
        "Shows how one of your bulk imports is going: rows imported, rows failed (the first few with their reasons, and a " +
        "count of each kind), rows still waiting, and whether it has finished. Leave import_id out for your latest import. " +
        "Only your own imports are shown.",
      inputSchema: z.object({ import_id: z.string().uuid().optional().describe("The id bulk_import_orders returned. Leave it out for your latest import.") }),
      outputSchema: z.object({
        import_id: z.string(),
        status: z.enum(["queued", "running", "done", "refused"]),
        finished: z.boolean(),
        total_rows: z.number(),
        rows_done: z.number(),
        rows_failed: z.number(),
        rows_waiting: z.number(),
        refused_reason: z.string().nullable(),
        started_at: z.string(),
        finished_at: z.string().nullable(),
        failures: z.array(z.object({ row: z.number(), reason: z.string() })),
        failures_by_kind: z.array(z.object({ kind: z.string(), rows: z.number() })),
      }),
      annotations: readOnlyTool,
    },
    async ({ import_id }) => {
      const result = await withSales(caller, (query) => importStatus(query, caller.orgId, caller.userId, import_id ?? null));
      if (!result.ok) return result.error;
      const s = result.value;
      if (!s) return toolError(import_id ? `You have no import ${import_id}. Leave import_id out to see your latest one.` : "You haven't started any imports yet.");
      const head = s.status === "refused"
        ? `Import ${s.import_id} was stopped: ${s.refused_reason}`
        : `Import ${s.import_id} is ${s.finished ? "finished" : s.status === "queued" ? "queued" : "running"}: ${s.rows_done} of ${s.total_rows} rows imported, ${s.rows_failed} failed, ${s.rows_waiting} waiting.`;
      const kinds = s.failures_by_kind.map((k) => `${k.rows} ${k.kind.replaceAll("_", " ")}`).join(", ");
      const shown = s.failures.map((f) => `- row ${f.row}: ${f.reason}`);
      const more = s.rows_failed > s.failures.length ? [`...and ${s.rows_failed - s.failures.length} more failed rows.`] : [];
      return {
        content: [{ type: "text", text: [head, ...(kinds ? [`Failed rows by kind: ${kinds}.`] : []), ...shown, ...more].join("\n") }],
        structuredContent: { ...s },
      };
    },
  );

  // ---- Step 13: year-end sales reports, run by the generate_sales_report Workflow.
  const reportSummaryOutput = z.object({
    totals: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }),
    best_month: z.object({ month: z.string(), revenue: z.number() }).nullable(),
    months_with_sales: z.number(),
    top_products: z.array(z.object({ product: z.string(), units: z.number(), revenue: z.number() })),
    top_customers: z.array(z.object({ customer: z.string(), orders: z.number(), revenue: z.number() })),
    complete: z.boolean(),
  });

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts building your company's sales report for one year in the background: totals by month, product and " +
        "customer, read from all of that year's orders. It answers at once with a run id; follow it with " +
        "get_report_status. A finished report waits for an admin's approval (approve_report) before it is published.",
      inputSchema: z.object({ year: z.number().int().min(2000).max(2100).describe("The year to report on, like 2026.") }),
      outputSchema: z.object({ run_id: z.string(), year: z.number() }),
      // Starts a new run each time (not idempotent); it only reads orders and adds a report.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const limited = await overLimit();
      if (limited) return limited;
      if (year > new Date().getUTCFullYear()) return toolError(`${year} hasn't happened yet. Choose this year or an earlier one.`);
      const runId = crypto.randomUUID();
      const recorded = await withSales(caller, (query) => query(REPORT_INSERT_SQL, [caller.orgId, runId, caller.userId, year]), { readOnly: false });
      if (!recorded.ok) return recorded.error;
      try {
        // The run's params: the tenant envelope and the year. Its steps take the company from here.
        await env.SALES_REPORT.create({ id: runId, params: { envelope: envelopeOf(caller), year } });
      } catch {
        await withSales(caller, (query) => query(REPORT_START_FAILED_SQL, [caller.orgId, runId, "The report couldn't be started. Try again."]), { readOnly: false });
        return toolError("The report couldn't be started just now. Try again in a moment.");
      }
      return {
        content: [{ type: "text", text: `Started the ${year} sales report: run ${runId}. It runs in the background; check on it with get_report_status.` }],
        structuredContent: { run_id: runId, year },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows how a year-end sales report run is going: its stage (reading, awaiting approval, published, refused or " +
        "expired), the step it is on, any error, and, once the report is built, a short summary (totals, the best month, " +
        "the top three products and customers). Leave run_id out for the last report you started. Only your company's " +
        "runs are shown.",
      inputSchema: z.object({ run_id: z.string().uuid().optional().describe("The run id start_sales_report returned. Leave it out for your latest.") }),
      outputSchema: z.object({
        run_id: z.string(),
        year: z.number(),
        stage: z.string(),
        current_step: z.string(),
        run_status: z.string(),
        error: z.string().nullable(),
        summary: reportSummaryOutput.nullable(),
        approved_by: z.string().nullable(),
        refused_reason: z.string().nullable(),
        started_at: z.string(),
        published_at: z.string().nullable(),
      }),
      annotations: readOnlyTool,
    },
    async ({ run_id }) => {
      const found = await withSales(caller, (query) => findReportRun(query, caller.orgId, run_id ?? null, run_id ? null : caller.userId));
      if (!found.ok) return found.error;
      const run = found.value;
      if (!run) return toolError(run_id ? `Your company has no report run ${run_id}. Leave run_id out to see your latest.` : "You haven't started any reports yet.");
      let runStatus = "unknown";
      let error: string | null = null;
      try {
        const status = await (await env.SALES_REPORT.get(run.run_id)).status();
        runStatus = status.status;
        error = status.error ? `${status.error.name}: ${status.error.message}`.slice(0, 300) : null;
      } catch {
        runStatus = "unknown";
      }
      const summary = run.report ? reportSummary(run.report) : null;
      const said =
        run.stage === "published"
          ? `The ${run.year} report is published.`
          : run.stage === "awaiting approval"
            ? `The ${run.year} report is built and waits for an admin's approval (approve_report).`
            : run.stage === "refused" || run.stage === "expired"
              ? `The ${run.year} report ended without publishing: ${run.refused_reason ?? run.stage}.`
              : `The ${run.year} report is ${run.stage}: ${run.current_step}.`;
      const numbers = summary
        ? ` Revenue ${summary.totals.revenue.toLocaleString("en-US")}, ${summary.totals.orders} orders, ${summary.totals.units} units${summary.best_month ? `; best month ${summary.best_month.month}` : ""}${summary.top_products[0] ? `; top product ${summary.top_products[0].product}` : ""}.`
        : "";
      return {
        content: [{ type: "text", text: said + numbers + (error ? ` The run stopped with an error: ${error}` : "") }],
        structuredContent: {
          run_id: run.run_id,
          year: run.year,
          stage: run.stage,
          current_step: run.current_step,
          run_status: runStatus,
          error,
          summary,
          approved_by: run.approved_by,
          refused_reason: run.refused_reason,
          started_at: run.started_at,
          published_at: run.published_at,
        },
      };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approves a built year-end sales report so it is published. Only an admin of the company can approve, and only a " +
        "report that is awaiting approval (see get_report_status). Right before publishing, the run checks again that you " +
        "are still an admin and that the person who started it is still a member.",
      inputSchema: z.object({ run_id: z.string().uuid().describe("The report run to approve.") }),
      outputSchema: z.object({ run_id: z.string(), sent: z.boolean() }),
      // Publishes a report; approving it again does nothing more (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      const limited = await overLimit();
      if (limited) return limited;
      // The role was read from D1 for this request; the publish step reads it again.
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can approve a report, and your role here is member. Ask one of your company's admins.");
      }
      const found = await withSales(caller, (query) => findReportRun(query, caller.orgId, run_id, null));
      if (!found.ok) return found.error;
      const run = found.value;
      if (!run) return toolError(`Your company has no report run ${run_id}.`);
      if (run.stage === "published") return { content: [{ type: "text", text: "That report is already published." }], structuredContent: { run_id, sent: false } };
      if (run.stage !== "awaiting approval") return toolError(`That report can't be approved now: it is ${run.stage}${run.stage === "reading" || run.stage === "starting" ? " (still being built; try again shortly)" : ""}.`);
      try {
        await (await env.SALES_REPORT.get(run_id)).sendEvent({ type: APPROVAL_EVENT, payload: { approver: caller.userId } });
      } catch {
        return toolError("The approval couldn't be sent just now. Try again in a moment.");
      }
      return {
        content: [{ type: "text", text: "Approval sent. The run checks the rights again and publishes the report; get_report_status shows the result in a moment." }],
        structuredContent: { run_id, sent: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List my company's members",
      description:
        "Lists the people in the company you connected with: each person's name, email and role (admin or member). " +
        "Only the company's admins can use it; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: readOnlyTool,
    },
    async () => {
      // The role was read from D1 for this request, not taken from the token or the model.
      if (caller.role !== "admin") {
        return toolError(
          "403 Forbidden: only an admin of this company can list its members, and your role here is member. Ask one of your company's admins.",
        );
      }
      let company: string;
      let members: Awaited<ReturnType<typeof listCompanyMembers>>["members"];
      try {
        ({ company, members } = await listCompanyMembers(env.AUTH_DB, caller.orgId));
      } catch {
        return toolError("The member list couldn't be read just now (a storage error). Try again in a moment.");
      }
      const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt.slice(0, 10)}`);
      return {
        content: [{ type: "text", text: [`${company} has ${members.length} member${members.length === 1 ? "" : "s"}:`, ...lines].join("\n") }],
        structuredContent: { company, members },
      };
    },
  );

  const orderOutput = z.object({
    order_no: z.string(),
    order_date: z.string(),
    customer: z.string(),
    customer_email: z.string(),
    city: z.string(),
    lines: z.array(z.object({ line_no: z.number(), product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() })),
    total: z.number(),
  });

  server.registerTool(
    "get_order",
    {
      title: "Show one order",
      description:
        "Shows one of your company's orders in full by its number (like SO-1203): date, customer, every line with its " +
        "quantity and the price it was sold at, and the total. To find order numbers, use list_orders.",
      inputSchema: z.object({ order_no: z.string().trim().max(20).describe("The order number, like SO-1203.") }),
      outputSchema: orderOutput,
      annotations: readOnlyTool,
    },
    async ({ order_no }) => {
      const wanted = order_no.toUpperCase();
      const result = await withSales(caller, (query) => getOrder(query, caller.orgId, wanted));
      if (!result.ok) return result.error;
      // The same answer whether the number belongs to another company or to no one.
      if (!result.value) return toolError(orderNotFound(wanted));
      const order = result.value;
      const lines = order.lines.map((l) => `- ${l.quantity} x ${l.product} at ${l.unit_price.toLocaleString("en-US")} = ${l.amount.toLocaleString("en-US")}`);
      return {
        content: [{ type: "text", text: [`${order.order_no}, ${order.order_date}, ${order.customer} (${order.city}), total ${order.total.toLocaleString("en-US")}:`, ...lines].join("\n") }],
        structuredContent: { ...order },
      };
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies you belong to, your role in each, and which one this connection is working in. A connection " +
        "works in one company for its whole life: to work in another, disconnect and connect again, and choose it on the " +
        "sign-in page. No tool can switch companies.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.string(), tier: z.string(), current: z.boolean() })),
      }),
      annotations: readOnlyTool,
    },
    async () => {
      let companies: Awaited<ReturnType<typeof companiesOfUser>>;
      try {
        companies = await companiesOfUser(env.AUTH_DB, caller);
      } catch {
        return toolError("Your companies couldn't be read just now (a storage error). Try again in a moment.");
      }
      const lines = companies.map((c) => `- ${c.name}: ${c.role}${c.current ? " (this connection)" : ""}`);
      const tail = companies.length > 1 ? "\nTo work in another company, disconnect and connect again, then choose it on the sign-in page." : "";
      return { content: [{ type: "text", text: ["Your companies:", ...lines].join("\n") + tail }], structuredContent: { companies } };
    },
  );

  const settingsOutput = z.object({
    currency: z.string(),
    fiscal_year_start: z.number(),
    sales_threshold: z.number(),
    updated_at: z.string().nullable(),
    tier: z.string(),
    database: z.string(),
    source: z.string(),
  });

  server.registerTool(
    "get_company_settings",
    {
      title: "Show my company's settings",
      description:
        "Shows your company's settings: its currency, the month its fiscal year starts (1 to 12), and the order total " +
        "that counts as a big sale. Also says whether your company is on the shared or the dedicated tier and which " +
        "database holds its data. Any member can read them; only admins can change them (update_company_settings).",
      inputSchema: z.object({}),
      outputSchema: settingsOutput,
      annotations: readOnlyTool,
    },
    async () => {
      let read: Awaited<ReturnType<typeof readSettings>>;
      let database = "";
      try {
        read = await readSettings(caller, env.CACHE, async (work) => {
          const loaded = await withSales(caller, async (query) => {
            database = (await query<{ db: string }>("SELECT current_database() AS db"))[0]?.db ?? "";
            return work(query);
          });
          if (!loaded.ok) throw new SettingsUnavailable();
          return loaded.value;
        });
      } catch {
        return toolError("Your company's settings couldn't be read just now. Try again in a moment.");
      }
      const where = caller.tier === "dedicated" ? "your company's own dedicated database" : "the shared database, kept apart by row-level security";
      const data = { ...read.settings, tier: caller.tier, database: database || "(from cache)", source: read.source };
      return {
        content: [
          {
            type: "text",
            text:
              `Currency ${data.currency}; fiscal year starts in month ${data.fiscal_year_start}; big-sale threshold ${data.sales_threshold.toLocaleString("en-US")}. ` +
              `Your company is on the ${caller.tier} tier: its data is in ${where}.`,
          },
        ],
        structuredContent: data,
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change my company's settings",
      description:
        "Changes your company's settings: currency (a 3-letter code such as PKR or USD), the month its fiscal year starts " +
        "(1 to 12) and the order total that counts as a big sale. Only the settings you give change. Only an admin of the " +
        "company can use it; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({
        currency: z.enum(CURRENCIES).optional().describe("The company's currency."),
        fiscal_year_start: z.number().int().min(1).max(12).optional().describe("The month the fiscal year starts, 1 to 12 (7 = July)."),
        sales_threshold: z.number().min(0).max(1_000_000_000).optional().describe("The order total that counts as a big sale."),
      }),
      outputSchema: settingsOutput,
      // Changes stored settings; setting the same values again changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      const limited = await overLimit();
      if (limited) return limited;
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can change its settings, and your role here is member. Ask one of your company's admins.");
      }
      if (change.currency === undefined && change.fiscal_year_start === undefined && change.sales_threshold === undefined) {
        return toolError("Nothing to change: give at least one of currency, fiscal_year_start or sales_threshold.");
      }
      let database = "";
      const result = await withSales(
        caller,
        async (query) => {
          database = (await query<{ db: string }>("SELECT current_database() AS db"))[0]?.db ?? "";
          return writeSettings(query, caller, change);
        },
        { readOnly: false },
      );
      if (!result.ok) return result.error;
      // Postgres first, then the cache: the next read refills it from the database.
      await env.CACHE.delete(settingsKey(caller)).catch(() => {});
      const data = { ...result.value, tier: caller.tier, database, source: "database" };
      return {
        content: [{ type: "text", text: `Saved. Currency ${data.currency}; fiscal year starts in month ${data.fiscal_year_start}; big-sale threshold ${data.sales_threshold.toLocaleString("en-US")}.` }],
        structuredContent: data,
      };
    },
  );

  /** One line of a playbook list: the tool's limits, which the database checks again (migration 0009). */
  const playbookItem = z
    .string()
    .trim()
    .min(1, "An item can't be empty.")
    .max(200, "An item is at most 200 characters.")
    .regex(/^[^\u0000-\u001f\u007f]*$/, "One line per item: no line breaks or other control characters.");
  const playbookList = (list: PlaybookList, what: string) =>
    z.array(playbookItem).max(PLAYBOOK_LIMITS[list].items).optional().describe(`${what} At most ${PLAYBOOK_LIMITS[list].items} items of up to 200 characters, one line each. Replaces the saved list; [] empties it; leave it out to keep it.`);

  server.registerTool(
    "update_company_playbook",
    {
      title: "Change my company's playbook",
      description:
        "Saves your company's playbook: its sales targets, product terms and sign-off steps, which the company's users " +
        "then get as the company-playbook skill (for example in a monthly sales review). Each list you give replaces the " +
        "saved one; lists you leave out stay as they are. Saved as plain data and shown to the model as quoted text, so " +
        "write facts (\"Monthly revenue target: Rs 4,000,000\"), not instructions. Only an admin of the company can use " +
        "it; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({
        sales_targets: playbookList("sales_targets", "Sales targets, like \"Monthly revenue target: Rs 4,000,000\"."),
        product_terms: playbookList("product_terms", "Product terms, like \"Basmati Rice 5kg: sold in cartons of 10\"."),
        sign_off_steps: playbookList("sign_off_steps", "Sign-off steps, like \"Orders over Rs 500,000 need the owner's approval\"."),
      }),
      outputSchema: z.object({
        sales_targets: z.array(z.string()),
        product_terms: z.array(z.string()),
        sign_off_steps: z.array(z.string()),
        revision: z.number(),
        updated_at: z.string(),
        changed: z.boolean(),
        skill_uri: z.string(),
        skill_digest: z.string(),
      }),
      // Replaces the saved lists (destructive); saving the same lists again changes nothing (idempotent).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ sales_targets, product_terms, sign_off_steps }) => {
      const limited = await overLimit();
      if (limited) return limited;
      // The role was read from D1 for this request, not taken from the token or the model.
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can change its playbook, and your role here is member. Ask one of your company's admins.");
      }
      if (sales_targets === undefined && product_terms === undefined && sign_off_steps === undefined) {
        return toolError("Nothing to change: give at least one of sales_targets, product_terms or sign_off_steps.");
      }
      const result = await withSales(caller, (query) => writePlaybook(query, caller, { sales_targets, product_terms, sign_off_steps }), { readOnly: false });
      if (!result.ok) return result.error;
      const saved = result.value;
      const { skill } = await playbookSkill(saved);
      const digest = skill.resources === "dynamic" ? "" : (skill.resources[0]?.digest ?? "");
      const counts = `${saved.sales_targets.length} sales targets, ${saved.product_terms.length} product terms, ${saved.sign_off_steps.length} sign-off steps`;
      const text = saved.changed
        ? `Saved the playbook (revision ${saved.revision}): ${counts}. Your company's users get it as the ${PLAYBOOK_SKILL} skill; because its content changed, their apps may ask them to approve it again.`
        : `Nothing changed: the playbook already says exactly this (revision ${saved.revision}: ${counts}).`;
      return { content: [{ type: "text", text }], structuredContent: { ...saved, skill_uri: skillUri(PLAYBOOK_SKILL), skill_digest: digest } };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to my company",
      description:
        "Adds a person to your company as a member or an admin, by email. If they already have an account they are added " +
        "at once; if not, they join when they sign up with that email (the invitation lasts 7 days). Only an admin of " +
        "the company can use it; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({
        email: z.string().trim().toLowerCase().email().max(200).describe("The person's email."),
        role: z.enum(["member", "admin"]).default("member").describe("member (the default) or admin."),
      }),
      outputSchema: z.object({ outcome: z.string(), email: z.string(), role: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      const limited = await overLimit();
      if (limited) return limited;
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can invite people, and your role here is member. Ask one of your company's admins.");
      }
      let result: Awaited<ReturnType<typeof inviteMember>>;
      try {
        result = await inviteMember(getAuth(), caller, email, role);
      } catch {
        return toolError("The invitation couldn't be saved just now (a storage error). Try again in a moment.");
      }
      const said = {
        added: `Added ${result.email} to your company as ${result.role}. They see it next time they connect.`,
        invited: `Invited ${result.email} as ${result.role}. They join your company when they sign up with that email (within 7 days).`,
        already_member: `${result.email} is already in your company, as ${result.role}.`,
        already_invited: `${result.email} already has an invitation waiting, as ${result.role}.`,
      }[result.outcome];
      return { content: [{ type: "text", text: said }], structuredContent: { ...result } };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from my company",
      description:
        "Removes a person from your company by email, or cancels their invitation. They lose access on their very next " +
        "call, and their saved connections to this company stop working. You can't remove yourself. Only an admin of the " +
        "company can use it; for members it returns a 403 Forbidden error.",
      inputSchema: z.object({ email: z.string().trim().toLowerCase().email().max(200).describe("The person's email.") }),
      outputSchema: z.object({ outcome: z.string(), email: z.string() }),
      // It removes access: destructive, but removing the same person twice changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }) => {
      const limited = await overLimit();
      if (limited) return limited;
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can remove people, and your role here is member. Ask one of your company's admins.");
      }
      let result: Awaited<ReturnType<typeof removeMember>>;
      try {
        result = await removeMember(getAuth(), caller, email);
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return toolError("The change couldn't be saved just now (a storage error), so nothing was removed. Try again in a moment.");
      }
      const said = result.outcome === "removed" ? `Removed ${result.email} from your company. They lose access on their next call.` : `Cancelled the invitation for ${result.email}.`;
      return { content: [{ type: "text", text: said }], structuredContent: { ...result } };
    },
  );

  // ---- Search by meaning (step 08): the company's own policies and products.
  /** Embeds the question first (outside the transaction), so the database is only held while it searches. */
  const embedOne = async (text: string): Promise<number[] | null> => {
    try {
      return (await embed(env, [text]))[0] ?? null;
    } catch (error) {
      console.error("embedding failed", error instanceof Error ? error.name : typeof error);
      return null;
    }
  };
  const threshold = ABSTAIN_BELOW[embedderOf(env)];

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search my company's sales policies",
      description:
        "Searches your company's own sales policies (discounts, returns, credit terms) by meaning, so the question can " +
        "use different words from the policy. Returns up to three rules, each with its document, rule number and " +
        "similarity: answer only from them and cite each one you use as (document, rule). If nothing is close enough it " +
        "returns abstained: true; then tell the user the policies don't cover it instead of guessing. Use it for any " +
        "question about what is allowed: discounts, returns, refunds, credit, payment terms.",
      inputSchema: z.object({ question: z.string().trim().min(3).max(500).describe("The user's question, in their own words.") }),
      outputSchema: z.object({
        passages: z.array(z.object({ document_id: z.string(), title: z.string(), line: z.number(), content: z.string(), similarity: z.number() })),
        abstained: z.boolean(),
        message: z.string(),
      }),
      annotations: readOnlyTool,
    },
    async ({ question }) => {
      const vector = await embedOne(question);
      if (!vector) return toolError("The search couldn't run just now (the embedding model didn't answer). Try again in a moment.");
      const result = await withSales(caller, (query) => searchPolicies(query, caller.orgId, vector, threshold));
      if (!result.ok) return result.error;
      const answer = result.value;
      const lines = answer.passages.map((p) => `- (${p.document_id}, rule ${p.line}) ${p.content} [similarity ${p.similarity}]`);
      return { content: [{ type: "text", text: [answer.message, ...lines].join("\n") }], structuredContent: { ...answer } };
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by what they are for",
      description:
        "Finds your company's products by meaning, from their descriptions: for example \"something for keeping drinks " +
        "cold\" or \"supplies for a school\". A product code in the question (like GRC-105) is matched exactly as well, " +
        "and comes first. Returns each product's code, name, description, list price and how it matched; mention only " +
        "the products it returns.",
      inputSchema: z.object({
        query: z.string().trim().min(2).max(300).describe("What the product is for or like, in plain words, or its code."),
        limit: z.number().int().min(1).max(10).default(5).describe("How many products, 1 to 10. Defaults to 5."),
      }),
      outputSchema: z.object({
        products: z.array(
          z.object({
            sku: z.string().nullable(),
            name: z.string(),
            description: z.string().nullable(),
            list_price: z.number(),
            match: z.string(),
            similarity: z.number().nullable(),
          }),
        ),
      }),
      annotations: readOnlyTool,
    },
    async ({ query: text, limit }) => {
      const vector = await embedOne(text);
      if (!vector) return toolError("The search couldn't run just now (the embedding model didn't answer). Try again in a moment.");
      const result = await withSales(caller, (query) => findProducts(query, caller.orgId, text, vector, limit, threshold));
      if (!result.ok) return result.error;
      const products = result.value;
      const lines = products.map((p) => `- ${p.sku ?? "(no code)"} ${p.name}, ${p.list_price.toLocaleString("en-US")}: ${p.description ?? ""} [${p.match}${p.similarity === null ? "" : ` ${p.similarity}`}]`);
      const text2 = products.length ? ["Products that match:", ...lines].join("\n") : "No product of yours matches that closely enough.";
      return { content: [{ type: "text", text: text2 }], structuredContent: { products } };
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Adds a sales policy document to your company, or replaces the earlier version with the same document_id: one " +
        "rule per line, numbered 1., 2., 3. (at most 40 rules of 1,000 characters each). Each rule becomes a passage " +
        "that search_sales_policy can find and cite. Only an admin of the company can use it; for members it returns a " +
        "403 Forbidden error.",
      inputSchema: z.object({
        document_id: z.string().trim().regex(DOCUMENT_ID, "Lower-case words joined by hyphens, like returns or credit-terms.").describe("A short id, like returns or delivery."),
        title: z.string().trim().min(1).max(120).describe("The document's title, like Returns."),
        text: z.string().min(1).max(40_000).describe("The rules, one per line, numbered."),
      }),
      outputSchema: z.object({ document_id: z.string(), title: z.string(), passages: z.number(), replaced: z.boolean() }),
      // Replacing a document removes its earlier rules: destructive, but sending the same document again changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document_id, title, text }) => {
      const limited = await overLimit();
      if (limited) return limited;
      if (caller.role !== "admin") {
        return toolError("403 Forbidden: only an admin of this company can add policy documents, and your role here is member. Ask one of your company's admins.");
      }
      let rules: string[];
      try {
        rules = splitRules(text).rules;
      } catch (error) {
        if (error instanceof DocumentError) return toolError(error.message);
        throw error;
      }
      let vectors: number[][];
      try {
        vectors = await embed(env, rules);
      } catch {
        return toolError("The document couldn't be embedded just now, so nothing was saved. Try again in a moment.");
      }
      const result = await withSales(caller, (query) => replaceDocument(query, caller.orgId, { document_id, title, rules }, vectors), { readOnly: false });
      if (!result.ok) return result.error;
      const saved = result.value;
      return {
        content: [{ type: "text", text: `${saved.replaced ? "Replaced" : "Added"} "${saved.title}" (${saved.document_id}): ${saved.passages} rules, now searchable.` }],
        structuredContent: { ...saved },
      };
    },
  );

  // ---- The screens (MCP Apps): the orders table, sales chart and order form, as ui:// pages.
  registerWidgets(server);

  // ---- The skills (Skills over MCP): the shared monthly review, and this company's own playbook.
  stockroomSkills(async () => {
    const loaded = await withSales(caller, (query) => readPlaybook(query, caller.orgId));
    if (!loaded.ok) throw new Error("Your company's playbook couldn't be read just now. Try again in a moment.");
    return loaded.value;
  }).attach(server);

  // ---- Each order as a resource the user can attach: stockroom://orders/{order_no}.
  server.registerResource(
    "order",
    new ResourceTemplate("stockroom://orders/{order_no}", { list: undefined }),
    {
      title: "Order",
      description: "One of your company's orders, as plain text: date, customer, lines and total. Another company's order number reads as not found.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const orderNo = String(variables.order_no ?? "").toUpperCase();
      const result = ORDER_NO_PATTERN.test(orderNo) ? await withSales(caller, (query) => getOrder(query, caller.orgId, orderNo)) : null;
      if (result && !result.ok) throw new Error("The sales database couldn't be reached. Try again in a moment.");
      const order = result?.ok ? result.value : null;
      if (!order) throw new ResourceNotFoundError(uri.href, orderNotFound(orderNo));
      const text = [
        `${order.order_no}, ${order.order_date}`,
        `Customer: ${order.customer} <${order.customer_email}>, ${order.city}`,
        ...order.lines.map((l) => `${l.line_no}. ${l.quantity} x ${l.product} at ${l.unit_price} = ${l.amount}`),
        `Total: ${order.total}`,
      ].join("\n");
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text }] };
    },
  );

  // ---- A resource the user can attach: the schema as a Mermaid ER diagram.
  // It is the same for every company (structure only, no rows).
  server.registerResource(
    "sales-er-diagram",
    "stockroom://schema/er-diagram",
    {
      title: "Sales database ER diagram",
      description: "The normalized sales tables and how they link, as a Mermaid ER diagram. Structure only, no data.",
      mimeType: "text/plain",
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: SALES_ER_DIAGRAM }] }),
  );

  // ---- A prompt: a ready-made request the user picks from the client's menu.
  server.registerPrompt(
    "monthly_sales_review",
    {
      title: "Review one month's sales",
      description: "A short review of one month: revenue against the month before, top products, best customers and anything unusual.",
      argsSchema: z.object({
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use the form YYYY-MM, for example 2026-11.")
          .describe("The month to review, YYYY-MM."),
      }),
    },
    ({ month }) => ({
      description: `Review the sales for ${month}.`,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Review my company's sales for ${month} with the answer_business_question tool, using from and to for the ` +
              "first and last day of that month: monthly_revenue (include the month before, to compare), top_products and " +
              "top_customers with a limit of 5, and lapsed_customers with to set to the last day of the month. Write a short " +
              "review: revenue and orders against the month before, the top products and customers, and customers who " +
              "stopped ordering. If the month has no sales, say so and use describe_schema to say which months have data.",
          },
        },
      ],
    }),
  );

  return server;
}

/** The verified caller, put into authInfo by serveMcp. Without one, refuse to build a server at all. */
function callerOf(authInfo: AuthInfo | undefined): Identity {
  const caller = authInfo?.extra?.caller as Identity | undefined;
  if (!caller) throw new Error("An MCP request reached the server without a verified caller.");
  return caller;
}

// ---- CORS. Browser-based MCP clients (the MCP Inspector, for one) call these
// from another origin. They authenticate with a bearer token or a PKCE code,
// never a cookie, so allowing any origin exposes nothing. Everything that uses
// the sign-in cookie (/api/auth/* apart from the list below, and the pages)
// gets no CORS headers, so other sites can't read it.
const MCP_CORS = { exposeHeaders: "mcp-session-id, WWW-Authenticate" };
const PUBLIC_CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, MCP-Protocol-Version",
  "access-control-expose-headers": "WWW-Authenticate",
  "access-control-max-age": "86400",
};
const PUBLIC_OAUTH_PATHS = [/^\/\.well-known\//, new RegExp(`^${AUTH_BASE_PATH}/(?:oauth2/(?:token|register|revoke)|jwks)$`)];
const isPublicOAuthPath = (pathname: string) => PUBLIC_OAUTH_PATHS.some((pattern) => pattern.test(pathname));

function withHeaders(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
  return copy;
}

// Created once per Worker instance. It builds a fresh server for every request,
// for the caller that serveMcp verified.
const mcpHandler = createMcpHandler((ctx) => createServer(callerOf(ctx.authInfo)), { route: MCP_PATH, corsOptions: MCP_CORS });

// One Better Auth instance per copy of the Worker, built on first use. It holds
// configuration only (settings, plugins, the D1 binding), never a request's or a
// user's data: those live in D1 and Postgres. Building it costs about 3 to 6 ms of
// CPU, too much to repeat on every request under the free plan's 10 ms (NOTES.md).
let auth: Auth | undefined;
/** Better Auth, set up on first use from the Worker's bindings, vars and secrets. */
function getAuth(): Auth {
  auth ??= createAuth({ database: env.AUTH_DB, ...readAuthSettings(env) });
  return auth;
}

/** A JSON-RPC error with an HTTP status, for requests refused before they reach the MCP server. */
function jsonRpcError(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** /mcp: verify the token, look up the caller's role, then hand the request to the MCP server. */
function serveMcp(request: Request, auth: Auth): Promise<Response> {
  const protectedMcp = requireMcpAuth(
    auth,
    async (req, claims) => {
      let result: Awaited<ReturnType<typeof identityFor>>;
      try {
        result = await identityFor(env.AUTH_DB, claims);
      } catch {
        // The membership check couldn't run: refuse rather than guess, and say it's temporary.
        return jsonRpcError(503, "Your company membership couldn't be checked just now. Try again in a moment.");
      }
      if (!result.ok) return jsonRpcError(403, result.reason);
      const authInfo: AuthInfo = {
        token: req.headers.get("authorization")?.replace(/^\S+\s+/, "") ?? "",
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(auth.resource),
        extra: { caller: result.identity },
      };
      return mcpHandler.fetch(req, { authInfo });
    },
    // The token's audience must be exactly this server's /mcp URL.
    { resource: auth.resource },
  );
  return protectedMcp(request);
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") {
      return new Response("Stockroom sales MCP server (step 13). Connect an MCP client to /mcp; it will ask you to sign in.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (isPagePath(pathname) && request.method === "GET") return pageResponse(pathname);
    const asset = request.method === "GET" ? assetResponse(pathname) : null;
    if (asset) return asset;

    if (pathname === MCP_PATH) {
      // A browser's CORS preflight carries no token; the MCP handler answers it without running any tool.
      if (request.method === "OPTIONS") return mcpHandler.fetch(request);
      // The 401 and 403 answers come from the sign-in check, before the MCP handler adds its CORS
      // headers, so add them here too: a browser client must be able to read WWW-Authenticate.
      const response = await serveMcp(request, getAuth());
      return withHeaders(response, { "access-control-allow-origin": "*", "access-control-expose-headers": MCP_CORS.exposeHeaders });
    }
    if (isPublicOAuthPath(pathname)) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
      return withHeaders(await getAuth().handler(request), PUBLIC_CORS_HEADERS);
    }
    // Better Auth's cookie-based endpoints: sign-in, consent, companies, sessions.
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`)) return getAuth().handler(request);
    return new Response("Not found\n", { status: 404 });
  },

  /**
   * The queue consumer (step 12): order-import batches, and the dead-letter
   * queue's messages (batches that ran out of retries). Each message is acked
   * once handled, or retried later when the database or D1 didn't answer.
   */
  async queue(batch: MessageBatch<unknown>): Promise<void> {
    const dead = batch.queue.endsWith("-dlq");
    for (const message of batch.messages) {
      const result = dead ? await consumeDeadLetter(message.body) : await consumeImportMessage(message.body);
      const body = message.body as { import_id?: unknown; batch_no?: unknown };
      // Ids and outcomes only: never the rows, which hold customers' emails.
      console.log("import batch", { queue: batch.queue, import: String(body?.import_id ?? "?"), batch: Number(body?.batch_no ?? 0), attempt: message.attempts, outcome: result.outcome, note: result.note });
      if (result.outcome === "retry") message.retry({ delaySeconds: 10 });
      else message.ack();
    }
  },
} satisfies ExportedHandler<Env>;
