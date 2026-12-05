/**
 * Search by meaning, inside the caller's company. Every function here runs in
 * the caller's forTenant transaction (company set, row-level security on) and
 * still names the company in its SQL, like every other tool query.
 */
import type { Query } from "./db";
import { toSql } from "./embed.ts";

/** At most this many rules per document, and this many characters per rule. */
export const MAX_RULES = 40;
export const MAX_RULE_LENGTH = 1000;
/** A document id: lower-case words joined by hyphens, like "returns" or "credit-terms". */
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class DocumentError extends Error {
  override name = "DocumentError";
}

/**
 * One passage per rule. A rule is a numbered line ("1. ...", "2) ...") or,
 * in a document without numbers, any non-empty line. A "# Title" line names
 * the document. Rules are renumbered 1, 2, 3 in order, so a citation's line
 * is the rule's number as the document reads.
 */
export function splitRules(text: string): { title: string | null; rules: string[] } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const title = lines.find((l) => l.startsWith("# "))?.slice(2).trim() || null;
  const body = lines.filter((l) => !l.startsWith("#"));
  const numbered = body.filter((l) => /^\d+[.)]\s+\S/.test(l));
  const rules = (numbered.length ? numbered : body).map((l) => l.replace(/^\d+[.)]\s+/, "").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (!rules.length) throw new DocumentError("The document has no rules: write one rule per line, numbered 1., 2., 3.");
  if (rules.length > MAX_RULES) throw new DocumentError(`The document has ${rules.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  const tooLong = rules.findIndex((r) => r.length > MAX_RULE_LENGTH);
  if (tooLong >= 0) throw new DocumentError(`Rule ${tooLong + 1} is longer than ${MAX_RULE_LENGTH} characters. Split it into shorter rules.`);
  return { title, rules };
}

export interface Passage {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicyAnswer {
  passages: Passage[];
  abstained: boolean;
  message: string;
}

/** The three nearest rules for the company, kept only if they are at least `threshold` similar. */
export async function searchPolicies(query: Query, orgId: string, vector: number[], threshold: number): Promise<PolicyAnswer> {
  const rows = await query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(
    `SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
     FROM policy_passages AS p
     JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector
     LIMIT 3`,
    [orgId, toSql(vector)],
  );
  const passages = rows
    .map((r) => ({ ...r, line: Number(r.line), similarity: Math.round(Number(r.similarity) * 1000) / 1000 }))
    .filter((r) => r.similarity >= threshold);
  if (!passages.length) {
    return {
      passages: [],
      abstained: true,
      message: "Your company's sales policies don't cover this. Tell the user the policies don't say, rather than guessing, and suggest asking whoever owns the policies.",
    };
  }
  return {
    passages,
    abstained: false,
    message: "Answer only from these rules, and cite each one you use as (document, rule number).",
  };
}

export interface ProductMatch {
  sku: string | null;
  name: string;
  description: string | null;
  list_price: number;
  match: "code" | "meaning";
  similarity: number | null;
}

/** A product code in the question, like GRC-105: searched by its exact letters, because a code has no meaning to embed. */
export const SKU_IN_TEXT = /\b([A-Za-z]{2,4})-(\d{3,5})\b/g;

/**
 * Products by meaning (their descriptions' embeddings), plus any product whose
 * code appears in the question, which comes first. Hybrid on purpose: the
 * question set in NOTES.md showed codes are invisible to meaning search.
 */
export async function findProducts(query: Query, orgId: string, text: string, vector: number[], limit: number, threshold: number): Promise<ProductMatch[]> {
  const codes = [...text.matchAll(SKU_IN_TEXT)].map((m) => `${m[1]!.toUpperCase()}-${m[2]}`);
  const byCode = codes.length
    ? await query<Record<string, unknown>>(
        "SELECT sku, name, description, list_price FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) ORDER BY sku",
        [orgId, codes],
      )
    : [];
  const byMeaning = await query<Record<string, unknown>>(
    `SELECT sku, name, description, list_price, 1 - (description_embedding <=> $2::vector) AS similarity
     FROM products
     WHERE org_id = $1 AND description_embedding IS NOT NULL
     ORDER BY description_embedding <=> $2::vector
     LIMIT $3::int`,
    [orgId, toSql(vector), limit],
  );
  const shape = (r: Record<string, unknown>, match: ProductMatch["match"]): ProductMatch => ({
    sku: r.sku === null ? null : String(r.sku),
    name: String(r.name),
    description: r.description === null ? null : String(r.description),
    list_price: Number(r.list_price),
    match,
    similarity: r.similarity === undefined ? null : Math.round(Number(r.similarity) * 1000) / 1000,
  });
  const found = byCode.map((r) => shape(r, "code"));
  for (const r of byMeaning) {
    const product = shape(r, "meaning");
    if ((product.similarity ?? 0) >= threshold && !found.some((f) => f.name === product.name)) found.push(product);
  }
  return found.slice(0, limit);
}

/**
 * Replaces a document and all its passages for the company, in the caller's
 * transaction, so readers see the old version or the new one, never a mix.
 */
export async function replaceDocument(
  query: Query,
  orgId: string,
  document: { document_id: string; title: string; rules: string[] },
  vectors: number[][],
): Promise<{ document_id: string; title: string; passages: number; replaced: boolean }> {
  if (!DOCUMENT_ID.test(document.document_id)) throw new DocumentError("document_id is lower-case words joined by hyphens, like returns or credit-terms.");
  if (vectors.length !== document.rules.length) throw new Error("One embedding per rule is needed.");
  const removed = await query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2 RETURNING document_id", [orgId, document.document_id]);
  await query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, document.document_id, document.title]);
  await query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, x.line, x.content, x.embedding::vector
     FROM unnest($3::int[], $4::text[], $5::text[]) AS x(line, content, embedding)`,
    [orgId, document.document_id, document.rules.map((_, i) => i + 1), document.rules, vectors.map(toSql)],
  );
  return { document_id: document.document_id, title: document.title, passages: document.rules.length, replaced: removed.length > 0 };
}
