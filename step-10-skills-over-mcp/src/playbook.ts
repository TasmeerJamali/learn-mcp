/**
 * Each company's playbook (step 10): its sales targets, product terms and
 * sign-off steps, written by its admins with update_company_playbook and served
 * to its own users as the company-playbook skill (src/skills.ts). Like every
 * other tool query, each statement names the company itself (org_id = $1) and
 * runs inside the caller's forTenant transaction, with row-level security behind it.
 */
import type { Query } from "./db";

/** How many items each list may hold, and how long one item may be. The database checks the same (0009). */
export const PLAYBOOK_LIMITS = {
  sales_targets: { items: 5, length: 200 },
  product_terms: { items: 8, length: 200 },
  sign_off_steps: { items: 6, length: 200 },
} as const;
export type PlaybookList = keyof typeof PLAYBOOK_LIMITS;
export const PLAYBOOK_LISTS = Object.keys(PLAYBOOK_LIMITS) as PlaybookList[];

export interface Playbook {
  sales_targets: string[];
  product_terms: string[];
  sign_off_steps: string[];
  /** Goes up by one whenever a list actually changes. */
  revision: number;
  updated_at: string;
}

export const PLAYBOOK_READ_SQL =
  "SELECT sales_targets, product_terms, sign_off_steps, revision, updated_at FROM company_playbooks WHERE org_id = $1";
/** The same row, locked until the transaction ends, so two admins saving at once take turns. */
export const PLAYBOOK_LOCK_SQL = `${PLAYBOOK_READ_SQL} FOR UPDATE`;
export const PLAYBOOK_WRITE_SQL = `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, revision, updated_by)
   VALUES ($1, $2::text[], $3::text[], $4::text[], $5, $6)
   ON CONFLICT (org_id) DO UPDATE SET
     sales_targets = EXCLUDED.sales_targets,
     product_terms = EXCLUDED.product_terms,
     sign_off_steps = EXCLUDED.sign_off_steps,
     revision = EXCLUDED.revision,
     updated_at = now(),
     updated_by = EXCLUDED.updated_by
   RETURNING sales_targets, product_terms, sign_off_steps, revision, updated_at`;

function shape(row: Record<string, unknown>): Playbook {
  const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  return {
    sales_targets: list(row.sales_targets),
    product_terms: list(row.product_terms),
    sign_off_steps: list(row.sign_off_steps),
    revision: Number(row.revision),
    updated_at: new Date(String(row.updated_at)).toISOString(),
  };
}

/** The company's playbook, or null when its admins never saved one. */
export async function readPlaybook(query: Query, orgId: string): Promise<Playbook | null> {
  const [row] = await query<Record<string, unknown>>(PLAYBOOK_READ_SQL, [orgId]);
  return row ? shape(row) : null;
}

export type PlaybookChange = Partial<Record<PlaybookList, string[]>>;

/**
 * Saves the lists that are given (each replaces the saved list; [] empties it)
 * and keeps the others, in the caller's transaction. The revision goes up only
 * when something actually changed, so saving the same playbook again keeps the
 * skill's digest, and users aren't asked to approve it again for nothing.
 */
export async function writePlaybook(
  query: Query,
  ctx: { orgId: string; userId: string },
  change: PlaybookChange,
): Promise<Playbook & { changed: boolean }> {
  const [row] = await query<Record<string, unknown>>(PLAYBOOK_LOCK_SQL, [ctx.orgId]);
  const before = row ? shape(row) : null;
  const next = {
    sales_targets: change.sales_targets ?? before?.sales_targets ?? [],
    product_terms: change.product_terms ?? before?.product_terms ?? [],
    sign_off_steps: change.sign_off_steps ?? before?.sign_off_steps ?? [],
  };
  if (before && PLAYBOOK_LISTS.every((list) => JSON.stringify(before[list]) === JSON.stringify(next[list]))) {
    return { ...before, changed: false };
  }
  const [saved] = await query<Record<string, unknown>>(PLAYBOOK_WRITE_SQL, [
    ctx.orgId,
    next.sales_targets,
    next.product_terms,
    next.sign_off_steps,
    (before?.revision ?? 0) + 1,
    ctx.userId,
  ]);
  return { ...shape(saved!), changed: true };
}
