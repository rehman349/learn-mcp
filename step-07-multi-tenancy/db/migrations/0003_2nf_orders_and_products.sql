CREATE TABLE staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_code)
);

CREATE TABLE staging.products_2nf (
  org_id TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5,2) NOT NULL,
  catalog_price NUMERIC(10,2) NOT NULL CHECK (catalog_price > 0),
  PRIMARY KEY (org_id, product_sku)
);

CREATE TABLE staging.order_lines_2nf (
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_code, product_sku),
  FOREIGN KEY (org_id, order_code) REFERENCES staging.orders_2nf (org_id, order_code) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_sku) REFERENCES staging.products_2nf (org_id, product_sku) ON DELETE RESTRICT
);

INSERT INTO staging.orders_2nf (
  org_id,
  order_code,
  order_date,
  order_status,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT ON (org_id, order_code)
  org_id,
  order_code,
  order_date,
  order_status,
  customer_name,
  customer_email,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_code, order_date DESC;

INSERT INTO staging.products_2nf (
  org_id,
  product_sku,
  product_name,
  category_name,
  category_tax_rate,
  catalog_price
)
SELECT DISTINCT ON (org_id, product_sku)
  org_id,
  product_sku,
  product_name,
  category_name,
  category_tax_rate,
  catalog_price
FROM staging.sales_1nf
ORDER BY org_id, product_sku, order_date DESC, order_code DESC;

INSERT INTO staging.order_lines_2nf (
  org_id,
  order_code,
  product_sku,
  quantity,
  unit_price
)
SELECT
  org_id,
  order_code,
  product_sku,
  quantity,
  unit_price
FROM staging.sales_1nf;
