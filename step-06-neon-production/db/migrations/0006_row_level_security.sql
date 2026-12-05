-- 0006: row-level security on every table that holds a company's rows.
--
-- One policy per table, for every role (there is no TO clause), with the same
-- test for reading and for writing:
--   USING      (org_id = current_setting('app.tenant_id', true))
--   WITH CHECK (org_id = current_setting('app.tenant_id', true))
-- USING decides which rows a query can see, update or delete; WITH CHECK
-- refuses a new or changed row for another company. current_setting(..., true)
-- returns null when no company was set, and org_id = null is never true, so a
-- query that forgets to set the company sees nothing: it fails closed.
--
-- The Worker sets the company once per transaction (forTenant in src/db.ts),
-- with set_config('app.tenant_id', <company from the verified token>, true);
-- the final true makes it last only until that transaction ends.
--
-- ENABLE turns the policies on; FORCE applies them to the table's owner too,
-- so the owner's seed and migration scripts set the company the same way.
-- (On Neon the owner, neondb_owner, has BYPASSRLS and skips policies anyway;
-- the tests run the scripts as an owner without it, to prove they still work.)

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON categories
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON staging.flat_sales
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_1nf FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON staging.order_lines_1nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.orders_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON staging.orders_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.products_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.products_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON staging.products_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON staging.order_lines_2nf
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
