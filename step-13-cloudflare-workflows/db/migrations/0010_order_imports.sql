-- Step 12: bulk order imports. bulk_import_orders records an import here and
-- puts its rows on a queue; the queue consumer turns each row into an order and
-- records the row's outcome. The row's key (company, import, row number) is what
-- makes a retried message safe: a row already recorded is never ordered twice.

CREATE TABLE imports (
  org_id         text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id      uuid        NOT NULL,
  started_by     text        NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'refused')),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  batches        integer     NOT NULL CHECK (batches BETWEEN 1 AND 20),
  rows_done      integer     NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed    integer     NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  refused_reason text        CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK (rows_done + rows_failed <= total_rows)
);
COMMENT ON TABLE imports IS 'Each bulk order import: who started it, how many rows, and how far it got.';
CREATE INDEX imports_by_starter ON imports (org_id, started_by, created_at DESC);

CREATE TABLE import_rows (
  org_id      text    NOT NULL,
  import_id   uuid    NOT NULL,
  row_no      integer NOT NULL CHECK (row_no >= 2),
  outcome     text    NOT NULL CHECK (outcome IN ('imported', 'failed')),
  order_no    text,
  reason_code text    CHECK (reason_code ~ '^[a-z_]{1,40}$'),
  reason      text    CHECK (length(reason) <= 300),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  -- A failed row says why; an imported one doesn't need to.
  CHECK ((outcome = 'failed') = (reason IS NOT NULL AND reason_code IS NOT NULL))
);
COMMENT ON TABLE import_rows IS 'One outcome per imported CSV row (spreadsheet row numbers, the header being row 1).';

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON imports, import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, stockroom_app, CURRENT_USER;
