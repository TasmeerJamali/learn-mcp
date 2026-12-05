-- Step 13: year-end sales reports. start_sales_report records a run here before
-- the Workflow starts it; each of the run's steps moves its stage along; the
-- finished report waits here for an admin's approval before it is published.
-- One row per run: saving the report again (a retried step) overwrites the same row.

CREATE TABLE sales_reports (
  org_id         text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  run_id         uuid        NOT NULL,
  started_by     text        NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  year           smallint    NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  stage          text        NOT NULL DEFAULT 'starting'
                             CHECK (stage IN ('starting', 'reading', 'awaiting approval', 'published', 'refused', 'expired')),
  current_step   text        NOT NULL DEFAULT 'waiting to start' CHECK (length(current_step) <= 100),
  report         jsonb       CHECK (report IS NULL OR pg_column_size(report) <= 200000),
  approved_by    text        CHECK (approved_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  refused_reason text        CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id)
);
COMMENT ON TABLE sales_reports IS 'Year-end sales report runs: who started each, how far it got, the report, and its approval.';
CREATE INDEX sales_reports_by_company ON sales_reports (org_id, created_at DESC);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON sales_reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, CURRENT_USER;
