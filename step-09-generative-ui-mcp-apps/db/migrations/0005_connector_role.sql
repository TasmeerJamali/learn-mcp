-- 0005: stockroom_app, the least-privilege role the Worker connects as.
--
-- The Worker reaches Neon only through Hyperdrive, signed in as stockroom_app.
-- This role can read and write the companies' rows and nothing else:
--   - NOBYPASSRLS (and not a superuser), so the row-level security policies in
--     0006 always apply to it;
--   - no CREATE on any schema and owns no table, so it can't change the schema;
--   - no TRUNCATE, because row-level security doesn't apply to TRUNCATE;
--   - no access at all to schema_migrations or to the staging steps of the
--     normalization, and read-only access to the imported spreadsheet.
--
-- It is created here, in SQL, on purpose. A role made in Neon's console or API
-- joins neon_superuser and gets BYPASSRLS, which skips every policy (Neon's own
-- neondb_owner has it). Its password is never in git: scripts/set-app-password.ts
-- sets a random one on each branch, and only Hyperdrive and the git-ignored .env
-- ever hold it.
--
-- Roles belong to the whole Postgres server, not to one database, so the role
-- may already exist (another database, or a branch made from one that has it).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
-- create_order takes the next order id from the orders table's own sequence.
GRANT USAGE ON SEQUENCE orders_order_id_seq TO stockroom_app;

-- Neither role may TRUNCATE: it empties a table without looking at row-level
-- security. The owner keeps ownership (it runs the migrations) but loses the right.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, stockroom_app, CURRENT_USER;
