CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL CHECK (length(trim(org_id)) > 0),
  document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
  line INTEGER NOT NULL CHECK (line >= 1),
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

CREATE INDEX IF NOT EXISTS idx_policy_passages_org_doc
  ON public.policy_passages (org_id, document_id);

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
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
  public.policy_passages
FROM PUBLIC, CURRENT_USER;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public.policy_documents,
      public.policy_passages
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
      public.policy_passages
    FROM stockroom_app;
  END IF;
END
$$;
