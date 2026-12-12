import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_BILLING_PLANS,
  computeStripeSignatureHeader,
  setTestBillingWebhookStore,
  setTestSubscriptionOverride,
  type BillingPlanId,
  type BillingWebhookStore,
  type CompanySubscriptionState,
  type SubscriptionStatus,
} from "../../src/billing";
import {
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";
import {
  ORDER_IMPORTS_QUEUE_NAME,
  handleImportQueueBatch,
  setTestQueueProducer,
  type ImportBatchMessage,
} from "../../src/imports";
import {
  executeSalesReportWorkflow,
  setTestSalesReportWorkflow,
  type SalesReportWorkflowParams,
  type SalesReportWorkflowStep,
} from "../../src/reports-workflow";
import type { TenantContext } from "../../src/tenant";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_RESOURCE = `${BASE_URL}/mcp`;
const REDIRECT_URI = "http://127.0.0.1:4397/callback";
const ALL_SCOPES =
  "openid profile email orders:read orders:write orders:cancel reports:read reports:write reports:approve policies:read policies:write events:read";

interface TestEnv extends Env {
  TEST_MIGRATIONS: D1Migration[];
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

interface CallToolPayload {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface TokenBundle {
  accessToken: string;
  userId: string;
  orgId: string;
  email: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

function extractCookies(response: Response): string {
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const raw =
    typeof getSetCookie === "function"
      ? getSetCookie.call(response.headers)
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  return raw
    .map((cookie) => cookie.split(";")[0]?.trim())
    .filter((v): v is string => Boolean(v))
    .join("; ");
}

async function registerClient(name: string): Promise<string> {
  const res = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: ALL_SCOPES,
    }),
  });
  expect([200, 201]).toContain(res.status);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

async function completeOAuthForNewUser(
  clientId: string,
  user: { name: string; email: string; password: string },
): Promise<TokenBundle> {
  const { verifier, challenge } = await createPkcePair();
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(12)));
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("scope", ALL_SCOPES);
  authUrl.searchParams.set("resource", MCP_RESOURCE);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const authRes = await exports.default.fetch(authUrl.toString(), {
    method: "GET",
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const loginQuery = new URL(authRes.headers.get("location")!, BASE_URL).search.slice(1);

  const signUp = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({ ...user, oauth_query: loginQuery }),
    },
  );
  expect(signUp.status).toBe(200);
  const cookieHeader = extractCookies(signUp);
  const signUpData = (await signUp.json()) as { url?: string };
  const consentQuery = new URL(signUpData.url!, BASE_URL).search.slice(1);

  const consentRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/consent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    },
  );
  expect(consentRes.status).toBe(200);
  const consentJson = (await consentRes.json()) as { url?: string; uri?: string };
  const code = new URL(consentJson.url ?? consentJson.uri!).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: MCP_RESOURCE,
      }).toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const payload = JSON.parse(
    atob(
      tokenJson.access_token
        .split(".")[1]!
        .replace(/-/g, "+")
        .replace(/_/g, "/"),
    ),
  ) as { sub: string; org_id: string };

  return {
    accessToken: tokenJson.access_token,
    userId: payload.sub,
    orgId: payload.org_id,
    email: user.email,
  };
}

async function callMcp<T>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }
  const res = await exports.default.fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: ["text/html;profile=mcp-app"],
              },
            },
          },
        },
      },
    }),
  });
  const body = (await res.json()) as JsonRpcResponse<T>;
  return { status: res.status, body };
}

function makeSubState(
  orgId: string,
  planId: BillingPlanId,
  status: SubscriptionStatus = "active",
  overrides: Partial<CompanySubscriptionState> = {},
): CompanySubscriptionState {
  const spec = DEFAULT_BILLING_PLANS[planId];
  return {
    orgId,
    planId,
    displayName: spec.displayName,
    status,
    monthlyPriceCents: spec.monthlyPriceCents,
    monthlyToolLimit: spec.monthlyToolLimit,
    monthlyReportLimit: spec.monthlyReportLimit,
    monthlyImportLimit: spec.monthlyImportLimit,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    lastBillingEventCreated: 0,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, (env as TestEnv).TEST_MIGRATIONS);
});

afterEach(() => {
  setTestTenantRunner(null);
  setTestTenantRoutingLookup(null);
  setTestBillingWebhookStore(null);
  setTestSubscriptionOverride(null);
  setTestQueueProducer(null);
  setTestSalesReportWorkflow(null);
});

describe("Step 20: Billing attack tests, atomic OrgUsage DO, Stripe webhooks, and elicitation", () => {
  it("passes all 7 billing security, concurrency, webhook, elicitation, and cancellation scenarios", async () => {
    const clientId = await registerClient("Step 20 Billing Client");
    const companyA = await completeOAuthForNewUser(clientId, {
      name: "Admin A",
      email: `admin-a-s20-${crypto.randomUUID().slice(0, 6)}@companya.test`,
      password: "Password123!",
    });
    const companyB = await completeOAuthForNewUser(clientId, {
      name: "Admin B",
      email: `admin-b-s20-${crypto.randomUUID().slice(0, 6)}@companyb.test`,
      password: "Password123!",
    });
    const memberA = await completeOAuthForNewUser(clientId, {
      name: "Member A",
      email: `member-a-s20-${crypto.randomUUID().slice(0, 6)}@companya.test`,
      password: "Password123!",
    });

    await env.AUTH_DB.prepare(
      `UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
    )
      .bind(memberA.orgId, memberA.userId)
      .run();

    const subscriptions = new Map<string, CompanySubscriptionState>([
      [companyA.orgId, makeSubState(companyA.orgId, "free", "active")],
      [companyB.orgId, makeSubState(companyB.orgId, "free", "active")],
      [memberA.orgId, makeSubState(memberA.orgId, "free", "active")],
    ]);
    const checkoutSessions = new Map<
      string,
      { orgId: string; planId: BillingPlanId; status: string }
    >();
    const seenWebhookEvents = new Set<string>();
    let applyCount = 0;

    const importHeaders = new Map<
      string,
      {
        org_id: string;
        import_id: string;
        started_by_user_id: string;
        status: string;
        total_rows: number;
        total_batches: number;
        refusal_reason: string | null;
      }
    >();
    const importRows: Array<{
      org_id: string;
      import_id: string;
      row_number: number;
      status: string;
      error_reason: string | null;
    }> = [];
    const salesReports = new Map<
      string,
      {
        org_id: string;
        run_id: string;
        status: string;
        refusal_reason: string | null;
      }
    >();

    setTestSubscriptionOverride(async (orgId) => subscriptions.get(orgId) ?? null);

    const webhookStore: BillingWebhookStore = {
      async recordWebhookEventOnce(input) {
        if (seenWebhookEvents.has(input.eventId)) {
          return false;
        }
        seenWebhookEvents.add(input.eventId);
        return true;
      },
      async resolveOrgBySessionId(sessionId) {
        const s = checkoutSessions.get(sessionId);
        return s ? { orgId: s.orgId, planId: s.planId } : null;
      },
      async resolveOrgBySubscriptionId(subId) {
        for (const sub of subscriptions.values()) {
          if (sub.stripeSubscriptionId === subId) {
            return { orgId: sub.orgId, planId: sub.planId };
          }
        }
        return null;
      },
      async applySubscriptionUpdate(input) {
        const current =
          subscriptions.get(input.orgId) ?? makeSubState(input.orgId, "free");
        if (input.eventCreated < current.lastBillingEventCreated) {
          return {
            applied: false,
            reason: "Out-of-order event older than last applied billing event.",
          };
        }
        const nextPlan = input.planId ?? current.planId;
        subscriptions.set(
          input.orgId,
          makeSubState(input.orgId, nextPlan, input.status, {
            stripeCustomerId: input.stripeCustomerId ?? current.stripeCustomerId,
            stripeSubscriptionId:
              input.stripeSubscriptionId ?? current.stripeSubscriptionId,
            lastBillingEventCreated: input.eventCreated,
          }),
        );
        applyCount += 1;
        return { applied: true };
      },
    };
    setTestBillingWebhookStore(webhookStore);

    const simRunner: TenantTransactionRunner = async (
      ctx: TenantContext,
      fn,
    ) => {
      const tx: SqlExecutor = {
        query: async <T>(sql: string, params: readonly unknown[] = []) => {
          const s = sql.toLowerCase();
          if (s.includes("insert into public.stripe_checkout_sessions")) {
            checkoutSessions.set(String(params[0]), {
              orgId: String(params[1]),
              planId: params[2] as BillingPlanId,
              status: "open",
            });
            return { rows: [] as T[], rowCount: 1 };
          }
          if (s.includes("insert into public.order_imports")) {
            importHeaders.set(`${params[0]}:${params[1]}`, {
              org_id: String(params[0]),
              import_id: String(params[1]),
              started_by_user_id: String(params[2]),
              status: "queued",
              total_rows: Number(params[3]),
              total_batches: Number(params[4]),
              refusal_reason: null,
            });
            return { rows: [] as T[], rowCount: 1 };
          }
          if (s.includes("from public.order_imports") && s.includes("where org_id = $1 and import_id = $2")) {
            const h = importHeaders.get(`${params[0]}:${params[1]}`);
            return { rows: h ? ([h] as unknown as T[]) : ([] as T[]), rowCount: h ? 1 : 0 };
          }
          if (s.includes("insert into public.order_import_rows")) {
            importRows.push({
              org_id: String(params[0]),
              import_id: String(params[1]),
              row_number: Number(params[2]),
              status: s.includes("'refused'") ? "refused" : "succeeded",
              error_reason: params[3] ? String(params[3]) : null,
            });
            return { rows: [] as T[], rowCount: 1 };
          }
          if (s.includes("from public.order_import_rows")) {
            const matching = importRows.filter(
              (r) => r.org_id === params[0] && r.import_id === params[1],
            );
            return {
              rows: [
                {
                  processed_rows: matching.length,
                  succeeded_rows: matching.filter((r) => r.status === "succeeded").length,
                  failed_rows: matching.filter((r) => r.status === "failed").length,
                  refused_rows: matching.filter((r) => r.status === "refused").length,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("update public.order_imports")) {
            const h = importHeaders.get(`${params[0]}:${params[1]}`);
            if (h) {
              h.status = String(params[2]);
              h.refusal_reason = params[7] ? String(params[7]) : h.refusal_reason;
            }
            return { rows: [] as T[], rowCount: 1 };
          }
          if (s.includes("insert into public.sales_reports")) {
            salesReports.set(`${params[0]}:${params[1]}`, {
              org_id: String(params[0]),
              run_id: String(params[1]),
              status: s.includes("'refused'") ? "refused" : "queued",
              refusal_reason: s.includes("'refused'") ? String(params[5]) : null,
            });
            return { rows: [] as T[], rowCount: 1 };
          }
          if (s.includes("from public.company_settings")) {
            return {
              rows: [
                {
                  currency: "USD",
                  fiscal_year_start_month: 1,
                  sales_threshold: 1000,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          return { rows: [] as T[], rowCount: 0 };
        },
      };
      return fn(tx);
    };

    setTestTenantRunner(simRunner);
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const memberUpgrade = await callMcp<CallToolPayload>(
      memberA.accessToken,
      "tools/call",
      { name: "request_plan_upgrade", arguments: { targetPlan: "pro" } },
    );
    expect(memberUpgrade.body.result?.isError).toBe(true);
    expect(memberUpgrade.body.result?.content[0]?.text).toContain("Forbidden (403)");

    const adminUpgrade = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      { name: "request_plan_upgrade", arguments: { targetPlan: "pro" } },
    );
    expect(adminUpgrade.body.result?.isError).not.toBe(true);
    const upgradeData = adminUpgrade.body.result?.structuredContent as {
      status: string;
      sessionId: string;
      checkoutUrl: string;
      planChangedImmediately: boolean;
      elicitation: { mode: string; url: string };
    };
    expect(upgradeData.status).toBe("input_required");
    expect(upgradeData.elicitation.mode).toBe("url");
    expect(upgradeData.elicitation.url).toBe(upgradeData.checkoutUrl);
    expect(upgradeData.planChangedImmediately).toBe(false);
    expect(subscriptions.get(companyA.orgId)?.planId).toBe("free");

    const invalidSigRes = await exports.default.fetch(
      `${BASE_URL}/billing/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": "t=1700000000,v1=0000000000000000000000000000000000000000000000000000000000000000",
        },
        body: JSON.stringify({ id: "evt_bad", type: "checkout.session.completed", created: 1000, data: { object: {} } }),
      },
    );
    expect(invalidSigRes.status).toBe(400);

    const webhookSecret = env.STRIPE_WEBHOOK_SECRET!;
    const nowSec = Math.floor(Date.now() / 1000);
    const spoofedMetadataPayload = JSON.stringify({
      id: "evt_upgrade_a_001",
      type: "checkout.session.completed",
      created: nowSec,
      data: {
        object: {
          id: upgradeData.sessionId,
          customer: "cus_test_a",
          subscription: "sub_test_a",
          metadata: { orgId: companyB.orgId },
        },
      },
    });
    const validSig = await computeStripeSignatureHeader(
      spoofedMetadataPayload,
      webhookSecret,
      nowSec,
    );

    const webhookRes1 = await exports.default.fetch(
      `${BASE_URL}/billing/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": validSig,
        },
        body: spoofedMetadataPayload,
      },
    );
    expect(webhookRes1.status).toBe(200);
    expect(subscriptions.get(companyA.orgId)?.planId).toBe("pro");
    expect(subscriptions.get(companyB.orgId)?.planId).toBe("free");
    expect(applyCount).toBe(1);

    const dupWebhookRes = await exports.default.fetch(
      `${BASE_URL}/billing/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": validSig,
        },
        body: spoofedMetadataPayload,
      },
    );
    expect(dupWebhookRes.status).toBe(200);
    const dupBody = (await dupWebhookRes.json()) as { duplicate?: boolean };
    expect(dupBody.duplicate).toBe(true);
    expect(applyCount).toBe(1);

    const newerTeamPayload = JSON.stringify({
      id: "evt_upgrade_team_002",
      type: "customer.subscription.updated",
      created: nowSec + 50,
      data: {
        object: {
          id: "sub_test_a",
          status: "active",
          items: { data: [{ price: { id: "price_stockroom_team_test" } }] },
        },
      },
    });
    const newerSig = await computeStripeSignatureHeader(
      newerTeamPayload,
      webhookSecret,
      nowSec,
    );
    const newerRes = await exports.default.fetch(`${BASE_URL}/billing/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": newerSig },
      body: newerTeamPayload,
    });
    expect(newerRes.status).toBe(200);
    expect(subscriptions.get(companyA.orgId)?.planId).toBe("team");

    const olderDowngradePayload = JSON.stringify({
      id: "evt_stale_downgrade_003",
      type: "customer.subscription.updated",
      created: nowSec + 10,
      data: {
        object: {
          id: "sub_test_a",
          status: "active",
          items: { data: [{ price: { id: "price_stockroom_pro_test" } }] },
        },
      },
    });
    const olderSig = await computeStripeSignatureHeader(
      olderDowngradePayload,
      webhookSecret,
      nowSec,
    );
    const olderRes = await exports.default.fetch(`${BASE_URL}/billing/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": olderSig },
      body: olderDowngradePayload,
    });
    expect(olderRes.status).toBe(200);
    const olderBody = (await olderRes.json()) as { ignoredOutOfOrder?: boolean };
    expect(olderBody.ignoredOutOfOrder).toBe(true);
    expect(subscriptions.get(companyA.orgId)?.planId).toBe("team");

    subscriptions.set(
      companyA.orgId,
      makeSubState(companyA.orgId, "free", "active", { monthlyToolLimit: 5 }),
    );
    const concurrentCalls = await Promise.all(
      Array.from({ length: 20 }, () =>
        callMcp<CallToolPayload>(companyA.accessToken, "tools/call", {
          name: "list_my_companies",
          arguments: {},
        }),
      ),
    );
    const allowedCalls = concurrentCalls.filter((r) => !r.body.result?.isError);
    const rejectedCalls = concurrentCalls.filter((r) => r.body.result?.isError);
    expect(allowedCalls).toHaveLength(5);
    expect(rejectedCalls).toHaveLength(15);
    expect(rejectedCalls[0]?.body.result?.content[0]?.text).toContain(
      "Monthly plan limit reached (5/5",
    );

    const companyBCall = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "list_my_companies", arguments: {} },
    );
    expect(companyBCall.body.result?.isError).not.toBe(true);

    const planA = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      { name: "get_my_plan", arguments: {} },
    );
    expect(planA.body.result?.isError).not.toBe(true);
    expect(
      (planA.body.result?.structuredContent?.usage as { toolCalls: number })
        .toolCalls,
    ).toBe(5);
    expect(planA.body.result?.structuredContent?.checkoutInWidget).toBe(false);

    subscriptions.set(
      companyB.orgId,
      makeSubState(companyB.orgId, "free", "active", {
        monthlyToolLimit: 100,
        monthlyReportLimit: 2,
        monthlyImportLimit: 1,
      }),
    );

    const costlyReportFirst = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2025, months: 12 } },
    );
    const costPrompt = costlyReportFirst.body.result?.structuredContent as {
      status: string;
      requestState: string;
      quotaSharePercent: number;
      elicitation: { mode: string; message: string };
    };
    expect(costPrompt.status).toBe("input_required");
    expect(costPrompt.elicitation.mode).toBe("form");
    expect(costPrompt.quotaSharePercent).toBe(50);
    expect(costPrompt.requestState).toBeTruthy();

    const tamperedConfirm = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      {
        name: "start_sales_report",
        arguments: {
          year: 2025,
          months: 12,
          confirmCost: true,
          requestState: `${costPrompt.requestState}tampered`,
        },
      },
    );
    expect(tamperedConfirm.body.result?.isError).toBe(true);

    setTestSalesReportWorkflow({
      async create() {
        return { id: "wf_1" };
      },
      async get() {
        return {
          status: async () => ({ status: "queued" }),
          sendEvent: async () => {},
        };
      },
    } as unknown as Workflow<SalesReportWorkflowParams>);

    const confirmedReport = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      {
        name: "start_sales_report",
        arguments: {
          year: 2025,
          months: 12,
          confirmCost: true,
          requestState: costPrompt.requestState,
        },
      },
    );
    expect(confirmedReport.body.result?.isError).not.toBe(true);
    const startedRunId = String(
      confirmedReport.body.result?.structuredContent?.runId,
    );

    const queuedMessages: ImportBatchMessage[] = [];
    setTestQueueProducer({
      async send(msg: ImportBatchMessage) {
        queuedMessages.push(msg);
      },
      async sendBatch(batch: Array<{ body: ImportBatchMessage }>) {
        for (const item of batch) {
          queuedMessages.push(item.body);
        }
      },
    } as unknown as Queue<ImportBatchMessage>);

    const sampleCsv = "customer_id,product_sku,quantity\ncust_1,SKU-1,2";
    const importFirst = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "bulk_import_orders", arguments: { csv: sampleCsv } },
    );
    const importPrompt = importFirst.body.result?.structuredContent as {
      status: string;
      requestState: string;
      quotaSharePercent: number;
    };
    expect(importPrompt.status).toBe("input_required");
    expect(importPrompt.quotaSharePercent).toBe(100);

    const importConfirmed = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: {
          csv: sampleCsv,
          confirmCost: true,
          requestState: importPrompt.requestState,
        },
      },
    );
    expect(importConfirmed.body.result?.isError).not.toBe(true);
    expect(queuedMessages.length).toBe(1);

    subscriptions.set(
      companyB.orgId,
      makeSubState(companyB.orgId, "free", "canceled"),
    );

    const batch = {
      queue: ORDER_IMPORTS_QUEUE_NAME,
      messages: [
        {
          id: "msg_canceled_1",
          timestamp: new Date(),
          attempts: 1,
          body: queuedMessages[0]!,
          ack: () => {},
          retry: () => {},
        },
      ],
      ackAll: () => {},
      retryAll: () => {},
    } as unknown as MessageBatch<ImportBatchMessage>;

    const queueSummary = await handleImportQueueBatch(batch, env);
    expect(queueSummary.refused).toBe(1);
    const canceledHeader = importHeaders.get(
      `${companyB.orgId}:${queuedMessages[0]!.importId}`,
    );
    expect(canceledHeader?.status).toBe("refused");
    expect(canceledHeader?.refusal_reason).toContain("canceled");

    const workflowStep: SalesReportWorkflowStep = {
      async do<T>(_name: string, _configOrFn: unknown, maybeFn?: () => Promise<T>) {
        const fn = (typeof _configOrFn === "function"
          ? _configOrFn
          : maybeFn) as () => Promise<T>;
        return fn();
      },
      async sleep() {},
      async waitForEvent() {
        throw new Error("Should not reach waitForEvent when plan is canceled.");
      },
    };

    const wfOutcome = await executeSalesReportWorkflow(
      {
        payload: {
          orgId: companyB.orgId,
          userId: companyB.userId,
          requestId: "req_cancel_test",
          runId: startedRunId,
          year: 2025,
          months: 12,
          pauseSeconds: 0,
        },
      },
      workflowStep,
      env,
    );
    expect(wfOutcome.status).toBe("refused");
    const wfRow = salesReports.get(`${companyB.orgId}:${startedRunId}`);
    expect(wfRow?.status).toBe("refused");
    expect(wfRow?.refusal_reason).toContain("canceled");
  });
});
