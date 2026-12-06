# Step 13 notes: Durable jobs with Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.tasmeerjamali.workers.dev/mcp

**Done when:** a user asks for a year-end sales report and gets a run id at once; the report builds in the background from all of that year's orders, surviving a crash or a failing step; anyone in the company can check on it; it is published only when an admin approves it, and only if, at that moment, the approver is still an admin and the starter still a member; and no other company can see or approve it.

## What changed from step 12

- **The `generate_sales_report` Workflow** (`src/sales-report.ts`), defined and bound in this same Worker (`SALES_REPORT`, `wrangler.jsonc`).
- **Three tools:** `start_sales_report` (returns a run id), `get_report_status` (the stage, the step, any error, and a short summary once built) and `approve_report` (admins only; sends the approval event).
- **Migration 0011:** `sales_reports`, one row per run: who started it, its stage and current step, the report, and its approval, with row-level security forced.
- Its own queues (`learn-mcp-step-13-order-imports` and its dead-letter queue), so step 12's import feature, copied here, never takes step 12's messages.

## Workflows in plain words (prompt 2)

From Cloudflare's Workflows docs (https://developers.cloudflare.com/workflows/, read Dec 6, 2026):

- **Durable execution:** a run is a series of steps, and the engine saves each step's result as it finishes. If the Worker stops (a deploy, a crash, a machine restart), the run starts again from the top of `run()`, but every step that already finished returns its saved result at once instead of running again, so the run carries on where it was.
- **Steps (`step.do`):** a named piece of work. Its result must be small and serializable, because it is saved. Because a step can run more than once (a retry, or a crash before its result was saved), each step must be safe to repeat.
- **Retries:** a step that throws is retried on its own, with its own limit, delay and backoff (here 3 retries, 5 seconds apart, doubling), without running the steps before it again. When the retries run out, the run ends as errored, with the error.
- **`step.sleep`:** a pause of minutes or days that uses no CPU: the run is saved and woken later.
- **`step.waitForEvent`:** a pause until someone sends the run an event of a given type (`instance.sendEvent`), or a timeout passes. Like a sleep, nothing runs while it waits.

## The plan, and why each step is safe to repeat (prompts 2 and 3)

| Step | What it does | What it saves | Safe to repeat because |
| --- | --- | --- | --- |
| `find the company's database` | Reads the company's tier from the step 7 tenants table (D1) | The Hyperdrive binding's name | It only reads |
| `read orders, page N` | Reads the next 500 order lines of the year, in the company's own transaction, and notes its progress on the run's row | The page's sums (by month, product and customer, money in paisa) and where the next page starts | Reading the same page again gives the same lines; the progress note sets the same values |
| `compute the totals` | Adds the pages up: every month of the year, the top ten products and customers | The report (small) | Pure arithmetic on saved results |
| `save the report` | Writes the report to the run's own row and moves it to "awaiting approval" | `{ saved: true }` | It updates the run's single row (`org_id`, `run_id`): saving twice writes the same report |
| `wait for approval` | `step.waitForEvent("approve")`, 2 days at most | The event | Waiting has no side effect |
| `publish` | Re-checks rights in D1, then publishes or refuses | The outcome | The update only moves a run that is still awaiting approval; a second time changes nothing |

- **Orders are counted on their first line**, so an order whose lines fall on two pages counts once; money is summed in paisa, so adding pages never drifts. A test reads a year in pages of 40 lines and gets exactly what one query over the whole year gives.
- **The run's params are the tenant envelope and the year.** Every step's queries run through the step 7 router (`forTenant`, with the company's own database and row-level security), with the company from the envelope.
- **A year of more than 100,000 lines** (200 pages) is reported as cut short (`complete: false`), not silently.

## The tools (prompt 4)

| Tool | Who | What it does | Annotations |
| --- | --- | --- | --- |
| `start_sales_report` | any member | Records the run in `sales_reports` (in the caller's transaction), then creates the Workflow run with the envelope and the year, and answers with the run id | writes, not destructive, not idempotent |
| `get_report_status` | any member | The run's stage, current step, the Workflow's own status and any error, and once built, a short summary (totals, best month, top three products and customers) | read-only |
| `approve_report` | admins | Checks the run is the company's and awaiting approval, then sends it the `approve` event, with the approver's id | writes, not destructive, idempotent (an approved report is already published) |

Each tool finds the run in `sales_reports` in the caller's own transaction first, so another company's run id is "Your company has no report run ..." whether or not it exists. `get_report_status` without an id shows the caller's latest run.

## Waiting for approval (prompt 5)

- After `save the report`, the run waits for an `approve` event for up to 2 days (free-plan runs keep their state for 3 days). While it waits, the run isn't running at all: its state is saved, it uses no CPU, and it costs nothing; the event, or the timeout, wakes it.
- `approve_report` sends the event only for an admin of the run's company (the role read from D1 for that request) and only while the run awaits approval.
- **Right before publishing,** the `publish` step reads both people again from D1: the approver must still be an admin of the company, and the starter still a member. If either has lost the right, the run ends as refused with the reason, and the report isn't published. Tested both ways.
- If nobody approves in time, the run marks the report expired and ends.

## Tenant isolation

- Every run carries the tenant envelope as its params, and every step's queries use it, through the company's own transaction.
- `get_report_status` and `approve_report` look the run up in the caller's company first: another company's run can't be seen or approved (tested through MCP), and the query check reruns the lookups with row-level security off.
- Approval is checked twice: by role when the event is sent, and again, fresh from D1, in the step that publishes.

## Resources

Its own Worker, D1 database (`learn-mcp-step-13-auth`: the account's 10th, the free plan's last), KV namespace, two queues and the Workflow. Like steps 11 and 12 it uses step 10's databases through step 10's two Hyperdrive configs (the free plan allows 10 configs; 9 in use); its migration 0011 only adds a table. Migrations for that database now run from this step's folder.

## Deploy and test (prompt 6)

What ran (Dec 6, 2026): its queues created; migration 0011 on the step-10 branch's databases and step-10-dev's; `npm run db:check-roles`: ok, 17 tables with company rows; a new D1 database with its 3 migrations; a new KV namespace; `npm run deploy` (the Workflow bound as `SALES_REPORT`); `BETTER_AUTH_SECRET` set.

Live check (Dec 6, 2026: two throwaway `@example.com` accounts, A seeded with the demo data; `.loop/e2e.mjs`, local only):

- `start_sales_report` for 2026 answered in 3.6 s with the run id.
- `get_report_status`: "starting" (the run queued), then running, and 13 s after starting, "built and waits for an admin's approval": revenue 3,970,169, 186 orders, 7,002 units, best month February, top product Basmati Rice 5kg.
- Company B, with A's run id: "Your company has no report run ..." for both `get_report_status` and `approve_report`.
- A's admin approved; 11 s later the run was complete and the report published, with the approver recorded.

**Prompts to try** in Claude and ChatGPT, as an admin of a seeded company: "Start the 2026 year-end sales report." then "How's the report going?" until it says it waits for approval; then "Approve it." and "Is it published?". As a member: "Approve the report." (refused).

**In the Cloudflare dashboard:** Workers & Pages, then Workflows: `learn-mcp-step-13-sales-report` lists every run with its status; a run's page shows each step, its output, its attempts and any error, and the event it waits for.

**Testing that a failed step is retried:** the tests use the Workflows test API to make `save the report` fail once (`mockStepError`); the step is retried and the run carries on to "awaiting approval". Live, the dashboard shows a retried step's attempts.

## How to run it

```bash
cd step-13-cloudflare-workflows
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                  # owner strings for the dev databases, and TEST_POSTGRES_URL
npm run db:migrate-all                # eleven migrations on every tenant database
npm test                              # needs TEST_POSTGRES_URL: a Postgres 17 with pgvector
npm run dev                           # local Workflows run too
npm run deploy
```

## What I checked

- `npm run typecheck`: exit 0.
- `npm test`: 283 of 283 tests pass, exit 0: every earlier test (the migration, key, role-check and tool-list tests now count eleven migrations, 17 company tables and 27 tools), plus `test/sales-report.test.ts`, run on the test runtime's own Workflows engine and watched with its introspection API: a year read in pages of 40 lines adding up to exactly one query over the year; pages combined so a split order counts once; the whole flow through MCP (started, built, summarized, refused to another company and to a member, approved, published, then "already published"); refusal at publish time when the approver is no longer an admin, and when the starter is no longer a member; a step that fails once being retried and the run carrying on; and an approval that never comes ending as expired. The query check covers the page query and the run lookup.
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- `npm run test:widgets`: step 9's 20 widget tests still pass.
- Planted bugs (`.loop/mutate.cjs`, local only), each caught:

  | Planted bug | Caught by |
  | --- | --- |
  | The publish step doesn't re-check the approver's role | "refuses when the approver is no longer an admin" |
  | The publish step doesn't re-check the starter | "refuses when the person who started it is no longer a member" |
  | `approve_report` without the admin check | the MCP flow (a member's approval) |
  | The run lookup without the company filter | the query check |
  | Orders counted on every line | the pages-versus-one-query test |
  | A report nobody approves left waiting, not expired | "ends as expired when nobody approves in time" |

## Known gaps

- The report covers one calendar year; a fiscal year (the company's settings know where it starts) would need the start month as a param.
- A published report isn't shown anywhere else yet: it is the run's row in `sales_reports`, which `get_report_status` summarizes.
- Approvals expire after 2 days, because free-plan runs keep their state for 3; on a paid plan the wait could be longer.

## Claude and ChatGPT

- `claude.png` (Dec 7, 2026): `start_sales_report`, `get_report_status` until it was built and waiting (two checks), `approve_report` (Claude asked first), and a last status check: published.
- `chatgpt.png` (Dec 7, 2026): `start_sales_report`, `get_report_status` until it is built and waiting, `approve_report` (ChatGPT asked first), and a last status check: published (stage `published`, step `done` on the server).

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
