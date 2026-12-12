import { Client } from "pg";
import {
  resolveTenantDbConnections,
  resolveTenantRunner,
  ToolValidationError,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "./db";
import { isAdminRole, type TenantContext } from "./tenant";
import {
  currentBillingMonthUtc,
  getOrgUsageStub,
  type MonthlyUsageSnapshot,
  type UsageMetricKind,
} from "./org-usage";

export const BILLING_PLAN_IDS = ["free", "pro", "team"] as const;
export type BillingPlanId = (typeof BILLING_PLAN_IDS)[number];

export const UPGRADE_TARGET_PLAN_IDS = ["pro", "team"] as const;
export type UpgradeTargetPlanId = (typeof UPGRADE_TARGET_PLAN_IDS)[number];

export const SUBSCRIPTION_STATUSES = ["active", "past_due", "canceled"] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export interface BillingPlanSpec {
  planId: BillingPlanId;
  displayName: string;
  monthlyPriceCents: number;
  monthlyToolLimit: number;
  monthlyReportLimit: number;
  monthlyImportLimit: number;
  stripePriceId: string | null;
}

export interface CompanySubscriptionState {
  orgId: string;
  planId: BillingPlanId;
  displayName: string;
  status: SubscriptionStatus;
  monthlyPriceCents: number;
  monthlyToolLimit: number;
  monthlyReportLimit: number;
  monthlyImportLimit: number;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastBillingEventCreated: number;
  updatedAt: string;
}

export interface CheckoutSessionResult {
  sessionId: string;
  checkoutUrl: string;
  targetPlan: UpgradeTargetPlanId;
  mode: "stripe_test_api" | "test_placeholder";
}

export interface BillingWebhookStore {
  recordWebhookEventOnce: (input: {
    eventId: string;
    eventType: string;
    eventCreated: number;
    orgId: string | null;
  }) => Promise<boolean>;
  resolveOrgBySessionId: (
    sessionId: string,
  ) => Promise<{ orgId: string; planId: BillingPlanId } | null>;
  resolveOrgBySubscriptionId: (
    subscriptionId: string,
  ) => Promise<{ orgId: string; planId: BillingPlanId } | null>;
  applySubscriptionUpdate: (input: {
    orgId: string;
    planId?: BillingPlanId;
    status: SubscriptionStatus;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    eventCreated: number;
    sessionId?: string | null;
  }) => Promise<{ applied: boolean; reason?: string }>;
}

export interface StripeWebhookProcessResult {
  statusCode: 200 | 400;
  handled: boolean;
  duplicate?: boolean;
  ignoredOutOfOrder?: boolean;
  orgId?: string | null;
  message: string;
}

export const DEFAULT_BILLING_PLANS: Record<BillingPlanId, BillingPlanSpec> = {
  free: {
    planId: "free",
    displayName: "Free",
    monthlyPriceCents: 0,
    monthlyToolLimit: 100,
    monthlyReportLimit: 2,
    monthlyImportLimit: 1,
    stripePriceId: null,
  },
  pro: {
    planId: "pro",
    displayName: "Pro",
    monthlyPriceCents: 2900,
    monthlyToolLimit: 2500,
    monthlyReportLimit: 25,
    monthlyImportLimit: 20,
    stripePriceId: "price_stockroom_pro_test",
  },
  team: {
    planId: "team",
    displayName: "Team",
    monthlyPriceCents: 9900,
    monthlyToolLimit: 15000,
    monthlyReportLimit: 200,
    monthlyImportLimit: 100,
    stripePriceId: "price_stockroom_team_test",
  },
};

export const PLAN_EXEMPT_TOOLS = new Set<string>([
  "get_my_plan",
  "request_plan_upgrade",
]);

export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

let testWebhookStoreOverride: BillingWebhookStore | null = null;
let testSubscriptionOverride:
  | ((orgId: string) => Promise<CompanySubscriptionState | null>)
  | null = null;

export function setTestBillingWebhookStore(
  store: BillingWebhookStore | null,
): void {
  testWebhookStoreOverride = store;
}

export function setTestSubscriptionOverride(
  fn: ((orgId: string) => Promise<CompanySubscriptionState | null>) | null,
): void {
  testSubscriptionOverride = fn;
}

function normalizePlanId(raw: unknown): BillingPlanId {
  if (raw === "pro" || raw === "team" || raw === "free") {
    return raw;
  }
  return "free";
}

function normalizeSubStatus(raw: unknown): SubscriptionStatus {
  if (raw === "active" || raw === "past_due" || raw === "canceled") {
    return raw;
  }
  return "active";
}

export function buildPlanUpgradeUrl(
  origin: string,
  targetPlan: UpgradeTargetPlanId = "pro",
): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `${cleanOrigin}/billing/upgrade?plan=${targetPlan}`;
}

export async function getCompanySubscription(
  tx: SqlExecutor,
  ctx: Pick<TenantContext, "orgId">,
): Promise<CompanySubscriptionState> {
  if (testSubscriptionOverride) {
    const override = await testSubscriptionOverride(ctx.orgId);
    if (override) {
      return override;
    }
  }

  const res = await tx.query<{
    plan_id: string;
    status: string;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    last_billing_event_created: string | number;
    updated_at: string;
    display_name: string;
    monthly_price_cents: string | number;
    monthly_tool_limit: string | number;
    monthly_report_limit: string | number;
    monthly_import_limit: string | number;
  }>(
    `SELECT cs.plan_id,
            cs.status,
            cs.stripe_customer_id,
            cs.stripe_subscription_id,
            cs.last_billing_event_created,
            cs.updated_at::text AS updated_at,
            bp.display_name,
            bp.monthly_price_cents,
            bp.monthly_tool_limit,
            bp.monthly_report_limit,
            bp.monthly_import_limit
     FROM public.company_subscriptions cs
     INNER JOIN public.billing_plans bp ON bp.plan_id = cs.plan_id
     WHERE cs.org_id = $1
     LIMIT 1`,
    [ctx.orgId],
  );

  const row = res.rows[0];
  if (!row) {
    const fallback = DEFAULT_BILLING_PLANS.free;
    return {
      orgId: ctx.orgId,
      planId: fallback.planId,
      displayName: fallback.displayName,
      status: "active",
      monthlyPriceCents: fallback.monthlyPriceCents,
      monthlyToolLimit: fallback.monthlyToolLimit,
      monthlyReportLimit: fallback.monthlyReportLimit,
      monthlyImportLimit: fallback.monthlyImportLimit,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastBillingEventCreated: 0,
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    orgId: ctx.orgId,
    planId: normalizePlanId(row.plan_id),
    displayName: row.display_name,
    status: normalizeSubStatus(row.status),
    monthlyPriceCents: Number(row.monthly_price_cents),
    monthlyToolLimit: Number(row.monthly_tool_limit),
    monthlyReportLimit: Number(row.monthly_report_limit),
    monthlyImportLimit: Number(row.monthly_import_limit),
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    lastBillingEventCreated: Number(row.last_billing_event_created ?? 0),
    updatedAt: row.updated_at,
  };
}

export async function verifyCompanyActivePlanForBackgroundWork(
  runForTenant: TenantTransactionRunner,
  ctx: TenantContext,
  workKind: "report" | "import",
): Promise<{ allowed: boolean; reason: string | null; planId: BillingPlanId }> {
  const sub = await runForTenant(
    ctx,
    (tx) => getCompanySubscription(tx, ctx),
    "read_only",
  );
  if (sub.status !== "active") {
    return {
      allowed: false,
      planId: sub.planId,
      reason: `Refused: company subscription status is "${sub.status}". Renew or upgrade your plan to resume ${workKind} work.`,
    };
  }
  return { allowed: true, reason: null, planId: sub.planId };
}

export async function enforcePlanAndUsage(params: {
  workerEnv: Env;
  runForTenant: TenantTransactionRunner;
  ctx: TenantContext;
  toolName: string;
  origin: string;
  metricKind?: UsageMetricKind;
  cost?: number;
}): Promise<
  | {
      allowed: true;
      subscription: CompanySubscriptionState;
      usage: MonthlyUsageSnapshot;
    }
  | {
      allowed: false;
      errorCode: "PLAN_INACTIVE" | "PLAN_LIMIT_EXCEEDED";
      message: string;
      upgradeUrl: string;
    }
> {
  const { workerEnv, runForTenant, ctx, toolName, origin } = params;
  const sub = await runForTenant(
    ctx,
    (tx) => getCompanySubscription(tx, ctx),
    "read_only",
  );
  const upgradeUrl = buildPlanUpgradeUrl(
    origin,
    sub.planId === "free" ? "pro" : "team",
  );

  if (sub.status !== "active") {
    return {
      allowed: false,
      errorCode: "PLAN_INACTIVE",
      upgradeUrl,
      message: `Plan inactive (${sub.status}): Your company's ${sub.displayName} subscription is not active, so "${toolName}" cannot run. Upgrade or renew outside the chat at ${upgradeUrl} or call request_plan_upgrade.`,
    };
  }

  const kind: UsageMetricKind = params.metricKind ?? "toolCalls";
  const limit =
    kind === "toolCalls"
      ? sub.monthlyToolLimit
      : kind === "reports"
        ? sub.monthlyReportLimit
        : sub.monthlyImportLimit;

  const usageStub = getOrgUsageStub(workerEnv, ctx.orgId);
  const check = await usageStub.checkAndIncrement({
    kind,
    limit,
    cost: params.cost ?? 1,
  });

  if (!check.allowed) {
    const metricLabel =
      kind === "toolCalls"
        ? "monthly tool calls"
        : kind === "reports"
          ? "monthly sales reports"
          : "monthly bulk imports";
    return {
      allowed: false,
      errorCode: "PLAN_LIMIT_EXCEEDED",
      upgradeUrl,
      message: `Monthly plan limit reached (${check.currentCount}/${check.limit} ${metricLabel} used in ${check.periodMonth} on the ${sub.displayName} plan). Upgrade your company plan outside the chat at ${upgradeUrl} or call request_plan_upgrade (admin/owner only).`,
    };
  }

  return {
    allowed: true,
    subscription: sub,
    usage: check.usage,
  };
}

export async function createCheckoutSessionForCompany(params: {
  workerEnv: Env;
  runForTenant: TenantTransactionRunner;
  ctx: TenantContext;
  targetPlan: UpgradeTargetPlanId;
  origin: string;
}): Promise<CheckoutSessionResult> {
  const { workerEnv, runForTenant, ctx, targetPlan, origin } = params;
  if (!isAdminRole(ctx.role)) {
    throw new ToolValidationError(
      `Forbidden (403): Only company admins or owners can upgrade the company plan. Your current role is "${ctx.role}".`,
    );
  }

  const stripeSecretKey = workerEnv.STRIPE_SECRET_KEY?.trim() ?? "";
  if (stripeSecretKey.startsWith("sk_live_")) {
    throw new ToolValidationError(
      "Stripe live keys are disabled in this bootcamp environment. Configure a test-mode sk_test_ key.",
    );
  }

  const priceId =
    targetPlan === "team"
      ? workerEnv.STRIPE_PRICE_TEAM?.trim() || "price_stockroom_team_test"
      : workerEnv.STRIPE_PRICE_PRO?.trim() || "price_stockroom_pro_test";

  const cleanOrigin = origin.replace(/\/+$/, "");
  const isRealTestStripeKey =
    stripeSecretKey.startsWith("sk_test_") &&
    !stripeSecretKey.includes("placeholder");

  let sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
  let checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}#stockroom_test_plan=${targetPlan}`;
  let mode: "stripe_test_api" | "test_placeholder" = "test_placeholder";

  if (isRealTestStripeKey) {
    const body = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      success_url: `${cleanOrigin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${cleanOrigin}/billing/cancel`,
    });
    const stripeRes = await fetch(
      "https://api.stripe.com/v1/checkout/sessions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${stripeSecretKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
      },
    );
    if (!stripeRes.ok) {
      throw new ToolValidationError(
        `Stripe test Checkout session creation failed (${stripeRes.status}). Verify STRIPE_SECRET_KEY and price IDs.`,
      );
    }
    const payload = (await stripeRes.json()) as { id?: string; url?: string };
    if (!payload.id || !payload.url) {
      throw new ToolValidationError(
        "Stripe Checkout API response did not include a session id and url.",
      );
    }
    sessionId = payload.id;
    checkoutUrl = payload.url;
    mode = "stripe_test_api";
  }

  await runForTenant(
    ctx,
    async (tx) => {
      await tx.query(
        `INSERT INTO public.stripe_checkout_sessions (session_id, org_id, plan_id, created_by_user_id, status)
         VALUES ($1, $2, $3, $4, 'open')`,
        [sessionId, ctx.orgId, targetPlan, ctx.userId],
      );
    },
    "read_write",
  );

  return {
    sessionId,
    checkoutUrl,
    targetPlan,
    mode,
  };
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function computeStripeSignatureHeader(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = `${timestampSeconds}.${rawBody}`;
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(signedPayload),
  );
  return `t=${timestampSeconds},v1=${toHex(new Uint8Array(sigBuf))}`;
}

export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ ok: boolean; reason?: string }> {
  if (!webhookSecret || webhookSecret.trim().length < 16) {
    return { ok: false, reason: "Stripe webhook secret is not configured." };
  }
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { ok: false, reason: "Missing Stripe-Signature header." };
  }

  let timestamp: number | null = null;
  const v1Signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") {
      const parsed = Number(v);
      if (Number.isFinite(parsed)) {
        timestamp = parsed;
      }
    } else if (k === "v1" && /^[a-f0-9]{64}$/i.test(v)) {
      v1Signatures.push(v.toLowerCase());
    }
  }

  if (timestamp === null || v1Signatures.length === 0) {
    return { ok: false, reason: "Malformed Stripe-Signature header." };
  }
  if (Math.abs(nowSeconds - timestamp) > STRIPE_SIGNATURE_TOLERANCE_SECONDS) {
    return {
      ok: false,
      reason: "Stripe-Signature timestamp is outside the 5-minute replay window.",
    };
  }

  const expectedHeader = await computeStripeSignatureHeader(
    rawBody,
    webhookSecret,
    timestamp,
  );
  const expectedSig = expectedHeader.split("v1=")[1] ?? "";
  const matched = v1Signatures.some((sig) =>
    constantTimeHexEqual(sig, expectedSig),
  );
  if (!matched) {
    return { ok: false, reason: "Invalid Stripe webhook signature." };
  }

  return { ok: true };
}

function createPgWebhookStore(workerEnv: Env): BillingWebhookStore {
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const sharedConnString = dbConnections.shared.connectionString;

  async function withSharedClient<T>(
    fn: (client: Client) => Promise<T>,
  ): Promise<T> {
    const client = new Client({ connectionString: sharedConnString });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  return {
    async recordWebhookEventOnce(input) {
      return withSharedClient(async (client) => {
        const res = await client.query(
          `INSERT INTO public.stripe_webhook_events (event_id, event_type, event_created, org_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [input.eventId, input.eventType, input.eventCreated, input.orgId],
        );
        return (res.rowCount ?? 0) > 0;
      });
    },

    async resolveOrgBySessionId(sessionId) {
      return withSharedClient(async (client) => {
        const res = await client.query<{ org_id: string; plan_id: string }>(
          `SELECT org_id, plan_id FROM public.resolve_billing_org_by_session($1)`,
          [sessionId],
        );
        const row = res.rows[0];
        if (!row) {
          return null;
        }
        return { orgId: row.org_id, planId: normalizePlanId(row.plan_id) };
      });
    },

    async resolveOrgBySubscriptionId(subscriptionId) {
      return withSharedClient(async (client) => {
        const res = await client.query<{ org_id: string; plan_id: string }>(
          `SELECT org_id, plan_id FROM public.resolve_billing_org_by_subscription($1)`,
          [subscriptionId],
        );
        const row = res.rows[0];
        if (!row) {
          return null;
        }
        return { orgId: row.org_id, planId: normalizePlanId(row.plan_id) };
      });
    },

    async applySubscriptionUpdate(input) {
      const tenantCtx: TenantContext = {
        orgId: input.orgId,
        userId: "svc_stripe_webhook",
        role: "owner",
        tier: "shared",
        databaseBindingName: "HYPERDRIVE_SHARED",
      };
      return runForTenant(
        tenantCtx,
        async (tx) => {
          const existing = await tx.query<{
            last_billing_event_created: string | number;
            plan_id: string;
          }>(
            `SELECT last_billing_event_created, plan_id
             FROM public.company_subscriptions
             WHERE org_id = $1
             LIMIT 1`,
            [input.orgId],
          );
          const lastCreated = Number(
            existing.rows[0]?.last_billing_event_created ?? 0,
          );
          if (existing.rows.length > 0 && input.eventCreated < lastCreated) {
            return {
              applied: false,
              reason: "Out-of-order event older than last applied billing event.",
            };
          }

          const resolvedPlan: BillingPlanId =
            input.planId ?? normalizePlanId(existing.rows[0]?.plan_id ?? "free");

          await tx.query(
            `INSERT INTO public.company_subscriptions (
               org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_billing_event_created, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, NOW())
             ON CONFLICT (org_id)
             DO UPDATE SET
               plan_id = EXCLUDED.plan_id,
               status = EXCLUDED.status,
               stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_subscriptions.stripe_customer_id),
               stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, public.company_subscriptions.stripe_subscription_id),
               last_billing_event_created = EXCLUDED.last_billing_event_created,
               updated_at = NOW()`,
            [
              input.orgId,
              resolvedPlan,
              input.status,
              input.stripeCustomerId ?? null,
              input.stripeSubscriptionId ?? null,
              input.eventCreated,
            ],
          );

          if (input.sessionId) {
            await tx.query(
              `UPDATE public.stripe_checkout_sessions
               SET status = 'completed'
               WHERE session_id = $1 AND org_id = $2`,
              [input.sessionId, input.orgId],
            );
          }

          return { applied: true };
        },
        "read_write",
      );
    },
  };
}

interface StripeWebhookEventPayload {
  id?: string;
  type?: string;
  created?: number;
  data?: {
    object?: {
      id?: string;
      customer?: string;
      subscription?: string;
      status?: string;
      items?: {
        data?: Array<{
          price?: { id?: string };
        }>;
      };
    };
  };
}

function mapStripePriceToPlan(
  priceId: string | undefined,
  workerEnv: Env,
): BillingPlanId | undefined {
  if (!priceId) {
    return undefined;
  }
  const teamPrice =
    workerEnv.STRIPE_PRICE_TEAM?.trim() || "price_stockroom_team_test";
  const proPrice =
    workerEnv.STRIPE_PRICE_PRO?.trim() || "price_stockroom_pro_test";
  if (priceId === teamPrice) {
    return "team";
  }
  if (priceId === proPrice) {
    return "pro";
  }
  return undefined;
}

export async function handleStripeWebhookRequest(
  request: Request,
  workerEnv: Env,
): Promise<StripeWebhookProcessResult> {
  const rawBody = await request.text();
  const webhookSecret = workerEnv.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  const sigHeader = request.headers.get("stripe-signature");

  const sigCheck = await verifyStripeWebhookSignature(
    rawBody,
    sigHeader,
    webhookSecret,
  );
  if (!sigCheck.ok) {
    return {
      statusCode: 400,
      handled: false,
      message: sigCheck.reason ?? "Invalid Stripe webhook signature.",
    };
  }

  let event: StripeWebhookEventPayload;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEventPayload;
  } catch {
    return {
      statusCode: 400,
      handled: false,
      message: "Invalid JSON payload.",
    };
  }

  const eventId = typeof event.id === "string" ? event.id.trim() : "";
  const eventType = typeof event.type === "string" ? event.type.trim() : "";
  const eventCreated =
    typeof event.created === "number" && Number.isFinite(event.created)
      ? Math.floor(event.created)
      : 0;
  const obj = event.data?.object;

  if (!eventId || !eventType || eventCreated <= 0 || !obj) {
    return {
      statusCode: 400,
      handled: false,
      message: "Missing required Stripe event fields (id, type, created, data.object).",
    };
  }

  const store = testWebhookStoreOverride ?? createPgWebhookStore(workerEnv);

  let resolvedOrgId: string | null = null;
  let targetPlan: BillingPlanId | undefined;
  let nextStatus: SubscriptionStatus = "active";
  let stripeCustomerId: string | null =
    typeof obj.customer === "string" ? obj.customer : null;
  let stripeSubscriptionId: string | null = null;
  let sessionIdToComplete: string | null = null;

  if (eventType === "checkout.session.completed") {
    const sessionId = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!sessionId) {
      return {
        statusCode: 400,
        handled: false,
        message: "Missing Checkout session ID.",
      };
    }
    const storedSession = await store.resolveOrgBySessionId(sessionId);
    if (!storedSession) {
      return {
        statusCode: 200,
        handled: false,
        orgId: null,
        message: "Unknown Checkout session ignored safely.",
      };
    }
    resolvedOrgId = storedSession.orgId;
    targetPlan = storedSession.planId;
    nextStatus = "active";
    stripeSubscriptionId =
      typeof obj.subscription === "string" ? obj.subscription : null;
    sessionIdToComplete = sessionId;
  } else if (
    eventType === "customer.subscription.updated" ||
    eventType === "customer.subscription.deleted"
  ) {
    const subId = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!subId) {
      return {
        statusCode: 400,
        handled: false,
        message: "Missing subscription ID.",
      };
    }
    const storedSub = await store.resolveOrgBySubscriptionId(subId);
    if (!storedSub) {
      return {
        statusCode: 200,
        handled: false,
        orgId: null,
        message: "Unknown subscription ID ignored safely.",
      };
    }
    resolvedOrgId = storedSub.orgId;
    stripeSubscriptionId = subId;
    if (eventType === "customer.subscription.deleted") {
      targetPlan = "free";
      nextStatus = "canceled";
    } else {
      const priceId = obj.items?.data?.[0]?.price?.id;
      targetPlan = mapStripePriceToPlan(priceId, workerEnv) ?? storedSub.planId;
      nextStatus =
        obj.status === "past_due" || obj.status === "unpaid"
          ? "past_due"
          : obj.status === "canceled"
            ? "canceled"
            : "active";
    }
  } else if (eventType === "invoice.payment_failed") {
    const subId =
      typeof obj.subscription === "string" ? obj.subscription.trim() : "";
    if (subId) {
      const storedSub = await store.resolveOrgBySubscriptionId(subId);
      if (storedSub) {
        resolvedOrgId = storedSub.orgId;
        stripeSubscriptionId = subId;
        targetPlan = storedSub.planId;
        nextStatus = "past_due";
      }
    }
  } else {
    return {
      statusCode: 200,
      handled: false,
      message: `Unhandled Stripe event type "${eventType}" acknowledged.`,
    };
  }

  const inserted = await store.recordWebhookEventOnce({
    eventId,
    eventType,
    eventCreated,
    orgId: resolvedOrgId,
  });

  if (!inserted) {
    return {
      statusCode: 200,
      handled: false,
      duplicate: true,
      orgId: resolvedOrgId,
      message: "Duplicate Stripe event acknowledged without re-applying.",
    };
  }

  if (!resolvedOrgId) {
    return {
      statusCode: 200,
      handled: false,
      orgId: null,
      message: "No stored company mapping found for Stripe event.",
    };
  }

  const updateRes = await store.applySubscriptionUpdate({
    orgId: resolvedOrgId,
    planId: targetPlan,
    status: nextStatus,
    stripeCustomerId,
    stripeSubscriptionId,
    eventCreated,
    sessionId: sessionIdToComplete,
  });

  if (!updateRes.applied) {
    return {
      statusCode: 200,
      handled: false,
      ignoredOutOfOrder: true,
      orgId: resolvedOrgId,
      message: updateRes.reason ?? "Ignored out-of-order billing event.",
    };
  }

  return {
    statusCode: 200,
    handled: true,
    orgId: resolvedOrgId,
    message: `Applied ${eventType} for company ${resolvedOrgId}.`,
  };
}

export function buildPlanUsagePayload(params: {
  subscription: CompanySubscriptionState;
  usage: MonthlyUsageSnapshot;
  origin: string;
}) {
  const { subscription, usage, origin } = params;
  const recommendedTarget: UpgradeTargetPlanId =
    subscription.planId === "free" ? "pro" : "team";
  return {
    planId: subscription.planId,
    displayName: subscription.displayName,
    status: subscription.status,
    monthlyPriceUsd: subscription.monthlyPriceCents / 100,
    periodMonth: usage.periodMonth || currentBillingMonthUtc(),
    usage: {
      toolCalls: usage.toolCalls,
      toolLimit: subscription.monthlyToolLimit,
      reports: usage.reports,
      reportLimit: subscription.monthlyReportLimit,
      imports: usage.imports,
      importLimit: subscription.monthlyImportLimit,
    },
    canUpgrade: subscription.planId !== "team",
    recommendedTargetPlan: recommendedTarget,
    upgradeUrl: buildPlanUpgradeUrl(origin, recommendedTarget),
    checkoutInWidget: false as const,
  };
}
