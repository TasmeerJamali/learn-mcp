-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, category, unit_price and
-- quantity. A few rows hold two products in one cell, for example
-- 'Sugar 1kg; Garbage Bags (30 pack)' with '165; 280' as the price and
-- '48; 9' as the quantity. A query can't sum those prices or count those
-- products without first taking the cell apart.
--
-- The fix: one row per product. unnest() takes the four lists apart side by
-- side, so the first product keeps the first price and quantity, and so on. If
-- a row's lists had different lengths, unnest would fill the gap with NULL and
-- the NOT NULL columns below would stop the migration, instead of guessing.
-- Price and quantity become real numbers now that each cell holds one value.
--
-- The key: an order lists each product once, so (org_id, order_no,
-- product_name) identifies a row. The spreadsheet row it came from is kept, so
-- every value can be traced back.

CREATE TABLE staging.order_lines_1nf (
  org_id          text          NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  order_no        text          NOT NULL,
  product_name    text          NOT NULL,
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  category        text          NOT NULL,
  unit_price      numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  quantity        integer       NOT NULL CHECK (quantity > 0),
  source_row_no   integer       NOT NULL,
  source_position smallint      NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name)
);
COMMENT ON TABLE staging.order_lines_1nf IS 'Step 1 of normalizing flat_sales: one product per row (1NF). Still repeats customer and product details.';

INSERT INTO staging.order_lines_1nf
  (org_id, order_no, product_name, order_date, customer_name, customer_email, customer_city,
   category, unit_price, quantity, source_row_no, source_position)
SELECT f.org_id,
       btrim(f.order_no),
       btrim(cell.product_name),
       f.order_date,
       btrim(f.customer_name),
       btrim(f.customer_email),
       btrim(f.customer_city),
       btrim(cell.category),
       btrim(cell.unit_price)::numeric(12,2),
       btrim(cell.quantity)::integer,
       f.row_no,
       cell.position
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
       string_to_array(f.product_name, ';'),
       string_to_array(f.category, ';'),
       string_to_array(f.unit_price, ';'),
       string_to_array(f.quantity, ';')
     ) WITH ORDINALITY AS cell(product_name, category, unit_price, quantity, position);
