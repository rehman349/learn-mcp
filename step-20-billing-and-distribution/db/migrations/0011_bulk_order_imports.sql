CREATE TABLE IF NOT EXISTS public.order_imports (
  org_id TEXT NOT NULL REFERENCES public.tenants (org_id) ON DELETE CASCADE,
  import_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused', 'failed')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  total_batches INTEGER NOT NULL CHECK (total_batches >= 0),
  processed_rows INTEGER NOT NULL DEFAULT 0,
  succeeded_rows INTEGER NOT NULL DEFAULT 0,
  failed_rows INTEGER NOT NULL DEFAULT 0,
  refused_rows INTEGER NOT NULL DEFAULT 0,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.order_import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'refused')),
  order_id TEXT,
  error_reason TEXT,
  raw_summary TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.order_imports (org_id, import_id) ON DELETE CASCADE
);

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_id TEXT,
  ADD COLUMN IF NOT EXISTS import_row_number INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_import_row_unique
  ON public.orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_imports_org_user_created
  ON public.order_imports (org_id, started_by_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_import_rows_org_import_status
  ON public.order_import_rows (org_id, import_id, status, row_number);

ALTER TABLE public.order_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.order_imports;
CREATE POLICY tenant_isolation ON public.order_imports
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.order_import_rows;
CREATE POLICY tenant_isolation ON public.order_import_rows
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  public.tenants,
  public.company_settings,
  public.policy_documents,
  public.policy_passages,
  public.company_playbooks,
  public.order_imports,
  public.order_import_rows
FROM PUBLIC, CURRENT_USER;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner') THEN
    REVOKE TRUNCATE ON TABLE
      public.customers,
      public.categories,
      public.products,
      public.orders,
      public.order_items,
      public.tenants,
      public.company_settings,
      public.policy_documents,
      public.policy_passages,
      public.company_playbooks,
      public.order_imports,
      public.order_import_rows
    FROM neondb_owner;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.order_imports,
      public.order_import_rows
    TO stockroom_app;
    REVOKE TRUNCATE ON TABLE
      public.customers,
      public.categories,
      public.products,
      public.orders,
      public.order_items,
      public.tenants,
      public.company_settings,
      public.policy_documents,
      public.policy_passages,
      public.company_playbooks,
      public.order_imports,
      public.order_import_rows
    FROM stockroom_app;
  END IF;
END
$$;
