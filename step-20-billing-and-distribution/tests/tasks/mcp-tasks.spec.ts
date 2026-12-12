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
  REPORT_APPROVAL_EVENT_TYPE,
  REPORT_SIZE_CONFIRMATION_EVENT_TYPE,
  SALES_REPORT_WORKFLOW_NAME,
  executeSalesReportWorkflow,
  setTestSalesReportWorkflow,
  type ReportInputRequest,
  type ReportSizeConfirmationPayload,
  type SalesReportStatus,
  type SalesReportSummary,
  type SalesReportWorkflowParams,
  type SalesReportWorkflowRunResult,
  type SalesReportWorkflowStep,
} from "../../src/reports-workflow";
import {
  TASK_STATUS_RESOURCE_URI,
  TASKS_EXTENSION_ID,
  updateSalesReportTask,
  type CancelTaskResponse,
  type GetTaskResponse,
  type ListTasksResponse,
  type TaskToolResultPayload,
  type UpdateTaskResponse,
} from "../../src/tasks";
import type { TenantContext } from "../../src/tenant";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const BASE_URL = "http://localhost";
const MCP_RESOURCE = `${BASE_URL}/mcp`;
const REDIRECT_URI = "http://127.0.0.1:4321/callback";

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
  _meta?: Record<string, unknown>;
}

interface TokenBundle {
  accessToken: string;
  cookieHeader: string;
  userId: string;
  orgId: string;
  email: string;
}

interface SimSalesReportRow {
  org_id: string;
  run_id: string;
  started_by_user_id: string;
  report_year: number;
  months: number;
  status: SalesReportStatus;
  current_step: string;
  progress_percent: number;
  progress_message: string;
  pages_fetched: number;
  orders_scanned: number;
  summary_json: SalesReportSummary | null;
  input_request_json: ReportInputRequest | null;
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
  products: Array<{
    org_id: string;
    product_id: string;
    sku: string;
    name: string;
    catalog_price: number;
  }>;
  orders: Array<{
    org_id: string;
    order_id: string;
    customer_id: string;
    order_date: string;
    status: "completed" | "pending" | "cancelled";
  }>;
  orderItems: Array<{
    org_id: string;
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price: number;
  }>;
  salesReports: SimSalesReportRow[];
  companyCurrencies: Map<string, string>;
}

interface PendingWaiter {
  eventType: string;
  resolve: (ev: { payload: unknown; timestamp: Date; type: string }) => void;
  reject: (err: Error) => void;
}

interface LocalWorkflowInstanceRecord {
  id: string;
  status: InstanceStatus["status"];
  output?: SalesReportWorkflowRunResult;
  error?: { name: string; message: string };
  terminated: boolean;
  sentEvents: Array<{ type: string; payload: unknown }>;
  waiters: PendingWaiter[];
  queuedEvents: Array<{ type: string; payload: unknown; timestamp: Date }>;
  stepHistory: string[];
  promise: Promise<SalesReportWorkflowRunResult>;
  resolveWaiterEntered?: () => void;
}

function createLocalTaskWorkflowHarness(options: { pageSize?: number } = {}) {
  const instances = new Map<string, LocalWorkflowInstanceRecord>();

  async function waitUntilWaiting(
    id: string,
    expectedEventType: string,
    timeoutMs = 2000,
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const rec = instances.get(id);
      if (rec?.waiters.some((w) => w.eventType === expectedEventType)) {
        return;
      }
      if (
        rec &&
        (rec.status === "complete" ||
          rec.status === "errored" ||
          rec.status === "terminated")
      ) {
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(
      `Timed out waiting for workflow ${id} to pause on "${expectedEventType}".`,
    );
  }

  function makeHandle(
    rec: LocalWorkflowInstanceRecord,
  ): WorkflowInstance {
    return {
      id: rec.id,
      async pause() {
        rec.status = "paused";
      },
      async resume() {
        rec.status = "running";
      },
      async terminate() {
        rec.terminated = true;
        rec.status = "terminated";
        for (const waiter of rec.waiters.splice(0, rec.waiters.length)) {
          waiter.reject(new Error("Workflow instance terminated."));
        }
      },
      async restart() {
        rec.status = "running";
      },
      async status(): Promise<InstanceStatus> {
        return {
          status: rec.status,
          ...(rec.error ? { error: rec.error } : {}),
          ...(rec.output !== undefined ? { output: rec.output } : {}),
        };
      },
      async sendEvent(ev: { payload: unknown; type: string }) {
        rec.sentEvents.push({ type: ev.type, payload: ev.payload });
        const idx = rec.waiters.findIndex((w) => w.eventType === ev.type);
        if (idx >= 0) {
          const waiter = rec.waiters.splice(idx, 1)[0]!;
          rec.status = "running";
          waiter.resolve({
            payload: ev.payload,
            timestamp: new Date(),
            type: ev.type,
          });
        } else {
          rec.queuedEvents.push({
            type: ev.type,
            payload: ev.payload,
            timestamp: new Date(),
          });
        }
      },
    } as unknown as WorkflowInstance;
  }

  async function createInstance(
    createOpts?: WorkflowInstanceCreateOptions<SalesReportWorkflowParams>,
  ): Promise<WorkflowInstance> {
    if (!createOpts?.params) {
      throw new Error("Workflow create requires params.");
    }
    const id = createOpts.id ?? crypto.randomUUID();
    if (instances.has(id)) {
      throw new Error(`Workflow instance ${id} already exists.`);
    }

    const rec: LocalWorkflowInstanceRecord = {
      id,
      status: "running",
      terminated: false,
      sentEvents: [],
      waiters: [],
      queuedEvents: [],
      stepHistory: [],
      promise: Promise.resolve() as unknown as Promise<SalesReportWorkflowRunResult>,
    };

    const stepImpl: SalesReportWorkflowStep = {
      async do<T>(
        name: string,
        configOrFn: unknown,
        maybeFn?: () => Promise<T>,
      ): Promise<T> {
        if (rec.terminated) {
          throw new Error("Workflow instance terminated.");
        }
        const fn = (
          typeof configOrFn === "function" ? configOrFn : maybeFn
        ) as () => Promise<T>;
        rec.stepHistory.push(name);
        return fn();
      },
      async sleep(name: string) {
        rec.stepHistory.push(`sleep:${name}`);
      },
      async waitForEvent<T>(
        name: string,
        waitOpts: { type: string; timeout?: WorkflowSleepDuration | number },
      ): Promise<{ payload: T; timestamp: Date; type: string }> {
        rec.stepHistory.push(`wait:${name}`);
        const queuedIdx = rec.queuedEvents.findIndex(
          (ev) => ev.type === waitOpts.type,
        );
        if (queuedIdx >= 0) {
          const ev = rec.queuedEvents.splice(queuedIdx, 1)[0]!;
          return {
            payload: ev.payload as T,
            timestamp: ev.timestamp,
            type: ev.type,
          };
        }
        rec.status = "waiting";
        return new Promise((resolve, reject) => {
          rec.waiters.push({
            eventType: waitOpts.type,
            resolve: (val) =>
              resolve(val as { payload: T; timestamp: Date; type: string }),
            reject,
          });
        });
      },
    };

    rec.promise = executeSalesReportWorkflow(
      { payload: createOpts.params },
      stepImpl,
      env,
      { pageSize: options.pageSize ?? 2 },
    )
      .then((output) => {
        if (!rec.terminated) {
          rec.status = "complete";
          rec.output = output;
        }
        return output;
      })
      .catch((err) => {
        if (!rec.terminated) {
          rec.status = "errored";
          rec.error = {
            name: err instanceof Error ? err.name : "Error",
            message: err instanceof Error ? err.message : String(err),
          };
        }
        return {
          runId: createOpts.params!.runId,
          year: createOpts.params!.year,
          months: createOpts.params!.months ?? 12,
          status: rec.terminated ? "cancelled" : "failed",
          currentStep: rec.terminated ? "cancelled" : "failed",
          progressPercent: 0,
          ordersScanned: 0,
          pagesFetched: 0,
          approvedByUserId: null,
          refusalReason: null,
          cancellationReason: rec.terminated
            ? "Workflow instance terminated."
            : null,
          publishedAt: null,
        };
      });

    instances.set(id, rec);
    return makeHandle(rec);
  }

  const binding = {
    create: createInstance,
    async createBatch(
      batch: WorkflowInstanceCreateOptions<SalesReportWorkflowParams>[],
    ) {
      const handles: WorkflowInstance[] = [];
      for (const item of batch) {
        handles.push(await createInstance(item));
      }
      return handles;
    },
    async get(id: string) {
      const rec = instances.get(id);
      if (!rec) {
        throw new Error(`Workflow instance "${id}" not found.`);
      }
      return makeHandle(rec);
    },
  } as unknown as Workflow<SalesReportWorkflowParams>;

  return {
    binding,
    instances,
    waitUntilWaiting,
  };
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
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

function getSetCookieHeaders(response: Response): string[] {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const single = response.headers.get("set-cookie");
  return single ? [single] : [];
}

function mergeCookies(existing: string, response: Response): string {
  const map = new Map<string, string>();
  for (const pair of existing.split(";")) {
    const trimmed = pair.trim();
    const idx = trimmed.indexOf("=");
    if (idx > 0) {
      map.set(trimmed.slice(0, idx), trimmed.slice(idx + 1));
    }
  }
  for (const header of getSetCookieHeaders(response)) {
    const firstSegment = header.split(";")[0]?.trim() ?? "";
    const idx = firstSegment.indexOf("=");
    if (idx > 0) {
      map.set(firstSegment.slice(0, idx), firstSegment.slice(idx + 1));
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function registerPublicClient(name: string): Promise<string> {
  const res = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "openid profile email offline_access",
      }),
    },
  );
  expect([200, 201]).toContain(res.status);
  const json = (await res.json()) as { client_id: string };
  return json.client_id;
}

async function signUpUser(params: {
  name: string;
  email: string;
  password: string;
}): Promise<{ cookieHeader: string; userId: string }> {
  const signUpRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify(params),
    },
  );
  expect(signUpRes.status).toBe(200);
  const cookieHeader = mergeCookies("", signUpRes);
  const userRow = await env.AUTH_DB.prepare(
    'SELECT "id" FROM "user" WHERE LOWER("email") = ? LIMIT 1',
  )
    .bind(params.email.toLowerCase())
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();
  return { cookieHeader, userId: userRow!.id };
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  const normalized = (parts[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function issueOAuthTokenForSession(params: {
  clientId: string;
  cookieHeader: string;
  userId: string;
  email: string;
  targetOrgId?: string;
}): Promise<TokenBundle> {
  let cookieHeader = params.cookieHeader;

  if (params.targetOrgId) {
    const selectRes = await exports.default.fetch(
      `${BASE_URL}/api/company/select`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookieHeader,
        },
        body: JSON.stringify({ orgId: params.targetOrgId }),
      },
    );
    expect(selectRes.status).toBe(200);
    cookieHeader = mergeCookies(cookieHeader, selectRes);
  }

  const pkce = await createPkcePair();
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(12)));
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", params.clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set(
    "scope",
    "openid profile email sales:read sales:write",
  );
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

    const oauthQuery = consentUrl.search.slice(1);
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
          oauth_query: oauthQuery,
        }),
      },
    );
    expect(consentRes.status).toBe(200);
    const consentJson = (await consentRes.json()) as {
      redirect?: boolean;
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
    cookieHeader,
    userId: params.userId,
    orgId,
    email: params.email,
  };
}

async function mcpRequest<T>(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  options: { protocolVersion?: string; id?: number } = {},
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const protocolVersion = options.protocolVersion ?? MODERN_PROTOCOL_VERSION;
  const headers: Record<string, string> = {
    Host: "localhost",
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": protocolVersion,
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  const rpcParams =
    protocolVersion === MODERN_PROTOCOL_VERSION
      ? {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest-step14-client",
              version: "0.1.0",
            },
          },
        }
      : params;

  const res = await exports.default.fetch(MCP_RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: options.id ?? 1,
      method,
      params: rpcParams,
    }),
  });
  const text = await res.text();
  if (text.trim().startsWith("{")) {
    return {
      status: res.status,
      headers: res.headers,
      body: JSON.parse(text) as JsonRpcResponse<T>,
    };
  }
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0);
  const lastJson = dataLines[dataLines.length - 1] ?? "{}";
  return {
    status: res.status,
    headers: res.headers,
    body: JSON.parse(lastJson) as JsonRpcResponse<T>,
  };
}

function createSimulatedDb(): SimDb {
  return {
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    salesReports: [],
    companyCurrencies: new Map<string, string>(),
  };
}

function seedCompanyOrders(db: SimDb, orgId: string): void {
  db.companyCurrencies.set(orgId, "USD");
  db.customers.push(
    {
      org_id: orgId,
      customer_id: "cust_01",
      name: "Karachi Cold Store",
      city: "Karachi",
    },
    {
      org_id: orgId,
      customer_id: "cust_02",
      name: "Lahore Fresh Mart",
      city: "Lahore",
    },
  );
  db.products.push(
    {
      org_id: orgId,
      product_id: "prod_01",
      sku: "SKU-COOL-01",
      name: "Insulated Cooler Box",
      catalog_price: 100,
    },
    {
      org_id: orgId,
      product_id: "prod_02",
      sku: "SKU-THERM-02",
      name: "Digital Probe",
      catalog_price: 50,
    },
  );
  db.orders.push(
    {
      org_id: orgId,
      order_id: "ORD-2024-99",
      customer_id: "cust_01",
      order_date: "2024-10-15",
      status: "completed",
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-01",
      customer_id: "cust_01",
      order_date: "2025-01-10",
      status: "completed",
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-02",
      customer_id: "cust_02",
      order_date: "2025-02-14",
      status: "completed",
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-03",
      customer_id: "cust_01",
      order_date: "2025-02-20",
      status: "pending",
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-04",
      customer_id: "cust_02",
      order_date: "2025-03-05",
      status: "cancelled",
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-05",
      customer_id: "cust_01",
      order_date: "2025-03-18",
      status: "completed",
    },
  );
  db.orderItems.push(
    {
      org_id: orgId,
      order_id: "ORD-2024-99",
      product_id: "prod_01",
      quantity: 10,
      unit_price: 100,
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-01",
      product_id: "prod_01",
      quantity: 2,
      unit_price: 100,
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-01",
      product_id: "prod_02",
      quantity: 1,
      unit_price: 50,
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-02",
      product_id: "prod_02",
      quantity: 3,
      unit_price: 50,
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-03",
      product_id: "prod_01",
      quantity: 4,
      unit_price: 100,
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-04",
      product_id: "prod_02",
      quantity: 2,
      unit_price: 50,
    },
    {
      org_id: orgId,
      order_id: "ORD-2025-05",
      product_id: "prod_01",
      quantity: 1,
      unit_price: 100,
    },
  );
}

function createSimTenantRunner(db: SimDb): TenantTransactionRunner {
  return async (tenant, fn) => {
    const activeOrgId = tenant.orgId;
    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        const normalized = sql.replace(/\s+/g, " ").trim();

        if (normalized.startsWith("INSERT INTO public.tenants")) {
          return { rows: [] as R[] };
        }

        if (normalized.includes("FROM public.company_settings")) {
          return {
            rows: [
              {
                currency: db.companyCurrencies.get(activeOrgId) ?? "USD",
                fiscal_year_start_month: 1,
                sales_threshold: 10000,
              } as unknown as R,
            ],
          };
        }

        if (normalized.startsWith("SELECT COUNT(*)::int AS order_count")) {
          const reqOrgId = String(params[0]);
          const rangeStart = String(params[1]);
          const rangeEnd = String(params[2]);
          const count = db.orders.filter(
            (o) =>
              o.org_id === activeOrgId &&
              o.org_id === reqOrgId &&
              o.order_date >= rangeStart &&
              o.order_date < rangeEnd,
          ).length;
          return { rows: [{ order_count: count } as unknown as R] };
        }

        if (
          normalized.startsWith("SELECT o.order_id, o.customer_id") &&
          normalized.includes("FROM public.orders o")
        ) {
          const reqOrgId = String(params[0]);
          const rangeStart = String(params[1]);
          const rangeEnd = String(params[2]);
          const hasCursor = normalized.includes("o.order_date > $4::date");
          const afterDate = hasCursor ? String(params[3]) : null;
          const afterId = hasCursor ? String(params[4]) : null;
          const limit = Number(hasCursor ? params[5] : params[3]);

          const matched = db.orders
            .filter(
              (o) =>
                o.org_id === activeOrgId &&
                o.org_id === reqOrgId &&
                o.order_date >= rangeStart &&
                o.order_date < rangeEnd &&
                (!afterDate ||
                  !afterId ||
                  o.order_date > afterDate ||
                  (o.order_date === afterDate && o.order_id > afterId)),
            )
            .sort((a, b) => {
              const d = a.order_date.localeCompare(b.order_date);
              return d !== 0 ? d : a.order_id.localeCompare(b.order_id);
            })
            .slice(0, limit)
            .map((o) => {
              const customer = db.customers.find(
                (c) =>
                  c.org_id === activeOrgId && c.customer_id === o.customer_id,
              );
              return {
                order_id: o.order_id,
                customer_id: o.customer_id,
                customer_name: customer?.name ?? o.customer_id,
                customer_city: customer?.city ?? "",
                order_date: o.order_date,
                status: o.status,
              } as unknown as R;
            });

          return { rows: matched };
        }

        if (
          normalized.startsWith("SELECT oi.order_id, oi.product_id") &&
          normalized.includes("FROM public.order_items oi")
        ) {
          const reqOrgId = String(params[0]);
          const orderIds = new Set(params[1] as string[]);
          const rows = db.orderItems
            .filter(
              (oi) =>
                oi.org_id === activeOrgId &&
                oi.org_id === reqOrgId &&
                orderIds.has(oi.order_id),
            )
            .sort((a, b) => {
              const c = a.order_id.localeCompare(b.order_id);
              return c !== 0 ? c : a.product_id.localeCompare(b.product_id);
            })
            .map((oi) => {
              const prod = db.products.find(
                (p) =>
                  p.org_id === activeOrgId && p.product_id === oi.product_id,
              );
              return {
                order_id: oi.order_id,
                product_id: oi.product_id,
                sku: prod?.sku ?? oi.product_id,
                product_name: prod?.name ?? oi.product_id,
                quantity: oi.quantity,
                unit_price: oi.unit_price,
              } as unknown as R;
            });
          return { rows };
        }

        if (normalized.startsWith("INSERT INTO public.sales_reports")) {
          const reqOrgId = String(params[0]);
          if (reqOrgId !== activeOrgId) {
            throw new Error("new row violates row-level security policy");
          }
          const runId = String(params[1]);
          const startedBy = String(params[2]);
          const reportYear = Number(params[3]);
          const months = Number(params[4] ?? 12);
          const nowIso = new Date().toISOString();
          const existing = db.salesReports.find(
            (r) => r.org_id === activeOrgId && r.run_id === runId,
          );

          if (normalized.includes("'queued', 'queued'")) {
            db.salesReports.push({
              org_id: activeOrgId,
              run_id: runId,
              started_by_user_id: startedBy,
              report_year: reportYear,
              months,
              status: "queued",
              current_step: "queued",
              progress_percent: 0,
              progress_message: "Queued",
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
              created_at: nowIso,
              updated_at: nowIso,
              published_at: null,
            });
            return { rows: [{ created_at: nowIso } as unknown as R] };
          }

          if (normalized.includes("'refused', 'refused'")) {
            const refusalReason = String(params[5]);
            if (existing) {
              if (existing.status !== "cancelled") {
                existing.status = "refused";
                existing.current_step = "refused";
                existing.progress_message = refusalReason;
                existing.refusal_reason = refusalReason;
              }
              existing.updated_at = nowIso;
            } else {
              db.salesReports.push({
                org_id: activeOrgId,
                run_id: runId,
                started_by_user_id: startedBy,
                report_year: reportYear,
                months,
                status: "refused",
                current_step: "refused",
                progress_percent: 0,
                progress_message: refusalReason,
                pages_fetched: 0,
                orders_scanned: 0,
                summary_json: null,
                input_request_json: null,
                confirmation_received_at: null,
                cancelled_at: null,
                cancellation_reason: null,
                approved_by_user_id: null,
                approval_note: null,
                refusal_reason: refusalReason,
                error_message: null,
                created_at: nowIso,
                updated_at: nowIso,
                published_at: null,
              });
            }
            return { rows: [] as R[] };
          }

          if (normalized.includes("'running', 'estimating_size'")) {
            if (existing) {
              if (
                existing.status !== "published" &&
                existing.status !== "refused" &&
                existing.status !== "cancelled"
              ) {
                existing.status = "running";
                existing.current_step = "estimating_size";
                existing.progress_percent = 10;
                existing.progress_message =
                  "Verified tenant membership and initialized report run";
              }
              existing.updated_at = nowIso;
            } else {
              db.salesReports.push({
                org_id: activeOrgId,
                run_id: runId,
                started_by_user_id: startedBy,
                report_year: reportYear,
                months,
                status: "running",
                current_step: "estimating_size",
                progress_percent: 10,
                progress_message:
                  "Verified tenant membership and initialized report run",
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
                created_at: nowIso,
                updated_at: nowIso,
                published_at: null,
              });
            }
            return { rows: [] as R[] };
          }

          if (normalized.includes("'awaiting_approval', 'awaiting_approval'")) {
            const pagesFetched = Number(params[5]);
            const ordersScanned = Number(params[6]);
            const summary = JSON.parse(String(params[7])) as SalesReportSummary;
            if (existing) {
              existing.pages_fetched = Math.max(
                existing.pages_fetched,
                pagesFetched,
              );
              existing.orders_scanned = ordersScanned;
              existing.summary_json = summary;
              if (
                existing.status !== "published" &&
                existing.status !== "refused" &&
                existing.status !== "cancelled"
              ) {
                existing.status = "awaiting_approval";
                existing.current_step = "awaiting_approval";
                existing.progress_percent = 90;
                existing.progress_message =
                  "Report generated and awaiting manager approval";
              }
              existing.input_request_json = null;
              existing.error_message = null;
              existing.updated_at = nowIso;
            }
            return { rows: [] as R[] };
          }
        }

        if (normalized.startsWith("UPDATE public.sales_reports")) {
          const reqOrgId = String(params[0]);
          const runId = String(params[1]);
          const target = db.salesReports.find(
            (r) =>
              r.org_id === activeOrgId &&
              r.org_id === reqOrgId &&
              r.run_id === runId,
          );
          if (!target) {
            return { rows: [] as R[] };
          }
          const nowIso = new Date().toISOString();

          if (normalized.includes("ELSE 20 END")) {
            if (
              target.status !== "published" &&
              target.status !== "refused" &&
              target.status !== "cancelled"
            ) {
              target.progress_percent = 20;
              target.progress_message = String(params[2]);
              target.current_step = String(params[3]);
            }
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (normalized.includes("ELSE 'input_required' END")) {
            if (
              target.status !== "published" &&
              target.status !== "refused" &&
              target.status !== "cancelled"
            ) {
              target.status = "input_required";
              target.current_step = "awaiting_size_confirmation";
              target.progress_percent = 25;
              target.progress_message =
                "Waiting for user confirmation for large multi-year report";
              target.input_request_json = JSON.parse(
                String(params[2]),
              ) as ReportInputRequest;
            }
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (
            normalized.includes("SET status = 'cancelled'") ||
            normalized.includes("ELSE 'cancelled' END")
          ) {
            if (target.status !== "published" && target.status !== "refused") {
              target.status = "cancelled";
              target.current_step = "cancelled";
              const reason = String(params[2]);
              target.progress_message = reason;
              target.cancellation_reason =
                normalized.includes("COALESCE(cancellation_reason, $3)")
                  ? (target.cancellation_reason ?? reason)
                  : reason;
              target.cancelled_at = target.cancelled_at ?? nowIso;
              target.input_request_json = null;
            }
            target.updated_at = nowIso;
            return {
              rows: normalized.includes("RETURNING")
                ? ([{ ...target }] as unknown as R[])
                : ([] as R[]),
            };
          }

          if (normalized.includes("confirmation_received_at = COALESCE")) {
            if (
              target.status !== "published" &&
              target.status !== "refused" &&
              target.status !== "cancelled"
            ) {
              target.status = "running";
              target.current_step = "fetching_orders";
              target.progress_percent = Math.max(target.progress_percent, 35);
              target.progress_message =
                "Large report confirmed; scanning company orders";
              target.input_request_json = null;
              target.confirmation_received_at =
                target.confirmation_received_at ?? nowIso;
            }
            target.updated_at = nowIso;
            return {
              rows: normalized.includes("RETURNING")
                ? ([{ ...target }] as unknown as R[])
                : ([] as R[]),
            };
          }

          if (normalized.includes("SET pages_fetched = GREATEST")) {
            target.pages_fetched = Math.max(
              target.pages_fetched,
              Number(params[2]),
            );
            target.orders_scanned = Math.max(
              target.orders_scanned,
              Number(params[3]),
            );
            if (
              target.status !== "published" &&
              target.status !== "refused" &&
              target.status !== "cancelled"
            ) {
              target.progress_percent = Math.max(
                target.progress_percent,
                Number(params[4]),
              );
              target.progress_message = String(params[5]);
              target.current_step = "fetching_orders";
            }
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (normalized.includes("SET status = 'published'")) {
            target.status = "published";
            target.current_step = "published";
            target.progress_percent = 100;
            target.progress_message = "Report approved and published";
            target.approved_by_user_id = String(params[2]);
            target.approval_note =
              params[3] !== null && params[3] !== undefined
                ? String(params[3])
                : null;
            target.refusal_reason = null;
            target.error_message = null;
            target.updated_at = nowIso;
            target.published_at = target.published_at ?? nowIso;
            return {
              rows: [{ published_at: target.published_at } as unknown as R],
            };
          }

          if (normalized.includes("SET status = 'refused'")) {
            target.status = "refused";
            target.current_step = "refused";
            target.progress_message = String(params[2]);
            target.refusal_reason = String(params[2]);
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (normalized.includes("ELSE 'failed' END")) {
            if (
              target.status !== "published" &&
              target.status !== "refused" &&
              target.status !== "cancelled"
            ) {
              target.status = "failed";
              target.current_step = "failed";
              target.error_message = String(params[2]);
              target.progress_message = String(params[2]);
              target.input_request_json = null;
            }
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }
        }

        if (
          normalized.includes("FROM public.sales_reports") &&
          normalized.includes("ORDER BY created_at DESC")
        ) {
          const reqOrgId = String(params[0]);
          const hasCursor = normalized.includes("created_at < $2::timestamptz");
          const cursorCreatedAt = hasCursor ? String(params[1]) : null;
          const cursorRunId = hasCursor ? String(params[2]) : null;
          const limit = Number(hasCursor ? params[3] : params[1]);
          const matched = db.salesReports
            .filter(
              (r) =>
                r.org_id === activeOrgId &&
                r.org_id === reqOrgId &&
                (!cursorCreatedAt ||
                  !cursorRunId ||
                  r.created_at < cursorCreatedAt ||
                  (r.created_at === cursorCreatedAt &&
                    r.run_id < cursorRunId)),
            )
            .sort((a, b) => {
              const d = b.created_at.localeCompare(a.created_at);
              return d !== 0 ? d : b.run_id.localeCompare(a.run_id);
            })
            .slice(0, limit);
          return { rows: matched.map((r) => ({ ...r })) as unknown as R[] };
        }

        if (normalized.includes("FROM public.sales_reports")) {
          const reqOrgId = String(params[0]);
          const runId = String(params[1]);
          const row = db.salesReports.find(
            (r) =>
              r.org_id === activeOrgId &&
              r.org_id === reqOrgId &&
              r.run_id === runId,
          );
          return { rows: row ? ([{ ...row }] as unknown as R[]) : ([] as R[]) };
        }

        throw new Error(`Unhandled simulated SQL: ${normalized}`);
      },
    };
    return fn(tx);
  };
}

let testCounter = 0;
function uniqueEmail(prefix: string): string {
  testCounter += 1;
  return `${prefix}.${testCounter}.${Date.now()}@stockroom.test`;
}

beforeAll(async () => {
  const testEnv = env as unknown as TestEnv;
  await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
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
  setTestTenantRunner(null);
  setTestTenantRoutingLookup(null);
  setTestSalesReportWorkflow(null);
  setTestSubscriptionOverride(null);
});

describe("Step 14: MCP Tasks Extension, Large-Report input_required, Runtime Authority Revocation, Cancellation & TaskStatus Widget", () => {
  it("advertises io.modelcontextprotocol/tasks in initialize and server/discover, starts generate_sales_report as a task, tracks progress via tasks/get, and returns TaskStatus result via tasks/result", async () => {
    const healthRes = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      service: string;
      tasksExtension: string;
      widgetsCount: number;
      workflows: { salesReport: string; bound: boolean };
    };
    expect(health.service).toBe("learn-mcp-step-15");
    expect(health.tasksExtension).toBe(TASKS_EXTENSION_ID);
    expect(health.widgetsCount).toBe(6);
    expect(health.workflows).toEqual({
      salesReport: SALES_REPORT_WORKFLOW_NAME,
      bound: true,
    });

    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalTaskWorkflowHarness({ pageSize: 2 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Tasks Lifecycle Client");
    const ownerEmail = uniqueEmail("tasks-owner");
    const ownerSignup = await signUpUser({
      name: "Tasks Owner",
      email: ownerEmail,
      password: "Password123!",
    });
    const owner = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, owner.orgId);

    const initRes = await mcpRequest<{
      capabilities: {
        extensions?: Record<string, unknown>;
        tasks?: Record<string, unknown>;
      };
    }>(
      owner.accessToken,
      "initialize",
      {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "inspector", version: "1.0.0" },
      },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("cache-control")).toBe("private, no-store");
    expect(
      initRes.body.result?.capabilities.extensions?.[TASKS_EXTENSION_ID],
    ).toBeDefined();
    expect(initRes.body.result?.capabilities.tasks).toBeDefined();

    const discoverRes = await mcpRequest<{
      capabilities: {
        extensions?: Record<string, unknown>;
        tasks?: Record<string, unknown>;
      };
    }>(owner.accessToken, "server/discover");
    expect(discoverRes.status).toBe(200);
    expect(
      discoverRes.body.result?.capabilities.extensions?.[TASKS_EXTENSION_ID],
    ).toBeDefined();

    const toolsRes = await mcpRequest<{
      tools: Array<{
        name: string;
        execution?: { taskSupport?: string };
        _meta?: { ui?: { resourceUri?: string } };
      }>;
    }>(owner.accessToken, "tools/list");
    const genTool = toolsRes.body.result?.tools.find(
      (t) => t.name === "generate_sales_report",
    );
    expect(genTool).toBeDefined();
    expect(genTool?.execution?.taskSupport).toBe("optional");
    expect(genTool?._meta?.ui?.resourceUri).toBe(TASK_STATUS_RESOURCE_URI);

    const startRes = await mcpRequest<CallToolPayload>(
      owner.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 12 },
      },
    );
    expect(startRes.status).toBe(200);
    expect(startRes.body.result?.isError).not.toBe(true);
    const started = startRes.body.result?.structuredContent as {
      taskId: string;
      status: string;
      pollIntervalMs: number;
      months: number;
    };
    expect(started.taskId).toMatch(/^TSK-[A-Z0-9]{12}$/);
    expect(started.status).toBe("working");
    expect(started.months).toBe(12);
    expect(started.pollIntervalMs).toBeGreaterThan(0);

    await harness.waitUntilWaiting(started.taskId, REPORT_APPROVAL_EVENT_TYPE);

    const listRes = await mcpRequest<ListTasksResponse>(
      owner.accessToken,
      "tasks/list",
      { limit: 10 },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.body.result?.cacheScope).toBe("private");
    expect(listRes.body.result?.tasks.map((t) => t.taskId)).toContain(
      started.taskId,
    );

    const getRes = await mcpRequest<GetTaskResponse>(
      owner.accessToken,
      "tasks/get",
      { taskId: started.taskId },
    );
    expect(getRes.status).toBe(200);
    expect(getRes.body.result?.taskId).toBe(started.taskId);
    expect(getRes.body.result?.status).toBe("completed");
    expect(getRes.body.result?.approvalStatus).toBe("awaiting_approval");
    expect(getRes.body.result?.progress.percent).toBe(90);
    expect(getRes.body.result?.progress.ordersScanned).toBe(5);
    expect(getRes.body.result?.progress.pagesFetched).toBe(3);
    expect(getRes.body.result?.result?.summary?.totalCompletedRevenue).toBe(500);

    const resultRes = await mcpRequest<TaskToolResultPayload>(
      owner.accessToken,
      "tasks/result",
      { taskId: started.taskId },
    );
    expect(resultRes.status).toBe(200);
    expect(resultRes.body.result?.isError).not.toBe(true);
    expect(resultRes.body.result?.structuredContent.taskId).toBe(started.taskId);
    expect(
      resultRes.body.result?.structuredContent.summary?.totalCompletedRevenue,
    ).toBe(500);
    expect(resultRes.body.result?._meta.ui.resourceUri).toBe(
      TASK_STATUS_RESOURCE_URI,
    );

    const approveRes = await mcpRequest<CallToolPayload>(
      owner.accessToken,
      "tools/call",
      {
        name: "approve_report",
        arguments: { runId: started.taskId, note: "Verified Q1-Q4" },
      },
    );
    expect(approveRes.body.result?.isError).not.toBe(true);
    await harness.instances.get(started.taskId)!.promise;

    const publishedGet = await mcpRequest<GetTaskResponse>(
      owner.accessToken,
      "tasks/get",
      { taskId: started.taskId },
    );
    expect(publishedGet.body.result?.status).toBe("completed");
    expect(publishedGet.body.result?.approvalStatus).toBe("published");
    expect(publishedGet.body.result?.progress.percent).toBe(100);
  });

  it("refuses cross-tenant tasks/get, tasks/result, tasks/update, and tasks/cancel with zero data leaked", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalTaskWorkflowHarness({ pageSize: 2 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Tasks Isolation Client");

    const ownerAEmail = uniqueEmail("iso-a-owner");
    const signupA = await signUpUser({
      name: "Company A Owner",
      email: ownerAEmail,
      password: "Password123!",
    });
    const companyA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: signupA.cookieHeader,
      userId: signupA.userId,
      email: ownerAEmail,
    });
    seedCompanyOrders(db, companyA.orgId);

    const ownerBEmail = uniqueEmail("iso-b-owner");
    const signupB = await signUpUser({
      name: "Company B Owner",
      email: ownerBEmail,
      password: "Password123!",
    });
    const companyB = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: signupB.cookieHeader,
      userId: signupB.userId,
      email: ownerBEmail,
    });
    seedCompanyOrders(db, companyB.orgId);

    const startA = await mcpRequest<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 18 },
      },
    );
    const taskIdA = String(
      startA.body.result?.structuredContent?.taskId ?? "",
    );
    expect(taskIdA).toMatch(/^TSK-/);
    await harness.waitUntilWaiting(taskIdA, REPORT_SIZE_CONFIRMATION_EVENT_TYPE);

    const crossGet = await mcpRequest<GetTaskResponse>(
      companyB.accessToken,
      "tasks/get",
      { taskId: taskIdA },
    );
    expect(crossGet.body.error).toBeDefined();
    expect(crossGet.body.error?.message).toContain("was not found for your company");
    expect(crossGet.body.result).toBeUndefined();

    const crossResult = await mcpRequest<TaskToolResultPayload>(
      companyB.accessToken,
      "tasks/result",
      { taskId: taskIdA },
    );
    expect(crossResult.body.error).toBeDefined();
    expect(crossResult.body.error?.message).toContain(
      "was not found for your company",
    );

    const crossUpdate = await mcpRequest<UpdateTaskResponse>(
      companyB.accessToken,
      "tasks/update",
      { taskId: taskIdA, input: { confirm: true } },
    );
    expect(crossUpdate.body.error).toBeDefined();
    expect(crossUpdate.body.error?.message).toContain(
      "was not found for your company",
    );

    const crossCancel = await mcpRequest<CancelTaskResponse>(
      companyB.accessToken,
      "tasks/cancel",
      { taskId: taskIdA },
    );
    expect(crossCancel.body.error).toBeDefined();
    expect(crossCancel.body.error?.message).toContain(
      "was not found for your company",
    );

    expect(harness.instances.get(taskIdA)?.terminated).toBe(false);
    expect(harness.instances.get(taskIdA)?.sentEvents).toHaveLength(0);

    const listB = await mcpRequest<ListTasksResponse>(
      companyB.accessToken,
      "tasks/list",
    );
    expect(listB.body.result?.tasks).toHaveLength(0);
  });

  it("terminates the underlying Workflow instance on tasks/cancel and reports cancelled on subsequent tasks/get", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalTaskWorkflowHarness({ pageSize: 2 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Tasks Cancel Client");
    const email = uniqueEmail("cancel-owner");
    const signup = await signUpUser({
      name: "Cancel Owner",
      email,
      password: "Password123!",
    });
    const owner = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: signup.cookieHeader,
      userId: signup.userId,
      email,
    });
    seedCompanyOrders(db, owner.orgId);

    const startRes = await mcpRequest<CallToolPayload>(
      owner.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 18 },
      },
    );
    const taskId = String(startRes.body.result?.structuredContent?.taskId ?? "");
    await harness.waitUntilWaiting(taskId, REPORT_SIZE_CONFIRMATION_EVENT_TYPE);

    const cancelRes = await mcpRequest<CancelTaskResponse>(
      owner.accessToken,
      "tasks/cancel",
      { taskId },
    );
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.result?.status).toBe("cancelled");
    expect(cancelRes.body.result?.workflowTerminated).toBe(true);
    expect(cancelRes.body.result?.cancellationReason).toBe(
      "Cancelled by user via tasks/cancel.",
    );

    expect(harness.instances.get(taskId)?.terminated).toBe(true);

    const afterCancel = await mcpRequest<GetTaskResponse>(
      owner.accessToken,
      "tasks/get",
      { taskId },
    );
    expect(afterCancel.body.result?.status).toBe("cancelled");
    expect(afterCancel.body.result?.reportStatus).toBe("cancelled");
    expect(afterCancel.body.result?.cancellationReason).toBe(
      "Cancelled by user via tasks/cancel.",
    );
    expect(afterCancel.body.result?.inputRequest).toBeNull();
  });

  it("pauses 18-month reports in input_required, confirms or declines via tasks/update, and refuses another user in the same company", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalTaskWorkflowHarness({ pageSize: 2 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Large Report Confirm Client");
    const ownerEmail = uniqueEmail("large-owner");
    const ownerSignup = await signUpUser({
      name: "Large Report Owner",
      email: ownerEmail,
      password: "Password123!",
    });
    const owner = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, owner.orgId);

    const colleagueEmail = uniqueEmail("large-colleague");
    const colleagueSignup = await signUpUser({
      name: "Same Company Colleague",
      email: colleagueEmail,
      password: "Password123!",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().slice(0, 8)}`,
        owner.orgId,
        colleagueSignup.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    const colleague = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: colleagueSignup.cookieHeader,
      userId: colleagueSignup.userId,
      email: colleagueEmail,
      targetOrgId: owner.orgId,
    });

    const startConfirmed = await mcpRequest<CallToolPayload>(
      owner.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 18 },
      },
    );
    const taskId1 = String(
      startConfirmed.body.result?.structuredContent?.taskId ?? "",
    );
    await harness.waitUntilWaiting(taskId1, REPORT_SIZE_CONFIRMATION_EVENT_TYPE);

    const pausedState = await mcpRequest<GetTaskResponse>(
      owner.accessToken,
      "tasks/get",
      { taskId: taskId1 },
    );
    expect(pausedState.body.result?.status).toBe("input_required");
    expect(pausedState.body.result?.progress.percent).toBe(25);
    expect(pausedState.body.result?.inputRequest?.months).toBe(18);
    expect(pausedState.body.result?.inputRequest?.estimatedOrderCount).toBe(6);
    expect(pausedState.body.result?.inputRequest?.rangeStart).toBe("2024-07-01");
    expect(pausedState.body.result?.inputRequest?.rangeEndExclusive).toBe(
      "2026-01-01",
    );

    const colleagueAttempt = await mcpRequest<UpdateTaskResponse>(
      colleague.accessToken,
      "tasks/update",
      { taskId: taskId1, input: { confirm: true } },
    );
    expect(colleagueAttempt.body.error).toBeDefined();
    expect(colleagueAttempt.body.error?.message).toContain(
      "Only the user who started this task can submit confirmation input",
    );

    const confirmRes = await mcpRequest<UpdateTaskResponse>(
      owner.accessToken,
      "tasks/update",
      { taskId: taskId1, input: { confirm: true, reason: "Approved 18m audit" } },
    );
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.result?.confirmationSubmitted).toBe(true);
    expect(confirmRes.body.result?.status).toBe("working");

    await harness.waitUntilWaiting(taskId1, REPORT_APPROVAL_EVENT_TYPE);
    const completedState = await mcpRequest<GetTaskResponse>(
      owner.accessToken,
      "tasks/get",
      { taskId: taskId1 },
    );
    expect(completedState.body.result?.status).toBe("completed");
    expect(completedState.body.result?.progress.ordersScanned).toBe(6);
    expect(completedState.body.result?.result?.summary?.totalCompletedRevenue).toBe(
      1500,
    );

    const startDeclined = await mcpRequest<CallToolPayload>(
      owner.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 18 },
      },
    );
    const taskId2 = String(
      startDeclined.body.result?.structuredContent?.taskId ?? "",
    );
    await harness.waitUntilWaiting(taskId2, REPORT_SIZE_CONFIRMATION_EVENT_TYPE);

    const declineRes = await mcpRequest<UpdateTaskResponse>(
      owner.accessToken,
      "tasks/update",
      {
        taskId: taskId2,
        input: { confirm: false, reason: "Too large for quick review" },
      },
    );
    expect(declineRes.status).toBe(200);
    expect(declineRes.body.result?.status).toBe("cancelled");
    expect(declineRes.body.result?.cancellationReason).toBe(
      "Too large for quick review",
    );

    const finishedDeclined = await harness.instances.get(taskId2)!.promise;
    expect(finishedDeclined.status).toBe("cancelled");
    expect(finishedDeclined.ordersScanned).toBe(0);
  });

  it("cancels the task instead of continuing when the starter user is removed from the company while waiting in input_required", async () => {
    const db = createSimulatedDb();
    const simRunner = createSimTenantRunner(db);
    setTestTenantRunner(simRunner);
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalTaskWorkflowHarness({ pageSize: 2 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Authority Revocation Client");

    const starterEmail = uniqueEmail("revoked-starter");
    const starterSignup = await signUpUser({
      name: "Starter User",
      email: starterEmail,
      password: "Password123!",
    });
    const starter = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: starterSignup.cookieHeader,
      userId: starterSignup.userId,
      email: starterEmail,
    });
    seedCompanyOrders(db, starter.orgId);

    const start1 = await mcpRequest<CallToolPayload>(
      starter.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 18 },
      },
    );
    const taskIdUpdatePath = String(
      start1.body.result?.structuredContent?.taskId ?? "",
    );
    await harness.waitUntilWaiting(
      taskIdUpdatePath,
      REPORT_SIZE_CONFIRMATION_EVENT_TYPE,
    );

    const start2 = await mcpRequest<CallToolPayload>(
      starter.accessToken,
      "tools/call",
      {
        name: "generate_sales_report",
        arguments: { year: 2025, months: 18 },
      },
    );
    const taskIdWorkflowPath = String(
      start2.body.result?.structuredContent?.taskId ?? "",
    );
    await harness.waitUntilWaiting(
      taskIdWorkflowPath,
      REPORT_SIZE_CONFIRMATION_EVENT_TYPE,
    );

    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(starter.orgId, starter.userId)
      .run();

    const httpBlocked = await mcpRequest<UpdateTaskResponse>(
      starter.accessToken,
      "tasks/update",
      { taskId: taskIdUpdatePath, input: { confirm: true } },
    );
    expect(httpBlocked.status).toBe(403);

    const tenantCtx: TenantContext = {
      orgId: starter.orgId,
      userId: starter.userId,
      role: "owner",
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    };
    const updateRevoked = await updateSalesReportTask(
      {
        authDb: env.AUTH_DB,
        workflow: harness.binding,
        runForTenant: simRunner,
        tenant: tenantCtx,
        resolveCurrency: async () => "USD",
      },
      { taskId: taskIdUpdatePath, input: { confirm: true } },
    );
    expect(updateRevoked.status).toBe("cancelled");
    expect(updateRevoked.confirmationSubmitted).toBe(false);
    expect(updateRevoked.workflowTerminated).toBe(true);
    expect(updateRevoked.cancellationReason).toContain(
      "no longer a member of this company",
    );
    expect(harness.instances.get(taskIdUpdatePath)?.terminated).toBe(true);
    expect(harness.instances.get(taskIdUpdatePath)?.sentEvents).toHaveLength(0);

    const wfInstance2 = await harness.binding.get(taskIdWorkflowPath);
    const confirmationPayload: ReportSizeConfirmationPayload = {
      confirm: true,
      respondedByUserId: starter.userId,
      respondedByOrgId: starter.orgId,
      respondedAt: new Date().toISOString(),
    };
    await wfInstance2.sendEvent({
      type: REPORT_SIZE_CONFIRMATION_EVENT_TYPE,
      payload: confirmationPayload,
    });
    const wfResult2 = await harness.instances.get(taskIdWorkflowPath)!.promise;
    expect(wfResult2.status).toBe("cancelled");
    expect(wfResult2.ordersScanned).toBe(0);
    expect(wfResult2.cancellationReason).toContain(
      "no longer a member of this company",
    );
    const savedRow2 = db.salesReports.find(
      (r) => r.run_id === taskIdWorkflowPath,
    );
    expect(savedRow2?.status).toBe("cancelled");
    expect(savedRow2?.summary_json).toBeNull();
  });

  it("serves the self-contained TaskStatus MCP Apps widget resource cleanly with strict CSP and no unsafe HTML injection", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const clientId = await registerPublicClient("TaskStatus Widget Client");
    const email = uniqueEmail("widget-task-owner");
    const signup = await signUpUser({
      name: "Widget Owner",
      email,
      password: "Password123!",
    });
    const owner = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: signup.cookieHeader,
      userId: signup.userId,
      email,
    });

    const listRes = await mcpRequest<{
      resources: Array<{ uri: string; mimeType?: string }>;
    }>(owner.accessToken, "resources/list");
    expect(listRes.status).toBe(200);
    const taskResMeta = listRes.body.result?.resources.find(
      (r) => r.uri === TASK_STATUS_RESOURCE_URI,
    );
    expect(taskResMeta).toBeDefined();
    expect(taskResMeta?.mimeType).toBe("text/html;profile=mcp-app");

    const readRes = await mcpRequest<{
      contents: Array<{
        uri: string;
        mimeType?: string;
        text?: string;
        _meta?: {
          ui?: {
            csp?: {
              connectDomains?: string[];
              resourceDomains?: string[];
              frameDomains?: string[];
              baseUriDomains?: string[];
            };
          };
        };
      }>;
    }>(owner.accessToken, "resources/read", {
      uri: TASK_STATUS_RESOURCE_URI,
    });
    expect(readRes.status).toBe(200);
    const content = readRes.body.result?.contents[0];
    expect(content?.uri).toBe(TASK_STATUS_RESOURCE_URI);
    expect(content?.mimeType).toBe("text/html;profile=mcp-app");
    expect(content?._meta?.ui?.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    });
    const html = content?.text ?? "";
    expect(html.length).toBeGreaterThan(10_000);
    expect(html).toContain("Stockroom Task Status");
    expect(html).not.toContain("window.openai");
    expect(html).not.toContain("dangerouslySetInnerHTML");
    expect(html).not.toMatch(/<(?:script|link|img|iframe)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i);
  });
});
