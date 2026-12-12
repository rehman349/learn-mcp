CREATE TABLE IF NOT EXISTS public.domain_events (
  org_id TEXT NOT NULL REFERENCES public.tenants (org_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  actor_user_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_domain_events_org_created
  ON public.domain_events (org_id, created_at DESC, event_id DESC);

CREATE INDEX IF NOT EXISTS idx_domain_events_org_type_created
  ON public.domain_events (org_id, event_type, created_at DESC);

ALTER TABLE public.domain_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.domain_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.domain_events;
CREATE POLICY tenant_isolation ON public.domain_events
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
  public.domain_events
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
      public.domain_events
    FROM neondb_owner;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.domain_events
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
      public.domain_events
    FROM stockroom_app;
  END IF;
END
$$;
