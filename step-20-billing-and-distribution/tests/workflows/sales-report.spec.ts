import {
  applyD1Migrations,
  type D1Migration,
} from "cloudflare:test";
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
  SALES_REPORT_WORKFLOW_NAME,
  computeAndSaveReportStep,
  executeSalesReportWorkflow,
  setTestSalesReportWorkflow,
  verifyAuthorityAndPublishStep,
  type ReportApprovalPayload,
  type SalesReportPageAggregate,
  type SalesReportSummary,
  type SalesReportWorkflowParams,
  type SalesReportWorkflowRunResult,
  type SalesReportWorkflowStep,
} from "../../src/reports-workflow";
import { MAX_WRITES_PER_MINUTE } from "../../src/user-state";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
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
}

interface TokenBundle {
  accessToken: string;
  cookieHeader: string;
  userId: string;
  orgId: string;
  email: string;
}

interface SimCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  city: string;
}

interface SimProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  catalog_price: number;
}

interface SimOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
}

interface SimOrderItem {
  org_id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface SimSalesReport {
  org_id: string;
  run_id: string;
  started_by_user_id: string;
  report_year: number;
  status: string;
  current_step: string;
  orders_scanned: number;
  summary_json: SalesReportSummary | null;
  approved_by_user_id: string | null;
  approval_note: string | null;
  refusal_reason: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

interface SimDb {
  customers: SimCustomer[];
  products: SimProduct[];
  orders: SimOrder[];
  orderItems: SimOrderItem[];
  salesReports: SimSalesReport[];
  companyCurrencies: Map<string, string>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface SimulatedWorkflowRecord {
  id: string;
  params: SalesReportWorkflowParams;
  status: "queued" | "running" | "waiting" | "complete" | "errored";
  executedSteps: string[];
  stepAttempts: Map<string, number>;
  sleepCalls: Array<{ name: string; duration: string }>;
  receivedEvents: Array<{ type: string; payload: unknown }>;
  waitingEventType: string | null;
  waitReached: Deferred<void>;
  eventGate: Deferred<{
    payload: ReportApprovalPayload;
    timestamp: Date;
    type: string;
  }>;
  beforePublishGate: Deferred<void> | null;
  afterApprovalReceived: Deferred<void>;
  completion: Promise<SalesReportWorkflowRunResult> | null;
  started: boolean;
  output?: SalesReportWorkflowRunResult;
}

interface WorkflowHarnessOptions {
  pageSize?: number;
  failOnceSteps?: Set<string>;
  pauseBeforePublish?: boolean;
}

function createLocalWorkflowHarness(options: WorkflowHarnessOptions = {}) {
  const instances = new Map<string, SimulatedWorkflowRecord>();
  const failOnceRemaining = new Set(options.failOnceSteps ?? []);

  function startRecordExecution(
    record: SimulatedWorkflowRecord,
  ): Promise<SalesReportWorkflowRunResult> {
    if (record.started && record.completion) {
      return record.completion;
    }
    record.started = true;
    record.status = "running";

    const step: SalesReportWorkflowStep = {
      async do<T>(
        name: string,
        configOrCallback: unknown,
        maybeCallback?: () => Promise<T>,
      ): Promise<T> {
        const callback = (
          typeof configOrCallback === "function"
            ? configOrCallback
            : maybeCallback
        ) as () => Promise<T>;
        const retryLimit =
          typeof configOrCallback === "object" &&
          configOrCallback !== null &&
          "retries" in configOrCallback
            ? ((configOrCallback as { retries?: { limit?: number } }).retries
                ?.limit ?? 0)
            : 0;

        if (
          name === "verify-authority-and-publish" &&
          record.beforePublishGate
        ) {
          await record.beforePublishGate.promise;
        }

        let attempt = 0;
        while (true) {
          attempt += 1;
          record.stepAttempts.set(name, attempt);
          try {
            if (failOnceRemaining.has(name)) {
              failOnceRemaining.delete(name);
              throw new Error(`Injected transient failure in step ${name}`);
            }
            const result = await callback();
            record.executedSteps.push(name);
            return result;
          } catch (error) {
            if (attempt > retryLimit) {
              throw error;
            }
          }
        }
      },
      async sleep(name: string, duration: WorkflowSleepDuration) {
        record.sleepCalls.push({ name, duration: String(duration) });
        record.executedSteps.push(name);
      },
      async waitForEvent<T>(
        name: string,
        waitOptions: { type: string; timeout?: WorkflowSleepDuration | number },
      ) {
        record.executedSteps.push(name);
        record.waitingEventType = waitOptions.type;
        record.status = "waiting";
        record.waitReached.resolve();
        return (await record.eventGate.promise) as unknown as {
          payload: T;
          timestamp: Date;
          type: string;
        };
      },
    };

    record.completion = executeSalesReportWorkflow(
      { payload: record.params },
      step,
      env,
      { pageSize: options.pageSize },
    )
      .then((result) => {
        record.status = "complete";
        record.output = result;
        record.waitReached.resolve();
        return result;
      })
      .catch((error) => {
        record.status = "errored";
        record.waitReached.reject(error);
        throw error;
      });

    return record.completion;
  }

  function makeInstanceHandle(
    record: SimulatedWorkflowRecord,
  ): WorkflowInstance {
    return {
      id: record.id,
      async pause() {},
      async resume() {},
      async terminate() {},
      async restart() {},
      async status() {
        return {
          status: record.status,
          output: record.output,
        };
      },
      async sendEvent(eventOptions: { type: string; payload?: unknown }) {
        record.receivedEvents.push({
          type: eventOptions.type,
          payload: eventOptions.payload,
        });
        if (record.waitingEventType === eventOptions.type) {
          record.status = "running";
          record.eventGate.resolve({
            type: eventOptions.type,
            payload: eventOptions.payload as ReportApprovalPayload,
            timestamp: new Date(),
          });
          record.afterApprovalReceived.resolve();
        }
      },
    } as unknown as WorkflowInstance;
  }

  const binding = {
    async create(createOptions?: WorkflowInstanceCreateOptions<SalesReportWorkflowParams>) {
      const id = createOptions?.id ?? `RPT-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
      const params = createOptions!.params!;
      const waitReached = createDeferred<void>();
      const eventGate = createDeferred<{
        payload: ReportApprovalPayload;
        timestamp: Date;
        type: string;
      }>();
      const afterApprovalReceived = createDeferred<void>();
      const beforePublishGate = options.pauseBeforePublish
        ? createDeferred<void>()
        : null;

      const record: SimulatedWorkflowRecord = {
        id,
        params,
        status: "queued",
        executedSteps: [],
        stepAttempts: new Map<string, number>(),
        sleepCalls: [],
        receivedEvents: [],
        waitingEventType: null,
        waitReached,
        eventGate,
        beforePublishGate,
        afterApprovalReceived,
        completion: null,
        started: false,
      };

      instances.set(id, record);
      return makeInstanceHandle(record);
    },
    async get(id: string) {
      const record = instances.get(id);
      if (!record) {
        throw new Error(`Workflow instance ${id} not found.`);
      }
      return makeInstanceHandle(record);
    },
  } as unknown as Workflow<SalesReportWorkflowParams>;

  return {
    binding,
    instances,
    async runUntilWait(runId: string) {
      const record = instances.get(runId);
      if (!record) {
        throw new Error(`Unknown runId ${runId}`);
      }
      startRecordExecution(record);
      await record.waitReached.promise;
      return record;
    },
    triggerTimeout(runId: string) {
      const record = instances.get(runId);
      if (!record) {
        throw new Error(`Unknown runId ${runId}`);
      }
      record.eventGate.reject(new Error("Workflow waitForEvent timed out."));
    },
    releasePublish(runId: string) {
      const record = instances.get(runId);
      if (!record?.beforePublishGate) {
        throw new Error(`No beforePublishGate on ${runId}`);
      }
      record.beforePublishGate.resolve();
    },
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
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const verifier = toBase64Url(random);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: toBase64Url(new Uint8Array(digest)),
  };
}

function mergeCookies(existing: string, response: Response): string {
  const map = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    const idx = trimmed.indexOf("=");
    if (idx > 0) {
      map.set(trimmed.slice(0, idx), trimmed.slice(idx + 1));
    }
  }
  const setCookieValues: string[] = [];
  const headersWithGetSetCookie = response.headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof headersWithGetSetCookie.getSetCookie === "function") {
    setCookieValues.push(...headersWithGetSetCookie.getSetCookie());
  } else {
    const single = response.headers.get("set-cookie");
    if (single) {
      setCookieValues.push(single);
    }
  }
  for (const header of setCookieValues) {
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
  id = 1,
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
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
  }

  const res = await exports.default.fetch(MCP_RESOURCE, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest-step13-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });
  const text = await res.text();
  if (text.trim().startsWith("{")) {
    return { status: res.status, body: JSON.parse(text) as JsonRpcResponse<T> };
  }
  const dataLines = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((line) => line.length > 0);
  const lastJson = dataLines[dataLines.length - 1] ?? "{}";
  return { status: res.status, body: JSON.parse(lastJson) as JsonRpcResponse<T> };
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
      order_date: "2024-12-15",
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

        if (
          normalized.startsWith("SELECT o.order_id, o.customer_id") &&
          normalized.includes("FROM public.orders o")
        ) {
          const reqOrgId = String(params[0]);
          const yearStart = String(params[1]);
          const nextYearStart = String(params[2]);
          const hasCursor = normalized.includes("o.order_date > $4::date");
          const afterDate = hasCursor ? String(params[3]) : null;
          const afterId = hasCursor ? String(params[4]) : null;
          const limit = Number(hasCursor ? params[5] : params[3]);

          const matched = db.orders
            .filter(
              (o) =>
                o.org_id === activeOrgId &&
                o.org_id === reqOrgId &&
                o.order_date >= yearStart &&
                o.order_date < nextYearStart &&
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
            } as unknown as SimSalesReport);
            return { rows: [{ created_at: nowIso } as unknown as R] };
          }

          if (normalized.includes("'refused', 'refused'")) {
            const refusalReason = String(params[5]);
            if (existing) {
              existing.status = "refused";
              existing.current_step = "refused";
              existing.refusal_reason = refusalReason;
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
              } as unknown as SimSalesReport);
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
              } as unknown as SimSalesReport);
            }
            return { rows: [] as R[] };
          }

          if (normalized.includes("'awaiting_approval', 'awaiting_approval'")) {
            const pagesFetched = Number(params[5]);
            const ordersScanned = Number(params[6]);
            const summary = JSON.parse(String(params[7])) as SalesReportSummary;
            if (existing) {
              existing.orders_scanned = ordersScanned;
              (existing as unknown as Record<string, unknown>).pages_fetched =
                pagesFetched;
              (existing as unknown as Record<string, unknown>).progress_percent =
                90;
              (existing as unknown as Record<string, unknown>).progress_message =
                "Report generated and awaiting manager approval";
              existing.summary_json = summary;
              if (
                existing.status !== "published" &&
                existing.status !== "refused" &&
                existing.status !== "cancelled"
              ) {
                existing.status = "awaiting_approval";
                existing.current_step = "awaiting_approval";
              }
              existing.error_message = null;
              existing.updated_at = nowIso;
            } else {
              db.salesReports.push({
                org_id: activeOrgId,
                run_id: runId,
                started_by_user_id: startedBy,
                report_year: reportYear,
                months,
                status: "awaiting_approval",
                current_step: "awaiting_approval",
                progress_percent: 90,
                progress_message:
                  "Report generated and awaiting manager approval",
                pages_fetched: pagesFetched,
                orders_scanned: ordersScanned,
                summary_json: summary,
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
              } as unknown as SimSalesReport);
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

          if (normalized.includes("SET pages_fetched = GREATEST")) {
            const rec = target as unknown as Record<string, unknown>;
            rec.pages_fetched = Math.max(
              Number(rec.pages_fetched ?? 0),
              Number(params[2]),
            );
            target.orders_scanned = Math.max(
              target.orders_scanned,
              Number(params[3]),
            );
            rec.progress_percent = Math.max(
              Number(rec.progress_percent ?? 0),
              Number(params[4]),
            );
            rec.progress_message = String(params[5]);
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (normalized.includes("ELSE 20 END")) {
            const rec = target as unknown as Record<string, unknown>;
            rec.progress_percent = 20;
            rec.progress_message = String(params[2]);
            target.current_step = String(params[3]);
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (normalized.includes("SET status = 'published'")) {
            target.status = "published";
            target.current_step = "published";
            (target as unknown as Record<string, unknown>).progress_percent =
              100;
            (target as unknown as Record<string, unknown>).progress_message =
              "Report approved and published";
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
            target.refusal_reason = String(params[2]);
            target.approved_by_user_id = null;
            target.approval_note = null;
            target.published_at = null;
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (normalized.includes("THEN current_step ELSE 'expired'")) {
            if (target.status !== "published" && target.status !== "cancelled") {
              target.status = "refused";
              target.current_step = "expired";
              target.refusal_reason = String(params[2]);
            }
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }

          if (
            normalized.includes("SET status = 'failed'") ||
            normalized.includes("ELSE 'failed' END")
          ) {
            if (
              target.status !== "published" &&
              target.status !== "refused" &&
              target.status !== "cancelled"
            ) {
              target.status = "failed";
              target.current_step = "failed";
              target.error_message = String(params[2]);
            }
            target.updated_at = nowIso;
            return { rows: [] as R[] };
          }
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
          return { rows: row ? ([row as unknown as R]) : ([] as R[]) };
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

describe("Step 13: Durable Sales Report Workflow, Authority at Run Time, Retries, Sleep, and Tenant Isolation", () => {
  it("runs the full end-to-end report lifecycle across multiple pages, awaits admin approval, and publishes idempotently", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalWorkflowHarness({ pageSize: 2 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow E2E Client");
    const ownerEmail = uniqueEmail("wf-owner");
    const ownerSignup = await signUpUser({
      name: "Workflow Owner",
      email: ownerEmail,
      password: "StrongPassword123!",
    });
    const ownerToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, ownerToken.orgId);

    const startRes = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { year: 2025 },
      },
      1,
    );
    expect(startRes.status).toBe(200);
    expect(startRes.body.result?.isError).not.toBe(true);
    const startStructured = startRes.body.result?.structuredContent ?? {};
    const runId = String(startStructured.runId);
    expect(runId).toMatch(/^RPT-/);
    expect(startStructured.status).toBe("queued");
    expect(startStructured.year).toBe(2025);

    const record = await harness.runUntilWait(runId);

    expect(record.executedSteps).toEqual([
      "verify-starter-and-init",
      "estimate-report-size",
      "fetch-orders-page-0",
      "fetch-orders-page-1",
      "fetch-orders-page-2",
      "compute-and-save-report",
      "wait-for-manager-approval",
    ]);

    const statusWaiting = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      {
        name: "get_report_status",
        arguments: { runId },
      },
      2,
    );
    expect(statusWaiting.status).toBe(200);
    expect(statusWaiting.body.result?.isError).not.toBe(true);
    const waitingData = statusWaiting.body.result?.structuredContent ?? {};
    expect(waitingData.status).toBe("awaiting_approval");
    expect(waitingData.currentStep).toBe("awaiting_approval");
    expect(waitingData.workflowStatus).toBe("waiting");
    expect(waitingData.ordersScanned).toBe(5);

    const summary = waitingData.summary as SalesReportSummary;
    expect(summary.year).toBe(2025);
    expect(summary.totalOrders).toBe(5);
    expect(summary.completedOrders).toBe(3);
    expect(summary.pendingOrders).toBe(1);
    expect(summary.cancelledOrders).toBe(1);
    expect(summary.totalCompletedRevenue).toBe(500);
    expect(summary.byMonth).toEqual([
      {
        month: "2025-01",
        orderCount: 1,
        completedOrders: 1,
        pendingOrders: 0,
        cancelledOrders: 0,
        completedRevenue: 250,
      },
      {
        month: "2025-02",
        orderCount: 2,
        completedOrders: 1,
        pendingOrders: 1,
        cancelledOrders: 0,
        completedRevenue: 150,
      },
      {
        month: "2025-03",
        orderCount: 2,
        completedOrders: 1,
        pendingOrders: 0,
        cancelledOrders: 1,
        completedRevenue: 100,
      },
    ]);
    expect(summary.topProducts[0]).toMatchObject({
      productId: "prod_01",
      unitsSold: 3,
      completedRevenue: 300,
    });
    expect(summary.topCustomers[0]).toMatchObject({
      customerId: "cust_01",
      orderCount: 3,
      completedRevenue: 350,
    });

    const approveRes = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      {
        name: "approve_report",
        arguments: {
          runId,
          note: "Verified 2025 Q1 completed revenue.",
        },
      },
      3,
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.result?.isError).not.toBe(true);
    expect(approveRes.body.result?.structuredContent).toMatchObject({
      runId,
      status: "approval_sent",
      approvedByUserId: ownerToken.userId,
      note: "Verified 2025 Q1 completed revenue.",
    });

    const finalOutput = await record.completion!;
    expect(finalOutput.status).toBe("published");
    expect(finalOutput.approvedByUserId).toBe(ownerToken.userId);
    expect(finalOutput.publishedAt).toBeTruthy();

    const statusPublished = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      {
        name: "get_report_status",
        arguments: { runId },
      },
      4,
    );
    expect(statusPublished.status).toBe(200);
    expect(statusPublished.body.result?.isError).not.toBe(true);
    expect(statusPublished.body.result?.structuredContent).toMatchObject({
      runId,
      status: "published",
      currentStep: "published",
      workflowStatus: "complete",
      approvedByUserId: ownerToken.userId,
      approvalNote: "Verified 2025 Q1 completed revenue.",
    });
    expect(
      statusPublished.body.result?.structuredContent?.publishedAt,
    ).toBeTruthy();
  });

  it("enforces tenant isolation across companies and strict RBAC for members on approve_report", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalWorkflowHarness({ pageSize: 50 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow Isolation Client");

    const ownerAEmail = uniqueEmail("wf-iso-a");
    const ownerASignup = await signUpUser({
      name: "Company A Owner",
      email: ownerAEmail,
      password: "StrongPassword123!",
    });
    const ownerAToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerASignup.cookieHeader,
      userId: ownerASignup.userId,
      email: ownerAEmail,
    });
    seedCompanyOrders(db, ownerAToken.orgId);

    const memberAEmail = uniqueEmail("wf-member-a");
    const memberASignup = await signUpUser({
      name: "Company A Member",
      email: memberAEmail,
      password: "StrongPassword123!",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        ownerAToken.orgId,
        memberASignup.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    const memberAToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: memberASignup.cookieHeader,
      userId: memberASignup.userId,
      email: memberAEmail,
      targetOrgId: ownerAToken.orgId,
    });

    const ownerBEmail = uniqueEmail("wf-iso-b");
    const ownerBSignup = await signUpUser({
      name: "Company B Owner",
      email: ownerBEmail,
      password: "StrongPassword123!",
    });
    const ownerBToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerBSignup.cookieHeader,
      userId: ownerBSignup.userId,
      email: ownerBEmail,
    });

    const startRes = await mcpRequest<CallToolPayload>(
      memberAToken.accessToken,
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2025 } },
      10,
    );
    expect(startRes.body.result?.isError).not.toBe(true);
    const runId = String(startRes.body.result?.structuredContent?.runId);
    const record = await harness.runUntilWait(runId);

    const crossTenantStatus = await mcpRequest<CallToolPayload>(
      ownerBToken.accessToken,
      "tools/call",
      { name: "get_report_status", arguments: { runId } },
      11,
    );
    expect(crossTenantStatus.body.result?.isError).toBe(true);
    expect(crossTenantStatus.body.result?.content[0]?.text).toContain(
      "was not found for your company",
    );

    const crossTenantApprove = await mcpRequest<CallToolPayload>(
      ownerBToken.accessToken,
      "tools/call",
      { name: "approve_report", arguments: { runId } },
      12,
    );
    expect(crossTenantApprove.body.result?.isError).toBe(true);
    expect(crossTenantApprove.body.result?.content[0]?.text).toContain(
      "was not found for your company",
    );
    expect(record.receivedEvents).toHaveLength(0);

    const memberApprove = await mcpRequest<CallToolPayload>(
      memberAToken.accessToken,
      "tools/call",
      { name: "approve_report", arguments: { runId } },
      13,
    );
    expect(memberApprove.body.result?.isError).toBe(true);
    expect(memberApprove.body.result?.content[0]?.text).toContain(
      "Forbidden (403)",
    );
    expect(record.receivedEvents).toHaveLength(0);

    const strictRejectStart = await mcpRequest<CallToolPayload>(
      ownerAToken.accessToken,
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { year: 2025, org_id: ownerBToken.orgId },
      },
      14,
    );
    expect(
      strictRejectStart.body.error || strictRejectStart.body.result?.isError,
    ).toBeTruthy();

    harness.triggerTimeout(runId);
    await record.completion!;
  });

  it("refuses publication when the approver is demoted between approval and publish (authority at run time)", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalWorkflowHarness({
      pageSize: 50,
      pauseBeforePublish: true,
    });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow Demotion Client");
    const ownerEmail = uniqueEmail("wf-demote-owner");
    const ownerSignup = await signUpUser({
      name: "Company Owner",
      email: ownerEmail,
      password: "StrongPassword123!",
    });
    const ownerToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, ownerToken.orgId);

    const adminEmail = uniqueEmail("wf-demote-admin");
    const adminSignup = await signUpUser({
      name: "Manager To Demote",
      email: adminEmail,
      password: "StrongPassword123!",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        ownerToken.orgId,
        adminSignup.userId,
        "admin",
        new Date().toISOString(),
      )
      .run();
    const adminToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: adminSignup.cookieHeader,
      userId: adminSignup.userId,
      email: adminEmail,
      targetOrgId: ownerToken.orgId,
    });

    const startRes = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2025 } },
      20,
    );
    const runId = String(startRes.body.result?.structuredContent?.runId);
    const record = await harness.runUntilWait(runId);

    const approveRes = await mcpRequest<CallToolPayload>(
      adminToken.accessToken,
      "tools/call",
      {
        name: "approve_report",
        arguments: { runId, note: "Approving before demotion." },
      },
      21,
    );
    expect(approveRes.body.result?.isError).not.toBe(true);
    await record.afterApprovalReceived.promise;

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(ownerToken.orgId, adminSignup.userId)
      .run();

    harness.releasePublish(runId);
    const result = await record.completion!;

    expect(result.status).toBe("refused");
    expect(result.currentStep).toBe("refused");
    expect(result.publishedAt).toBeNull();
    expect(result.approvedByUserId).toBeNull();
    expect(result.refusalReason).toContain('demoted to "member"');

    const statusAfter = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "get_report_status", arguments: { runId } },
      22,
    );
    expect(statusAfter.body.result?.structuredContent).toMatchObject({
      runId,
      status: "refused",
      currentStep: "refused",
      approvedByUserId: null,
      publishedAt: null,
    });
    expect(
      String(statusAfter.body.result?.structuredContent?.refusalReason),
    ).toContain('demoted to "member"');
  });

  it("refuses publication when the report starter is removed from the company before publish", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalWorkflowHarness({
      pageSize: 50,
      pauseBeforePublish: true,
    });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow Starter Removal Client");
    const ownerEmail = uniqueEmail("wf-rem-owner");
    const ownerSignup = await signUpUser({
      name: "Owner",
      email: ownerEmail,
      password: "StrongPassword123!",
    });
    const ownerToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, ownerToken.orgId);

    const starterEmail = uniqueEmail("wf-rem-starter");
    const starterSignup = await signUpUser({
      name: "Starter Member",
      email: starterEmail,
      password: "StrongPassword123!",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        ownerToken.orgId,
        starterSignup.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    const starterToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: starterSignup.cookieHeader,
      userId: starterSignup.userId,
      email: starterEmail,
      targetOrgId: ownerToken.orgId,
    });

    const startRes = await mcpRequest<CallToolPayload>(
      starterToken.accessToken,
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2025 } },
      30,
    );
    const runId = String(startRes.body.result?.structuredContent?.runId);
    const record = await harness.runUntilWait(runId);

    const approveRes = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "approve_report", arguments: { runId } },
      31,
    );
    expect(approveRes.body.result?.isError).not.toBe(true);
    await record.afterApprovalReceived.promise;

    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(ownerToken.orgId, starterSignup.userId)
      .run();

    harness.releasePublish(runId);
    const result = await record.completion!;
    expect(result.status).toBe("refused");
    expect(result.publishedAt).toBeNull();
    expect(result.refusalReason).toContain("user who started this report");
  });

  it("retries transient step failures cleanly and guarantees idempotent compute/publish steps", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalWorkflowHarness({
      pageSize: 3,
      failOnceSteps: new Set([
        "fetch-orders-page-0",
        "compute-and-save-report",
      ]),
    });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow Retry Client");
    const ownerEmail = uniqueEmail("wf-retry-owner");
    const ownerSignup = await signUpUser({
      name: "Retry Owner",
      email: ownerEmail,
      password: "StrongPassword123!",
    });
    const ownerToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, ownerToken.orgId);

    const startRes = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2025 } },
      40,
    );
    const runId = String(startRes.body.result?.structuredContent?.runId);
    const record = await harness.runUntilWait(runId);

    expect(record.stepAttempts.get("fetch-orders-page-0")).toBe(2);
    expect(record.stepAttempts.get("compute-and-save-report")).toBe(2);
    expect(
      db.salesReports.filter(
        (r) => r.org_id === ownerToken.orgId && r.run_id === runId,
      ),
    ).toHaveLength(1);

    const syntheticPages: SalesReportPageAggregate[] = [
      {
        pageIndex: 0,
        ordersScanned: 5,
        hasMore: false,
        nextAfterOrderDate: null,
        nextAfterOrderId: null,
        totalOrders: 5,
        completedOrders: 3,
        pendingOrders: 1,
        cancelledOrders: 1,
        totalCompletedRevenue: 500,
        byMonth: [],
        byProduct: [],
        byCustomer: [],
      },
    ];
    await computeAndSaveReportStep(
      {
        orgId: ownerToken.orgId,
        userId: ownerToken.userId,
        runId,
        year: 2025,
        pages: syntheticPages,
      },
      env,
    );
    await computeAndSaveReportStep(
      {
        orgId: ownerToken.orgId,
        userId: ownerToken.userId,
        runId,
        year: 2025,
        pages: syntheticPages,
      },
      env,
    );
    expect(
      db.salesReports.filter(
        (r) => r.org_id === ownerToken.orgId && r.run_id === runId,
      ),
    ).toHaveLength(1);

    const firstPublish = await verifyAuthorityAndPublishStep(
      {
        orgId: ownerToken.orgId,
        startedByUserId: ownerToken.userId,
        runId,
        approval: {
          approvedByUserId: ownerToken.userId,
          approvedAt: new Date().toISOString(),
          note: "Idempotency check",
        },
      },
      env,
    );
    const secondPublish = await verifyAuthorityAndPublishStep(
      {
        orgId: ownerToken.orgId,
        startedByUserId: ownerToken.userId,
        runId,
        approval: {
          approvedByUserId: ownerToken.userId,
          approvedAt: new Date().toISOString(),
          note: "Idempotency check",
        },
      },
      env,
    );
    expect(firstPublish.status).toBe("published");
    expect(secondPublish.status).toBe("published");
    expect(secondPublish.publishedAt).toBe(firstPublish.publishedAt);

    harness.triggerTimeout(runId);
    await record.completion!;
  });

  it("invokes durable step.sleep when pauseSeconds > 0 and marks report refused on approval timeout", async () => {
    const db = createSimulatedDb();
    setTestTenantRunner(createSimTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const harness = createLocalWorkflowHarness({ pageSize: 50 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow Sleep Timeout Client");
    const ownerEmail = uniqueEmail("wf-sleep-owner");
    const ownerSignup = await signUpUser({
      name: "Sleep Owner",
      email: ownerEmail,
      password: "StrongPassword123!",
    });
    const ownerToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, ownerToken.orgId);

    const startRes = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      {
        name: "start_sales_report",
        arguments: { year: 2025, pauseSeconds: 5 },
      },
      50,
    );
    expect(startRes.body.result?.isError).not.toBe(true);
    const runId = String(startRes.body.result?.structuredContent?.runId);
    const record = await harness.runUntilWait(runId);

    expect(record.sleepCalls).toEqual([
      { name: "pre-approval-pause", duration: "5 seconds" },
    ]);

    harness.triggerTimeout(runId);
    const timedOut = await record.completion!;
    expect(timedOut.status).toBe("refused");
    expect(timedOut.currentStep).toBe("expired");
    expect(timedOut.publishedAt).toBeNull();
    expect(timedOut.refusalReason).toBe(
      "Approval window expired before a company admin approved this report.",
    );

    const statusExpired = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "get_report_status", arguments: { runId } },
      51,
    );
    expect(statusExpired.body.result?.structuredContent).toMatchObject({
      runId,
      status: "refused",
      currentStep: "expired",
      refusalReason:
        "Approval window expired before a company admin approved this report.",
      publishedAt: null,
    });
  });

  it("exposes exact MCP tool annotations, enforces write rate limits, and reports workflows on /health", async () => {
    const healthRes = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      service: string;
      workflows: { salesReport: string; bound: boolean };
    };
    expect(health.service).toBe("learn-mcp-step-20");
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

    const harness = createLocalWorkflowHarness({ pageSize: 50 });
    setTestSalesReportWorkflow(harness.binding);

    const clientId = await registerPublicClient("Workflow Annotations Client");
    const ownerEmail = uniqueEmail("wf-annot-owner");
    const ownerSignup = await signUpUser({
      name: "Annotations Owner",
      email: ownerEmail,
      password: "StrongPassword123!",
    });
    const ownerToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: ownerSignup.cookieHeader,
      userId: ownerSignup.userId,
      email: ownerEmail,
    });
    seedCompanyOrders(db, ownerToken.orgId);

    const listRes = await mcpRequest<{
      tools: Array<{
        name: string;
        annotations?: Record<string, boolean>;
      }>;
    }>(ownerToken.accessToken, "tools/list", undefined, 60);
    const tools = listRes.body.result?.tools ?? [];
    const startTool = tools.find((t) => t.name === "start_sales_report");
    const statusTool = tools.find((t) => t.name === "get_report_status");
    const approveTool = tools.find((t) => t.name === "approve_report");

    expect(startTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(statusTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(approveTool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });

    let lastRunId = "";
    for (let i = 0; i < MAX_WRITES_PER_MINUTE; i += 1) {
      const res = await mcpRequest<CallToolPayload>(
        ownerToken.accessToken,
        "tools/call",
        { name: "start_sales_report", arguments: { year: 2025 } },
        100 + i,
      );
      expect(res.body.result?.isError).not.toBe(true);
      lastRunId = String(res.body.result?.structuredContent?.runId);
    }

    const throttled = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "start_sales_report", arguments: { year: 2025 } },
      200,
    );
    expect(throttled.body.result?.isError).toBe(true);
    expect(throttled.body.result?.content[0]?.text).toContain(
      "Rate limit exceeded",
    );

    const readStillWorks = await mcpRequest<CallToolPayload>(
      ownerToken.accessToken,
      "tools/call",
      { name: "get_report_status", arguments: { runId: lastRunId } },
      201,
    );
    expect(readStillWorks.body.result?.isError).not.toBe(true);
    expect(harness.instances.size).toBe(MAX_WRITES_PER_MINUTE);
    expect(REPORT_APPROVAL_EVENT_TYPE).toBe("report-approval");
  });
});
