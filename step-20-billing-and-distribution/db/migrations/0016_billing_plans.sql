CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_tool_limit INTEGER NOT NULL CHECK (monthly_tool_limit > 0),
  monthly_report_limit INTEGER NOT NULL CHECK (monthly_report_limit > 0),
  monthly_import_limit INTEGER NOT NULL CHECK (monthly_import_limit > 0),
  stripe_price_id TEXT
);

INSERT INTO public.billing_plans (
  plan_id,
  display_name,
  monthly_price_cents,
  monthly_tool_limit,
  monthly_report_limit,
  monthly_import_limit,
  stripe_price_id
) VALUES
  ('free', 'Free', 0, 100, 2, 1, NULL),
  ('pro', 'Pro', 2900, 2500, 25, 20, 'price_stockroom_pro_test'),
  ('team', 'Team', 9900, 15000, 200, 100, 'price_stockroom_team_test')
ON CONFLICT (plan_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id TEXT PRIMARY KEY REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id) DEFAULT 'free',
  status TEXT NOT NULL CHECK (status IN ('active', 'past_due', 'canceled')) DEFAULT 'active',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_billing_event_created BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_company_subscriptions_stripe_sub
  ON public.company_subscriptions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_subscriptions_tenant_isolation ON public.company_subscriptions;
CREATE POLICY company_subscriptions_tenant_isolation
  ON public.company_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stripe_checkout_sessions_org
  ON public.stripe_checkout_sessions (org_id, created_at DESC);

ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_checkout_sessions_tenant_isolation ON public.stripe_checkout_sessions;
CREATE POLICY stripe_checkout_sessions_tenant_isolation
  ON public.stripe_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  event_created BIGINT NOT NULL,
  org_id TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION public.resolve_billing_org_by_session(p_session_id TEXT)
RETURNS TABLE(org_id TEXT, plan_id TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.org_id, s.plan_id
  FROM public.stripe_checkout_sessions s
  WHERE s.session_id = p_session_id
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.resolve_billing_org_by_subscription(p_subscription_id TEXT)
RETURNS TABLE(org_id TEXT, plan_id TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT cs.org_id, cs.plan_id
  FROM public.company_subscriptions cs
  WHERE cs.stripe_subscription_id = p_subscription_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_billing_org_by_session(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_billing_org_by_subscription(TEXT) FROM PUBLIC;
REVOKE TRUNCATE ON TABLE
  public.billing_plans,
  public.company_subscriptions,
  public.stripe_checkout_sessions,
  public.stripe_webhook_events
FROM PUBLIC;
