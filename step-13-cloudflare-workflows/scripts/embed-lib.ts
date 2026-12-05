/**
 * Loads a company's sales policies (one passage per rule, embedded) and its
 * products' description embeddings. Shared by `npm run embed` (the real model,
 * through Workers AI) and the tests' setup (the deterministic test embedder).
 * Runs as the database owner, setting the company for each transaction the way
 * the Worker does, so it works under forced row-level security.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import { replaceDocument, splitRules } from "../src/search.ts";

export type Embedder = (texts: string[]) => Promise<number[][]>;

const POLICIES_DIR = path.join(import.meta.dirname, "..", "db", "policies");
export const POLICY_SETS = ["a", "b"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

export interface PolicyFile {
  document_id: string;
  title: string;
  rules: string[];
}

/** The documents of one policy set: db/policies/<set>/<document_id>.md. */
export function readPolicySet(set: PolicySet): PolicyFile[] {
  const dir = path.join(POLICIES_DIR, set);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const { title, rules } = splitRules(readFileSync(path.join(dir, file), "utf8"));
      const document_id = file.replace(/\.md$/, "");
      return { document_id, title: title ?? document_id, rules };
    });
}

async function inCompany<T>(db: pg.Client, orgId: string, work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Embeds and stores every document of a policy set for one company, replacing earlier versions. */
export async function loadPolicies(db: pg.Client, orgId: string, set: PolicySet, embedder: Embedder): Promise<number> {
  let passages = 0;
  for (const document of readPolicySet(set)) {
    const vectors = await embedder(document.rules);
    const query = async <R>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as R[];
    const stored = await inCompany(db, orgId, () => replaceDocument(query as never, orgId, document, vectors));
    passages += stored.passages;
  }
  return passages;
}

/** Embeds every described product of one company that has no embedding yet (or all of them with `all`). */
export async function embedProducts(db: pg.Client, orgId: string, embedder: Embedder, all = false): Promise<number> {
  return inCompany(db, orgId, async () => {
    const { rows } = await db.query<{ product_id: number; description: string }>(
      `SELECT product_id, description FROM products
       WHERE org_id = $1 AND description IS NOT NULL AND ($2 OR description_embedding IS NULL) ORDER BY product_id`,
      [orgId, all],
    );
    for (let i = 0; i < rows.length; i += 50) {
      const batch = rows.slice(i, i + 50);
      const vectors = await embedder(batch.map((r) => r.description));
      for (const [j, row] of batch.entries()) {
        await db.query("UPDATE products SET description_embedding = $1::vector WHERE org_id = $2 AND product_id = $3", [
          `[${vectors[j]!.join(",")}]`,
          orgId,
          row.product_id,
        ]);
      }
    }
    return rows.length;
  });
}
