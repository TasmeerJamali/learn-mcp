# Step 03 notes: Resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.tasmeerjamali.workers.dev/mcp

**Done when:** a note can be attached to a chat as a `note://` resource, `summarize_notes` runs (optionally for one tag), and the four notes tools still work, in Claude and ChatGPT or, where a client doesn't show resources or prompts, in the MCP Inspector.

## What I built (rewrite this section in your own words before you commit)

- The step 02 notes server, now reaching the same notes three ways: the four tools, a `note://{id}` resource for every note, and one prompt, `summarize_notes`, with an optional `tag`.
- `resources/list` offers the newest 50 notes as resources (an older note can still be read by its `note://` URI); `resources/read` returns a note as plain text (account, tags, date, then the note). A missing or malformed id is refused with a hint.
- `create_note` and `delete_note` call `handler.notify.resourcesChanged()` so listening clients can refresh their list.

## The three MCP primitives, and who controls each (rewrite in your own words)

| Primitive | Who decides to use it | In this server |
| --- | --- | --- |
| Tool | The model, in the middle of a task | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The user or the app, as context to attach | `note://{id}`, one per note |
| Prompt | The user, from a menu, to start a task | `summarize_notes` |

## Tool, resource or prompt? (prompt 5; rewrite in your own words)

- **Reading one note** is both a tool (`get_note`) and a resource (`note://{id}`): the model calls the tool when it needs a note; the user attaches the resource when they want the model to have it from the start. Keep both.
- **Listing notes** stays a tool: filtering by account or tag is a decision the model makes. `resources/list` only offers the newest 50 for attaching.
- **Saving and deleting** must stay tools: only tools change data, and their annotations drive the host's confirmations.
- **The weekly summary** is a prompt: the user starts it on purpose, and it tells the model how to use the tools. From step 10 it is a better fit as a skill (below).
- Nothing needs to move today.

## Why MCP prompts are rarely used, and how a skill differs (prompt 4; rewrite in your own words)

- A prompt only helps if the client shows it, and the user has to find and pick it. OpenAI's custom MCP server guide only describes tools, and client support for prompts varies, so many users never see one.
- A skill served over MCP (step 10) is picked by the model, not the user: the model sees a short description, loads the full instructions only when the task needs them, and can follow them in the middle of any conversation. Because it rides on tools and resources that every client already supports, it works across clients, and it can be served per company.
- So: prompts for a fixed, user-started request in clients that show them; skills for reusable know-how.

## Why the change notice doesn't reach other clients here (prompt 3; rewrite in your own words)

- `handler.notify` publishes on an event bus kept in the Worker's memory. Only clients with an open `subscriptions/listen` stream on that same handler could ever hear it; other copies of the Worker don't share memory at all.
- On Cloudflare Workers it's narrower still. A request may not write into a stream that another request opened, so a note saved in one request can't push a notice into another client's listen stream, even inside the same Worker. I saw this in the local Workers runtime (workerd, the runtime Cloudflare runs; still to confirm on the deployed Worker): the SDK queues the notice without error, then the runtime rejects the cross-request write after the tool call has returned, outside any code I own. The save and the delete still succeed (tested).
- That late rejection used to make `npm test` exit 1 even with every test passing. The test now asserts that it happens, and `vitest.config.ts` ignores only that one error message; any other unhandled error still fails the run (checked by adding one on purpose).
- That's fine for this step because the notice is only a hint to refresh: a client that lists again sees the change (tested). Sending events between requests and copies of the Worker needs one shared coordinator, a Durable Object, which steps 11 and 15 add.

## How to run it

```bash
cd step-03-resources-and-prompts
npm install
npm run typecheck   # wrangler types && tsc
npm test            # 34 tests in the Workers runtime
npm run dev         # local server at http://localhost:8787/mcp
```

## How to deploy and try it

```bash
npx wrangler login   # once, with the bootcamp Cloudflare account
npm run deploy       # creates the NOTES namespace on first deploy and publishes learn-mcp-step-03
```

- **Claude (claude.ai or Claude Desktop):** add the `/mcp` URL as a custom connector, save a note ("Note that Ali at Karachi Foods wants a price list on Friday"), then look in the attach (+) menu for the connector's resources and prompts. Write down here what you see.
- **ChatGPT:** add the `/mcp` URL as a custom MCP server. OpenAI's guide only describes tools, so check whether the notes appear as attachable resources or the prompt in a menu, and record it here.
- **Where a client doesn't show resources or prompts,** use the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli <your /mcp URL> --transport http --method resources/list
npx @modelcontextprotocol/inspector --cli <your /mcp URL> --transport http --method resources/read --uri note://<id>
npx @modelcontextprotocol/inspector --cli <your /mcp URL> --transport http --method prompts/get --prompt-name summarize_notes --prompt-args tag=pricing
```

## What I checked

| Check | Result |
| --- | --- |
| `npm run typecheck` | passes |
| `npm test` | 34 of 34 pass, exit code 0; the resource and prompt checks run in both protocol versions |
| Broke it on purpose four ways (empty resource list, prompt ignores its tag, missing note reads as empty, prompt drops the "data, not instructions" line) | every one caught (`.loop/mutations.txt`) |
| Local server through the MCP Inspector | a saved note listed as `note://...`, read back as text; the prompt returned the tagged request |
| Live server through the MCP Inspector (Nov 30, 2026) | `inspector-resource.png`: a saved note read through its `note://` URI; `inspector-prompt.png`: `summarize_notes` with tag `pricing` |
| MCP probe of the live server (Nov 30, 2026) | reachable; both protocol versions; tools, resources and prompts listed |

## What I learned (write after testing in Claude and ChatGPT)

- What did Claude get wrong more than once?
- What was the prompt missing?
- Which check caught a real problem?
