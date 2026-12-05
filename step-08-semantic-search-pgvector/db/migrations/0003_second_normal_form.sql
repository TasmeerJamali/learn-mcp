-- 0003: second normal form (2NF).
--
-- The rule: in a table whose key has several columns, every other column
-- depends on the whole key, not on part of it.
--
-- What breaks it in staging.order_lines_1nf, whose key is
-- (org_id, order_no, product_name):
--   - order_date, customer_name, customer_email and customer_city depend on
--     the order alone (org_id, order_no). An order with four lines stores its
--     date and customer four times, and the copies can disagree: order SO-1148
--     says Islamabad on three of its lines and Lahore on the fourth.
--   - category depends on the product alone (org_id, product_name). Dishwashing
--     Liquid 500ml is 'Household' on some rows and 'Cleaning' on others.
--   - quantity and unit_price depend on the whole key: how many of this
--     product were on this order, and at what price. They stay on the line.
--
-- The fix: three tables, one per thing the facts describe. Where the copies
-- disagree, the migration must choose one value, and the choice is a business
-- rule, written down here and in NOTES.md:
--   - an order's date and customer details: the value most of its lines carry,
--     and on a tie the first line in the spreadsheet;
--   - a product's category: the one most of its rows carry, with the
--     capitalization made consistent ('Personal care' and 'Personal Care' are
--     the same category), and on a tie the alphabetically first.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);
COMMENT ON TABLE staging.orders_2nf IS 'Step 2 (2NF): one row per order. Customer details still depend on the customer, not the order (fixed in 3NF).';

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);
COMMENT ON TABLE staging.products_2nf IS 'Step 2 (2NF): one row per product, with one category.';

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  line_no      smallint      NOT NULL CHECK (line_no > 0),
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name),
  UNIQUE (org_id, order_no, line_no),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);
COMMENT ON TABLE staging.order_lines_2nf IS 'Step 2 (2NF): what each order bought, at the price it was sold for.';

-- One row per order: for each detail, the value most of the order's lines carry.
INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
SELECT l.org_id,
       l.order_no,
       mode() WITHIN GROUP (ORDER BY l.order_date),
       (array_agg(l.customer_name  ORDER BY name_votes.n DESC, l.source_row_no, l.source_position))[1],
       (array_agg(l.customer_email ORDER BY email_votes.n DESC, l.source_row_no, l.source_position))[1],
       (array_agg(l.customer_city  ORDER BY city_votes.n DESC, l.source_row_no, l.source_position))[1]
FROM staging.order_lines_1nf AS l
CROSS JOIN LATERAL (
  SELECT count(*) AS n FROM staging.order_lines_1nf AS o
  WHERE o.org_id = l.org_id AND o.order_no = l.order_no AND o.customer_name = l.customer_name
) AS name_votes
CROSS JOIN LATERAL (
  SELECT count(*) AS n FROM staging.order_lines_1nf AS o
  WHERE o.org_id = l.org_id AND o.order_no = l.order_no AND o.customer_email = l.customer_email
) AS email_votes
CROSS JOIN LATERAL (
  SELECT count(*) AS n FROM staging.order_lines_1nf AS o
  WHERE o.org_id = l.org_id AND o.order_no = l.order_no AND o.customer_city = l.customer_city
) AS city_votes
GROUP BY l.org_id, l.order_no;

-- One row per product: the category most of its rows carry, capitalized consistently.
INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT DISTINCT ON (org_id, product_name) org_id, product_name, category
FROM (
  SELECT org_id, product_name, initcap(category) AS category, count(*) AS votes
  FROM staging.order_lines_1nf
  GROUP BY org_id, product_name, initcap(category)
) AS counted
ORDER BY org_id, product_name, votes DESC, category;

-- The lines keep only what depends on the whole key, numbered in spreadsheet order.
INSERT INTO staging.order_lines_2nf (org_id, order_no, product_name, line_no, quantity, unit_price)
SELECT org_id,
       order_no,
       product_name,
       row_number() OVER (PARTITION BY org_id, order_no ORDER BY source_row_no, source_position),
       quantity,
       unit_price
FROM staging.order_lines_1nf;
