import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";
import type { TenantContext } from "../../src/tenant";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_RESOURCE = `${BASE_URL}/mcp`;
const REDIRECT_URI = "http://127.0.0.1:4398/callback";
const ALL_SCOPES =
  "openid profile email orders:read orders:write orders:cancel reports:read reports:write reports:approve policies:read policies:write events:read";

interface TestEnv extends Env {
  TEST_MIGRATIONS: D1Migration[];
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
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
  const loginLocation = authRes.headers.get("location")!;
  const loginQuery = new URL(loginLocation, BASE_URL).search.slice(1);

  const signUp = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        ...user,
        oauth_query: loginQuery,
      }),
    },
  );
  expect(signUp.status).toBe(200);
  const cookieHeader = extractCookies(signUp);
  const signUpData = (await signUp.json()) as {
    url?: string;
  };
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
      body: JSON.stringify({
        accept: true,
        oauth_query: consentQuery,
      }),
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

beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, (env as TestEnv).TEST_MIGRATIONS);
});

afterEach(() => {
  setTestTenantRunner(null);
  setTestTenantRoutingLookup(null);
});

describe("Step 19: Generative UI 5-widget dashboard, KPIs, forecast, and cross-tenant isolation", () => {
  it("serves all 5 composable widgets with clean HTML, wires tools to exact URIs, enforces tenant isolation, and escapes untrusted text", async () => {
    const clientId = await registerClient("Step 19 Dashboard Client");
    const companyA = await completeOAuthForNewUser(clientId, {
      name: "Nadia Admin A",
      email: `nadia-s19-${crypto.randomUUID().slice(0, 6)}@companya.test`,
      password: "Password123!",
    });
    const companyB = await completeOAuthForNewUser(clientId, {
      name: "Bilal Admin B",
      email: `bilal-s19-${crypto.randomUUID().slice(0, 6)}@companyb.test`,
      password: "Password123!",
    });

    const xssCustomerName = "<script>alert('xss')</script> Oasis Grocers";
    const xssNote = "<img src=x onerror=alert(1)> urgent delivery";

    const simRunner: TenantTransactionRunner = async (
      ctx: TenantContext,
      fn,
    ) => {
      const tx: SqlExecutor = {
        query: async <T>(sql: string) => {
          const s = sql.toLowerCase();
          if (s.includes("insert into public.tool_audit_logs")) {
            return { rows: [] as T[], rowCount: 1 };
          }
          if (s.includes("from public.company_settings")) {
            return {
              rows: [
                {
                  currency: ctx.orgId === companyA.orgId ? "USD" : "EUR",
                  fiscal_year_start_month: 1,
                  sales_threshold: 1000,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("completed_revenue") && s.includes("pending_orders")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [
                  {
                    completed_revenue: 6000,
                    completed_orders: 3,
                    pending_orders: 1,
                    cancelled_orders: 0,
                    units_sold: 60,
                  } as unknown as T,
                ],
                rowCount: 1,
              };
            }
            return {
              rows: [
                {
                  completed_revenue: 900,
                  completed_orders: 1,
                  pending_orders: 0,
                  cancelled_orders: 0,
                  units_sold: 9,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("from public.order_imports") && s.includes("active_count")) {
            return {
              rows: [
                {
                  active_count: ctx.orgId === companyA.orgId ? 1 : 0,
                  latest_status: ctx.orgId === companyA.orgId ? "processing" : null,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("from public.sales_report_runs") && s.includes("awaiting_count")) {
            return {
              rows: [
                {
                  active_count: 0,
                  awaiting_count: ctx.orgId === companyA.orgId ? 1 : 0,
                  latest_status: ctx.orgId === companyA.orgId ? "awaiting_approval" : null,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("date_trunc('month', o.order_date)") && s.includes("order_count")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [
                  { month: "2025-10", order_count: 1, revenue: 1000 },
                  { month: "2025-11", order_count: 1, revenue: 2000 },
                  { month: "2025-12", order_count: 1, revenue: 3000 },
                ] as unknown as T[],
                rowCount: 3,
              };
            }
            return {
              rows: [
                { month: "2025-12", order_count: 1, revenue: 900 },
              ] as unknown as T[],
              rowCount: 1,
            };
          }
          if (s.includes("date_trunc('month', o.order_date)") && s.includes("limit 2")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [
                  { month: "2025-12", revenue: 3000 },
                  { month: "2025-11", revenue: 2000 },
                ] as unknown as T[],
                rowCount: 2,
              };
            }
            return { rows: [] as T[], rowCount: 0 };
          }
          if (s.includes("from public.customers c") && s.includes("completed_revenue")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [
                  {
                    customer_id: "cust_a_01",
                    name: xssCustomerName,
                    city: "Karachi",
                    order_count: 3,
                    completed_revenue: 6000,
                    last_order_date: "2025-12-15",
                  } as unknown as T,
                ],
                rowCount: 1,
              };
            }
            return {
              rows: [
                {
                  customer_id: "cust_b_01",
                  name: "Boreal Pharmacy",
                  city: "Lahore",
                  order_count: 1,
                  completed_revenue: 900,
                  last_order_date: "2025-12-10",
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("from public.orders o") && s.includes("as total_revenue")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [
                  {
                    product_id: "prod_a_01",
                    sku: "SKU-A-100",
                    product_name: "Alpha Coffee Beans",
                    category_name: "Beverages",
                    units_sold: 60,
                    order_count: 3,
                    total_revenue: 6000,
                  } as unknown as T,
                ],
                rowCount: 1,
              };
            }
            return {
              rows: [
                {
                  product_id: "prod_b_01",
                  sku: "SKU-B-200",
                  product_name: "Beta Olive Oil",
                  category_name: "Pantry",
                  units_sold: 9,
                  order_count: 1,
                  total_revenue: 900,
                } as unknown as T,
              ],
              rowCount: 1,
            };
          }
          if (s.includes("from public.customers") && s.includes("where org_id = $1 and customer_id = $2")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [{ customer_id: "cust_a_01", name: xssCustomerName, city: "Karachi" } as unknown as T],
                rowCount: 1,
              };
            }
            return { rows: [] as T[], rowCount: 0 };
          }
          if (s.includes("from public.products") && s.includes("catalog_price")) {
            if (ctx.orgId === companyA.orgId) {
              return {
                rows: [
                  {
                    product_id: "prod_a_01",
                    sku: "SKU-A-100",
                    name: "Alpha Coffee Beans",
                    catalog_price: "100.00",
                    is_active: true,
                  } as unknown as T,
                ],
                rowCount: 1,
              };
            }
            return { rows: [] as T[], rowCount: 0 };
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

    const widgetUris = [
      "ui://stockroom/kpi-card.html",
      "ui://stockroom/data-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/report-view.html",
    ];

    for (const uri of widgetUris) {
      const readRes = await callMcp<{
        contents: Array<{ uri: string; mimeType: string; text: string }>;
      }>(companyA.accessToken, "resources/read", { uri });
      expect(readRes.body.error).toBeUndefined();
      expect(readRes.status).toBe(200);
      const html = readRes.body.result?.contents[0]?.text ?? "";
      expect(html).toContain("<!doctype html>");
      expect(html).not.toContain("window.openai");
      expect(html).not.toContain("esm.sh");
      expect(html).not.toContain(companyA.orgId);
      expect(html).not.toContain(companyB.orgId);
    }

    const toolsRes = await callMcp<{
      tools: Array<{
        name: string;
        _meta?: { ui?: { resourceUri?: string } };
      }>;
    }>(companyA.accessToken, "tools/list");
    const toolsByName = new Map(
      (toolsRes.body.result?.tools ?? []).map((t) => [t.name, t]),
    );
    expect(toolsByName.get("get_sales_kpis")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/kpi-card.html",
    );
    expect(toolsByName.get("get_sales_forecast")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/sales-chart.html",
    );
    expect(toolsByName.get("list_customers")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/data-table.html",
    );
    expect(toolsByName.get("get_top_products")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/data-table.html",
    );
    expect(toolsByName.get("get_draft")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/order-form.html",
    );
    expect(toolsByName.get("get_import_status")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/report-view.html",
    );
    expect(toolsByName.get("list_recent_events")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/report-view.html",
    );

    const addDraftA = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customerId: "cust_a_01",
          notes: xssNote,
          items: [{ productId: "prod_a_01", quantity: 2 }],
        },
      },
    );
    expect(addDraftA.body.result?.isError).not.toBe(true);

    const kpisA = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      { name: "get_sales_kpis", arguments: {} },
    );
    const kpiDataA = kpisA.body.result?.structuredContent as {
      totalRevenue: number;
      revenueDeltaPercent: number;
      activeDraft: { hasDraft: boolean; itemCount: number; estimatedTotal: number };
      operations: { activeImportsCount: number; awaitingApprovalReportsCount: number };
      untrustedData: boolean;
    };
    expect(kpiDataA.totalRevenue).toBe(6000);
    expect(kpiDataA.revenueDeltaPercent).toBe(50);
    expect(kpiDataA.activeDraft.hasDraft).toBe(true);
    expect(kpiDataA.activeDraft.estimatedTotal).toBe(200);
    expect(kpiDataA.operations.activeImportsCount).toBe(1);
    expect(kpiDataA.operations.awaitingApprovalReportsCount).toBe(1);
    expect(kpiDataA.untrustedData).toBe(true);

    const kpisB = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "get_sales_kpis", arguments: {} },
    );
    const kpiDataB = kpisB.body.result?.structuredContent as {
      totalRevenue: number;
      activeDraft: { hasDraft: boolean };
      operations: { activeImportsCount: number; awaitingApprovalReportsCount: number };
    };
    expect(kpiDataB.totalRevenue).toBe(900);
    expect(kpiDataB.activeDraft.hasDraft).toBe(false);
    expect(kpiDataB.operations.activeImportsCount).toBe(0);
    expect(kpiDataB.operations.awaitingApprovalReportsCount).toBe(0);

    const forecastA = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      { name: "get_sales_forecast", arguments: { horizonMonths: 3 } },
    );
    const forecastDataA = forecastA.body.result?.structuredContent as {
      chartMode: string;
      monthlySlope: number;
      projected: Array<{ month: string; revenue: number; projected: boolean }>;
      projectedNextQuarterTotal: number;
    };
    expect(forecastDataA.chartMode).toBe("forecast");
    expect(forecastDataA.monthlySlope).toBe(1000);
    expect(forecastDataA.projected).toHaveLength(3);
    expect(forecastDataA.projected[0]).toEqual({
      month: "2026-01",
      revenue: 4000,
      orderCount: null,
      projected: true,
    });
    expect(forecastDataA.projectedNextQuarterTotal).toBe(15000);

    const forecastB = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "get_sales_forecast", arguments: { horizonMonths: 3 } },
    );
    const forecastDataB = forecastB.body.result?.structuredContent as {
      historicalTotalRevenue: number;
      projectedNextQuarterTotal: number;
    };
    expect(forecastDataB.historicalTotalRevenue).toBe(900);
    expect(forecastDataB.projectedNextQuarterTotal).toBe(2700);

    const customersA = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      { name: "list_customers", arguments: {} },
    );
    expect(customersA.body.result?.content[0]?.text).toContain("<untrusted_data");
    expect(customersA.body.result?.structuredContent?.untrustedData).toBe(true);

    const customersB = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "list_customers", arguments: {} },
    );
    expect(JSON.stringify(customersB.body.result)).not.toContain("Oasis Grocers");
    expect(JSON.stringify(customersB.body.result)).toContain("Boreal Pharmacy");

    const draftB = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "get_draft", arguments: {} },
    );
    expect(draftB.body.result?.structuredContent?.hasDraft).toBe(false);
    expect(JSON.stringify(draftB.body.result)).not.toContain("urgent delivery");

    const draftA = await callMcp<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      { name: "get_draft", arguments: {} },
    );
    expect(draftA.body.result?.content[0]?.text).toContain("<untrusted_data");
    expect(draftA.body.result?.structuredContent?.untrustedData).toBe(true);

    const topProductsB = await callMcp<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      { name: "get_top_products", arguments: {} },
    );
    expect(JSON.stringify(topProductsB.body.result)).not.toContain("SKU-A-100");
    expect(JSON.stringify(topProductsB.body.result)).toContain("SKU-B-200");
  });
});
