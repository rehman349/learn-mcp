CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY REFERENCES public.tenants (org_id) ON DELETE CASCADE,
  sales_targets TEXT NOT NULL CHECK (char_length(trim(sales_targets)) > 0 AND char_length(sales_targets) <= 600),
  product_terms TEXT NOT NULL CHECK (char_length(trim(product_terms)) > 0 AND char_length(product_terms) <= 600),
  sign_off_steps TEXT NOT NULL CHECK (char_length(trim(sign_off_steps)) > 0 AND char_length(sign_off_steps) <= 600),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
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
  public.company_playbooks
FROM PUBLIC, CURRENT_USER;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.company_playbooks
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
      public.company_playbooks
    FROM stockroom_app;
  END IF;
END
$$;
