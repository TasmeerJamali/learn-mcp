/**
 * Step 05: Stockroom's sales data on Neon Postgres, behind sign-in.
 *
 * - /mcp needs an access token issued by this Worker's own OAuth server
 *   (Better Auth on D1, src/auth.ts). Without a valid one it answers 401 with a
 *   pointer to its protected-resource metadata, which is how Claude and
 *   ChatGPT find where to sign the user in.
 * - Each request gets a fresh McpServer built for one caller: the user and the
 *   company come from the verified token, the role from D1 (src/identity.ts).
 * - The business data lives in Neon Postgres, normalized to third normal form
 *   (db/migrations/). The tools only read it, through fixed SQL in
 *   src/sales.ts, inside a READ ONLY transaction (src/db.ts), and every query
 *   is scoped to the caller's company. The model never sends SQL.
 * - /api/auth/* and /.well-known/* are Better Auth's endpoints; /sign-in,
 *   /select-company and /consent are the pages people see while connecting.
 */
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { AUTH_BASE_PATH, createAuth, MCP_PATH, readAuthSettings, type Auth } from "./auth";
import { DatabaseError, readDatabaseUrl, readOnly, type Query } from "./db";
import { identityFor, listCompanyMembers, type Identity } from "./identity";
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

const SERVER_INFO = { name: "stockroom-sales", version: "5.0.0" };

/** A tool error the model can act on: what went wrong and what to do next. */
const toolError = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

/**
 * Runs read-only queries for one tool call. A database problem becomes a tool
 * error that says to try again, never a crash and never the error's details
 * (which can quote data); the details go to the Worker's log without row values.
 */
async function withSales<T>(work: (query: Query) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: ReturnType<typeof toolError> }> {
  let url: string;
  try {
    url = readDatabaseUrl(env);
  } catch (error) {
    console.error("sales database not configured", error instanceof Error ? error.message : error);
    return { ok: false, error: toolError("The sales database isn't set up on this server yet, so this can't be answered. Tell the user; trying again won't help.") };
  }
  try {
    return { ok: true, value: await readOnly(url, work) };
  } catch (error) {
    if (error instanceof DatabaseError) {
      return { ok: false, error: toolError(`${error.message} Nothing was changed. Try again in a moment.`) };
    }
    throw error;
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

const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].summary})`).join("; ");
const comparisonList = COMPARISON_NAMES.map((name) => `${name} (${COMPARISONS[name]})`).join("; ");

/**
 * Builds a server for one caller. Every tool, resource and prompt below closes
 * over `caller`, so there is no way for a request to reach another company's
 * data, and no tool takes a user, company or role as an argument.
 */
export function createServer(caller: Identity): McpServer {
  const server = new McpServer(SERVER_INFO);
  const readOnlyTool = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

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
      const result = await withSales((query) => describeSchema(query, caller.orgId));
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
      const result = await withSales((query) => answerQuestion(query, caller.orgId, { question, from, to, limit }));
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
      const result = await withSales((query) => compareDesigns(query, caller.orgId, comparison));
      if (!result.ok) return result.error;
      return { content: [{ type: "text", text: comparisonAsText(result.value) }], structuredContent: { ...result.value } };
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
      return new Response("Stockroom sales MCP server (step 05). Connect an MCP client to /mcp; it will ask you to sign in.\n", {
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
} satisfies ExportedHandler<Env>;
