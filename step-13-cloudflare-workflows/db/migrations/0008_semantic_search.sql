-- 0008: search by meaning with pgvector.
--
-- Each company's sales policies are stored as documents, and every numbered
-- rule of a document is one passage with its own embedding: 1,024 numbers from
-- the bge-m3 model on Workers AI that place the rule's meaning in space, so a
-- question with different words but the same meaning lands near it. Products
-- get a one-sentence description, its embedding, and a product code (sku).
--
-- Everything follows the step 6 and 7 rules: org_id in every key, row-level
-- security forced with the same policy, stockroom_app may read and write the
-- rows but not change the schema or truncate. Applied to every tenant database
-- with `npm run db:migrate-all`.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (title = btrim(title) AND title <> ''),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);
COMMENT ON TABLE policy_documents IS 'A company''s sales policy documents (discounts, returns, credit terms), one row per document.';

CREATE TABLE policy_passages (
  org_id      text         NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  document_id text         NOT NULL,
  line        smallint     NOT NULL CHECK (line > 0),
  content     text         NOT NULL CHECK (content = btrim(content) AND content <> '' AND length(content) <= 2000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);
COMMENT ON TABLE policy_passages IS 'One passage per numbered rule of a policy document, with its embedding (bge-m3, 1,024 dimensions).';

-- Products: a plain description, its embedding, and a product code.
ALTER TABLE products ADD COLUMN description text CHECK (description IS NULL OR (description = btrim(description) AND description <> ''));
ALTER TABLE products ADD COLUMN description_embedding vector(1024);
ALTER TABLE products ADD COLUMN sku text CHECK (sku IS NULL OR sku ~ '^[A-Z]{2,4}-[0-9]{3,5}$');
ALTER TABLE products ADD CONSTRAINT products_org_id_sku_key UNIQUE (org_id, sku);

-- The descriptions and codes are the same for every company that has these
-- sample products. This is the one statement that must see every company's
-- rows, so it lifts FORCE for itself, inside this migration's transaction
-- (ALTER TABLE locks the table, so no one else reads in between), and puts it
-- back straight after. The owner running it still can't see what a policy
-- would hide from anyone else.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products AS p
SET description = d.description, sku = d.sku
FROM (VALUES
  ('Basmati Rice 5kg', 'GRC-101', 'Long-grain aged basmati rice in a 5 kg bag, for biryani and everyday cooking.'),
  ('Chakki Atta 10kg', 'GRC-102', 'Stone-ground whole wheat flour in a 10 kg sack, for rotis and chapatis.'),
  ('Sugar 1kg', 'GRC-103', 'Refined white sugar in a 1 kg pack, for tea, sweets and baking.'),
  ('Red Lentils 1kg', 'GRC-104', 'Split red lentils (masoor daal) in a 1 kg pack, quick to cook.'),
  ('Cooking Oil 1L', 'GRC-105', 'Refined sunflower cooking oil in a 1 litre bottle, for frying and everyday cooking.'),
  ('Desi Ghee 1kg', 'GRC-106', 'Pure clarified butter (desi ghee) in a 1 kg tin, rich and aromatic.'),
  ('Black Tea 950g', 'BEV-201', 'Strong black tea leaves in a 950 g pack, for doodh patti and kahwa.'),
  ('Instant Coffee 100g', 'BEV-202', 'Instant coffee granules in a 100 g jar that dissolve in hot water or milk.'),
  ('Mango Juice 1L', 'BEV-203', 'Mango fruit drink in a 1 litre pack, best served chilled in summer.'),
  ('Dishwashing Liquid 500ml', 'HHD-301', 'Lemon dishwashing liquid in a 500 ml bottle that cuts grease on plates and pans.'),
  ('Laundry Detergent 1kg', 'HHD-302', 'Washing powder in a 1 kg pack for machine and hand washing of clothes.'),
  ('Floor Cleaner 1L', 'HHD-303', 'Disinfectant floor cleaner in a 1 litre bottle that kills germs on tiles and marble.'),
  ('Garbage Bags (30 pack)', 'HHD-304', 'Strong black garbage bags, 30 to a roll, for kitchen and office bins.'),
  ('Bath Soap 120g', 'PRC-401', 'Moisturising bath soap bar of 120 g with a mild fragrance.'),
  ('Shampoo 360ml', 'PRC-402', 'Anti-dandruff shampoo in a 360 ml bottle for daily hair care.'),
  ('Toothpaste 150g', 'PRC-403', 'Fluoride toothpaste in a 150 g tube that protects against cavities.'),
  ('A4 Paper Ream', 'STN-501', 'A ream of 500 sheets of white A4 printing paper, 80 gsm, for offices and schools.'),
  ('Ballpoint Pens (box of 50)', 'STN-502', 'A box of 50 blue ballpoint pens for schools and offices.')
) AS d(name, sku, description)
WHERE p.name = d.name;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

-- Nearest-neighbour indexes (HNSW, cosine distance). At a few hundred rows
-- Postgres scans instead (EXPLAIN shows it, NOTES.md has the numbers); these
-- start to matter at tens of thousands of passages.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;
