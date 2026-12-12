CREATE TABLE staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5,2) NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
  catalog_price NUMERIC(10,2) NOT NULL CHECK (catalog_price > 0),
  PRIMARY KEY (org_id, order_code, product_sku)
);

INSERT INTO staging.sales_1nf (
  org_id,
  order_code,
  order_date,
  order_status,
  customer_name,
  customer_email,
  customer_city,
  product_sku,
  product_name,
  category_name,
  category_tax_rate,
  quantity,
  unit_price,
  catalog_price
)
SELECT
  f.org_id,
  f.order_code,
  f.order_date,
  f.order_status,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  trim(u.sku),
  trim(u.pname),
  f.category_name,
  f.category_tax_rate,
  trim(u.qty)::INTEGER,
  trim(u.uprice)::NUMERIC(10,2),
  trim(u.cprice)::NUMERIC(10,2)
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_sku, ','),
  string_to_array(f.product_name, ','),
  string_to_array(f.quantity, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.catalog_price, ',')
) AS u(sku, pname, qty, uprice, cprice);
