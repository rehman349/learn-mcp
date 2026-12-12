CREATE TABLE IF NOT EXISTS public.tool_audit_logs (
  org_id TEXT NOT NULL REFERENCES public.tenants (org_id) ON DELETE CASCADE,
  audit_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'error', 'input_required')),
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_tool_audit_logs_org_created
  ON public.tool_audit_logs (org_id, created_at DESC, audit_id DESC);

CREATE INDEX IF NOT EXISTS idx_tool_audit_logs_org_tool_created
  ON public.tool_audit_logs (org_id, tool_name, created_at DESC);

ALTER TABLE public.tool_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tool_audit_logs;
CREATE POLICY tenant_isolation ON public.tool_audit_logs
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
  public.sales_reports,
  public.domain_events,
  public.tool_audit_logs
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
      public.sales_reports,
      public.domain_events,
      public.tool_audit_logs
    FROM neondb_owner;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT ON TABLE
      public.tool_audit_logs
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
      public.sales_reports,
      public.domain_events,
      public.tool_audit_logs
    FROM stockroom_app;
  END IF;
END
$$;
