/**
 * Company settings: currency, fiscal year start and the order total that counts
 * as a big sale. Stored in Postgres (company_settings, row-level security
 * forced) and cached in Workers KV under tenantKey(ctx, "settings"), so every
 * cache entry is scoped to one company. An update writes Postgres first, then
 * clears the cache entry, so the next read refills it from the database.
 */
import type { Query } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

export interface CompanySettings {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
  updated_at: string | null;
}

/** What a company gets before anyone changes anything (and what a missing row means). */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscal_year_start: 7, sales_threshold: 0, updated_at: null };
/** How long a cached copy may live, at most; an update clears it at once anyway. */
export const SETTINGS_CACHE_SECONDS = 3600;
/** The currencies the tool accepts: the ones Stockroom's customers trade in. */
export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR", "CNY", "INR"] as const;

export const settingsKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

function shape(row: Record<string, unknown> | undefined): CompanySettings {
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    currency: String(row.currency),
    fiscal_year_start: Number(row.fiscal_year_start),
    sales_threshold: Number(row.sales_threshold),
    updated_at: row.updated_at ? new Date(String(row.updated_at)).toISOString() : null,
  };
}

/** Reads from the cache, or from Postgres (then caches). `source` says which, for the record. */
export async function readSettings(
  ctx: TenantContext,
  kv: KVNamespace,
  load: (work: (query: Query) => Promise<Record<string, unknown> | undefined>) => Promise<Record<string, unknown> | undefined>,
): Promise<{ settings: CompanySettings; source: "cache" | "database" }> {
  const cached = await kv.get<CompanySettings>(settingsKey(ctx), "json").catch(() => null);
  if (cached) return { settings: cached, source: "cache" };
  const row = await load(async (query) => (await query("SELECT currency, fiscal_year_start, sales_threshold, updated_at FROM company_settings WHERE org_id = $1", [ctx.orgId]))[0]);
  const settings = shape(row);
  await kv.put(settingsKey(ctx), JSON.stringify(settings), { expirationTtl: SETTINGS_CACHE_SECONDS }).catch(() => {});
  return { settings, source: "database" };
}

export interface SettingsChange {
  currency?: string;
  fiscal_year_start?: number;
  sales_threshold?: number;
}

/** Writes the change (keeping whatever isn't changed), in the caller's transaction. */
export async function writeSettings(query: Query, ctx: TenantContext, change: SettingsChange): Promise<CompanySettings> {
  const [row] = await query<Record<string, unknown>>(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
     VALUES ($1, coalesce($2, $5), coalesce($3::smallint, $6::smallint), coalesce($4::numeric, $7::numeric), $8)
     ON CONFLICT (org_id) DO UPDATE SET
       currency = coalesce($2, company_settings.currency),
       fiscal_year_start = coalesce($3::smallint, company_settings.fiscal_year_start),
       sales_threshold = coalesce($4::numeric, company_settings.sales_threshold),
       updated_at = now(),
       updated_by = $8
     RETURNING currency, fiscal_year_start, sales_threshold, updated_at`,
    [
      ctx.orgId,
      change.currency ?? null,
      change.fiscal_year_start ?? null,
      change.sales_threshold ?? null,
      DEFAULT_SETTINGS.currency,
      DEFAULT_SETTINGS.fiscal_year_start,
      DEFAULT_SETTINGS.sales_threshold,
      ctx.userId,
    ],
  );
  return shape(row);
}
