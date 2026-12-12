ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS months INTEGER NOT NULL DEFAULT 12 CHECK (months BETWEEN 1 AND 36),
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS progress_message TEXT NOT NULL DEFAULT 'Queued',
  ADD COLUMN IF NOT EXISTS pages_fetched INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS input_request_json JSONB,
  ADD COLUMN IF NOT EXISTS confirmation_received_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT c.conname
    FROM pg_constraint c
    INNER JOIN pg_class t ON t.oid = c.conrelid
    INNER JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'sales_reports'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.sales_reports DROP CONSTRAINT IF EXISTS %I', rec.conname);
  END LOOP;
END
$$;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('queued', 'running', 'input_required', 'awaiting_approval', 'published', 'refused', 'cancelled', 'failed'));

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports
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
  public.order_import_rows,
  public.sales_reports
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
      public.order_import_rows,
      public.sales_reports
    FROM neondb_owner;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.sales_reports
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
      public.order_import_rows,
      public.sales_reports
    FROM stockroom_app;
  END IF;
END
$$;
