# Tenancy decision record: Stockroom sales server (step 07)

**Date:** December 5, 2026. **Status:** accepted. **Context:** Stockroom is signing many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment must serve them all, and a single leak between them would end Stockroom's business.

## The three isolation models

| | Shared schema with row-level security | Schema per tenant | Database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **What it is** | One set of tables; every row has `org_id`; policies and every query filter on it | One Postgres schema per company in a shared database (`acme.orders`, `bolt.orders`) | Each company gets its own database, or its own Neon project |
| **Isolation** | Logical. Holds if three things hold together: the token decides the company, one helper sets it per transaction, and the policies plus the `org_id` filter in every query apply. A bug in the policies or a role with `BYPASSRLS` exposes every company | Better: a query has to name the wrong schema to cross over, but the same roles usually reach every schema, so one bad `search_path` or grant crosses tenants | Strongest: separate data files and, in a separate project, separate credentials and compute. A query can't reach another company's database at all |
| **Cost** | Lowest: one database for everyone; Neon's free plan covers it | Low: still one database, but catalog bloat grows with every company (each has every table and index) | Highest: one more database per company, a Hyperdrive config each (10 per account on the free plan), and with Neon projects a compute each |
| **Migrations** | Run once | Run once per schema, in a loop; a failure half-way leaves companies on different versions | Run once per database, in a loop (`npm run db:migrate-all`), same risk, more connections |
| **Noisy neighbours** | One heavy company slows everyone: shared compute, connections and Hyperdrive limits | Same as shared: one compute | None between dedicated companies: each has its own compute (with separate Neon projects) |
| **Backups and restore** | One backup for all; restoring one company means extracting its rows | Per-schema dump is possible, restore is fiddly | Per company: Neon branches, point-in-time restore and deletion of one company's data are simple |
| **Compliance** | Hard to promise "your data never sits beside anyone else's"; data residency is per database, so all share one region | Same as shared | Easy to promise: its own database, region and keys; easy to hand over or delete |
| **Fits** | Many small companies on a shared plan | Rarely the right middle: most of the operational cost of per-tenant databases without their guarantees | A few large companies that pay for it and ask for it |

## Decision

- **Shared tier (the default): shared schema with row-level security**, exactly as built in step 6. Every business table has `org_id` in every key, row-level security enabled and forced with one policy on `app.tenant_id`, the Worker connects as `stockroom_app` (no `BYPASSRLS`), and every query also filters on `org_id = $1`.
- **Enterprise tier: a dedicated Neon database per company**, behind its own Hyperdrive config. The same migrations, the same role and the same policies run there too, so the code path is identical: the database changes, nothing else. For the demo the enterprise database lives on the same Neon branch as the shared one (`stockroom_enterprise` beside `neondb`), which already separates the data, credentials-by-database grants and migrations; a real enterprise customer would get its own Neon project for its own compute, region and backups, with only the Hyperdrive config changing.
- **Not schema per tenant**: it multiplies migrations like separate databases but keeps the shared compute and the shared roles, so it buys little isolation for its cost.
- **Tier lives with the company** in a `tenants` table in D1, beside the companies and memberships, so the request's one D1 lookup returns membership, role and tier together.

## Where the server touches company data, and how each gets the tenant

| Place | What it touches | How the tenant reaches it |
| --- | --- | --- |
| Every tool (sales, orders, settings, members) | Postgres rows | `TenantContext { orgId, userId, role, tier, requestId }` built once per request in `src/tenant.ts`; the router picks the database by tier; `forTenant` sets `app.tenant_id` |
| `list_company_members`, `invite_member`, `remove_member` | D1: members, invitations | the same context; queries filter on `organizationId = ctx.orgId`, and the admin check reads the role from D1 on this request |
| Company settings cache | Workers KV | `tenantKey(ctx, "settings")` = `org:<orgId>:settings`; nothing reads or writes KV without it |
| Resources (`stockroom://orders/{order_no}`) and prompts | Postgres rows | built per request around the context; an order number of another company reads as "not found" |
| Logs | error codes, tool names, the tenant id | never rows, SQL or connection strings |
| Durable Objects, queues, Workflows (later steps) | per-company state and messages | `tenantObjectName(ctx, ...)` and `TenantEnvelope { orgId, userId, requestId }`, defined now so later steps reuse them |

The company comes only from the verified token: the user picks it when connecting, and a token speaks for one company for its whole life. No tool, resource or prompt takes a company or user id as input, and there is no switch-company tool: `list_my_companies` says to reconnect to work in another company.

## Test results

From `npm test` (`test/tenancy/`), December 5, 2026: two companies, S on the shared tier and D on a dedicated database, each with its own data and an order only it has. Every attempt to cross over failed:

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

Seven deliberately planted bugs (a router that falls back to the shared database, an ignored tier, a cache key without the company, a member lookup without the company, a missing admin check, a query without its company filter, a company list across users) were each caught by this suite or by step 6's query check. Live on the deployed server, the same two-company check passed against both Neon databases (NOTES.md).
