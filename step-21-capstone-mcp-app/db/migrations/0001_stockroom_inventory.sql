DROP SCHEMA IF EXISTS staging CASCADE;
DROP TABLE IF EXISTS
  public.billing_plans,
  public.company_subscriptions,
  public.stripe_checkout_sessions,
  public.stripe_webhook_events,
  public.order_items,
  public.orders,
  public.customers,
  public.categories,
  public.company_settings,
  public.policy_passages,
  public.policy_documents,
  public.company_playbooks,
  public.order_import_rows,
  public.order_imports,
  public.sales_reports,
  public.domain_events,
  public.tool_audit_logs,
  public.purchase_order_items,
  public.purchase_orders,
  public.stock_movements,
  public.stock_batches,
  public.products,
  public.suppliers,
  public.tenants,
  public.schema_migrations
CASCADE;

CREATE TABLE public.tenants (
  org_id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  reorder_approval_threshold_cents INTEGER NOT NULL DEFAULT 100000 CHECK (reorder_approval_threshold_cents >= 0),
  playbook_markdown TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  supplier_id TEXT NOT NULL,
  name TEXT NOT NULL,
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days >= 0 AND lead_time_days <= 365),
  payment_terms TEXT NOT NULL DEFAULT 'Net 30',
  notes TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  default_supplier_id TEXT NOT NULL,
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  reorder_point INTEGER NOT NULL CHECK (reorder_point >= 0),
  daily_usage_rate NUMERIC(10, 2) NOT NULL DEFAULT 1.00 CHECK (daily_usage_rate >= 0),
  unit TEXT NOT NULL DEFAULT 'units',
  PRIMARY KEY (org_id, sku),
  FOREIGN KEY (org_id, default_supplier_id)
    REFERENCES public.suppliers(org_id, supplier_id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.stock_batches (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  quantity_on_hand INTEGER NOT NULL CHECK (quantity_on_hand >= 0),
  expires_on DATE NOT NULL,
  warehouse_bin TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, batch_id),
  FOREIGN KEY (org_id, sku)
    REFERENCES public.products(org_id, sku)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_stock_batches_fefo
  ON public.stock_batches (org_id, sku, expires_on ASC);

CREATE TABLE IF NOT EXISTS public.stock_movements (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  movement_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('receipt', 'sale', 'adjustment', 'write_off')),
  quantity_delta INTEGER NOT NULL CHECK (quantity_delta <> 0),
  actor_user_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, sku)
    REFERENCES public.products(org_id, sku)
    ON DELETE RESTRICT,
  FOREIGN KEY (org_id, batch_id)
    REFERENCES public.stock_batches(org_id, batch_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_stock_movements_org_time
  ON public.stock_movements (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  po_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending_approval', 'approved', 'sent', 'delivered', 'cancelled', 'refused')) DEFAULT 'pending_approval',
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  created_by_user_id TEXT NOT NULL,
  approved_by_user_id TEXT,
  workflow_instance_id TEXT,
  notes TEXT NOT NULL DEFAULT '',
  expected_delivery_date DATE,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.suppliers(org_id, supplier_id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_org_status
  ON public.purchase_orders (org_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.purchase_order_items (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  po_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  PRIMARY KEY (org_id, po_id, sku),
  FOREIGN KEY (org_id, po_id)
    REFERENCES public.purchase_orders(org_id, po_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, sku)
    REFERENCES public.products(org_id, sku)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.tool_audit_logs (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  audit_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error', 'input_required')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_tool_audit_logs_org_time
  ON public.tool_audit_logs (org_id, created_at DESC);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenants_rls ON public.tenants;
CREATE POLICY tenants_rls ON public.tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS suppliers_rls ON public.suppliers;
CREATE POLICY suppliers_rls ON public.suppliers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS products_rls ON public.products;
CREATE POLICY products_rls ON public.products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stock_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_batches FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stock_batches_rls ON public.stock_batches;
CREATE POLICY stock_batches_rls ON public.stock_batches
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stock_movements_rls ON public.stock_movements;
CREATE POLICY stock_movements_rls ON public.stock_movements
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS purchase_orders_rls ON public.purchase_orders;
CREATE POLICY purchase_orders_rls ON public.purchase_orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.purchase_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS purchase_order_items_rls ON public.purchase_order_items;
CREATE POLICY purchase_order_items_rls ON public.purchase_order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.tool_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tool_audit_logs_rls ON public.tool_audit_logs;
CREATE POLICY tool_audit_logs_rls ON public.tool_audit_logs
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON TABLE
  public.tenants,
  public.suppliers,
  public.products,
  public.stock_batches,
  public.stock_movements,
  public.purchase_orders,
  public.purchase_order_items,
  public.tool_audit_logs
FROM PUBLIC;
