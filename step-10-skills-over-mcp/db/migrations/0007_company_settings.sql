-- 0007: each company's own settings, kept in Postgres under the same rules as
-- its sales: org_id is the key, row-level security is forced, and the Worker
-- reads and writes them as stockroom_app inside forTenant. They are cached in
-- Workers KV under tenantKey(ctx, "settings"), and the cache is cleared on update.
--
-- A company with no row uses the defaults: rupees, a fiscal year starting in
-- July (Pakistan's), and no sales alert threshold.

CREATE TABLE company_settings (
  org_id            text          NOT NULL PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  currency          text          NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold   numeric(14,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at        timestamptz   NOT NULL DEFAULT now(),
  updated_by        text          NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);
COMMENT ON TABLE company_settings IS 'Each company''s settings: currency, fiscal year start month, and the order total that counts as a big sale.';

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;
