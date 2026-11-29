# Step 01 notes: Hello World

**Live MCP URL:** https://learn-mcp-step-01.tasmeerjamali.workers.dev/mcp

**Done when:** `greet` and `get_time` answer from my deployed Worker in Claude and ChatGPT, and 20 concurrent `greet` calls each get back their own name.

## What I built (rewrite this section in your own words before you commit)

- A remote MCP server for Stockroom on Cloudflare Workers, at `/mcp`.
- `greet`: takes a required `name` and returns a greeting, as text and as structured content.
- `get_time`: takes an optional IANA time zone and returns the time there, or in UTC. An unknown zone comes back as an error that tells the model how to retry.

## Choices I made (rewrite this section in your own words before you commit)

- The handler is created once; it builds a fresh `McpServer` for every request, because the 2026-07-28 spec has no sessions and any copy of the Worker can answer any call.
- Both protocol versions work: new clients send their version with every request, older clients use the 2025 handshake.
- Inputs are tight: names are 1 to 100 characters with no line breaks (any script is fine), and both tools are marked read-only.
- Tests run in the Workers runtime with `@cloudflare/vitest-plugin`, the replacement for the deprecated `vitest-pool-workers`.

## How to run it

```bash
cd step-01-hello-world
npm install
npm run typecheck   # wrangler types && tsc
npm test            # 15 tests in the Workers runtime
npm run dev         # local server at http://localhost:8787/mcp
```

Check it with the MCP Inspector, in the browser (`npx @modelcontextprotocol/inspector`, then connect to `http://localhost:8787/mcp` with Streamable HTTP) or from the command line:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Ayesha
```

## How to deploy and connect it

```bash
npx wrangler login   # once, in the browser, with the bootcamp Cloudflare account
npm run deploy       # publishes learn-mcp-step-01 to *.workers.dev
```

- **claude.ai or Claude Desktop:** Settings, Connectors, Add custom connector, paste the `/mcp` URL. Try: "Use the Stockroom connector to greet Ayesha."
- **ChatGPT:** in ChatGPT Plugins, add a custom MCP server with the `/mcp` URL and no authentication. Try: "Use Stockroom to greet Ayesha, then tell me the time in Karachi."

## What I checked

| Check | Result |
| --- | --- |
| `npm run typecheck` | passes |
| `npm test` | 15 of 15 pass, in both protocol versions |
| Broke it on purpose: one shared `McpServer` | 2 tests fail, as they should |
| Broke it on purpose: no line-break check on names | 1 test fails, as it should |
| Wrong or missing `Host` header | refused with 403 (tested) |
| MCP Inspector command line | lists both tools; both answer |
| claude.ai, live (Nov 30, 2026) | Claude called `greet` for Ali through the connector (`claude.png`) |
| ChatGPT developer mode, live (Nov 30, 2026) | ChatGPT called `greet` and `get_time` for Asia/Karachi (`chatgpt.png`) |

## What I learned (write after testing in Claude and ChatGPT)

- What did Claude get wrong more than once?
- What was the prompt missing?
- Which check caught a real problem?
