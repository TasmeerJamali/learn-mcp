# Step 07 notes: Multi-tenant MCP servers and databases

**Live MCP URL:** https://learn-mcp-step-07.tasmeerjamali.workers.dev/mcp

**Done when:** one deployment serves many small companies on a shared database and an enterprise company on its own database, each call carries one tenant context resolved from the token and the database, every company has its own settings and people, and a cross-tenant suite proves that no company can reach another's data by any route.

## What changed from step 06

- **`TENANCY.md`**: the three isolation models compared, the decision (shared schema with row-level security by default, a dedicated Neon database for an enterprise tier), every place the server touches company data, and the test results.
- **A tenant module** (`src/tenant.ts`): `TenantContext { orgId, userId, role, tier, database, requestId }`, resolved once per request in `src/identity.ts` with one D1 query (membership, role and tier together) and handed to every tool, resource and prompt. Helpers later steps reuse: `tenantKey(ctx, ...)` for KV keys, `tenantObjectName(ctx, ...)` for Durable Objects, and the `TenantEnvelope` type with `envelopeOf(ctx)` for queue messages, Workflow runs, tasks and events.
- **A tenant router** (`src/router.ts`): a `tenants` table in D1 (`organizationId`, `tier`, `databaseBinding`; no row means shared) names each company's Hyperdrive binding. `forTenant` asks the router for the connection; no tool knows which tier it serves. A binding the Worker doesn't have is refused, never replaced by the shared database.
- **Two tenant databases on the `step-07` branch**: `neondb` (shared) and `stockroom_enterprise` (dedicated), each behind its own Hyperdrive config (`HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, caching off, as `stockroom_app`). `npm run db:migrate-all` runs the same numbered migrations on every tenant database.
- **Company tools**: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only), `invite_member` and `remove_member` (admin only), plus `get_order` and the `stockroom://orders/{order_no}` resource.
- **Settings in Postgres, cached in KV**: `company_settings` (migration 0007, row-level security forced) holds currency, fiscal year start and a big-sale threshold; reads are cached under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, and an update clears that key after writing Postgres.
- Its own resources: Worker `learn-mcp-step-07`, D1 `learn-mcp-step-07-auth`, KV `learn-mcp-step-07-cache`, Neon branches `step-07` and `step-07-dev`, Hyperdrive configs `learn-mcp-step-07` and `learn-mcp-step-07-enterprise`.

## One tenant context per request (prompt 3)

1. `requireMcpAuth` checks the token's signature, issuer, audience and expiry.
2. `identityFor` takes the user and the company only from the verified token (the user chose the company when connecting; a token speaks for that one company for its whole life) and reads, in one D1 query, the user's membership and role in that company and the company's tier and database binding.
3. No membership: `403` before any tool runs. A removed member is refused on the very next call, with the token they already hold; a demoted admin loses the admin tools on the next call.
4. The context goes to `createServer(ctx)`; every handler closes over it. No tool, resource or prompt takes a company or user id, and an `org_id` slipped into a tool's arguments is ignored.

Membership decides which company's data a call may touch; the role decides what the call may do there. Book lesson 18.14's gap (a removed person's token working until it expires) is closed because membership is checked on every request, not only at sign-in.

## Shared and dedicated tenants (prompt 4)

| | Shared tier | Dedicated tier |
| --- | --- | --- |
| Database | `neondb` on `step-07` | `stockroom_enterprise` on `step-07` |
| Binding | `HYPERDRIVE` | `HYPERDRIVE_ENTERPRISE` |
| Kept apart by | row-level security plus `org_id` in every query | its own database, and the same row-level security and filters inside it |
| How a company gets there | the default (no `tenants` row) | `npm run tenant:set-tier -- --org <id> --tier dedicated --binding HYPERDRIVE_ENTERPRISE`, after its data is in that database |

The demo's dedicated database shares the branch's compute and its `stockroom_app` role (roles belong to the Postgres server, not to one database), which already gives it separate data, migrations and grants. A real enterprise customer would get its own Neon project for its own compute, region, backups and credentials; only its Hyperdrive config would change.

## Company settings, members and switching (prompt 5)

- **`list_my_companies`**: names, roles and tier of the companies the user belongs to, marking the one this connection works in, and how to switch: disconnect and connect again, choosing the company on the sign-in page. No tool changes the company a token speaks for.
- **`get_company_settings`** (any member) and **`update_company_settings`** (admin only): `currency` (one of PKR, USD, EUR, GBP, AED, SAR, CNY, INR), `fiscal_year_start` (1 to 12), `sales_threshold`. Only the given fields change. The reply also says which tier and which database answered, so a user can see where their company's data lives.
- **`invite_member`** and **`remove_member`** (admin only): Better Auth's organization endpoints expect a browser session, not the connector's OAuth token, so these write through Better Auth's database adapter inside the tenant context: the company is always the token's, and the caller's role was read from D1 on this request. An existing account is added at once; a new email gets an invitation that becomes a membership when that email signs up (the sign-up hook accepts it, within 7 days). Removing someone deletes their membership and their consents and refresh tokens for this company, so their next call is refused; an email outside the company gets the same answer as one that exists nowhere, and you can't remove yourself.
- **Optional per-company SSO (prompt 6): not built.** Step 4's sign-in (email and password) stays; linking one company's OIDC provider is left for a client that asks for it.

## Proving isolation (prompt 7)

`test/tenancy/` holds the cross-tenant suite; it runs with `npm test`. Two companies: S on the shared tier and D on the dedicated tier, each with the demo sales in its own database and an order only it has (SO-66001 in S, SO-77001 in D). Results are recorded in `TENANCY.md`.

| Attempt (company S against D, or D against S) | Result |
| --- | --- |
| Data placement: D's rows only in the dedicated database, S's only in the shared one | pass |
| Each company's tools answered by its own database (`get_company_settings` names it) | pass: `stockroom_test` for S, `stockroom_enterprise_test` for D |
| Guessed order id: S asks for D's SO-77001, D asks for S's SO-66001 | refused, with exactly the reply an order that exists nowhere gets |
| Guessed resource URI: S reads `stockroom://orders/SO-77001` | "not found", identical to a number that doesn't exist |
| KV keys: S changes its settings | S's cache entry changes, D's doesn't; every key in KV starts with `org:<orgId>:` |
| A query with its `WHERE` clause removed, as each company | only that company's rows: row-level security blocks the rest in both databases |
| Switching company: an `org_id` argument, choosing D's company while connecting, a token naming D's company | ignored, refused (4xx), refused (403) |
| A company routed to a binding the Worker doesn't have | an error, never the shared database |
| Access after removal: `remove_member`, then the removed person's next call with their old token | 403, and their refresh tokens for the company are gone |
| A demoted admin calling an admin tool with the same token | 403 |

**Planted bugs** (`.loop/mutate.cjs`, local only), each caught by the suite:

| Planted bug | Caught by |
| --- | --- |
| The router falls back to the shared database for a missing binding | the router test and the "never falls back" test |
| The tier is ignored (every company sent to the shared database) | data placement and "which database answered" tests |
| The settings cache key without the company | the KV test: S's change shows up for D |
| `remove_member` finding the person's membership in any company | "answers the same for someone in another company": that company would lose them |
| `update_company_settings` without the admin check | the demoted-admin test |
| `get_order` without `org_id` in its query (row-level security still hides it) | the query check (step 6's), with `get_order` now in it |
| `list_my_companies` listing other people's companies | the "shows only your own" tests |

All seven were caught; the step 6 matrix, query check and role check still pass on both databases.

## Deploy and test (prompt 8)

What ran, in order (Dec 5, 2026):

1. Neon: `step-07` from `step-06`, `step-07-dev` from `step-07`, and a `stockroom_enterprise` database on each. `npm run db:migrate-all` on both branches: the shared database got 0007, the enterprise one 0001 to 0007. `npm run db:check-roles` on all four databases: ok (11 tables with company rows each).
2. One `npm run --silent db:app-password` per branch, piped into both Hyperdrive configs on production (`learn-mcp-step-07` and `learn-mcp-step-07-enterprise`, caching disabled) and into `.env`'s two local stand-ins on dev, never shown.
3. D1 `learn-mcp-step-07-auth` with 0001 to 0003 (the `tenants` table), KV `learn-mcp-step-07-cache`, `npx wrangler deploy`, `npx wrangler secret put BETTER_AUTH_SECRET`.
4. Live: the probe got `401` with the sign-in metadata. A scripted check signed up two throwaway `@example.com` users through the real pages: company A stayed shared, company B was moved with `npm run tenant:set-tier`, each got the demo sales in its own database. `get_company_settings` answered `tier shared, database neondb` for A and `tier dedicated, database stockroom_enterprise` for B; B recorded SO-1203 in its own database, A asking for SO-1203 got "No order SO-1203 in your company"; A changed its currency to USD and B's stayed PKR.

**How to confirm which database each company's queries reached:** ask `get_company_settings`: it runs `SELECT current_database()` in the same transaction as the settings read and reports it with the tier. On Neon, `pg_stat_activity` on each database shows its own `Cloudflare Hyperdrive` connections.

After signing in through Claude or ChatGPT for the first time, give the new company the demo sales in its database (find its id with the query at the top of `scripts/seed-company.ts`), and move one of them to the dedicated tier if you want to see both:

```bash
OWNER_DATABASE_URL="<step-07 owner, neondb>" npm run db:seed -- --org <companyA>
OWNER_DATABASE_URL="<step-07 owner, stockroom_enterprise>" npm run db:seed -- --org <companyB>
npm run tenant:set-tier -- --org <companyB> --tier dedicated --binding HYPERDRIVE_ENTERPRISE
```

Prompts to try in Claude and ChatGPT, as two users in different companies:

1. "Show my company's settings and where its data lives." (shared for one, dedicated for the other)
2. "List my 3 newest orders." (each sees only its own)
3. As a member: "Change our currency to USD." (refused); as the admin: the same (saved).
4. "Show order SO-1203" in the company that doesn't have it (refused, exactly like a number that doesn't exist).
5. A user in two companies: "Which companies am I in?", then disconnect and connect again, choosing the other company on the sign-in page, and ask again: the picker works on the deployed server, and each connection answers for its own company.

## How to run it

```bash
cd step-07-multi-tenancy
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                  # owner strings for both dev databases, then
npm run db:migrate-all                # the same migrations on every tenant database
npm run --silent db:app-password      # pipe into .env's two CLOUDFLARE_HYPERDRIVE_* lines, never to a screen
npm run db:check-roles                # per database (set OWNER_DATABASE_URL to each)
npm run tenant:set-tier -- --org <companyId> --tier dedicated --binding HYPERDRIVE_ENTERPRISE --local
npm run dev                           # local Worker on http://localhost:8787
npm test                              # its own Postgres with both tenant databases; needs no Neon
npm run deploy
```

## What I checked

- `npm run typecheck`: exit 0.
- `npm test`: 191 of 191 tests pass, exit 0: every earlier test plus `test/tenancy/` (the cross-tenant suite, members and roles, and the tenant module's helpers), against a real Postgres 17 with both tenant databases and Neon's three roles.
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- Planted bugs: seven, all caught (above).
- Live, on both production databases (above), and the role check on all four Neon databases.

## Known gaps

- The dedicated database shares the branch's compute and role (above); a production enterprise tenant gets its own Neon project.
- Invitations are accepted at sign-up only: someone who already has an account is added at once instead, and there is no screen to decline.
- Per-company SSO (optional) is not built.

## Claude and ChatGPT

- `claude.png`: to add after testing (two users in different companies, each seeing only their own data, and a cross-company request refused).
- `chatgpt.png` (Dec 7, 2026): user A, on the shared tier (`neondb`), sees only their company's newest orders; asking for SO-1203, which belongs to a dedicated-tier company in `stockroom_enterprise`, gets "Order not found", the same answer as a number that doesn't exist.

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
