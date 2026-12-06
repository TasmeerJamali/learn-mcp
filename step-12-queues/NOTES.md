# Step 12 notes: Background work with Queues

**Live MCP URL:** https://learn-mcp-step-12.tasmeerjamali.workers.dev/mcp

**Done when:** an admin hands Stockroom a CSV of past orders in the chat, gets an answer straight away, and the orders appear in the background; each row that can't be imported is reported with its reason, never guessed at; a retried batch never orders a row twice; and nothing an import does can land in another company.

## What changed from step 11

- **Two queues:** `learn-mcp-step-12-order-imports` and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`, both consumed by this same Worker (`wrangler.jsonc`).
- **Two tools:** `bulk_import_orders` (admins only) puts the rows on the queue and answers with an import id; `get_import_status` reports how one of the caller's own imports is going.
- **A queue consumer** (`src/imports.ts`, and `queue()` in `src/index.ts`) that turns each row into an order through `create_order`'s own code, or records why it can't.
- **Migration 0010:** `imports` and `import_rows`, with row-level security forced like every company table. The ER diagram resource draws them.
- `sample-import.csv`: 22 rows for the demo company, five of them deliberately bad.

## Queues in plain words (prompt 2)

From Cloudflare's Queues docs (https://developers.cloudflare.com/queues/, read Dec 6, 2026):

- **Producer:** code that puts messages on a queue. Here the `bulk_import_orders` tool, through the `ORDER_IMPORTS` binding (`send`, or `sendBatch` for several at once). Sending is quick: the tool answers before any row is imported.
- **Consumer:** code that receives the messages, here this Worker's `queue()` handler. The queue calls it in the background, outside any user's request.
- **Batching:** the queue hands the consumer several messages at once, up to `max_batch_size`, or whatever has arrived after `max_batch_timeout` seconds, whichever comes first.
- **At-least-once delivery:** every message is delivered, but possibly more than once (a consumer that crashes after writing but before acknowledging gets the same message again). So the consumer must be idempotent: handling a message twice must do what handling it once does.
- **Retries:** a message the consumer doesn't acknowledge (or explicitly retries) is delivered again later, up to `max_retries` times.
- **Dead-letter queue:** where a message goes when it runs out of retries, instead of being dropped. A dead-letter queue with no consumer keeps messages for four days, then deletes them; this one has a consumer, so a failed batch still ends its import.

## The plan

| Part | What it is |
| --- | --- |
| `bulk_import_orders` | Checks the header and size, records the import (`imports`), splits the rows into batches of 50 and sends them in one `sendBatch`, then answers with the import id |
| The message | `{ v: 1, envelope: { orgId, userId, requestId }, import_id, batch_no, rows: [{ row_no, order_date, customer_email, product, quantity }] }`: the step 7 tenant envelope, then the batch |
| The consumer | Checks the message, the company, the person and their role, then writes each row in the company's own transaction |
| Idempotency | Each row's key in `import_rows` is (company, import, row number), claimed in the same transaction as the row's order: a message delivered again finds its rows already recorded and orders none of them twice |
| `get_import_status` | Rows imported, failed (with reasons), waiting, and whether it has finished, for the caller's own imports only |

## The queues and their settings (prompt 3)

```bash
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
```

The step number in the names keeps a later step, which copies this config, from consuming this step's messages (a queue has one consumer). In `wrangler.jsonc` the Worker is the producer for `learn-mcp-step-12-order-imports` (binding `ORDER_IMPORTS`) and the consumer of both queues:

| Setting | Value | Why |
| --- | --- | --- |
| `max_batch_size` | 2 | Two messages (100 rows) per consumer call, so one call's work stays small |
| `max_batch_timeout` | 5 | A lone message waits at most 5 seconds for company |
| `max_retries` | 3 | A batch the database didn't answer for is tried 3 more times |
| `retry_delay` | 10 | ...10 seconds apart, giving a passing outage time to pass |
| `dead_letter_queue` | `...-order-imports-dlq` | Where a batch goes when its retries run out |
| DLQ consumer | `max_batch_size` 10 | Marks those batches' rows failed, so the import finishes |

## Sending the work (prompt 4)

- **Checks before anything is queued:** the first line must name exactly `order_date,customer_email,product,quantity` (any order, any case); at most 1,000 rows and 100,000 characters; at least one row. A row with the wrong number of values is kept and reported as failed, not guessed at.
- **Admins only:** the role read from D1 for this request (step 7); members get "403 Forbidden". The tool also counts against the per-user write limit (step 11).
- **Recorded first, then queued:** the import's row in Neon is written in the caller's transaction, then the batches are sent; if sending fails, the import is marked refused ("couldn't be queued, nothing was imported") and the tool says to try again.
- **Annotations:** not read-only, not destructive (it only adds orders), not idempotent (each call is a new import).

## Consuming it safely (prompt 5)

For each message, `consumeImportMessage`:

1. **Checks the message** against a schema; a malformed one is acknowledged and dropped (retrying it would never help).
2. **Reads the company and person from the envelope**, never from the rows, and finds the company's database with the step 7 tenants table (shared, or its dedicated database).
3. **Checks the import belongs to that company and that person:** it must exist in that company (row-level security and `org_id = $1` both say so) and have been started by that person. Otherwise nothing is written.
4. **Re-checks the person in D1:** still a member of that company, and still an admin. If not, the import is stopped, with the reason saved for `get_import_status`, and no row is written; later messages of that import are skipped.
5. **Writes each row inside the company's own transaction** (`forTenant`, row-level security on), each in its own savepoint: the row's checks (date, email, product, quantity); then its claim in `import_rows`; then the order, through `createOrder`, which looks the customer and product up in that company only and prices from the current list price. A row create_order refuses (an unknown customer or product) is rolled back to its savepoint and recorded as failed, with the reason.
6. **Recounts the import** from `import_rows` and finishes it when every row has an outcome.

**What retries and what doesn't:**

| Error | Retried? | Why |
| --- | --- | --- |
| The database or D1 didn't answer (timeout, connection refused) | Yes, up to 3 times, then the dead-letter queue | It may pass; the batch's transaction rolled back, so nothing is half done |
| A row's data (unknown customer or product, a bad date or quantity) | No: recorded as that row's failure | Trying again gives the same answer |
| A malformed message, an import that isn't the envelope's, a stopped import | No: acknowledged, nothing written | It can never succeed, and must not write |
| Anything unexpected | Yes, until the dead-letter queue | Bounded: after the retries its rows are marked failed |

**The dead-letter queue's consumer** (`consumeDeadLetter`) checks the import belongs to the envelope's company and person, marks the batch's rows that have no outcome yet as failed ("the database kept failing... import it again"), and recounts, so the import finishes instead of waiting forever. It writes no orders.

## Reporting (prompt 6)

`get_import_status` (`import_id`, or nothing for the latest) returns the counts, whether it has finished, the first 10 failed rows with their reasons, and a count of each kind of failure, and says how many more failed rows there are, so a large import's answer stays small. It reads only the caller's own imports: another company's, and another admin's in the same company, are "You have no import ...".

## Tenant isolation

- Every message carries the step 7 envelope; the consumer takes the company and the person from it, re-checks both (the import is theirs, and the person is still an admin there, read fresh from D1) before writing, and writes only through the company's own transaction, with row-level security forced.
- A message naming another company's import, or another person in the same company, writes nothing (tested: three such envelopes, no rows or orders anywhere).
- The import's rows hold customers' emails in transit, so the consumer logs only ids and outcomes.

## Resources

Its own Worker, D1 database (`learn-mcp-step-12-auth`, the account's 9th of 10), KV namespace and two queues. Like step 11, it uses step 10's databases through step 10's two Hyperdrive configs (the free plan's limit of 10 configs; 9 in use). Its migration 0010 only adds two tables, which steps 10 and 11 never use, so they keep working unchanged; but their own migration runners will now refuse that database (it holds a migration their folders don't have), so migrations for it run from this step's folder or a later one.

## Looking ahead: file uploads

Here the CSV travels as text inside the tool call, so it passes through the model's context, which is why it is capped at 100,000 characters. With MCP's File Uploads extension (an experimental draft in November 2026), `bulk_import_orders` would instead give the client an upload target: a pre-signed URL to Cloudflare R2, for a key under the company's own prefix (`org:<orgId>:imports/<import_id>.csv`), valid for a few minutes. The client would send the file there directly over HTTPS, and the tool's answer would carry the import id. The consumer would read the file from R2 under that same company prefix (still re-checking the envelope), so the file never passes through the model and could be far larger.

## Deploy and test (prompt 7)

What ran (Dec 6, 2026): the two queues created; migration 0010 on the step-10 branch's two databases and on step-10-dev's (with this step's runner); `npm run db:check-roles`: ok, 16 tables with company rows; a new D1 database with its 3 migrations; a new KV namespace; `npm run deploy` (the producer binding and both consumers); `BETTER_AUTH_SECRET` set.

Live check (Dec 6, 2026: two throwaway `@example.com` accounts, A seeded with the demo data; `.loop/e2e.mjs`, local only):

- `bulk_import_orders` with `sample-import.csv`: "Import ... started: 22 rows in 1 batch, running in the background", in 3.5 s.
- `get_import_status` every few seconds: queued with 22 waiting, until about 26 s later: done, 17 imported, 5 failed, 0 waiting.
- The failures, one of each kind: row 17 "No customer in your company has the email nobody.here@mail.example", row 18 "no product named Saffron 10g", row 19 "order_date 2026-11-31 isn't a date", row 20 "quantity zero isn't a whole number", row 21 "The row has 3 values; the header has 4".
- With no id, the same import (the latest). Company B asking for it: "You have no import ...".
- `list_orders` for Chenab Wholesale showed the two imported orders (rows 2 and 14), priced from the list prices.

**Prompts to try** in Claude and ChatGPT, as an admin of a company seeded with `npm run db:seed -- --org <id>`: paste `sample-import.csv` and say "Import these orders"; then "How's my import going?" until it says finished; then "Which rows failed, and why?"

**In the Cloudflare dashboard:** Storage & Databases, then Queues: `learn-mcp-step-12-order-imports` shows its messages, backlog, consumer and retries; `learn-mcp-step-12-order-imports-dlq` shows any batch that ran out of retries.

## How to run it

```bash
cd step-12-queues
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                  # owner strings for the dev databases, and TEST_POSTGRES_URL
npm run db:migrate-all                # ten migrations on every tenant database
npm test                              # needs TEST_POSTGRES_URL: a Postgres 17 with pgvector
npm run dev                           # local queues run too (Miniflare)
npm run deploy
```

## What I checked

- `npm run typecheck`: exit 0.
- `npm test`: 273 of 273 tests pass, exit 0: every earlier test (the migration, key, role-check, diagram and tool-list tests now count ten migrations, 16 company tables, the two new tables in the diagram and 24 tools), plus `test/imports.test.ts`: the CSV reader (quotes, commas and quotes inside fields, CRLF, a byte-order mark, the header in any order, every refusal), the row checks, batches of 50; the consumer fed exact batches (good and bad rows with their reasons, a message delivered twice ordering each row once, envelopes naming another company, another person or another admin of the same company writing nothing, a starter who lost the admin role stopping the import, the database not answering retrying the message and the dead-letter queue then finishing the import, a malformed message dropped); and through MCP with the local queue: 60 rows imported in the background with two failures reported, the latest import found without its id, nobody else's imports shown, a bad header and an oversize file refused before anything is queued, and members refused. The query check covers the five import queries.
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- `npm run test:widgets`: step 9's 20 widget tests still pass.
- Planted bugs (`.loop/mutate.cjs`, local only), each caught:

  | Planted bug | Caught by |
  | --- | --- |
  | The consumer acts for any person in the company, not only the import's starter | the "never writes into another company" test (another admin of the same company) |
  | The starter's role not re-checked before writing | the "no longer an admin" test |
  | A row ordered again when its message is delivered again | the "delivered again" test |
  | A bad row retries the whole message instead of being recorded | the good-and-bad-rows test and the MCP import |
  | The dead-letter queue never finishes the import | the retry and dead-letter test |
  | `get_import_status` shows any import in the company | "shows each person only their own imports" (another admin) |
  | The import lookup without the company filter | the query check |

## Known gaps

- One row is one order of one product; an order of several products would need a column naming the order, and batches that keep its rows together.
- An import can't be cancelled; an admin can stop one by losing the role, which is a blunt tool.
- The first batch of a live import waited about 20 seconds in the queue before its consumer ran: fine for background work, but status checks right after starting show it queued.

## Claude and ChatGPT

- `claude.png` (Dec 7, 2026): the same `sample-import.csv` (22 rows) queued with `bulk_import_orders`, a second import, so its 17 good rows were recorded again, then `get_import_status` until it finished: 17 imported, 5 failed with their reasons. Claude asked to approve each call; one status check was declined by mistake, and asked again, Claude found the import finished.
- `chatgpt.png` (Dec 7, 2026): `sample-import.csv` (22 rows) queued with `bulk_import_orders`, then `get_import_status` until it finished: 17 imported, 5 failed with their reasons. ChatGPT asked to approve the import first, and its classifier called the description's "confirm the file with the user first" an instruction to the model.

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
