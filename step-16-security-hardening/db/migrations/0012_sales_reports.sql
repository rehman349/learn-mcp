CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id TEXT NOT NULL REFERENCES public.tenants (org_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'failed')),
  current_step TEXT NOT NULL DEFAULT 'queued',
  orders_scanned INTEGER NOT NULL DEFAULT 0,
  summary_json JSONB,
  approved_by_user_id TEXT,
  approval_note TEXT,
  refusal_reason TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_created
  ON public.sales_reports (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_status
  ON public.sales_reports (org_id, status, report_year);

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
