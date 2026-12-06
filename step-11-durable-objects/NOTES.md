# Step 11 notes: Per-user state with Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.tasmeerjamali.workers.dev/mcp

**Done when:** a rep builds an order over several messages (a customer, then products, then more), sees it, and submits it as one order in Neon; nobody else (a colleague, another company) ever sees that draft; a draft left for a day is cleared on its own; and no user can make more than 20 changes in any minute, with an error that says when to try again.

## What changed from step 10

- **`UserState`, a Durable Object** (`src/user-state.ts`), one per signed-in user, named `org:<orgId>:user:<userId>` from the verified token. It holds the user's draft order and the times of their recent write-tool calls. SQLite-backed (the default for new classes, and the one the free plan includes), bound as `USER_STATE` with migration `v1` in `wrangler.jsonc`.
- **Four tools:** `add_to_draft`, `view_draft` (read-only), `clear_draft` and `submit_draft`. Names and emails are checked against the caller's own company as they are added (`src/draft.ts`); `submit_draft` records the order with the existing `create_order` logic.
- **A per-user rate limit** on every write tool, the nine that change something: `create_order`, `update_company_settings`, `invite_member`, `remove_member`, `add_policy_document`, `update_company_playbook`, `add_to_draft`, `clear_draft` and `submit_draft`.
- **An alarm** that clears a draft nobody touched for 24 hours.
- No Postgres migration. See "Resources" for the database this step uses.

## Durable Objects in plain words (prompt 2)

From Cloudflare's Durable Objects docs (https://developers.cloudflare.com/durable-objects/, read Dec 6, 2026):

- **Naming.** A Durable Object class can have any number of objects, each with a unique name. `idFromName(name)` always gives the same id for the same name, and every request for that id, from anywhere, reaches the one object with that id. Here the name is the company and the user, so each user has exactly one object.
- **Storage.** Each object has its own private storage (here SQLite-backed), which survives restarts and deploys. Nothing else can read it: other code reaches the object only by calling its methods.
- **Consistency.** An object runs in one place at a time, and its code runs one call at a time; another call can start only where the running one waits (an `await`). With the synchronous storage of SQLite-backed objects (`ctx.storage.kv`), a read and the write that follows it have no `await` between them, so nothing can come in between: twenty simultaneous calls take exactly the twenty places left, and no change to a draft is lost (see "A lost change, found by a test").
- **Alarms.** An object can set one timer for itself (`setAlarm`). When it is due, the runtime wakes the object (even if nothing else has called it) and runs its `alarm()` method; a failed alarm is retried.
- **When no requests arrive** the runtime evicts the object from memory after a short while. Its storage stays, costing nothing to run; the next request or a due alarm starts it again, as it was.

**The `/mcp` handler stays stateless.** It is still `createMcpHandler` (agents): each request builds the caller's server, answers, and is done, so any instance can serve any request. Only the small state that must be exact for one user lives in that user's object, and the handler calls it like any other service. The older `McpAgent` pattern made the MCP session itself a Durable Object (one per connection, the protocol state inside it), which tied every message of a session to one object and lost the state with the session. Here state belongs to the user, not to a connection: the draft survives new chats, reconnects and other clients, and nothing about the protocol is stored.

**The right place for each kind of state:** Durable Objects for small per-user state that must be exact (a draft, a counter); Neon for business records (the order, once submitted); KV for data that may be a little stale (company settings, step 7).

## The object, its name and its methods (prompt 3)

- `userStateName({ orgId, userId })` builds `org:<orgId>:user:<userId>` with step 7's `tenantObjectName`, which accepts only plain ids (no `:`), and both ids come from the verified token through the tenant context, never from a tool's input. A name taken from input would let a caller aim at another user's object, or another company's; a name without the company would let the same user id in two companies share one (tested: two companies, the same user id, two objects, separate drafts; and ids with a `:` are refused).
- The Worker gets the caller's object with `env.USER_STATE.get(env.USER_STATE.idFromName(userStateName(caller)), { locationHint: "enam" })`, and calls its methods over RPC: `hit`, `getDraft`, `addToDraft`, `clearDraft`, `beginSubmit`, `finishSubmit`, and the runtime's `alarm`.
- The object holds no rows from Neon: a draft is product names and quantities, and the prices and the order come from Postgres when it is submitted.

## The draft tools (prompt 4)

| Tool | What it does | Annotations |
| --- | --- | --- |
| `add_to_draft` | Sets the customer (by email) and date when given; adds products by exact name or code, adding up quantities of a product already on it; at most 20 products and 10,000 of each, as `create_order` allows | writes, not destructive, not idempotent (adding again adds more) |
| `view_draft` | The draft, priced at today's list prices, and when it will be cleared | read-only |
| `clear_draft` | Throws the draft away; nothing is ordered | destructive, idempotent |
| `submit_draft` | Records the draft with `create_order`'s own code: prices from the current list prices, the order and its lines saved together or not at all | writes, not destructive, not idempotent |

- **Checked as it is built.** `add_to_draft` looks each product up in the caller's own company (by name in any case, or by code) and stores its exact name; an email or product the company doesn't have is refused, and nothing is added.
- **Cleared only after the order is saved.** `submit_draft` first holds the draft in the object (`beginSubmit`), so a second submission at the same moment is refused and one draft can't become two orders. If the order is saved, the draft is cleared; if not (a product deleted since, for example), the draft is released unchanged, to fix and submit again. If the Worker stops mid-way, the hold ends after a minute.
- Both are tested: a submission that fails keeps the draft, and two simultaneous submissions record exactly one order.

## The rate limit (prompt 5)

- **At most 20 write-tool calls per user in any 60 seconds**, kept in the user's object as the times of their recent calls (a sliding window, so it is exact, not per calendar minute).
- **Every write tool checks it first,** before anything else: the nine above. Reads are never limited.
- **The error is recoverable and says when:** "Rate limit: you have made 20 changes in the last minute, the most Stockroom allows one user, so nothing was changed. Try again in 39 seconds." The seconds are when the oldest call in the window leaves it.
- **It fails closed:** if the object can't be reached, the write doesn't happen ("couldn't check your rate limit just now, so nothing was changed").
- **Proved with truly simultaneous calls:** 30 calls at once to one object let exactly 20 through, and the other 10 are told to wait 60 seconds; through MCP, 21 simultaneous `add_to_draft` calls let exactly 20 through, the draft shows exactly 20 added, and `create_order` and `update_company_settings` are then refused while `list_orders` still answers.

## A lost change, found by a test

The first version read and wrote the object's storage with the asynchronous `get` and `put`, relying on the runtime's input gate to keep each read-then-write whole. The MCP rate-limit test failed now and then: 20 calls accepted, but the draft held 17. A trace inside the object showed one instance, one call at a time, and a call reading the quantity as 6 just after the previous call had written 7, so a write had been lost, not raced. It never happened when the object was called directly, only on the MCP path, where each call also writes the rate-limit counter. Rather than depend on how the asynchronous layer buffers writes, every read-then-write now uses the synchronous API (`ctx.storage.kv`), with nothing awaited in between. A new test sends 21 simultaneous `add_to_draft` calls for each of six fresh users and requires each draft to hold exactly one addition per accepted call: it failed on the old code (a round kept 18 of 20) and passes on the new one, run after run (18 rounds of 21 calls without a loss, where about one round in five lost a change before).

## The alarm (prompt 6)

Every change to a draft sets the object's alarm for 24 hours later. When the alarm runs, a draft whose last change is a day old is deleted; a draft changed since gets a new alarm for a day after that change. Between requests and alarms the object isn't running at all: the runtime evicts it, its storage stays, and the alarm wakes it. Tested with the test runtime's `runDurableObjectAlarm`: an untouched draft is cleared, a recent one is kept and its alarm moved to a day after its last change.

## Resources

This step has its own Worker, D1 database (`learn-mcp-step-11-auth`) and KV namespace. It adds no Postgres migration, so it uses step 10's databases (the `step-10` branch of the `learn-mcp-2` Neon project) through step 10's two Hyperdrive configs: the Workers Free plan allows 10 Hyperdrive configs per account (https://developers.cloudflare.com/hyperdrive/platform/limits/, read Dec 6, 2026), and 9 were in use by steps 6 to 10. Its companies are its own (their ids come from its own D1), so nothing of step 10's is shown here, and step 10 is unchanged by it. Once graded steps' configs are deleted, a `step-11` branch with its own two configs can replace them (only the two ids in `wrangler.jsonc` change).

## Deploy and test (prompt 7)

What ran (Dec 6, 2026): a new D1 database with its 3 migrations; a new KV namespace; `npm run deploy` (the Durable Object class created by migration `v1`); `BETTER_AUTH_SECRET` set.

Live check (Dec 6, 2026: two throwaway `@example.com` accounts, A seeded with the demo data; `.loop/e2e.mjs`, local only, on the SDK's client):

1. `add_to_draft` with Khan General Store's email, then 10 "sugar 1kg", then 5 "GRC-103" and 2 Basmati Rice 5kg: the draft held 15 Sugar 1kg (one product, by name and by code) and 2 Basmati, estimated 7,270.
2. `view_draft` as a user of company B: "The draft is empty."
3. `submit_draft`: recorded SO-1204 for Khan General Store, total 7,270, "The draft is cleared"; `list_orders` showed it as Khan's newest order. Submitting again: "The draft is empty".
4. 21 simultaneous `add_to_draft` calls: 15 got through and 6 were stopped, because the 5 writes made earlier that minute counted too (20 in all): "Rate limit: you have made 20 changes in the last minute, the most Stockroom allows one user, so nothing was changed. Try again in 36 seconds." The draft held exactly 15 more Sugar 1kg.
5. Right after: `create_order` stopped the same way; `list_orders` (a read) answered; B's `clear_draft` worked (another user's limit).
6. After waiting the 36 seconds the error named, `clear_draft` worked again.

**Prompts to try** in Claude and ChatGPT (signed in to a company seeded with `npm run db:seed -- --org <id>`):

1. "Start an order for Khan General Store." Then, in later messages: "Add 10 bags of Sugar 1kg." "Also 2 Basmati Rice 5kg, and 5 more sugar." "What's on my draft?" "Submit it." (the draft persists across messages, then becomes one order)
2. "Clear my draft." / "What's on my draft?" in a new chat (it is per user, not per chat)
3. The rate limit: "Add 1 Sugar 1kg to my draft, 25 times, one call each." Clients that run "parallel" calls one after another let the window refill as they go, so ask for enough calls that the 21st arrives within the minute: 25 or 30. The error names the seconds to wait; ask again after that and it works.

**Where to see the object:** Cloudflare dashboard, Workers & Pages, `learn-mcp-step-11`, the **Durable Objects** tab (or Storage & Databases, Durable Objects): the `UserState` namespace, its objects, and their storage and alarms.

## How to run it

```bash
cd step-11-durable-objects
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                  # owner strings for the dev databases, and TEST_POSTGRES_URL
npm test                              # needs TEST_POSTGRES_URL: a Postgres 17 with pgvector
npm run dev                           # http://localhost:8787/mcp (Durable Objects run locally too)
npm run deploy
```

## What I checked

- `npm run typecheck`: exit 0.
- `npm test`: 256 of 256 tests pass, exit 0: every earlier test (the cross-tenant suite unchanged; the tool list now has 22 tools, the four new ones with their annotations), plus `test/user-state.test.ts`: the object's name (two companies, the same user id, two objects; ids with a `:` refused), 30 truly simultaneous calls to one object letting exactly 20 through, the sliding window to the millisecond, one user's limit not touching another's, the alarm (clears an untouched draft, keeps and re-arms a changed one), and through MCP as signed-in users: a draft built over several calls and submitted as one order in Neon, names checked against the caller's own company, a failed submission keeping the draft, two simultaneous submissions making one order, a draft nobody else sees, six bursts of 21 simultaneous calls losing nothing, and the 21st write in a minute stopped for every write tool while reads still work. The query check covers the draft's three queries.
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- `npm run test:widgets`: step 9's 20 widget tests still pass.
- Planted bugs (`.loop/mutate.cjs`, local only), each caught:

  | Planted bug | Caught by |
  | --- | --- |
  | The object named from the user alone (the same user id in two companies shares one) | the naming tests |
  | The limit off by one (21 a minute) | the simultaneous-calls, window and MCP tests |
  | The window never slides | the sliding-window test |
  | `create_order` without the rate-limit check | "stops the 21st write ... for every write tool" |
  | A failed submission clears the draft anyway | "keeps the draft when the order can't be saved" |
  | A second submit while the first is saving goes through | "one draft, one order, even when submitted twice at once" |
  | The alarm clears every draft, however recent | "keeps a draft that changed since" |

## Known gaps

- **Latency from far away.** Smart placement moves the Worker next to its databases only after it has seen enough traffic; until then, a call from Pakistan pays the ocean on every database round trip (live: about 1.8 s for `list_orders`, 3.5 s for `add_to_draft`, which makes two object calls and two short transactions). An object never moves once created, so the Worker creates each user's object in eastern North America (`locationHint: "enam"`), where placement settles the Worker beside the databases, rather than wherever that user's first call came from.
- The rate limit is per user. A company with many users can still make many writes in total; a per-company limit would be one more object per company.
- The draft can't remove a single line yet: `clear_draft` and start again.

## Claude and ChatGPT

- `claude.png` (Dec 7, 2026): a draft built over several messages (`clear_draft`, `add_to_draft`, `view_draft`) and submitted as SO-1240 (`submit_draft`), then the write limit. Claude runs one call at a time, about 8 s apart, so one chat alone stayed under 20 writes a minute (5 calls, none refused); with two more Claude chats writing as the same user at the same time, its 8th call was refused with the same rate-limit error. The test draft was cleared afterwards.
- `chatgpt.png` (Dec 7, 2026): a draft built over several messages (`add_to_draft`, `view_draft`) and submitted as SO-1222 (`submit_draft`), then the write limit. ChatGPT runs one app's calls about 5 s apart, so one chat alone stayed under 20 writes a minute; with a second chat writing as the same user at the same time, the 21st change in a minute was refused: "Rate limit: you have made 20 changes in the last minute, the most Stockroom allows one user, so nothing was changed. Try again in 13 seconds."

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
