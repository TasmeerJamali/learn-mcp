/**
 * Step 01: Stockroom's first remote MCP server.
 *
 * Two lifetimes matter in this file:
 * - `handler` is created once, when the Worker starts (module scope).
 * - `createServer` runs for every request and builds a fresh McpServer.
 *
 * The MCP spec (2026-07-28) removed protocol sessions, so any copy of this
 * Worker may answer any request. Nothing about a request is kept in module
 * scope: if the McpServer were shared, one caller's request could see another
 * caller's state, and a busy Worker would mix them up.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const SERVER_INFO = { name: "stockroom-step-01", version: "1.0.0" };

/** Builds a new server with its tools. Called once per request. */
export function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to one person by name. Use this when the user asks you to greet, welcome or say hi to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "Give the name of the person to greet.")
          .max(100, "Names are limited to 100 characters.")
          // Any script is fine (Ayesha, عائشہ), but no control characters such as
          // newlines, which would let a "name" smuggle extra lines into the reply.
          .refine((value) => !/\p{Cc}/u.test(value), "Names can't contain control characters such as line breaks.")
          .describe('The name of the person to greet, for example "Ayesha".'),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return { content: [{ type: "text", text: greeting }], structuredContent: { greeting } };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        'Get the current date and time, optionally in an IANA time zone such as "Asia/Karachi" or "America/New_York". Without a time zone it answers in UTC.',
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe('An IANA time zone name, for example "Asia/Karachi". Leave it out for UTC.'),
      }),
      outputSchema: z.object({ timezone: z.string(), iso: z.string(), local: z.string() }),
      // Not idempotent: the answer changes every time it is called.
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "full", timeStyle: "long" }).format(now);
      } catch {
        // A recoverable error: the model reads this and can retry with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Try a name like "Asia/Karachi" or "Europe/London", or leave it out for UTC.`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: `It is ${local} (${zone}).` }],
        structuredContent: { timezone: zone, iso: now.toISOString(), local },
      };
    },
  );

  return server;
}

// Created once per Worker instance. It calls createServer() for every request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") return handler(request, env, ctx);
    if (pathname === "/") {
      return new Response("Stockroom MCP server (step 01). Connect an MCP client to /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
