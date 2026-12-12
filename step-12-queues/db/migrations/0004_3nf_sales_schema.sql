CREATE TABLE public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL CHECK (position('@' in email) > 1),
  city TEXT NOT NULL CHECK (length(trim(city)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  tax_rate NUMERIC(5,2) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  category_id TEXT NOT NULL,
  catalog_price NUMERIC(10,2) NOT NULL CHECK (catalog_price > 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id) ON DELETE RESTRICT
);

CREATE TABLE public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'pending', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id) ON DELETE RESTRICT
);

CREATE TABLE public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id) ON DELETE RESTRICT
);

CREATE INDEX idx_orders_org_date ON public.orders (org_id, order_date DESC);
CREATE INDEX idx_orders_org_customer ON public.orders (org_id, customer_id);
CREATE INDEX idx_products_org_category ON public.products (org_id, category_id);
CREATE INDEX idx_order_items_org_product ON public.order_items (org_id, product_id);

INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, lower(customer_email))
  org_id,
  'cust_' || substr(md5(lower(customer_email)), 1, 12),
  customer_name,
  lower(customer_email),
  customer_city
FROM staging.orders_2nf
ORDER BY org_id, lower(customer_email), order_date DESC, order_code DESC;

INSERT INTO public.categories (org_id, category_id, name, tax_rate)
SELECT DISTINCT ON (org_id, lower(category_name))
  org_id,
  'cat_' || substr(md5(lower(category_name)), 1, 12),
  category_name,
  category_tax_rate
FROM staging.sales_1nf
ORDER BY org_id, lower(category_name), order_date DESC, order_code DESC;

INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price)
SELECT
  p.org_id,
  'prod_' || substr(md5(lower(p.product_sku)), 1, 12),
  p.product_sku,
  p.product_name,
  c.category_id,
  p.catalog_price
FROM staging.products_2nf p
INNER JOIN public.categories c
  ON c.org_id = p.org_id
  AND lower(c.name) = lower(p.category_name);

INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  o.org_id,
  o.order_code,
  c.customer_id,
  o.order_date,
  o.order_status
FROM staging.orders_2nf o
INNER JOIN public.customers c
  ON c.org_id = o.org_id
  AND lower(c.email) = lower(o.customer_email);

INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
  l.org_id,
  l.order_code,
  p.product_id,
  l.quantity,
  l.unit_price
FROM staging.order_lines_2nf l
INNER JOIN public.products p
  ON p.org_id = l.org_id
  AND p.sku = l.product_sku;
