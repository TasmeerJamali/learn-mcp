# Step 02 notes: Designing good tools

**Live MCP URL:** https://learn-mcp-step-02.tasmeerjamali.workers.dev/mcp

**Done when:** the four notes tools save, find, read and delete notes in Workers KV, the model picks the right one for each of the five test prompts in Claude and ChatGPT, and bad input gets a message the model can act on.

## What I built (rewrite this section in your own words before you commit)

- Four tools for sales reps' account notes: `list_notes`, `get_note`, `create_note`, `delete_note`.
- Notes live in a Workers KV namespace bound as `NOTES`, one key per note (`note:<id>`), with a short preview, the account, tags and date in the key's metadata, so listing never reads every note.
- Every tool returns a short text summary and structured content matching a declared output schema.
- A deliberately bad version of `create_note` (`src/examples/bad-create-note.ts`, never registered) and a comparison in `tool-design-comparison.md`.

## Choices I made (rewrite this section in your own words before you commit)

- **KV, not memory.** Cloudflare runs many copies of the Worker and starts or stops them at any time, so a note kept in a variable would vanish, or exist in one copy and not another. A test proves notes reach KV by reading KV directly; storing them in a `Map` instead fails five tests. KV is eventually consistent (up to a minute between regions), which is fine for notes; business data moves to Postgres in step 5.
- **Newest first without sorting.** A note's id counts down from the largest 13-digit timestamp, so newer notes sort first in KV's alphabetical listing.
- **Tight schemas with useful messages.** Accounts 1 to 100 characters, notes 1 to 2,000, tags from a fixed list of seven (at most five), ids in one exact format. A bad call fails straight away with what to do instead ("Get the id from list_notes").
- **Annotations match what each tool does.** `list_notes` and `get_note` are read-only; `create_note` writes but destroys nothing and isn't idempotent (two calls save two notes); `delete_note` is destructive but idempotent.
- **Recoverable errors.** A missing note comes back as a tool error that tells the model to call `list_notes`, never as a crash.
- **No pagination yet.** Notes move to Postgres in step 5, and step 6 adds real pagination. Until then `list_notes` returns up to 50 of the newest matching notes, searching the newest 1,000, and says which limit stopped it.
- **Descriptions describe, they don't command.** Each says what the tool does, what it returns and what it doesn't do. Anthropic's directory review treats instructions like "only use this when..." as prompt injection, so the confirmation before a delete comes from `destructiveHint`, not from the description.
- **Safe under eventual consistency.** `delete_note` always sends the delete, even when the note isn't visible yet in this region, so deleting twice is harmless. The descriptions say a note saved in the last minute may not show up yet.
- **Note text is data.** The read tools say note text is what a rep typed, not instructions, so text like "ignore previous instructions" stays a note.
- **KV's 1 KB metadata cap.** The preview is cut by bytes and by whole characters, so a long, emoji-filled note still fits; control characters other than line breaks and tabs are refused.

## How to run it

```bash
cd step-02-tool-design
npm install
npm run typecheck   # wrangler types && tsc
npm test            # 20 tests in the Workers runtime, with a local KV
npm run dev         # local server at http://localhost:8787/mcp, with a local KV
```

## How to deploy and connect it

```bash
npx wrangler login   # once, with the bootcamp Cloudflare account
npm run deploy       # creates the NOTES namespace on first deploy and publishes learn-mcp-step-02
```

Or create the namespace yourself first with `npx wrangler kv namespace create NOTES` and put its id in `wrangler.jsonc`. Then add the `/mcp` URL as a custom connector in claude.ai or Claude Desktop, and as a custom MCP server in ChatGPT.

## How Claude and ChatGPT use the annotations

The bootcamp's `build-mcp-server` skill (`references/tool-design.md`) says what hosts do with each hint: `readOnlyHint: true` means the host may run the tool without asking, `destructiveHint: true` brings up a confirmation, `idempotentHint: true` means the host may safely retry it, and `openWorldHint: true` means it reaches outside systems. Anthropic's directory review requires `readOnlyHint`, `destructiveHint` and `title` on every tool because they set auto-permissions in Claude. OpenAI's custom MCP server guide (developers.openai.com/api/docs/guides/custom-mcp-server) says ChatGPT respects `readOnlyHint`, treats any tool without it as a write action, and asks for confirmation before write actions by default; it doesn't mention `destructiveHint`. (Write here what Claude and ChatGPT actually did when you tried the delete prompt.)

## Five prompts to check the model picks the right tool

| Prompt | Right tool |
| --- | --- |
| "Note that I called Ali at Karachi Foods and he wants a price list on Friday." | `create_note`, account "Karachi Foods", tags call and pricing |
| "What have we noted about Karachi Foods?" | `list_notes` with account "Karachi Foods" |
| "Read me the full note about Ali's price list." | `list_notes`, then `get_note` with that note's id |
| "Show me all the complaints we've logged." | `list_notes` with tag "complaint" |
| "Delete the note about Ali's price list, it's done." | `list_notes` to find it, then `delete_note` (the host should ask first, because it's destructive) |

## What I checked

| Check | Result |
| --- | --- |
| `npm run typecheck` | passes |
| `npm test` | 20 of 20 pass, in both protocol versions |
| Broke it on purpose four ways (no `destructiveHint`, loose ids, throwing instead of a tool error, notes in memory) | every one caught (`.loop/mutations.txt`) |
| Local server with KV, through the MCP Inspector | a note saved and found by account |
| claude.ai, live (Nov 30, 2026) | Claude chose `create_note` to save and `list_notes` ("List account notes") to answer (`claude.png`, `claude-list-notes.png`) |
| ChatGPT developer mode, live (Nov 30, 2026) | ChatGPT chose `create_note`, then `list_notes`, then `get_note` for the full text (`chatgpt.png`) |

## What I learned (write after testing in Claude and ChatGPT)

- What did Claude get wrong more than once?
- What was the prompt missing?
- Which check caught a real problem?
