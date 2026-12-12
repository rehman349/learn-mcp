import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BILLING_PLANS, setTestSubscriptionOverride } from "../../src/billing";
import {
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";
import {
  DOMAIN_EVENTS_QUEUE_NAME,
  handleDomainEventsQueueBatch,
  setTestDomainEventsQueue,
  type DomainEventQueueMessage,
} from "../../src/events";
import {
  ORDER_IMPORTS_QUEUE_NAME,
  handleImportQueueBatch,
  setTestQueueProducer,
  type ImportBatchMessage,
} from "../../src/imports";
import {
  extractSqlOperation,
  redactAttributes,
  resolveTraceId,
  setObservabilitySink,
  withTraceSpan,
  type ObservabilityEvent,
  type StructuredSpanLog,
  type StructuredToolCallLog,
} from "../../src/observability";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  executeSalesReportWorkflow,
  setTestSalesReportWorkflow,
  type ReportApprovalPayload,
  type SalesReportWorkflowParams,
  type SalesReportWorkflowStep,
} from "../../src/reports-workflow";
import type { TenantContext } from "../../src/tenant";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_RESOURCE = `${BASE_URL}/mcp`;
const REDIRECT_URI = "http://127.0.0.1:4399/callback";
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

interface SimImportRow {
  org_id: string;
  import_id: string;
  row_number: number;
  status: string;
  order_id: string | null;
  error_reason: string | null;
  raw_summary: string;
}

interface SimSalesReportRow {
  org_id: string;
  run_id: string;
  started_by_user_id: string;
  report_year: number;
  months: number;
  status: string;
  current_step: string;
  progress_percent: number;
  progress_message: string;
  pages_fetched: number;
  orders_scanned: number;
  summary_json: unknown;
  input_request_json: unknown;
  confirmation_received_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  approved_by_user_id: string | null;
  approval_note: string | null;
  refusal_reason: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

interface SimDb {
  customers: Array<{
    org_id: string;
    customer_id: string;
    name: string;
    city: string;
  }>;
  categories: Array<{
    org_id: string;
    category_id: string;
    name: string;
  }>;
  products: Array<{
    org_id: string;
    product_id: string;
    sku: string;
    name: string;
    category_id: string;
    catalog_price: number;
    is_active: boolean;
  }>;
  orders: Array<{
    org_id: string;
    order_id: string;
    customer_id: string;
    order_date: string;
    status: "completed" | "pending" | "cancelled";
    import_id: string | null;
    import_row_number: number | null;
  }>;
  orderItems: Array<{
    org_id: string;
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price: number;
  }>;
  companySettings: Map<
    string,
    { currency: string; fiscalYearStartMonth: number; salesThreshold: number }
  >;
  orderImports: Array<{
    org_id: string;
    import_id: string;
    started_by_user_id: string;
    status: string;
    total_rows: number;
    total_batches: number;
    processed_rows: number;
    succeeded_rows: number;
    failed_rows: number;
    refused_rows: number;
    refusal_reason: string | null;
    created_at: string;
    updated_at: string;
    completed_at: string | null;
  }>;
  orderImportRows: SimImportRow[];
  salesReports: SimSalesReportRow[];
  domainEvents: Array<{
    org_id: string;
    event_id: string;
    event_type: string;
    actor_user_id: string;
    payload_json: string;
    created_at: string;
  }>;
  auditLogs: Array<{
    org_id: string;
    audit_id: string;
    user_id: string;
    tool_name: string;
    outcome: string;
    error_code: string | null;
    created_at: string;
  }>;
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
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = toBase64Url(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: toBase64Url(new Uint8Array(digest)),
  };
}

function extractSetCookies(response: Response): string[] {
  const headersObj = response.headers as unknown as {
    getSetCookie?: () => string[];
  };
  if (typeof headersObj.getSetCookie === "function") {
    return headersObj.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookies(existing: string, response: Response): string {
  const map = new Map<string, string>();
  if (existing.trim().length > 0) {
    for (const pair of existing.split(";")) {
      const idx = pair.indexOf("=");
      if (idx > 0) {
        map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
      }
    }
  }
  for (const raw of extractSetCookies(response)) {
    const first = raw.split(";")[0] ?? "";
    const idx = first.indexOf("=");
    if (idx > 0) {
      map.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  const normalized = (parts[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function registerClient(name: string, scope: string): Promise<string> {
  const res = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope,
      }),
    },
  );
  expect([200, 201]).toContain(res.status);
  const json = (await res.json()) as { client_id: string };
  return json.client_id;
}

async function signUpAndIssueToken(params: {
  clientId: string;
  name: string;
  email: string;
  password: string;
  scope: string;
}): Promise<TokenBundle> {
  const signUpRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        name: params.name,
        email: params.email,
        password: params.password,
      }),
    },
  );
  expect(signUpRes.status).toBe(200);
  let cookieHeader = mergeCookies("", signUpRes);

  const userRow = await env.AUTH_DB.prepare(
    'SELECT "id" FROM "user" WHERE LOWER("email") = ? LIMIT 1',
  )
    .bind(params.email.toLowerCase())
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();

  const pkce = await createPkcePair();
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(12)));
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", params.clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("scope", params.scope);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", MCP_RESOURCE);

  const authRes = await exports.default.fetch(authUrl.toString(), {
    method: "GET",
    headers: { Cookie: cookieHeader },
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  cookieHeader = mergeCookies(cookieHeader, authRes);
  const location = authRes.headers.get("location") ?? "";
  let code = "";

  if (location.startsWith(REDIRECT_URI)) {
    code = new URL(location).searchParams.get("code") ?? "";
  } else {
    const consentUrl = new URL(location, BASE_URL);
    const consentPageRes = await exports.default.fetch(consentUrl.toString(), {
      method: "GET",
      headers: { Cookie: cookieHeader },
      redirect: "manual",
    });
    expect(consentPageRes.status).toBe(200);
    cookieHeader = mergeCookies(cookieHeader, consentPageRes);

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
          oauth_query: consentUrl.search.slice(1),
        }),
      },
    );
    expect(consentRes.status).toBe(200);
    const consentJson = (await consentRes.json()) as {
      url?: string;
      uri?: string;
    };
    const redirectBack = new URL(
      consentJson.url ?? consentJson.uri ?? "",
      BASE_URL,
    );
    code = redirectBack.searchParams.get("code") ?? "";
  }

  expect(code.length).toBeGreaterThan(0);

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: params.clientId,
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: pkce.verifier,
        resource: MCP_RESOURCE,
      }).toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const payload = decodeJwtPayload(tokenJson.access_token);
  const orgId = String(payload.org_id ?? "");
  expect(orgId.length).toBeGreaterThan(0);

  return {
    accessToken: tokenJson.access_token,
    userId: userRow!.id,
    orgId,
    email: params.email,
  };
}

async function mcpRequest<T>(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  traceId?: string,
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  } else if (typeof params.taskId === "string") {
    headers["Mcp-Name"] = params.taskId;
  }
  if (traceId) {
    headers["X-Trace-Id"] = traceId;
  }

  const res = await exports.default.fetch(MCP_RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 1_000_000),
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest-step17-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });

  const text = await res.text();
  let body: JsonRpcResponse<T>;
  if (text.trim().startsWith("{")) {
    body = JSON.parse(text) as JsonRpcResponse<T>;
  } else {
    const dataLine = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("data:"));
    body = JSON.parse(
      (dataLine ?? "data: {}").slice("data:".length).trim(),
    ) as JsonRpcResponse<T>;
  }
  return { status: res.status, headers: res.headers, body };
}

async function callTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown> = {},
  traceId?: string,
): Promise<{ status: number; headers: Headers; payload: CallToolPayload }> {
  const res = await mcpRequest<CallToolPayload>(
    accessToken,
    "tools/call",
    { name, arguments: args },
    traceId,
  );
  return {
    status: res.status,
    headers: res.headers,
    payload: res.body.result!,
  };
}

function createSimDb(orgA: string, orgB: string): SimDb {
  return {
    customers: [
      {
        org_id: orgA,
        customer_id: "CUST-A-1",
        name: "Northwind Supply",
        city: "Austin",
      },
      {
        org_id: orgB,
        customer_id: "CUST-B-1",
        name: "Beacon Logistics",
        city: "Seattle",
      },
    ],
    categories: [
      { org_id: orgA, category_id: "CAT-A-1", name: "Hardware" },
      { org_id: orgB, category_id: "CAT-B-1", name: "Packaging" },
    ],
    products: [
      {
        org_id: orgA,
        product_id: "PROD-A-1",
        sku: "SKU-ALPHA-1",
        name: "Alpha Scanner",
        category_id: "CAT-A-1",
        catalog_price: 250,
        is_active: true,
      },
      {
        org_id: orgB,
        product_id: "PROD-B-1",
        sku: "SKU-BETA-1",
        name: "Beta Labeler",
        category_id: "CAT-B-1",
        catalog_price: 400,
        is_active: true,
      },
    ],
    orders: [
      {
        org_id: orgA,
        order_id: "ORD-A-1001",
        customer_id: "CUST-A-1",
        order_date: "2025-04-10",
        status: "completed",
        import_id: null,
        import_row_number: null,
      },
      {
        org_id: orgB,
        order_id: "ORD-B-2001",
        customer_id: "CUST-B-1",
        order_date: "2025-04-12",
        status: "completed",
        import_id: null,
        import_row_number: null,
      },
    ],
    orderItems: [
      {
        org_id: orgA,
        order_id: "ORD-A-1001",
        product_id: "PROD-A-1",
        quantity: 4,
        unit_price: 250,
      },
      {
        org_id: orgB,
        order_id: "ORD-B-2001",
        product_id: "PROD-B-1",
        quantity: 3,
        unit_price: 400,
      },
    ],
    companySettings: new Map([
      [
        orgA,
        { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 1200 },
      ],
      [
        orgB,
        { currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 5000 },
      ],
    ]),
    orderImports: [],
    orderImportRows: [],
    salesReports: [],
    domainEvents: [],
    auditLogs: [],
  };
}

function createSimRunner(db: SimDb): TenantTransactionRunner {
  return async <T>(
    tenant: TenantContext,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const orgId = tenant.orgId;
    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        const s = sql.replace(/\s+/g, " ").trim();

        if (s.startsWith("INSERT INTO public.tenants")) {
          return { rows: [] as R[] };
        }

        if (s.startsWith("INSERT INTO public.tool_audit_logs")) {
          db.auditLogs.push({
            org_id: orgId,
            audit_id: String(params[1] ?? ""),
            user_id: String(params[2] ?? ""),
            tool_name: String(params[3] ?? ""),
            outcome: String(params[4] ?? "ok"),
            error_code: params[5] ? String(params[5]) : null,
            created_at: new Date().toISOString(),
          });
          return { rows: [] as R[] };
        }

        if (s.includes("FROM public.company_settings")) {
          const entry = db.companySettings.get(orgId);
          if (!entry) {
            return { rows: [] as R[] };
          }
          return {
            rows: [
              {
                currency: entry.currency,
                fiscal_year_start_month: entry.fiscalYearStartMonth,
                sales_threshold: entry.salesThreshold,
              },
            ] as unknown as R[],
          };
        }

        if (s.includes("FROM public.customers") && s.includes("customer_id = $2")) {
          const cid = String(params[1] ?? "");
          const row = db.customers.find(
            (c) => c.org_id === orgId && c.customer_id === cid,
          );
          return {
            rows: (row ? [row] : []) as unknown as R[],
          };
        }

        if (s.includes("FROM public.customers") && s.includes("ORDER BY name ASC")) {
          const rows = db.customers.filter((c) => c.org_id === orgId);
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("FROM public.products p") && s.includes("INNER JOIN public.categories c")) {
          const rows = db.products
            .filter((p) => p.org_id === orgId && p.is_active)
            .map((p) => ({
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              category_name:
                db.categories.find(
                  (c) => c.org_id === orgId && c.category_id === p.category_id,
                )?.name ?? "General",
              catalog_price: p.catalog_price,
            }));
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("FROM public.products") && s.includes("LOWER(sku) = LOWER($2)")) {
          const sku = String(params[1] ?? "").toLowerCase();
          const row = db.products.find(
            (p) => p.org_id === orgId && p.sku.toLowerCase() === sku,
          );
          return { rows: (row ? [row] : []) as unknown as R[] };
        }

        if (s.includes("FROM public.products") && s.includes("product_id = ANY($2::text[])")) {
          const ids = (params[1] as string[]) ?? [];
          const rows = db.products
            .filter((p) => p.org_id === orgId && ids.includes(p.product_id))
            .map((p) => ({ ...p, catalog_price: String(p.catalog_price) }));
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("FROM public.orders o") && s.includes("o.order_id = $2")) {
          const orderId = String(params[1] ?? "");
          const order = db.orders.find(
            (o) => o.org_id === orgId && o.order_id === orderId,
          );
          if (!order) {
            return { rows: [] as R[] };
          }
          const customer = db.customers.find(
            (c) => c.org_id === orgId && c.customer_id === order.customer_id,
          );
          return {
            rows: [
              {
                order_id: order.order_id,
                order_date: order.order_date,
                status: order.status,
                customer_id: order.customer_id,
                customer_name: customer?.name ?? "Unknown",
                customer_city: customer?.city ?? "Unknown",
              },
            ] as unknown as R[],
          };
        }

        if (s.includes("FROM public.order_items oi") && s.includes("oi.order_id = $2")) {
          const orderId = String(params[1] ?? "");
          const rows = db.orderItems
            .filter((i) => i.org_id === orgId && i.order_id === orderId)
            .map((i) => {
              const p = db.products.find(
                (prod) => prod.org_id === orgId && prod.product_id === i.product_id,
              );
              return {
                product_id: i.product_id,
                sku: p?.sku ?? "UNKNOWN",
                product_name: p?.name ?? "Unknown",
                quantity: i.quantity,
                unit_price: i.unit_price,
              };
            });
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("FROM public.order_items oi") && s.includes("oi.order_id = ANY($2::text[])")) {
          const orderIds = (params[1] as string[]) ?? [];
          const rows = db.orderItems
            .filter((i) => i.org_id === orgId && orderIds.includes(i.order_id))
            .map((i) => {
              const p = db.products.find(
                (prod) => prod.org_id === orgId && prod.product_id === i.product_id,
              );
              return {
                order_id: i.order_id,
                product_id: i.product_id,
                sku: p?.sku ?? "UNKNOWN",
                product_name: p?.name ?? "Unknown",
                quantity: i.quantity,
                unit_price: i.unit_price,
              };
            });
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("COUNT(*)::int AS order_count FROM public.orders")) {
          const start = String(params[1] ?? "");
          const end = String(params[2] ?? "");
          const count = db.orders.filter(
            (o) => o.org_id === orgId && o.order_date >= start && o.order_date < end,
          ).length;
          return { rows: [{ order_count: count }] as unknown as R[] };
        }

        if (s.includes("FROM public.orders o") && s.includes("o.order_date >= $2::date") && s.includes("o.order_date < $3::date")) {
          const start = String(params[1] ?? "");
          const end = String(params[2] ?? "");
          const rows = db.orders
            .filter((o) => o.org_id === orgId && o.order_date >= start && o.order_date < end)
            .map((o) => {
              const c = db.customers.find(
                (cust) => cust.org_id === orgId && cust.customer_id === o.customer_id,
              );
              return {
                order_id: o.order_id,
                customer_id: o.customer_id,
                customer_name: c?.name ?? "Unknown",
                customer_city: c?.city ?? "Unknown",
                order_date: o.order_date,
                status: o.status,
              };
            });
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("FROM public.orders o") && s.includes("GROUP BY o.order_id")) {
          const rows = db.orders
            .filter((o) => o.org_id === orgId)
            .map((o) => {
              const c = db.customers.find(
                (cust) => cust.org_id === orgId && cust.customer_id === o.customer_id,
              );
              const items = db.orderItems.filter(
                (i) => i.org_id === orgId && i.order_id === o.order_id,
              );
              const totalUnits = items.reduce((acc, i) => acc + i.quantity, 0);
              const orderTotal = items.reduce(
                (acc, i) => acc + i.quantity * i.unit_price,
                0,
              );
              return {
                order_id: o.order_id,
                order_date: o.order_date,
                status: o.status,
                customer_id: o.customer_id,
                customer_name: c?.name ?? "Unknown",
                customer_city: c?.city ?? "Unknown",
                item_count: items.length,
                total_units: totalUnits,
                order_total: orderTotal,
              };
            });
          return { rows: rows as unknown as R[] };
        }

        if (s.includes("AS monthly_revenue")) {
          const month = String(params[1] ?? "");
          const revenue = db.orders
            .filter(
              (o) =>
                o.org_id === orgId &&
                o.status === "completed" &&
                o.order_date.slice(0, 7) === month,
            )
            .reduce((sum, o) => {
              const items = db.orderItems.filter(
                (i) => i.org_id === orgId && i.order_id === o.order_id,
              );
              return sum + items.reduce((s2, i) => s2 + i.quantity * i.unit_price, 0);
            }, 0);
          return { rows: [{ monthly_revenue: revenue }] as unknown as R[] };
        }

        if (s.startsWith("INSERT INTO public.orders")) {
          const orderId = String(params[1] ?? "");
          const customerId = String(params[2] ?? "");
          const orderDate = String(params[3] ?? "");
          const status = String(params[4] ?? "pending") as
            | "completed"
            | "pending"
            | "cancelled";
          const importId = params[5] ? String(params[5]) : null;
          const importRowNumber =
            typeof params[6] === "number" ? params[6] : null;
          const duplicate =
            importId !== null &&
            importRowNumber !== null &&
            db.orders.some(
              (o) =>
                o.org_id === orgId &&
                o.import_id === importId &&
                o.import_row_number === importRowNumber,
            );
          if (duplicate) {
            return { rows: [] as R[] };
          }
          db.orders.push({
            org_id: orgId,
            order_id: orderId,
            customer_id: customerId,
            order_date: orderDate,
            status,
            import_id: importId,
            import_row_number: importRowNumber,
          });
          return { rows: [{ order_id: orderId }] as unknown as R[] };
        }

        if (s.startsWith("INSERT INTO public.order_items")) {
          db.orderItems.push({
            org_id: orgId,
            order_id: String(params[1] ?? ""),
            product_id: String(params[2] ?? ""),
            quantity: Number(params[3] ?? 1),
            unit_price: Number(params[4] ?? 0),
          });
          return { rows: [] as R[] };
        }

        if (s.startsWith("INSERT INTO public.order_imports")) {
          const now = new Date().toISOString();
          db.orderImports.push({
            org_id: orgId,
            import_id: String(params[1] ?? ""),
            started_by_user_id: String(params[2] ?? ""),
            status: "queued",
            total_rows: Number(params[3] ?? 0),
            total_batches: Number(params[4] ?? 0),
            processed_rows: 0,
            succeeded_rows: 0,
            failed_rows: 0,
            refused_rows: 0,
            refusal_reason: null,
            created_at: now,
            updated_at: now,
            completed_at: null,
          });
          return { rows: [] as R[] };
        }

        if (s.includes("FROM public.order_imports") && s.includes("import_id = $2")) {
          const importId = String(params[1] ?? "");
          const startedBy = params.length >= 3 ? String(params[2]) : null;
          const row = db.orderImports.find(
            (r) =>
              r.org_id === orgId &&
              r.import_id === importId &&
              (!startedBy || r.started_by_user_id === startedBy),
          );
          return { rows: (row ? [row] : []) as unknown as R[] };
        }

        if (s.startsWith("UPDATE public.order_imports SET status = 'processing'")) {
          const importId = String(params[1] ?? "");
          const row = db.orderImports.find(
            (r) => r.org_id === orgId && r.import_id === importId,
          );
          if (row && row.status === "queued") {
            row.status = "processing";
          }
          return { rows: [] as R[] };
        }

        if (s.startsWith("UPDATE public.order_imports SET status = $3")) {
          const importId = String(params[1] ?? "");
          const row = db.orderImports.find(
            (r) => r.org_id === orgId && r.import_id === importId,
          );
          if (row) {
            row.status = String(params[2]);
            row.processed_rows = Number(params[3]);
            row.succeeded_rows = Number(params[4]);
            row.failed_rows = Number(params[5]);
            row.refused_rows = Number(params[6]);
            if (params[7]) {
              row.refusal_reason = String(params[7]);
            }
            if (params[8]) {
              row.completed_at = row.completed_at ?? new Date().toISOString();
            }
            row.updated_at = new Date().toISOString();
          }
          return { rows: [] as R[] };
        }

        if (s.includes("FROM public.order_import_rows") && s.includes("row_number = $3")) {
          const importId = String(params[1] ?? "");
          const rowNumber = Number(params[2] ?? 0);
          const row = db.orderImportRows.find(
            (r) =>
              r.org_id === orgId &&
              r.import_id === importId &&
              r.row_number === rowNumber,
          );
          return { rows: (row ? [row] : []) as unknown as R[] };
        }

        if (s.startsWith("INSERT INTO public.order_import_rows")) {
          const importId = String(params[1] ?? "");
          const rowNumber = Number(params[2] ?? 0);
          const exists = db.orderImportRows.some(
            (r) =>
              r.org_id === orgId &&
              r.import_id === importId &&
              r.row_number === rowNumber,
          );
          if (!exists) {
            const status = s.includes("'succeeded'")
              ? "succeeded"
              : s.includes("'refused'")
                ? "refused"
                : "failed";
            db.orderImportRows.push({
              org_id: orgId,
              import_id: importId,
              row_number: rowNumber,
              status,
              order_id: status === "succeeded" ? String(params[3] ?? "") : null,
              error_reason:
                status === "succeeded" ? null : String(params[3] ?? ""),
              raw_summary: String(params[4] ?? ""),
            });
          }
          return { rows: [] as R[] };
        }

        if (s.includes("FROM public.order_import_rows") && s.includes("COUNT(*)::int AS processed_rows")) {
          const importId = String(params[1] ?? "");
          const rows = db.orderImportRows.filter(
            (r) => r.org_id === orgId && r.import_id === importId,
          );
          return {
            rows: [
              {
                processed_rows: rows.length,
                succeeded_rows: rows.filter((r) => r.status === "succeeded").length,
                failed_rows: rows.filter((r) => r.status === "failed").length,
                refused_rows: rows.filter((r) => r.status === "refused").length,
              },
            ] as unknown as R[],
          };
        }

        if (s.includes("FROM public.order_import_rows") && s.includes("status = 'failed'")) {
          return { rows: [] as R[] };
        }

        if (s.startsWith("INSERT INTO public.sales_reports")) {
          const runId = String(params[1] ?? "");
          const now = new Date().toISOString();
          const existing = db.salesReports.find(
            (r) => r.org_id === orgId && r.run_id === runId,
          );
          if (existing) {
            if (s.includes("'running'")) {
              existing.status = "running";
              existing.current_step = "estimating_size";
              existing.progress_percent = 10;
              existing.progress_message =
                "Verified tenant membership and initialized report run";
              existing.updated_at = now;
            }
          } else {
            const isRunning = s.includes("'running'");
            db.salesReports.push({
              org_id: orgId,
              run_id: runId,
              started_by_user_id: String(params[2] ?? ""),
              report_year: Number(params[3] ?? 2025),
              months: Number(params[4] ?? 12),
              status: isRunning ? "running" : "queued",
              current_step: isRunning ? "estimating_size" : "queued",
              progress_percent: isRunning ? 10 : 0,
              progress_message: isRunning ? "Initialized" : "Queued",
              pages_fetched: 0,
              orders_scanned: 0,
              summary_json: null,
              input_request_json: null,
              confirmation_received_at: null,
              cancelled_at: null,
              cancellation_reason: null,
              approved_by_user_id: null,
              approval_note: null,
              refusal_reason: null,
              error_message: null,
              created_at: now,
              updated_at: now,
              published_at: null,
            });
          }
          return { rows: [{ created_at: now }] as unknown as R[] };
        }

        if (s.startsWith("UPDATE public.sales_reports")) {
          const runId = String(params[1] ?? "");
          const row = db.salesReports.find(
            (r) => r.org_id === orgId && r.run_id === runId,
          );
          if (row) {
            const now = new Date().toISOString();
            if (s.includes("status = 'awaiting_approval'")) {
              row.status = "awaiting_approval";
              row.current_step = "awaiting_approval";
              row.progress_percent = 90;
              row.progress_message = "Report ready for manager approval";
              row.orders_scanned = Number(params[2] ?? 0);
              row.pages_fetched = Number(params[3] ?? 0);
              row.summary_json = JSON.parse(String(params[4] ?? "null"));
            } else if (s.includes("status = 'published'")) {
              row.status = "published";
              row.current_step = "published";
              row.progress_percent = 100;
              row.progress_message = "Report approved and published";
              row.approved_by_user_id = String(params[2] ?? "");
              row.approval_note = params[3] ? String(params[3]) : null;
              row.published_at = now;
              row.updated_at = now;
              return { rows: [{ published_at: now }] as unknown as R[] };
            } else if (s.includes("status = 'cancelled'")) {
              row.status = "cancelled";
              row.current_step = "cancelled";
              row.cancelled_at = now;
              row.cancellation_reason = String(params[2] ?? "Cancelled by user");
              row.progress_message = row.cancellation_reason;
            } else if (s.includes("pages_fetched =")) {
              row.pages_fetched = Number(params[2] ?? row.pages_fetched);
              row.orders_scanned = Number(params[3] ?? row.orders_scanned);
              row.progress_percent = Number(params[4] ?? row.progress_percent);
              row.progress_message = String(params[5] ?? row.progress_message);
            } else if (s.includes("progress_message = $3")) {
              row.progress_message = String(params[2] ?? row.progress_message);
            }
            row.updated_at = now;
            return { rows: [row] as unknown as R[] };
          }
          return { rows: [] as R[] };
        }

        if (s.includes("FROM public.sales_reports") && s.includes("run_id = $2")) {
          const runId = String(params[1] ?? "");
          const row = db.salesReports.find(
            (r) => r.org_id === orgId && r.run_id === runId,
          );
          return { rows: (row ? [row] : []) as unknown as R[] };
        }

        if (s.startsWith("INSERT INTO public.domain_events")) {
          const eventId = String(params[1] ?? "");
          const exists = db.domainEvents.some(
            (e) => e.org_id === orgId && e.event_id === eventId,
          );
          if (exists) {
            return { rows: [] as R[] };
          }
          db.domainEvents.push({
            org_id: orgId,
            event_id: eventId,
            event_type: String(params[2] ?? "order.created"),
            actor_user_id: String(params[3] ?? ""),
            payload_json: String(params[4] ?? "{}"),
            created_at: String(params[5] ?? new Date().toISOString()),
          });
          return { rows: [{ event_id: eventId }] as unknown as R[] };
        }

        if (s.includes("FROM public.domain_events")) {
          const rows = db.domainEvents.filter((e) => e.org_id === orgId);
          return { rows: rows as unknown as R[] };
        }

        return { rows: [] as R[] };
      },
    };
    return fn(tx);
  };
}

describe("Step 17: Workers integration, cross-tenant isolation, and observability", () => {
  let clientId = "";
  let companyA: TokenBundle;
  let companyB: TokenBundle;
  const capturedEvents: ObservabilityEvent[] = [];

  beforeAll(async () => {
    await applyD1Migrations(env.AUTH_DB, (env as TestEnv).TEST_MIGRATIONS);
    clientId = await registerClient("Step 17 Integration Client", ALL_SCOPES);

    companyA = await signUpAndIssueToken({
      clientId,
      name: "Alice Manager",
      email: "alice.obs17@companya.test",
      password: "Password123!A",
      scope: ALL_SCOPES,
    });

    companyB = await signUpAndIssueToken({
      clientId,
      name: "Bob Manager",
      email: "bob.obs17@companyb.test",
      password: "Password123!B",
      scope: ALL_SCOPES,
    });

    expect(companyA.orgId).not.toBe(companyB.orgId);
  });

  beforeEach(() => {
    setTestSubscriptionOverride(async (orgId) => ({
      orgId,
      ...DEFAULT_BILLING_PLANS.team,
      status: "active",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastBillingEventCreated: 0,
      updatedAt: new Date().toISOString(),
    }));
  });

  afterEach(() => {
    setObservabilitySink(null);
    setTestTenantRunner(null);
    setTestTenantRoutingLookup(null);
    setTestQueueProducer(null);
    setTestDomainEventsQueue(null);
    setTestSalesReportWorkflow(null);
    setTestSubscriptionOverride(null);
    capturedEvents.length = 0;
  });

  it("verifies observability unit helpers redact secrets, tokens, and PII", async () => {
    expect(extractSqlOperation("  SELECT * FROM public.orders")).toBe("SELECT");
    expect(extractSqlOperation("INSERT INTO public.orders VALUES ($1)")).toBe("INSERT");
    expect(extractSqlOperation("UNKNOWN_CMD")).toBe("OTHER");

    const customReq = new Request("http://localhost/mcp", {
      headers: { "X-Trace-Id": "trc_custom_test_12345" },
    });
    expect(resolveTraceId(customReq)).toBe("trc_custom_test_12345");

    const redacted = redactAttributes(
      {
        safeKey: "ORD-A-1001",
        email: "alice.obs17@companya.test",
        secretToken: "super-secret-value-12345678",
        summary:
          "Contact alice.obs17@companya.test or 555-123-4567 with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature12345",
        dbUrl: "postgresql://stockroom_app:secretpass@ep-test.neon.tech/neondb",
      },
      ["super-secret-value-12345678"],
    );

    expect(redacted.safeKey).toBe("ORD-A-1001");
    expect(redacted.email).toBe("[REDACTED]");
    expect(redacted.secretToken).toBe("[REDACTED]");
    expect(redacted.dbUrl).toBe("[REDACTED_DB_URL]");
    expect(String(redacted.summary)).toContain("[REDACTED_EMAIL]");
    expect(String(redacted.summary)).toContain("[REDACTED_PHONE]");
    expect(String(redacted.summary)).not.toContain("alice.obs17@companya.test");
    expect(String(redacted.summary)).not.toContain("eyJhbGciOiJIUzI1NiJ9");

    const spans: ObservabilityEvent[] = [];
    setObservabilitySink((entry) => spans.push(entry));
    await expect(
      withTraceSpan(
        { traceId: "trc_unit_span_001", orgId: "org_a", userId: "usr_a" },
        "db.neon.query",
        { operation: "SELECT", password: "top-secret-password" },
        async () => {
          throw new Error("SimulatedQueryError");
        },
      ),
    ).rejects.toThrow("SimulatedQueryError");

    expect(spans).toHaveLength(1);
    const span = spans[0] as StructuredSpanLog;
    expect(span.event).toBe("mcp.trace.span");
    expect(span.traceId).toBe("trc_unit_span_001");
    expect(span.span).toBe("db.neon.query");
    expect(span.status).toBe("error");
    expect(span.attributes.password).toBe("[REDACTED]");
    expect(span.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("runs full MCP protocol integration across tools, resources, prompts, widgets, DO drafts, queues, workflows, tasks, events, and cross-tenant isolation with structured log assertions", async () => {
    const db = createSimDb(companyA.orgId, companyB.orgId);
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setObservabilitySink((entry) => capturedEvents.push(entry));

    const capturedImportMessages: ImportBatchMessage[] = [];
    setTestQueueProducer({
      async send(body: ImportBatchMessage) {
        capturedImportMessages.push(body);
      },
      async sendBatch(messages: Iterable<MessageSendRequest<ImportBatchMessage>>) {
        for (const m of messages) {
          capturedImportMessages.push(m.body);
        }
      },
    } as unknown as Queue<ImportBatchMessage>);

    const capturedDomainEvents: DomainEventQueueMessage[] = [];
    setTestDomainEventsQueue({
      async send(body: DomainEventQueueMessage) {
        capturedDomainEvents.push(body);
      },
      async sendBatch(
        messages: Iterable<MessageSendRequest<DomainEventQueueMessage>>,
      ) {
        for (const m of messages) {
          capturedDomainEvents.push(m.body);
        }
      },
    } as unknown as Queue<DomainEventQueueMessage>);

    const workflowInstances = new Map<
      string,
      { params: SalesReportWorkflowParams; status: string; events: Array<{ type: string; payload: unknown }> }
    >();
    setTestSalesReportWorkflow({
      async create(opts: { id?: string; params: SalesReportWorkflowParams }) {
        const id = opts.id ?? opts.params.runId;
        workflowInstances.set(id, {
          params: opts.params,
          status: "queued",
          events: [],
        });
        return { id };
      },
      async get(id: string) {
        const entry = workflowInstances.get(id);
        return {
          id,
          async status() {
            return { status: entry?.status ?? "unknown" };
          },
          async sendEvent(ev: { type: string; payload: unknown }) {
            entry?.events.push(ev);
          },
          async terminate() {
            if (entry) {
              entry.status = "terminated";
            }
          },
        };
      },
    } as unknown as Workflow<SalesReportWorkflowParams>);

    expect(env.TENANT_SETTINGS).toBeDefined();
    expect(env.AUTH_DB).toBeDefined();
    expect(env.USER_STATE).toBeDefined();
    expect(env.ORDER_IMPORTS_QUEUE).toBeDefined();
    expect(env.DOMAIN_EVENTS_QUEUE).toBeDefined();

    const listTraceId = "trc_integration_list_orders_01";
    const listA = await callTool(
      companyA.accessToken,
      "list_orders",
      { limit: 10 },
      listTraceId,
    );
    expect(listA.status).toBe(200);
    expect(listA.headers.get("X-Trace-Id")).toBe(listTraceId);
    expect(listA.payload.isError).not.toBe(true);
    expect(JSON.stringify(listA.payload.structuredContent)).toContain("ORD-A-1001");
    expect(JSON.stringify(listA.payload.structuredContent)).not.toContain("ORD-B-2001");

    const crossGetB = await callTool(
      companyB.accessToken,
      "get_order",
      { orderId: "ORD-A-1001" },
      "trc_integration_cross_get_01",
    );
    expect(crossGetB.payload.isError).toBe(true);
    expect(crossGetB.payload.content[0]?.text).toBe("Order not found.");

    const resourcesList = await mcpRequest<{
      resources: Array<{ uri: string }>;
    }>(companyA.accessToken, "resources/list");
    expect(resourcesList.status).toBe(200);
    const uris = resourcesList.body.result?.resources.map((r) => r.uri) ?? [];
    expect(uris).toContain("stockroom://company/settings");
    expect(uris).toContain("ui://stockroom/kpi-card.html");
    expect(uris).toContain("ui://stockroom/data-table.html");
    expect(uris).toContain("ui://stockroom/sales-chart.html");
    expect(uris).toContain("ui://stockroom/order-form.html");
    expect(uris).toContain("ui://stockroom/report-view.html");

    const settingsReadA = await mcpRequest<{
      contents: Array<{ text: string }>;
    }>(companyA.accessToken, "resources/read", {
      uri: "stockroom://company/settings",
    });
    expect(settingsReadA.body.error).toBeUndefined();
    expect(
      (JSON.parse(settingsReadA.body.result!.contents[0]!.text) as { currency: string })
        .currency,
    ).toBe("USD");

    const settingsReadB = await mcpRequest<{
      contents: Array<{ text: string }>;
    }>(companyB.accessToken, "resources/read", {
      uri: "stockroom://company/settings",
    });
    expect(settingsReadB.body.error).toBeUndefined();
    expect(
      (JSON.parse(settingsReadB.body.result!.contents[0]!.text) as { currency: string })
        .currency,
    ).toBe("EUR");

    const widgetRead = await mcpRequest<{
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    }>(companyA.accessToken, "resources/read", {
      uri: "ui://stockroom/data-table.html",
    });
    expect(widgetRead.body.result?.contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
    expect(widgetRead.body.result?.contents[0]?.text).toContain("<html");

    const promptsList = await mcpRequest<{
      prompts: Array<{ name: string }>;
    }>(companyA.accessToken, "prompts/list");
    expect(promptsList.body.result?.prompts.map((p) => p.name)).toContain(
      "sales_review_prompt",
    );
    const promptGet = await mcpRequest<{
      messages: Array<{ content: { text: string } }>;
    }>(companyA.accessToken, "prompts/get", {
      name: "sales_review_prompt",
      arguments: { focus: "revenue" },
    });
    expect(promptGet.body.result?.messages[0]?.content.text).toContain(
      companyA.orgId,
    );

    const addDraftA = await callTool(companyA.accessToken, "add_to_draft", {
      customerId: "CUST-A-1",
      items: [{ productId: "PROD-A-1", quantity: 2 }],
    });
    expect(addDraftA.payload.isError).not.toBe(true);
    const viewDraftA = await callTool(companyA.accessToken, "view_draft", {});
    expect(viewDraftA.payload.structuredContent?.hasDraft).toBe(true);
    const viewDraftB = await callTool(companyB.accessToken, "view_draft", {});
    expect(viewDraftB.payload.structuredContent?.hasDraft).toBe(false);

    const importTraceId = "trc_integration_import_01";
    const importRes = await callTool(
      companyA.accessToken,
      "bulk_import_orders",
      {
        csv: "customer_id,product_sku,quantity,status,order_date\nCUST-A-1,SKU-ALPHA-1,2,completed,2025-05-01",
      },
      importTraceId,
    );
    expect(importRes.payload.isError).not.toBe(true);
    const importId = String(importRes.payload.structuredContent?.importId ?? "");
    expect(importId).toMatch(/^IMP-/);
    expect(capturedImportMessages).toHaveLength(1);
    expect(capturedImportMessages[0]?.requestId).toBe(importTraceId);

    const importBatch = {
      queue: ORDER_IMPORTS_QUEUE_NAME,
      messages: capturedImportMessages.map((body, idx) => ({
        id: `msg_imp_${idx}`,
        timestamp: new Date(),
        attempts: 1,
        body,
        ack() {},
        retry() {},
      })),
    } as unknown as MessageBatch<ImportBatchMessage>;
    const batchSummary = await handleImportQueueBatch(importBatch, env);
    expect(batchSummary.acked).toBe(1);

    const importStatusA = await callTool(companyA.accessToken, "get_import_status", {
      importId,
    });
    expect(importStatusA.payload.structuredContent?.status).toBe("completed");
    expect(importStatusA.payload.structuredContent?.succeededRows).toBe(1);

    const importStatusB = await callTool(companyB.accessToken, "get_import_status", {
      importId,
    });
    expect(importStatusB.payload.isError).toBe(true);

    const reportTraceId = "trc_integration_workflow_01";
    const startReport = await callTool(
      companyA.accessToken,
      "generate_sales_report",
      { year: 2025, months: 12 },
      reportTraceId,
    );
    expect(startReport.payload.isError).not.toBe(true);
    const taskId = String(startReport.payload.structuredContent?.taskId ?? "");
    expect(taskId).toMatch(/^TSK-/);
    const wfEntry = workflowInstances.get(taskId);
    expect(wfEntry?.params.requestId).toBe(reportTraceId);

    const fakeStep: SalesReportWorkflowStep = {
      async do<T>(
        _name: string,
        configOrCb: unknown,
        maybeCb?: () => Promise<T>,
      ): Promise<T> {
        const cb =
          typeof configOrCb === "function"
            ? (configOrCb as () => Promise<T>)
            : maybeCb!;
        return cb();
      },
      async sleep() {},
      async waitForEvent<T>(_name: string, opts: { type: string }) {
        if (opts.type === REPORT_APPROVAL_EVENT_TYPE) {
          const approval: ReportApprovalPayload = {
            approvedByUserId: companyA.userId,
            approvedAt: new Date().toISOString(),
            note: "Verified by manager",
          };
          return {
            type: opts.type,
            timestamp: new Date(),
            payload: approval as T,
          };
        }
        throw new Error(`Unexpected event ${opts.type}`);
      },
    };
    const wfResult = await executeSalesReportWorkflow(
      { payload: wfEntry!.params },
      fakeStep,
      env,
    );
    expect(wfResult.status).toBe("published");

    const taskGetA = await mcpRequest<{ taskId: string; status: string }>(
      companyA.accessToken,
      "tasks/get",
      { taskId },
    );
    expect(taskGetA.body.error).toBeUndefined();
    expect(taskGetA.body.result?.taskId).toBe(taskId);
    expect(taskGetA.body.result?.status).toBe("completed");

    const taskGetB = await mcpRequest<{ taskId: string }>(
      companyB.accessToken,
      "tasks/get",
      { taskId },
    );
    expect(taskGetB.body.error).toBeDefined();

    const secondTask = await callTool(companyA.accessToken, "generate_sales_report", {
      year: 2025,
      months: 6,
    });
    const cancelTaskId = String(
      secondTask.payload.structuredContent?.taskId ?? "",
    );
    const cancelTaskRes = await mcpRequest<{ status: string }>(
      companyA.accessToken,
      "tasks/cancel",
      { taskId: cancelTaskId, reason: "Superseded by annual report" },
    );
    expect(cancelTaskRes.body.result?.status).toBe("cancelled");

    const subA = await mcpRequest<{ subscription: { subscriptionId: string } }>(
      companyA.accessToken,
      "events/subscribe",
      { eventTypes: ["order.created", "sales.threshold_reached"], deliveryMode: "poll" },
    );
    expect(subA.body.result?.subscription.subscriptionId).toMatch(/^sub_/);

    const eventTraceId = "trc_integration_event_01";
    const createOrderA = await callTool(
      companyA.accessToken,
      "create_order",
      {
        customerId: "CUST-A-1",
        status: "completed",
        orderDate: "2025-04-15",
        items: [{ productId: "PROD-A-1", quantity: 2 }],
      },
      eventTraceId,
    );
    expect(createOrderA.payload.isError).not.toBe(true);
    expect(capturedDomainEvents.length).toBeGreaterThanOrEqual(1);
    expect(capturedDomainEvents[0]?.requestId).toBe(eventTraceId);

    const eventsBatch = {
      queue: DOMAIN_EVENTS_QUEUE_NAME,
      messages: capturedDomainEvents.map((body, idx) => ({
        id: `msg_evt_${idx}`,
        timestamp: new Date(),
        attempts: 1,
        body,
        ack() {},
        retry() {},
      })),
    } as unknown as MessageBatch<DomainEventQueueMessage>;
    const evtSummary = await handleDomainEventsQueueBatch(eventsBatch, env);
    expect(evtSummary.persisted).toBeGreaterThanOrEqual(1);
    expect(evtSummary.delivered).toBeGreaterThanOrEqual(1);

    const pollA = await mcpRequest<{ events: Array<{ eventType: string }> }>(
      companyA.accessToken,
      "events/poll",
      { limit: 10 },
    );
    expect((pollA.body.result?.events ?? []).length).toBeGreaterThanOrEqual(1);

    const pollB = await mcpRequest<{ events: Array<{ eventType: string }> }>(
      companyB.accessToken,
      "events/poll",
      { limit: 10 },
    );
    expect(pollB.body.result?.events ?? []).toHaveLength(0);

    const recentA = await callTool(companyA.accessToken, "list_recent_events", {
      limit: 10,
    });
    expect(
      ((recentA.payload.structuredContent?.events as unknown[]) ?? []).length,
    ).toBeGreaterThanOrEqual(1);

    const recentB = await callTool(companyB.accessToken, "list_recent_events", {
      limit: 10,
    });
    expect(
      ((recentB.payload.structuredContent?.events as unknown[]) ?? []).length,
    ).toBe(0);

    const toolLogs = capturedEvents.filter(
      (e): e is StructuredToolCallLog => e.event === "mcp.tool.call",
    );
    const spanLogs = capturedEvents.filter(
      (e): e is StructuredSpanLog => e.event === "mcp.trace.span",
    );

    expect(toolLogs.length).toBeGreaterThanOrEqual(10);
    for (const log of toolLogs) {
      expect(log.traceId.length).toBeGreaterThan(4);
      expect(log.tool.length).toBeGreaterThan(0);
      expect(log.orgId).toMatch(/^org_/);
      expect(log.userId.length).toBeGreaterThan(0);
      expect(log.durationMs).toBeGreaterThanOrEqual(0);
      expect(["ok", "denied", "error", "input_required"]).toContain(log.outcome);
    }

    const listToolLog = toolLogs.find(
      (l) => l.traceId === listTraceId && l.tool === "list_orders",
    );
    expect(listToolLog?.outcome).toBe("ok");
    expect(listToolLog?.orgId).toBe(companyA.orgId);

    const spanNames = new Set(spanLogs.map((s) => s.span));
    expect(spanNames.has("db.neon.query")).toBe(true);
    expect(spanNames.has("kv.settings.get")).toBe(true);
    expect(spanNames.has("queue.produce")).toBe(true);
    expect(spanNames.has("queue.consume")).toBe(true);
    expect(spanNames.has("workflow.start")).toBe(true);
    expect(spanNames.has("workflow.step")).toBe(true);

    expect(
      spanLogs.some(
        (s) => s.span === "queue.produce" && s.traceId === importTraceId,
      ),
    ).toBe(true);
    expect(
      spanLogs.some(
        (s) => s.span === "queue.consume" && s.traceId === importTraceId,
      ),
    ).toBe(true);
    expect(
      spanLogs.some(
        (s) => s.span === "workflow.start" && s.traceId === reportTraceId,
      ),
    ).toBe(true);
    expect(
      spanLogs.some(
        (s) => s.span === "workflow.step" && s.traceId === reportTraceId,
      ),
    ).toBe(true);

    const serializedAllLogs = JSON.stringify(capturedEvents);
    expect(serializedAllLogs).not.toContain(env.BETTER_AUTH_SECRET);
    expect(serializedAllLogs).not.toContain(env.CONFIRMATION_HMAC_SECRET);
    expect(serializedAllLogs).not.toContain(companyA.accessToken);
    expect(serializedAllLogs).not.toContain(companyB.accessToken);
    expect(serializedAllLogs).not.toContain(companyA.email);
    expect(serializedAllLogs).not.toContain(companyB.email);
    expect(serializedAllLogs).not.toContain("postgresql://");
  });
});
