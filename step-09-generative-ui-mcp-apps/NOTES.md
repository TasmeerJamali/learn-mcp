# Step 09 notes: Generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.tasmeerjamali.workers.dev/mcp

**Done when:** a customer's staff asks in Claude or ChatGPT to see orders, sales or a new order, and gets a real screen in the chat (an orders table, a sales chart or an order form) with only their own company's data, which they can act on (open an order, load more, regroup the chart, record an order), and the same answer still arrives as text in an app that shows no screens.

## What changed from step 08

- **Three React widgets** in `widgets/`, written against the standard `@modelcontextprotocol/ext-apps` APIs only (the `useApp` and `useHostStyles` hooks, `app.callServerTool`, `app.updateModelContext`), nothing Claude- or ChatGPT-specific such as `window.openai`.
- **A widget build** (`npm run build:widgets`, `scripts/build-widgets.ts`): each widget becomes one self-contained HTML page, served as a `ui://` resource with the MCP Apps type `text/html;profile=mcp-app`.
- **Tools linked to screens** with `registerAppTool` and `_meta.ui.resourceUri`: `list_orders` shows the orders table, `get_sales_summary` the sales chart, and a new read-only tool, **`open_order_form`**, the order form. The form records the order by calling `create_order` from inside the widget, through the host.
- **The widgets' data:** `list_orders` and `get_sales_summary` now also return the company's currency and big-sale threshold (`display`) and what the widget needs to call them again (`filters`, `limit`). Every other field and every text answer is unchanged.
- **Tests:** server tests for the links, the pages and the form's data (`test/widgets.test.ts`), the step 6 query check extended to the new queries, and browser tests that run each built page in a test MCP Apps host (`npm run test:widgets`).
- No new Postgres migration and no D1 change: the step-09 branch starts from step 8's schema.

## How MCP Apps works here (outline 1)

1. **The page is a resource.** The server registers each widget as a `ui://stockroom/<name>.<hash>.html` resource whose MIME type, `text/html;profile=mcp-app`, tells the host to render it rather than show its source. The page is the same for every company and holds no data.
2. **The tool points to it.** `_meta.ui.resourceUri` on the tool (plus the older `_meta["ui/resourceUri"]`, which `registerAppTool` adds) names the page. A host that supports MCP Apps fetches it with `resources/read` and renders it in a sandboxed frame under the tool call; a host that doesn't ignores `_meta` and shows the text answer.
3. **The sandbox.** The frame has no same-origin access to the host and a content security policy that blocks every outside origin the resource doesn't declare. These pages declare none, so they can reach nothing but the host: everything (React, the ext-apps `App`, the CSS) is inside the page.
4. **Messages.** The page and the host talk JSON-RPC over `postMessage`: the handshake (`ui/initialize`), then the host sends the tool's input and result and its theme and locale; the page can ask the host to call a server tool (`tools/call`), add silent context for the model (`ui/update-model-context`) or change its display mode.
5. **A text answer behind every screen** (book lesson 20.9): each tool still returns the full answer as text for the model and for apps without screens, and the same data as `structuredContent` for the widget.

## The plan (prompt 2)

- **One widget per tool**, each small and single-purpose: a table shows orders, a chart shows totals, a form takes an order. The model picks one through the tools' descriptions (below); none is a mega-widget.
- **React, bundled with esbuild.** esbuild already comes with Wrangler, so the build adds no new bundler. It bundles each widget's TSX, React, the ext-apps React hooks and their dependencies into one script, and the CSS into one style, inlined into one HTML page. The ext-apps examples use Vite with a single-file plugin to the same end; the skill's scaffold uses plain HTML with the prebuilt `app-with-deps` bundle. React was the brief, and esbuild was already here.
- **Portable by construction:** only the standard `App` APIs; capabilities checked before use (`serverTools` before any button that calls the server, `updateModelContext` before telling the model anything); every state has its own screen (loading, error, empty, stopped, no host).
- **Fixed screens, chosen by the model** (book lesson 20.10): the model picks one of three fixed pages per request and fills it with data. It never writes HTML; screens composed from approved parts come in step 19.

## The widget build (prompt 3)

`npm run build:widgets` writes `dist/widgets/<name>.html` (each page, to open or test on its own) and `dist/widgets/widgets.ts` (the pages as strings, which `src/widgets.ts` imports). `dist/` is git-ignored: the pages are rebuilt from `widgets/` before every deploy and `wrangler dev` run (the `build` command in `wrangler.jsonc`), and before `npm run typecheck`, `npm test` and `npm run test:widgets` (npm pre-scripts).

| Page | Size | gzip |
| --- | --- | --- |
| `orders-table.html` | 632 KB | 179 KB |
| `sales-chart.html` | 637 KB | 181 KB |
| `order-form.html` | 638 KB | 181 KB |

- Most of a page is the MCP SDK under ext-apps (it validates every message with zod) and React DOM. zod also re-exports its error messages in 64 languages, about 260 KB of every page, which no widget uses: the build gives that re-export English only, the language zod itself loads. That took each page from about 890 KB to about 635 KB.
- The build refuses a bundle containing `</script`, `</style` or `<!--`, which would break an inline script, rather than guessing how to escape them.
- **The page's address includes its hash** (the first 12 hex digits of its SHA-256): a new build gets a new `ui://` address, so a host that caches pages (Claude Desktop does) fetches the new one after a deploy.
- The Worker with all three pages: 5,931 KiB, 1,261 KiB gzipped (the free plan allows 3 MB gzipped); startup 488 ms.

## The widgets (prompts 4 and 5)

| Widget | Shown by | What it shows | What it calls back through the host |
| --- | --- | --- | --- |
| OrdersTable | `list_orders` | The page of orders: number, date, customer and city, lines, units, total; a "Big sale" badge at or above the company's threshold | `list_orders` with the same filters and the cursor (Load more), `get_order` (an order's lines, fetched once when opened) |
| SalesChart | `get_sales_summary` | Revenue, orders and units for the period; by month, a column chart with every month on the axis (no sales is zero, so the axis doesn't lie); by product or customer, ranked bars with the value at each tip; a table view with every value | `get_sales_summary` with another grouping (By month, By product, By customer); then it tells the model what the user switched to |
| OrderForm | `open_order_form` | The company's customers and products, what the model filled in, what it couldn't find, the lines and an estimated total | `create_order` when the user presses Record order; then it tells the model what was recorded and not to record it again |

**How a widget calls a tool back** (`widgets/shared/app.ts`):

```ts
const result = await app.callServerTool({ name: tool, arguments: args });
```

The page can't reach the server itself. `callServerTool` sends a `tools/call` request to the host over `postMessage`; the host sends it to `/mcp` with the user's own OAuth token, exactly as it sends the model's calls; the Worker checks the token (`requireMcpAuth`), reads the user's company, role and database from D1 again (`identityFor`), and runs the tool in that company's transaction (`forTenant`, row-level security on). So a widget's call is re-checked like any other call, and a widget can only do what its user could do by asking the model. The form's Record order is exactly that call:

```ts
const result = await callTool("create_order", { customer_email: customer, order_date: date, items });
```

The server sets every price from the current list price and checks the customer and products, as it does for the model. While it saves, the button and the fields are disabled; once saved, the form shows the order and locks, so a second click can't record it twice.

**Payload size** (book lesson 20.3, the skill's payload budgeting): hosts cut a result that is too long and pass the widget something that isn't JSON (claude.ai and Claude Desktop at about 150,000 characters). The widgets' results stay small by design: a page of at most 50 orders, the top 50 products or customers at most, every month as one row, and an order's lines fetched only when opened. Measured: the live November page of 8 orders came to 2,535 characters, and the tests keep a full page of 50 orders and the order form each under a quarter of the 130,000-character budget. The form lists at most 200 customers and 200 products, by name, and says so when there are more.

**Theming:** `useHostStyles` applies the host's theme (`data-theme` on `<html>`) and its design tokens (`--color-background-primary`, `--color-text-primary`, `--font-sans`, ...); the widgets' CSS uses those tokens, with their own light and dark values when a host sends none. The chart's single series color is the dataviz reference blue (`#2a78d6` light, `#3987e5` dark), checked with the dataviz skill's validator against white, `#fcfcfb`, `#faf9f5` and dark `#1a1a19`, `#212121`, `#262624`, `#30302e`: all checks pass, at least 3:1 against each surface.

**Accessibility:** tables have captions and header cells; numbers line up (tabular figures); the chart is focusable, the arrow keys read each month aloud (a polite live region), and every value is in the table view; the order lines open with a button that reports `aria-expanded`; form fields have labels, an error sits next to its field and the first one gets focus; after recording, focus moves to the result. No information is in color alone (the badge and notices are words).

**Untrusted text** (book lesson 20.7): names come from the company's data, so they are shown as text with React's normal rendering, never as HTML. The browser tests show a customer named `<img src=x onerror=...>Evil Mart` as those characters, with no image created and nothing run.

## Letting the model choose (prompt 6)

The descriptions say which question each tool answers and which screen it shows: `list_orders` "Shows your company's orders in a table ... Use it when the user wants to see or find orders"; `get_sales_summary` "Charts your company's sales totals ... Use it for totals, trends and rankings"; `open_order_form` "Opens a form in the chat where the user enters a new order ... Use it when the user wants to enter, place or prepare an order themselves, asks for an order form, or hasn't given every detail yet". `create_order` now ends: "When the user would rather fill the order in themselves, or hasn't given the customer, products and quantities yet, use open_order_form instead." `open_order_form`'s text answer tells the model that nothing is recorded until the user presses Record order, so it must not call `create_order` for that order itself.

Prompts that should each produce a different screen (signed in to a seeded company):

| Prompt | Should call | Screen |
| --- | --- | --- |
| "Show me last month's orders." | `list_orders` (from, to) | the orders table |
| "Which orders did Khan General Store place in November?" | `list_orders` (customer, period) | the orders table, filtered |
| "How have our sales gone month by month?" | `get_sales_summary` (month) | the column chart |
| "Which products brought in the most money this year?" | `get_sales_summary` (product) | the ranked bars |
| "I want to enter an order for Khan General Store: 40 Sugar 1kg." | `open_order_form` (customer, items) | the order form, filled in |
| "Give me an order form." | `open_order_form` | the order form, empty |
| "Record 2 Basmati Rice 5kg for Al-Noor Traders today." | `create_order` after confirming (every detail given) | no screen, a text answer |

## Portability checklist (prompt 7)

Run it in Claude (web and Desktop) and in ChatGPT (a custom MCP server in developer mode), each signed in to a seeded company.

| Check | What to do | What should happen |
| --- | --- | --- |
| Rendering | The first five prompts above | Each screen renders under its tool call, at its full height (the page reports its size), with the host's font |
| Theming | Switch the app between light and dark with a screen open | The screen follows at once, with readable text, chart and badges in both |
| Callbacks: table | Open an order; press Load more | The lines appear under the order; the next orders are added below, with the same filters |
| Callbacks: chart | Press By product, then By customer | The chart regroups for the same period; asking "what am I looking at?" afterwards shows the model knows the grouping |
| Callbacks: form | Fill in a line, press Record order; ask "what was the total?" | The form shows "Recorded SO-..." and locks; the model answers from what the form told it, without recording again |
| Errors: tool | "Show orders from 2026-12-01 to 2026-11-01." | The table shows the tool's own message (the period starts after it ends) |
| Errors: form | Record order with a line's product empty; then with a product removed since the form opened | The field is marked and nothing is sent; the server's refusal is shown and the form stays editable |
| Isolation | Sign in as two companies | Each sees only its own orders, totals, customers and products, on screen and in the text |
| No screens | The same prompts in Claude Code, which doesn't render MCP Apps | The full answer arrives as text |

**Differences between clients to look for:** the official support matrix lists MCP Apps in Claude (web), Claude Desktop, ChatGPT, VS Code GitHub Copilot and Goose, not in Claude Code, and MCP Inspector as partial (https://modelcontextprotocol.io/extensions/client-matrix, read Dec 5, 2026). Where the clients can differ, and how the widgets cope:

- **Calling tools from a page and telling the model:** the widgets check the host's `serverTools` and `updateModelContext` capabilities. Without `serverTools` the table and chart show their data with no buttons and say to ask in the chat, and the form says it can't record and disables Record order (both tested in the test host).
- **Full screen:** the table and chart offer it only when the host lists it in `availableDisplayModes`.
- **Cached pages:** Claude Desktop caches pages; the hash in each address makes a new deploy a new page.

What I observed in each client: _to fill in after testing in Claude (web and Desktop) and ChatGPT, with the screenshots below._

## Tenant isolation

- A page holds no data, and every company gets the same page (tested: the same bytes for two companies, with no customer name or email in it).
- Each widget's data comes from a tool result built in the caller's own transaction: `forTenant` with the company from the signed token, `org_id = $1` in every query, row-level security behind it, and the router picking the company's own database (step 7).
- Every tool a widget calls (`list_orders`, `get_order`, `get_sales_summary`, `create_order`) is a normal `tools/call` with the user's token, so the company is re-checked on each one. Tested as the widgets use them: a cursor taken from company A's table still lists only B's orders for B; A's order number is "not found" for B; B's totals are B's alone; B can't record an order for A's customer.
- `open_order_form` lists and fills in only the caller's own customers and products: a name or code only another company has comes back as "not found", and the query check reruns all its queries with row-level security off to prove the SQL filters by company itself.

## Deploy and test

What ran (Dec 5, 2026): `step-09` from `step-08` on Neon (`npm run db:migrate-all` on both databases: 0 applied, 8 already applied; `npm run db:check-roles`: ok, 13 tables with company rows); one `db:app-password` piped into the two new Hyperdrive configs; a new D1 database (`learn-mcp-step-09-auth`, eastern North America) with its 3 migrations; a new KV namespace; `npm run deploy` (the build ran first); `BETTER_AUTH_SECRET` set. Local runs use step 8's dev branch (`step-08-dev`), as the schema is unchanged and Neon's free plan allows ten branches.

Live check (Dec 5, 2026: a throwaway `@example.com` account on the deployed Worker, signed up through the server's own OAuth pages and seeded with the demo data), acting as a host that renders MCP Apps (`.loop/e2e.mjs`, local only):

- `initialize`: stockroom-sales 9.0.0. `tools/list`: 17 tools, three of them linked to a page: `list_orders` to `ui://stockroom/orders-table.ad5e83f75251.html`, `get_sales_summary` to `ui://stockroom/sales-chart.05c64eb176ca.html`, `open_order_form` to `ui://stockroom/order-form.b6cb1539d8ae.html`.
- `resources/read` on each: `text/html;profile=mcp-app`, 632 to 638 KB, each address matching its page's hash.
- `list_orders` (November, 8 a page): 8 orders and a next cursor, 2,535 characters. `get_sales_summary` by month: 202 orders, 7,532 units, revenue 4,239,479, over 12 months. `open_order_form` with "khan", 40 "sugar 1kg" and a misspelt "Suger 2kg": 18 customers and 18 products, Khan General Store and 40 x Sugar 1kg filled in, "Suger 2kg" reported as not found.
- Each live page then ran in the test host (Chromium, the standard `AppBridge`) with those live results, in light and dark, its own calls forwarded to the live server: the table opened an order's lines (`get_order`) and loaded the next 8 orders (`list_orders` with the same filters and the cursor), 16 in all; the chart switched to products (`get_sales_summary`) and told the model so; the form, with a second line added, recorded SO-1204 (`create_order`), locked and told the model. `list_orders` afterwards showed SO-1204 as Khan General Store's newest order. No page errors.

Screenshots from that run, in the test host (not Claude or ChatGPT): `test-host-orders.png` (an order's lines open, after Load more), `test-host-chart-dark.png` (by month, dark), `test-host-chart-products.png` (by product), `test-host-form-dark.png` (filled in, with the not-found product) and `test-host-form-recorded.png` (after Record order).

## How to run it

```bash
cd step-09-generative-ui-mcp-apps
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                  # owner strings for the dev databases, and TEST_POSTGRES_URL
npm run build:widgets                 # dist/widgets/*.html (also runs before dev, deploy, typecheck and tests)
npm test                              # needs TEST_POSTGRES_URL: a Postgres 17 with pgvector
npx playwright-core install chromium  # once, for the widget tests
npm run test:widgets                  # the pages in Chromium, in a test MCP Apps host
npm run dev                           # http://localhost:8787/mcp
npm run deploy
```

To look at a page on its own, open `dist/widgets/<name>.html`: with no host it says it shows Stockroom's data inside a chat app that supports MCP Apps.

## What I checked

- `npm run typecheck`: exit 0 (the Worker, and the widgets with the DOM types).
- `npm test`: 227 of 227 tests pass, exit 0, against a real Postgres 17 with pgvector: every earlier test, plus `test/widgets.test.ts` (which tools link to which page; each page listed, read back as one MCP Apps page, self-contained, the same for every company, under 800 KB and named by its hash; each widget's own reader run on the real results, so a renamed field on either side fails; the form's lists, fill-in, unmatched names, isolation and read-only behavior; every call a widget makes re-checks the company). The query check now also covers the form's four queries and the currency read.
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- `npm run test:widgets`: 20 of 20 pass. Each built page runs in Chromium inside a test host (`test/widgets-browser/host-page.ts`) that renders it in a sandboxed frame and connects it with the standard `AppBridge`, as a real host does; the tests send results and check what a person sees and what the page sends back: loading, data, empty, error and stopped states; untrusted names shown as text; Load more with the same filters; an order's lines fetched once; dark theme and the switch back; no buttons without `serverTools`; the chart's empty month, table view, keyboard reading and regrouping; the form's fill-in, unmatched product, validation, no duplicate products, a single `create_order` on a double click, the server's refusal, and the lock and model context after recording.
- Planted bugs (`.loop/mutate.cjs`, local only), each caught:

  | Planted bug | Caught by |
  | --- | --- |
  | The form's customer list without `org_id = $1` (row-level security still hides it) | the query check |
  | The form's product lookup by name or code in every company | the query check, and its check that every query names the company |
  | The screens' currency read without the company filter | the query check |
  | `list_orders` loses its link to the orders table | "which tools show a screen" |
  | A page's address no longer changes with its content (cached pages go stale) | "names each page by its content" |
  | The form fills in the first of several matching customers | the form's fill-in test |
  | A page loads React from a CDN (the sandbox would block it) | "is self-contained" |
  | The table shows a customer's name as HTML | the untrusted-name test (browser) |
  | The form can be sent again while it saves | "records the order ... once" (browser) |
  | The chart skips months without sales | the empty-month and table-view tests (browser) |
  | The table's next page drops the filters | the Load more test (browser) |
  | The widgets ignore the host's theme | the theme test (browser) |
  | The form doesn't tell the model what it recorded | "records the order ... tells the model" (browser) |

  The first run missed the double send: the test's second click looked for a button named "Record order", whose name changes to "Recording…" after the first click, so it never clicked twice. It now double-clicks the submit button itself, and catches it. Reading the form's code also showed that, after a refused submit, focus couldn't reach the first field to fix (the marks weren't drawn yet); a test for it failed first, and the form now moves focus once they are.

## Known gaps

- Claude and ChatGPT themselves are checked by hand (the screenshots below); the test host uses the same standard `AppBridge`, but it isn't either client.
- Each page carries its own copy of React and the MCP SDK (about 180 KB gzipped). The host fetches it once per conversation; sharing one page between the three widgets would cut the Worker's size, at the cost of one tool, one page.
- The order form lists at most 200 customers and 200 products. A company with more should name the customer and products in the chat, which the model then fills in (matched in the database, not in the list).
- The chart shows at most ten years of months.

## Claude and ChatGPT

- `claude.png` (Dec 7, 2026): the sales-chart widget renders inside Claude from `get_sales_summary` (2026 sales by month, with the totals and the regroup and table controls).
- `chatgpt.png` (Dec 7, 2026): the sales-chart widget renders inside ChatGPT from `get_sales_summary` (2026 sales by month).

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
