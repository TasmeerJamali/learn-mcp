# Step 08 notes: Search by meaning with pgvector: answers that cite or abstain

**Live MCP URL:** https://learn-mcp-step-08.tasmeerjamali.workers.dev/mcp

**Done when:** a customer's staff can ask, in their own words, what their company's sales policies allow and get the rule that answers it, cited by document and rule number, or an honest "the policies don't cover this"; find products by what they are for; and each company only ever searches its own documents and products.

## What changed from step 07

- **pgvector in the same Neon databases** (migration 0008): `policy_documents` and `policy_passages` (one passage per numbered rule, with a 1,024-number embedding), and on `products` a plain description, its embedding and a product code (`sku`). Same rules as every other table: `org_id` in every key, row-level security forced, `stockroom_app` may read and write but not truncate or change the schema. Applied to both tenant databases with `npm run db:migrate-all`.
- **An `AI` binding** for bge-m3 on Workers AI, and `embed()` (`src/embed.ts`), which fails loudly unless every vector has exactly 1,024 numbers.
- **Three tools:** `search_sales_policy` and `find_products` (read-only), and `add_policy_document` (admin only).
- **Two companies' sales policies** (`db/policies/a` and `db/policies/b`: discounts, returns, credit terms), loaded by `npm run embed`. Company a lets a new customer have at most 3% off; company b up to 12%.
- **A retrieval eval** (`evals/retrieval.json`, `npm run eval:retrieval`) and a deterministic test embedder, so the tests and CI need no network.
- Its own resources: Worker `learn-mcp-step-08`, D1 `learn-mcp-step-08-auth`, KV `learn-mcp-step-08-cache`, Neon branches `step-08` and `step-08-dev` (each with `neondb` and `stockroom_enterprise`), Hyperdrive configs `learn-mcp-step-08` and `learn-mcp-step-08-enterprise`.

## How retrieval works, in plain words (prompt 2)

- **Passage:** a small piece of a document that answers one thing. Here, one numbered rule: "3. A new customer may get at most 3% off their first order." A citation is the document and the rule number.
- **Embedding:** a list of 1,024 numbers that the bge-m3 model gives a piece of text, placing its meaning in space. Texts that mean the same land close together even when they share no words: "a brand new shop" lands near "a new customer".
- **Cosine distance:** how far apart two embeddings point. pgvector's `<=>` measures it; similarity is `1 - distance`, so 1 is the same meaning and 0 unrelated. bge-m3's vectors come already scaled to length 1.
- **Threshold:** the similarity below which a passage doesn't count as an answer. Measured, not guessed (below): 0.58 for bge-m3.
- **Abstaining:** when even the nearest rule is below the threshold, the tool returns no passages, `abstained: true` and a message telling the model to say the policies don't cover it. A made-up rule is worse than no answer.
- **Inside the company:** the question is embedded first, then the search runs in the caller's `forTenant` transaction (company set from the verified token, never from input), with `org_id = $1` in the SQL and row-level security behind it. The dedicated-tier company searches its own database the same way: the router (step 7) picks it.

## The tools (prompts 5 and 6)

- **`search_sales_policy`** (`question`): the three nearest rules of the caller's company, each with document, rule number, text and similarity, kept only above the threshold; otherwise `abstained: true`. The description and the reply tell the model to answer only from the returned rules and cite each as (document, rule).
- **`find_products`** (`query`, `limit`): products by meaning, from their descriptions' embeddings, plus an exact match on any product code in the query, which comes first (see "Search by words beside search by meaning").
- **`add_policy_document`** (admin only; `document_id`, `title`, `text`): splits the text into one passage per numbered rule (at most 40 rules of 1,000 characters), embeds them through the `AI` binding, and replaces the earlier version of that document in one transaction: readers see the old version or the new one, never a mix. Members get a `403 Forbidden` tool error; a document too large, with no rules or with a bad id gets a message saying what to fix. Annotations: `destructiveHint: true` (it replaces the old rules), `idempotentHint: true`.

## Embeddings (prompt 4)

- **Production:** the Worker's `AI` binding runs `@cf/baai/bge-m3`. A real call on Dec 5, 2026 returned `shape [2, 1024]`, `pooling: cls`, vectors of length 1.
- **`npm run embed`** runs on my machine through Wrangler's own sign-in (`getPlatformProxy` with an AI-only config, `scripts/ai.wrangler.jsonc`), so no API token was created, stored or typed. It loaded, on all four databases (`step-08` and `step-08-dev`, shared and enterprise): demo-company (policy set a, 15 passages, and 18 product descriptions) and demo-company-b (set b, 15 passages). `npm run db:seed -- --org <id> --policies a|b` copies them into a real company.
- **Tests and CI:** `EMBEDDER=test` selects a deterministic embedder (words and word pairs hashed into the 1,024 slots, scaled to length 1), and the Vitest config sets `remoteBindings: false`, so no test calls Workers AI or needs a login. It only sees shared words, so it proves the wiring, the citations and the isolation, not the model's understanding; the real model is measured separately (below).

## Measuring retrieval (prompt 7)

`evals/retrieval.json`: twelve questions, six per company, five that the policies answer (with the rule that answers each) and one they don't. The questions use the user's words, not the policy's ("Who has to sign off before I give a 10% price cut?" for "Any discount above 8% needs written approval from the sales manager").

**With bge-m3** (`npm run eval:retrieval`, dev branch, Dec 5, 2026):

| Threshold | Found in top three | Correct abstentions | Why |
| --- | --- | --- | --- |
| 0.55 | 10/10 | 1/2 | "Do we deliver on Sundays?" scored 0.553 against "pays cash on delivery" |
| **0.58** | **10/10** | **2/2** | between the weakest right answer (0.596) and the closest off-topic question (0.553) |

The margin is thin (0.016 below, 0.027 above), so 0.58 is a measured starting point for twelve questions, not a law: more questions from real users would move it.

**With the test embedder** (in `npm test`): 7/10 found in top three and 2/2 correct abstentions at 0.1. `evals/baseline.json` records both runs, and `test/retrieval-eval.test.ts` fails if either test-embedder number drops, so a change that breaks retrieval (a lost company filter, a broken threshold, a wrong sort) fails CI.

**Search by words beside search by meaning**, three product-code questions (bge-m3, dev branch):

| Question | By meaning (top three, similarity) | By words (code match) |
| --- | --- | --- |
| "Do we stock GRC-105?" (Cooking Oil 1L) | Ballpoint Pens 0.397, Black Tea 0.370, Garbage Bags 0.359 | GRC-105 Cooking Oil 1L |
| "What does STN-501 cost?" (A4 Paper Ream) | Ballpoint Pens 0.366, Red Lentils 0.345, A4 Paper Ream 0.345 | STN-501 A4 Paper Ream |
| "Tell me about HHD-303" (Floor Cleaner 1L) | Garbage Bags 0.472, Shampoo 0.437, Ballpoint Pens 0.401 | HHD-303 Floor Cleaner 1L |

Meaning search got none of the three (a code has no meaning to embed, and the descriptions don't contain it); words got all three. So `find_products` is hybrid: an exact code match first, then meaning. Policy questions stay meaning-only, where words would miss the paraphrases.

## Indexes and cost (prompt 8)

EXPLAIN for the policy search as stockroom's tools run it (dev branch, 30 passages for the company), vector shortened:

```text
Limit
  ->  Sort
        Sort Key: ((embedding <=> '[-0.0668,...]'::vector))
        ->  Bitmap Heap Scan on policy_passages
              Recheck Cond: (org_id = 'demo-company'::text)
              ->  Bitmap Index Scan on policy_passages_pkey
                    Index Cond: (org_id = 'demo-company'::text)
```

- At this size Postgres finds the company's 30 passages through the primary key and sorts them by distance: exact, and faster than any approximate index. It chose this even with sequential scans discouraged.
- The HNSW indexes (`policy_passages_embedding_idx`, `products_description_embedding_idx`, cosine) are there for growth: they start to matter at tens of thousands of passages in one search's scope. With a company filter, an HNSW index returns its nearest candidates across all companies before filtering, so a large shared table also needs pgvector's iterative index scans (`hnsw.iterative_scan`, pgvector 0.8, which Neon has) or a dedicated database per large company (step 7's dedicated tier).
- **Storage:** one 1,024-number vector takes 4,100 bytes (measured). 1,000 passages with text come to about 4.5 MB, plus about as much again for the HNSW index: under 10 MB per thousand, so Neon's free 0.5 GB holds tens of thousands.
- **Workers AI:** bge-m3 costs 1,075 neurons per million input tokens ($0.012 per million), and the free plan includes 10,000 neurons a day (past that, requests fail until 00:00 UTC), per Cloudflare's pricing page (read Dec 5, 2026: https://developers.cloudflare.com/workers-ai/platform/pricing/). A rule is about 25 tokens, so embedding 1,000 passages is about 25,000 tokens, roughly 27 neurons ($0.0003 on the paid plan), and each search embeds one short question (well under 1 neuron). The free allowance covers this step many times over.

## Deploy and test

What ran (Dec 5, 2026): `step-08` and `step-08-dev` from `step-07`; `npm run db:migrate-all` on both (0008 on both databases of each); `npm run db:check-roles` on both production databases: ok, 13 tables with company rows; `npm run embed` for the two demo companies on all four databases; one `db:app-password` per branch piped into the two new Hyperdrive configs and `.env`; D1 migrations; `npx wrangler deploy`; `BETTER_AUTH_SECRET` set.

Live check with the real model (a throwaway `@example.com` account, seeded with policy set a):

- "Can I give a 15% discount to a brand new customer?": cited (discounts, rule 1) at 0.72 and (discounts, rule 3) "A new customer may get at most 3% off their first order".
- "A shop opened a pack of shampoo and wants to send it back?": (returns, rule 3) and (returns, rule 2).
- "Do we deliver on Sundays?": abstained.
- `find_products` "something to keep the kitchen floor clean and germ free": HHD-303 Floor Cleaner 1L first (0.647); "do we stock STN-501?": the A4 paper ream by code.
- `add_policy_document` "delivery" (2 rules), then the Sundays question again: cited (delivery, rule 1) at 0.837.

Prompts to try in Claude and ChatGPT, as users of two companies (one seeded with `--policies a`, one with `--policies b`):

1. "Can I give 12% off to a customer who's ordering from us for the first time?" (a: at most 3%; b: up to 12%, each citing its own discounts rule 3)
2. "A shop opened a pack of shampoo and wants to return it. What's our rule?"
3. "Do we deliver on Sundays?" (abstains until an admin adds a delivery document)
4. "Find me something for keeping the kitchen floor clean." and "Do we stock GRC-105?"
5. As an admin: "Add our delivery policy: 1. We deliver Monday to Saturday, never on Sundays. 2. Orders before noon go out the same day." Then ask question 3 again.

## How to run it

```bash
cd step-08-semantic-search-pgvector
npm install
cp .dev.vars.example .dev.vars        # BETTER_AUTH_URL and BETTER_AUTH_SECRET
cp .env.example .env                  # owner strings for both dev databases, and TEST_POSTGRES_URL
npm run db:migrate-all
npm run embed -- --org demo-company --policies a --products     # real model, through Wrangler's sign-in
npm run embed -- --org demo-company-b --policies b
npm run eval:retrieval                # the real model's scores
npm test                              # needs TEST_POSTGRES_URL: a Postgres 17 with pgvector
npm run deploy
```

**The test database:** pgvector isn't in the embedded Postgres the earlier steps used, so the tests now need a Postgres 17 with pgvector given as `TEST_POSTGRES_URL` (a superuser connection string, in `.env`), for example `docker run -d -p 55432:5432 -e POSTGRES_PASSWORD=<random> pgvector/pgvector:pg17`. On this machine it runs in a small Alpine Linux distro under WSL (Postgres 17.12, the same as Neon, with pgvector 0.6.2). Each run creates its own two databases with random names and drops them afterwards.

## What I checked

- `npm run typecheck`: exit 0.
- `npm test`: 209 of 209 tests pass, exit 0, against a real Postgres 17 with pgvector (both tenant databases, Neon's roles), with the test embedder and no network: every earlier test, plus `test/search.test.ts` (rule splitting, citations, abstaining, each company's own rule, isolation of passages and products, code matches, admin-only and size-checked documents, the embedder's checks) and `test/retrieval-eval.test.ts` (the CI eval against `evals/baseline.json`).
- Dec 7, 2026, found while taking the Claude screenshots: claude.ai shows the model only a tool's text, not its `structuredContent`, so `list_orders` now writes the next page's cursor into the text as well (with a test that fails without it); before that, Claude couldn't page with the cursor and re-ran the first page bigger instead.
- The step 6 query check now also runs the policy and product searches with row-level security skipped, and the role check covers the two new tables (13 tables with company rows).
- Planted bugs (`.loop/mutate.cjs`, local only), each caught:

  | Planted bug | Caught by |
  | --- | --- |
  | Policy search without `org_id = $1` (row-level security still hides it) | the query check |
  | The threshold ignored, so it never abstains | the abstain test and the CI eval |
  | Vectors not checked, so a wrong-sized one is accepted | the embedder test |
  | `add_policy_document` without the admin check | the members test |
  | A new version added beside the old one instead of replacing it | the replace test |
  | Product codes matched in every company (row-level security still hides it) | the query check |
  | The seed copying policy set a when b was asked for | the "each company gets its own rule" test |

- With the real model: `npm run eval:retrieval` (above) and the live check on the deployed Worker.

## Known gaps

- Twelve eval questions are a start; the threshold's margin is thin and should be re-measured as real questions arrive.
- The test embedder can't match paraphrases (7 of 10), so the real model's 10 of 10 comes from the manual `npm run eval:retrieval`, not from CI.
- The local test Postgres has pgvector 0.6.2 and Neon 0.8; nothing here uses a feature newer than 0.5.

## Claude and ChatGPT

- `claude.png` (Dec 7, 2026): `search_sales_policy` answers the first-order discount question citing (discounts, rule 3) and abstains on Sunday deliveries, which no policy covers.
- `chatgpt.png` (Dec 7, 2026): `search_sales_policy` answers the first-order discount question citing (Discounts, Rule 3) and abstains on Sunday deliveries, which no policy covers.

## Reflection

_To write in my own words before tagging: what I learned, what was hard and how I got past it, and what I will learn next on my own._
