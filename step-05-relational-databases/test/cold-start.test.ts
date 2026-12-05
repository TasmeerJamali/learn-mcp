import { describe, expect, it } from "vitest";
import { connectUser, MCP_URL, mcpClient, ORIGIN, workerFetch } from "./helpers";

// The Worker builds Better Auth once and reuses it. On Workers, a promise one
// request starts and another request waits on can hang if the first request ends
// first, and that is most likely right after a cold start, when many requests
// arrive together and Better Auth is still setting up. This file runs first
// thing in a fresh Worker and sends everything at once.
describe("a cold Worker hit by many requests at once", () => {
  it("serves discovery, sign-ups and database-backed tool calls in parallel without hanging", { timeout: 60_000 }, async () => {
    const discovery = Array.from({ length: 6 }, (_, i) =>
      workerFetch(
        i % 2 ? `${ORIGIN}/.well-known/oauth-protected-resource/mcp` : `${ORIGIN}/.well-known/oauth-authorization-server/api/auth`,
      ).then((r) => r.status),
    );
    const unauthenticated = Array.from({ length: 4 }, () =>
      workerFetch(MCP_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }).then((r) => r.status),
    );
    const connections = Array.from({ length: 6 }, async (_, i) => {
      const { accessToken } = await connectUser({ name: `Parallel ${i}` });
      const client = await mcpClient(accessToken);
      const answered = await client.callTool({ name: "answer_business_question", arguments: { question: "monthly_revenue" } });
      await client.close();
      return answered.isError ? "error" : "answered";
    });

    expect(await Promise.all(discovery)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(await Promise.all(unauthenticated)).toEqual([401, 401, 401, 401]);
    expect(await Promise.all(connections)).toEqual(Array(6).fill("answered"));
  });
});
