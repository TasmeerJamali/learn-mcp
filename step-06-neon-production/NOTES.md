# Step 06 notes: Production data tools on Neon: Hyperdrive, writes and row-level security

**Live MCP URL:** https://learn-mcp-step-06.tasmeerjamali.workers.dev/mcp

**Done when:** staff can page through thousands of orders, get totals by month, product or customer, and record new orders from Claude or ChatGPT; the Worker reaches Neon only through Hyperdrive, as a role that can't change the schema or skip row-level security; and every business table has row-level security forced, so even a query with a bug can't show one company another company's rows.

## What changed from step 05

- **Hyperdrive in front of Neon.** The Worker holds no connection string: its `HYPERDRIVE` binding points at the Hyperdrive config `learn-mcp-step-06`, which keeps pooled connections to the `step-06` branch. The `DATABASE_URL` secret from step 05 is gone (it was never set on this Worker).
- **Two roles.** `neondb_owner` runs migrations, the seed and the role check; `stockroom_app` (new, from `db/migrations/0005_connector_role.sql`) is the only role the Worker uses.
- **Row-level security** on all ten tables that hold a company's rows (`db/migrations/0006_row_level_security.sql`), enabled and forced.
- **One `forTenant(ctx, fn)` helper** (`src/db.ts`) that every tool goes through.
- **Three new tools:** `list_orders` (filters, cursor pagination), `get_sales_summary` (totals by month, product or customer) and `create_order` (validated, one transaction, price copied from the catalog). The step 05 tools stay.
- Its own resources: Worker `learn-mcp-step-06`, D1 `learn-mcp-step-06-auth`, Neon branches `step-06` (production) and `step-06-dev` (from it), Hyperdrive config `learn-mcp-step-06`.

## Branches, roles and the connection

| What | Where |
| --- | --- |
| Production branch | `step-06`, made from `step-05` (so it starts with step 5's schema and data), migrations 0005 and 0006 applied |
| Dev branch | `step-06-dev`, made from `step-06`; local runs use it |
| Hyperdrive | `learn-mcp-step-06`: `stockroom_app` on `step-06`'s **direct** address (Hyperdrive pools by itself), **caching disabled** |
| Local | `.env` (git-ignored): `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (stockroom_app on the dev branch) for `wrangler dev`, and `OWNER_DATABASE_URL` for the `db:*` scripts |

**Two roles, and why the connector is made in SQL.** On Neon, `neondb_owner` is a member of `neon_superuser` and has `BYPASSRLS` (checked on Dec 5, 2026: `rolbypassrls = true`), and so does any role made in the console or the API. Row-level security never binds such a role, forced or not. So `stockroom_app` is created by a migration with `CREATE ROLE ... NOBYPASSRLS`, gets `SELECT, INSERT, UPDATE, DELETE` on the five business tables, `SELECT` on the imported spreadsheet, `USAGE` on the orders sequence (for new order ids), and nothing else: no access to `schema_migrations` or to the normalization's staging steps, no `CREATE` on any schema, and no `TRUNCATE`. Its password is set per branch by `npm run db:app-password`, which refuses to print to a terminal and pipes the connection string straight into Hyperdrive or `.env`.

**What pooling changes.** A Worker can't keep a connection between requests, so in step 05 every tool call paid for a new TCP connection, a TLS handshake and a password exchange with Neon. Hyperdrive keeps connections to Neon open near the database and lends one per transaction; the Worker's own connection only reaches Hyperdrive, inside Cloudflare. The pool runs in transaction mode, which is why the company is set with `set_config(..., true)` inside each transaction: a pooled connection is reset before it is lent again, and a transaction-scoped setting never outlives its transaction anyway.

**Why query caching is off** (`wrangler hyperdrive get` shows `caching: { disabled: true }`). Hyperdrive's cache keys a result on the SQL text and its parameters. It can't see the company that `set_config` chose for the transaction, so a cached answer computed for one company could be handed to another. Every query also passes the company as `$1`, which would make the keys differ, but a cache that can't see the tenant has no place in front of company data.

## forTenant: one transaction per tool call, for one company

```text
BEGIN [READ ONLY]                      read-only for every tool except create_order
SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', '3s', true)
... the tool's fixed queries, each with org_id = $1 too ...
COMMIT
```

- `$1` is the company from the verified token (`src/identity.ts`), passed as a parameter, never pasted into SQL and never taken from tool input.
- The final `true` keeps the setting inside the transaction. After `COMMIT` the connection sees nothing; a test runs 200 transactions on one shared connection, alternating companies, and checks that between them it sees no rows.
- A query that runs without a company sees nothing: `current_setting('app.tenant_id', true)` is null and `org_id = null` is never true. Row-level security fails closed.
- 5 s to connect (Neon waking up) and 3 s per statement. A timeout answers "The sales database didn't answer in time. It may be waking up. Try again in a few seconds."; an input mistake found mid-transaction (an unknown customer) rolls everything back and says how to fix the call.
- Logs carry only an error's code, never its message (which can quote rows), the SQL or a connection string.

## Row-level security (prompt 6)

Every table with an `org_id` column (`categories`, `customers`, `products`, `orders`, `order_items` and the five `staging` tables) has:

```sql
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- The policy has no `TO` clause, so it applies to every role. `USING` decides which rows a query can see, update or delete; `WITH CHECK` refuses a new or changed row for another company.
- `FORCE` applies the policies to the table's owner too. Neon's owner skips them anyway (`BYPASSRLS`), but the scripts that run as the owner set the company like the Worker does, and the tests run them as an owner *without* `BYPASSRLS` to prove it: the seed reads the demo company's rows as the demo company into temporary tables, then writes them as the target company.

**The gaps from lesson 19.10, closed:**

| Gap | What this server does |
| --- | --- |
| Unique and foreign-key checks run across companies | every key includes `org_id` (step 05), so a collision or a dangling pointer can only involve the same company |
| "Not found" differs for "elsewhere" and "nowhere" | `create_order` answers exactly the same for another company's customer or product as for one that doesn't exist; the matrix compares the two replies |
| Roles and functions that skip policies | `stockroom_app` has no `BYPASSRLS`, isn't a superuser and inherits from no role that is; there are no `SECURITY DEFINER` functions, no views and no materialized views it can read (the role check fails if one appears) |
| `TRUNCATE` ignores row-level security | neither `stockroom_app` nor the owner has the `TRUNCATE` right |
| SQL written by the model | none: fixed SQL, every value a parameter, the company first |
| Rows in logs and errors | logs hold an error's code only; tool errors are fixed sentences |
| Timing | accepted at this size, as in the book |

`npm run db:check-roles` reads all of this from the database itself and exits 1 on any problem. On both Neon branches (Dec 5, 2026): `stockroom_app: superuser false, bypassrls false, inherits a bypass false`, 10 tables with company rows, `ok`.

## The new tools (prompts 4 and 5)

- **`list_orders`**: newest first, filtered by period, customer (part of a name or email) or product (orders that include it), `page_size` 1 to 50. Each page carries an opaque `next_cursor` (the last order's date and id); the next page continues strictly after it, so orders are never repeated or skipped. `%` and `_` in a filter are plain characters, and a cursor the server didn't hand out is refused.
- **`get_sales_summary`**: the period's orders, units and revenue, then one row per month (all of them) or per product or customer (the top ones). It reuses the `monthly_revenue`, `top_products` and `top_customers` queries behind `answer_business_question`.
- **`create_order`**: the customer by email, products by exact name, 1 to 20 lines, quantities 1 to 10,000, a date that isn't in the future. Inside one read-write transaction it looks up the customer and products, takes the next order id, inserts the order and its lines, and copies each product's current `list_price` into `unit_price` inside the `INSERT`: the model never sets a price (a `unit_price` it sends is ignored). An unknown customer or product, or a product listed twice, saves nothing and says what to check, with similar product names when there are some. Annotations: `readOnlyHint: false`, `destructiveHint: false` (it only adds), `idempotentHint: false` (two calls record two orders), and the description tells the model to confirm with the user first.

## Proving the data stays apart (prompt 6, lesson 19.12)

**The data matrix** (`test/matrix.test.ts`): two companies with the demo sales, and B with a customer, a product and an order of its own, so any leak shows up by name.

1. Every readable table, as `stockroom_app`: with no company set, 0 rows; with A set, all of A's rows and none of B's. The staging steps and `schema_migrations` are refused outright.
2. Writes that must be refused: A inserting a row for B, A moving its own row into B, A updating or deleting B's rows (0 rows changed), an A order line pointing at B's product (foreign key), `TRUNCATE`, `CREATE TABLE` and disabling row-level security.
3. One shared connection, 200 transactions alternating A and B: each sees only its own company, and between transactions nothing.
4. The roles: `rolbypassrls` is false for `stockroom_app`, and the role check passes.
5. Through the tools: fourteen calls covering every tool as A contain nothing of B's; B's customer and product get exactly the same "not found" as ones that exist nowhere; 20 pairs of A and B calls at once each get their own company's answer.

**The query check** (`test/query-check.test.ts`): every read the tools make (all ten questions, for all time and for one month, `describe_schema`, all five comparisons, `list_orders` with each filter, `get_sales_summary` by each grouping) runs twice for A: as the Worker does, and as a role that skips row-level security with the same company set. The answers must be identical, and `create_order`'s lookups must still refuse B's customer and product with the policies out of the way. A second check reads the SQL itself: every tool query contains `org_id = $1` and every join matches `org_id`.

**Planted bugs** (`.loop/mutate.cjs`, local only): each planted on its own, the named tests run, then removed.

| Planted bug | Data matrix | Query check | Other checks |
| --- | --- | --- | --- |
| **1. A policy whose `WITH CHECK` is `true`** (README) | **caught**: A could insert a customer for B | | the role check (a write policy that doesn't test the company) |
| **2. A query outside `forTenant`** (README: `list_orders` on its own connection, no company set) | **caught**: A's own orders vanish (row-level security fails closed) | | |
| **3. A tool query with no `org_id` in its `WHERE`** (README: `top_customers`) | **missed**, as the README predicts: the policies still hide B's rows, so every answer looks right | **caught**: with the policies skipped, B's customers appear in A's ranking; the SQL scan also flags the missing `org_id = $1` | |
| One table without `FORCE` | | | the role check |
| The Worker connecting as the owner | | | the `forTenant` test (`current_user` must be `stockroom_app`) |
| `stockroom_app` allowed to `TRUNCATE` | caught (`TRUNCATE` must be refused) | | the role check |
| The company never set in `forTenant` | caught | | the `forTenant` tests |
| Reads not `READ ONLY` | | | the `forTenant` test (a write must be refused) |
| No statement timeout | | | the `forTenant` test (a 5 s query must stop at 3 s) |
| `create_order` looking up the customer without `org_id` | | caught (with the policies skipped, B's customer is found) | |
| `%` and `_` in filters acting as wildcards | | | the `list_orders` test |
| Cursors accepted without checking | | | the `list_orders` test |

**Which check catches which bug, in one line each:** the data matrix proves the *database* keeps companies apart (policies, forced RLS, keys, roles, one connection shared by two companies), so it catches broken policies and queries that run without a company, but it can't see a query that relies on the policies alone. The query check proves *every query* names the company itself, by skipping the policies and expecting the same answer. The role check proves *nothing can step around* the policies. Each needs the others.

## Deploy and test (prompt 7)

What ran, in order (Dec 5, 2026):

1. Neon: `step-06` from `step-05`, `step-06-dev` from `step-06`. `npm run db:migrate` as the owner on both branches: 0005 and 0006 applied. `npm run db:check-roles` on both: ok.
2. `npm run --silent db:app-password` on each branch, piped straight into `.env` (dev) and into `wrangler hyperdrive create learn-mcp-step-06 --caching-disabled` (production), so the password was never shown or stored anywhere else. `wrangler hyperdrive get` shows user `stockroom_app`, the direct host and `caching: { disabled: true }`.
3. D1 `learn-mcp-step-06-auth` (eastern North America) with the auth migrations; `npx wrangler deploy`; `npx wrangler secret put BETTER_AUTH_SECRET`. The Worker's only secret is `BETTER_AUTH_SECRET`: no `DATABASE_URL`.
4. Live checks: the probe got `401` with the sign-in metadata, PKCE, dynamic registration and client ID metadata documents. A scripted connection signed up a throwaway `@example.com` user, got the demo sales seeded into its company, and called every tool: `list_orders` paged, `get_sales_summary` totalled September to November (48 orders, revenue 1,062,386), `create_order` recorded SO-1203 at the catalog prices (12 x Sugar 1kg at 158, 2 x Black Tea 950g at 1,650), which `list_orders` then showed first, and an unknown customer was refused. Each call took about 0.7 s from Karachi (step 05, without Hyperdrive: 1.5 to 4 s).

**How to confirm the requests went through Hyperdrive:** on the branch, as the owner,

```sql
SELECT usename, application_name, state, count(*) FROM pg_stat_activity
WHERE datname = current_database() GROUP BY 1, 2, 3;
```

Right after the live check it showed four `stockroom_app` connections named **Cloudflare Hyperdrive**, idle in its pool, and none from anywhere else; Hyperdrive's own page in the Cloudflare dashboard counts the queries. The Worker has no other way in: no connection string, no other role.

After signing in through Claude or ChatGPT for the first time, give the new company the demo sales (find its id with the query at the top of `scripts/seed-company.ts`):

```bash
OWNER_DATABASE_URL="<step-06 owner connection string>" npm run db:seed -- --org <companyId>
```

Prompts to try in Claude and ChatGPT:

1. "Show me my 5 most recent orders, then the next 5."
2. "Show only the orders from Khan General Store in 2026, one page at a time."
3. "What were my sales by month from September to November 2026? Which product sold the most in November?"
4. "Record an order for Sea Breeze Mart (seabreeze@mail.example): 12 Sugar 1kg and 2 Black Tea 950g." Then "Show my newest order."
5. "Record an order for nobody@nowhere.example" (refused, nothing saved).

## How to run it

```bash
cd step-06-neon-production
npm install
cp .dev.vars.example .dev.vars     # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                # the dev branch: owner string, then
npm run db:migrate                  # migrations as the owner
npm run --silent db:app-password    # pipe its output into .env's first line, never to a screen
npm run db:check-roles              # exits 1 if anything can step around row-level security
npm run dev                         # local Worker on http://localhost:8787, as stockroom_app on the dev branch
npm test                            # starts its own Postgres with the same three roles; needs no Neon
npm run typecheck
npm run deploy
```

## What I checked

- `npm run typecheck`: exit 0.
- `npm test`: 165 of 165 tests pass, exit 0, against a real Postgres 17 with the same three roles as a Neon branch (a superuser, an owner, `stockroom_app`), started and removed by the test run.
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- The data matrix, the query check and the role check (above), plus: `forTenant` (the role, the company, read-only, a 3 s timeout, a dropped connection, a dead address, connections closed, an input error rolling everything back), the new tools (pages cover every order exactly once in order, filters, wildcards, bad cursors, totals that match the spreadsheet, an order saved whole or not at all, at catalog prices, and kept at its price after the catalog changes), and every step 05 test.
- The seed and the anomaly demo run as an owner without `BYPASSRLS`, under forced row-level security.
- Planted bugs: twelve, each caught by the check meant to catch it (table above), and the third one missed by the matrix exactly as the README predicts.
- On Neon itself (Dec 5, 2026): `db:check-roles` ok on both branches, and as `stockroom_app` on the dev branch: no company set sees 0 customers, the demo company sees its 18 and nothing else, a write for another company is refused by the policy, the setting is empty after the transaction, and `TRUNCATE` and `CREATE TABLE` are refused.

## Known gaps

- The role check, the matrix and the query check run on every test run and `db:check-roles` runs against Neon, but nothing yet runs them automatically before a deploy (step 18 adds a deploy pipeline).
- `create_order` has no idempotency key: if a client retries after a timeout, the order could be recorded twice. Its description tells the model to confirm first.
- Hyperdrive's free plan allows 100,000 queries a day; past that, queries fail until 00:00 UTC.

## Claude and ChatGPT

- `claude.png` (Dec 7, 2026): Claude pages through the orders with `list_orders` (5, then the next 5 with the cursor), records SO-1205 for Khan General Store with `create_order` (total 4,880), then finds it again with `list_orders`.
- `chatgpt.png` (Dec 7, 2026): `list_orders` pages through the orders (5, then the next 5 via `next_cursor`), then `create_order` records SO-1204 (ChatGPT asked to approve the write first).

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
