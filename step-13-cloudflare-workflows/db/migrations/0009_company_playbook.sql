-- Step 10: each company's playbook, the data behind its company-playbook skill:
-- its sales targets, product terms and sign-off steps, as its admins write them
-- with update_company_playbook. Plain data: the server quotes it into the skill
-- under a heading that says so, and never as instructions to the model.

-- Every item is one line of 1 to max_length characters, with no control
-- characters (no line breaks to start a heading with), and a list has at most
-- max_items items. The tool checks the same limits; this is the second guard.
CREATE FUNCTION playbook_items_ok(items text[], max_items integer, max_length integer)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT
AS $$
  SELECT coalesce(array_length(items, 1), 0) <= max_items
     AND NOT EXISTS (
       SELECT 1 FROM unnest(items) AS item
       WHERE item IS NULL OR length(item) NOT BETWEEN 1 AND max_length OR item ~ '[[:cntrl:]]'
     )
$$;

CREATE TABLE company_playbooks (
  org_id          text        NOT NULL PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  sales_targets   text[]      NOT NULL DEFAULT '{}' CHECK (playbook_items_ok(sales_targets, 5, 200)),
  product_terms   text[]      NOT NULL DEFAULT '{}' CHECK (playbook_items_ok(product_terms, 8, 200)),
  sign_off_steps  text[]      NOT NULL DEFAULT '{}' CHECK (playbook_items_ok(sign_off_steps, 6, 200)),
  -- Goes up by one whenever a list actually changes; it is part of the skill's
  -- SKILL.md, so the skill's digest changes with it and clients ask for approval again.
  revision        integer     NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      text        NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);
COMMENT ON TABLE company_playbooks IS 'Each company''s playbook (sales targets, product terms, sign-off steps), served only to that company as its company-playbook skill.';

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;
