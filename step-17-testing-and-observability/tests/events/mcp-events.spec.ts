import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";
import {
  DOMAIN_EVENTS_QUEUE_NAME,
  EVENTS_EXTENSION_ID,
  handleDomainEventsQueueBatch,
  setTestDomainEventsQueue,
  setTestWebhookFetch,
  validateWebhookUrl,
  type DomainEventQueueMessage,
} from "../../src/events";
import type { TenantContext } from "../../src/tenant";
import { getUserStateStub } from "../../src/user-state";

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
}

interface TokenBundle {
  accessToken: string;
  cookieHeader: string;
  userId: string;
  orgId: string;
  email: string;
}

interface SimDomainEventRow {
  org_id: string;
  event_id: string;
  event_type: string;
  actor_user_id: string;
  payload_json: unknown;
  created_at: string;
}

interface SimDb {
  customers: Array<{
    org_id: string;
    customer_id: string;
    name: string;
    city: string;
    email: string;
  }>;
  products: Array<{
    org_id: string;
    product_id: string;
    sku: string;
    name: string;
    catalog_price: number;
    is_active: boolean;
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
  companySettings: Map<
    string,
    { currency: string; fiscalYearStartMonth: number; salesThreshold: number }
  >;
  domainEvents: SimDomainEventRow[];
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

async function registerClient(name: string): Promise<string> {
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
}): Promise<TokenBundle> {
  let cookieHeader = params.cookieHeader;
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
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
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
              name: "vitest-step15-client",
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
    body: JSON.parse(lastJson) as JsonRpcResponse<T>,
  };
}

function createSimDb(): SimDb {
  return {
    customers: [],
    products: [],
    orders: [],
    orderItems: [],
    companySettings: new Map(),
    domainEvents: [],
  };
}

function seedCompany(db: SimDb, orgId: string, salesThreshold = 10000): void {
  db.companySettings.set(orgId, {
    currency: "USD",
    fiscalYearStartMonth: 1,
    salesThreshold,
  });
  db.customers.push({
    org_id: orgId,
    customer_id: "cust_01",
    name: `Customer ${orgId.slice(0, 6)}`,
    city: "Karachi",
    email: `buyer-${orgId.slice(0, 6)}@example.com`,
  });
  db.products.push({
    org_id: orgId,
    product_id: "prod_01",
    sku: "SKU-CRATE-01",
    name: "Industrial Crate",
    catalog_price: 250,
    is_active: true,
  });
}

function createTenantRunner(db: SimDb): TenantTransactionRunner {
  return async <T>(
    ctx: TenantContext,
    fn: (tx: SqlExecutor) => Promise<T>,
  ): Promise<T> => {
    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params: unknown[] = [],
      ): Promise<{ rows: R[] }> {
        const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();

        if (normalized.includes("from public.company_settings")) {
          const settings = db.companySettings.get(ctx.orgId);
          if (!settings) {
            return { rows: [] };
          }
          return {
            rows: [
              {
                currency: settings.currency,
                fiscal_year_start_month: settings.fiscalYearStartMonth,
                sales_threshold: settings.salesThreshold,
              } as unknown as R,
            ],
          };
        }

        if (
          normalized.startsWith("select customer_id, name") &&
          normalized.includes("from public.customers")
        ) {
          const orgId = String(params[0]);
          const customerId = String(params[1]);
          const match = db.customers.find(
            (c) =>
              c.org_id === ctx.orgId &&
              c.org_id === orgId &&
              c.customer_id === customerId,
          );
          return {
            rows: match
              ? ([
                  {
                    customer_id: match.customer_id,
                    name: match.name,
                    city: match.city,
                  },
                ] as unknown as R[])
              : [],
          };
        }

        if (
          normalized.includes("from public.products") &&
          normalized.includes("product_id = any")
        ) {
          const orgId = String(params[0]);
          const ids = (params[1] as string[]) ?? [];
          const matches = db.products.filter(
            (p) =>
              p.org_id === ctx.orgId &&
              p.org_id === orgId &&
              ids.includes(p.product_id),
          );
          return {
            rows: matches.map((p) => ({
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              catalog_price: String(p.catalog_price),
              is_active: p.is_active,
            })) as unknown as R[],
          };
        }

        if (normalized.startsWith("insert into public.orders")) {
          const [orgId, orderId, customerId, orderDate, status] = params as [
            string,
            string,
            string,
            string,
            "completed" | "pending" | "cancelled",
          ];
          db.orders.push({
            org_id: orgId,
            order_id: orderId,
            customer_id: customerId,
            order_date: orderDate,
            status,
          });
          return { rows: [] };
        }

        if (normalized.startsWith("insert into public.order_items")) {
          const [orgId, orderId, productId, quantity, unitPrice] = params as [
            string,
            string,
            string,
            number,
            string | number,
          ];
          db.orderItems.push({
            org_id: orgId,
            order_id: orderId,
            product_id: productId,
            quantity: Number(quantity),
            unit_price: Number(unitPrice),
          });
          return { rows: [] };
        }

        if (normalized.includes("as monthly_revenue")) {
          const orgId = String(params[0]);
          const monthPrefix = String(params[1]).slice(0, 7);
          const completedOrderIds = new Set(
            db.orders
              .filter(
                (o) =>
                  o.org_id === ctx.orgId &&
                  o.org_id === orgId &&
                  o.status === "completed" &&
                  o.order_date.startsWith(monthPrefix),
              )
              .map((o) => o.order_id),
          );
          const total = db.orderItems
            .filter(
              (oi) =>
                oi.org_id === ctx.orgId &&
                oi.org_id === orgId &&
                completedOrderIds.has(oi.order_id),
            )
            .reduce((acc, oi) => acc + oi.quantity * oi.unit_price, 0);
          return {
            rows: [
              { monthly_revenue: Number(total.toFixed(2)) } as unknown as R,
            ],
          };
        }

        if (normalized.startsWith("insert into public.domain_events")) {
          const [orgId, eventId, eventType, actorUserId, payloadJson, createdAt] =
            params as [string, string, string, string, string, string];
          if (orgId !== ctx.orgId) {
            throw new Error("RLS violation");
          }
          const exists = db.domainEvents.some(
            (ev) => ev.org_id === orgId && ev.event_id === eventId,
          );
          if (exists) {
            return { rows: [] };
          }
          db.domainEvents.push({
            org_id: orgId,
            event_id: eventId,
            event_type: eventType,
            actor_user_id: actorUserId,
            payload_json: JSON.parse(payloadJson),
            created_at: createdAt,
          });
          return { rows: [{ event_id: eventId } as unknown as R] };
        }

        if (normalized.includes("from public.domain_events")) {
          const orgId = String(params[0]);
          const hasType = normalized.includes("and event_type = $2");
          const eventType = hasType ? String(params[1]) : undefined;
          const limit = Number(hasType ? params[2] : params[1]);
          const matching = db.domainEvents
            .filter(
              (ev) =>
                ev.org_id === ctx.orgId &&
                ev.org_id === orgId &&
                (!eventType || ev.event_type === eventType),
            )
            .sort((a, b) =>
              b.created_at === a.created_at
                ? b.event_id.localeCompare(a.event_id)
                : b.created_at.localeCompare(a.created_at),
            )
            .slice(0, limit);
          return {
            rows: matching.map((ev) => ({
              event_id: ev.event_id,
              event_type: ev.event_type,
              actor_user_id: ev.actor_user_id,
              payload_json: ev.payload_json,
              created_at: ev.created_at,
            })) as unknown as R[],
          };
        }

        return { rows: [] };
      },
    };
    return fn(tx);
  };
}

function makeQueueBatch(
  messages: DomainEventQueueMessage[],
): {
  batch: MessageBatch<DomainEventQueueMessage>;
  ackedIds: string[];
  retriedIds: string[];
} {
  const ackedIds: string[] = [];
  const retriedIds: string[] = [];
  const wrapped = messages.map((body, idx) => ({
    id: `msg_${idx}_${body.eventId}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {
      ackedIds.push(body.eventId);
    },
    retry() {
      retriedIds.push(body.eventId);
    },
  }));
  const batch = {
    queue: DOMAIN_EVENTS_QUEUE_NAME,
    messages: wrapped,
    ackAll() {
      for (const m of wrapped) {
        m.ack();
      }
    },
    retryAll() {
      for (const m of wrapped) {
        m.retry();
      }
    },
  } as unknown as MessageBatch<DomainEventQueueMessage>;
  return { batch, ackedIds, retriedIds };
}

describe("Step 15 MCP Events extension, queue delivery, dedup, and tenant isolation", () => {
  const testEnv = env as TestEnv;
  let companyA: TokenBundle;
  let companyB: TokenBundle;

  beforeAll(async () => {
    await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
    const clientId = await registerClient("Step 15 Events Test Client");

    const userA = await signUpUser({
      name: "Alice Owner",
      email: "alice-events@companya.test",
      password: "Password123!",
    });
    companyA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: userA.cookieHeader,
      userId: userA.userId,
      email: "alice-events@companya.test",
    });

    const userB = await signUpUser({
      name: "Bob Owner",
      email: "bob-events@companyb.test",
      password: "Password123!",
    });
    companyB = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: userB.cookieHeader,
      userId: userB.userId,
      email: "bob-events@companyb.test",
    });

    expect(companyA.orgId).not.toBe(companyB.orgId);
  });

  afterEach(() => {
    setTestTenantRunner(null);
    setTestTenantRoutingLookup(null);
    setTestDomainEventsQueue(null);
    setTestWebhookFetch(null);
  });

  it("advertises io.modelcontextprotocol/events in initialize capabilities and /health", async () => {
    const healthRes = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.service).toBe("learn-mcp-step-17");
    expect(health.eventsExtension).toBe(EVENTS_EXTENSION_ID);

    const init = await mcpRequest<{
      capabilities?: {
        extensions?: Record<string, unknown>;
      };
    }>(
      companyA.accessToken,
      "initialize",
      {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
      { protocolVersion: LEGACY_PROTOCOL_VERSION },
    );

    expect(init.status).toBe(200);
    expect(init.body.error).toBeUndefined();
    const eventsCap = init.body.result?.capabilities?.extensions?.[
      EVENTS_EXTENSION_ID
    ] as Record<string, unknown> | undefined;
    expect(eventsCap).toBeDefined();
    expect(eventsCap?.subscribe).toBe(true);
    expect(eventsCap?.unsubscribe).toBe(true);
    expect(eventsCap?.list).toBe(true);
    expect(eventsCap?.poll).toBe(true);
    expect(eventsCap?.deliveryModes).toEqual(["poll", "push", "webhook"]);
    expect(eventsCap?.eventTypes).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);

    const discover = await mcpRequest<{
      capabilities?: {
        extensions?: Record<string, unknown>;
      };
    }>(companyA.accessToken, "server/discover", {});
    expect(discover.status).toBe(200);
    expect(
      discover.body.result?.capabilities?.extensions?.[EVENTS_EXTENSION_ID],
    ).toBeDefined();
  });

  it("enforces strict HTTPS + non-private-IP SSRF validation on webhookUrl", () => {
    expect(validateWebhookUrl("https://hooks.stockroom-client.example/mcp")).toBe(
      "https://hooks.stockroom-client.example/mcp",
    );
    expect(() => validateWebhookUrl("http://hooks.example.com/events")).toThrow();
    expect(() => validateWebhookUrl("https://localhost/events")).toThrow();
    expect(() => validateWebhookUrl("https://127.0.0.1/events")).toThrow();
    expect(() => validateWebhookUrl("https://169.254.169.254/latest")).toThrow();
    expect(() => validateWebhookUrl("https://10.0.0.5/events")).toThrow();
    expect(() => validateWebhookUrl("https://192.168.1.10/events")).toThrow();
    expect(() => validateWebhookUrl("https://[::1]/events")).toThrow();
  });

  it("isolates events & subscriptions across companies, ignores duplicate eventId, emits PII-free order.created, fires sales.threshold_reached once per month/threshold, and supports list_recent_events", async () => {
    const db = createSimDb();
    seedCompany(db, companyA.orgId, 10000);
    seedCompany(db, companyB.orgId, 10000);

    setTestTenantRunner(createTenantRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const queuedMessages: DomainEventQueueMessage[] = [];
    setTestDomainEventsQueue({
      async send(msg: DomainEventQueueMessage) {
        queuedMessages.push(msg);
      },
      async sendBatch() {},
    } as unknown as Queue<DomainEventQueueMessage>);

    const webhookCalls: Array<{
      url: string;
      eventIdHeader: string | null;
      body: Record<string, unknown>;
    }> = [];
    setTestWebhookFetch((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const headers = new Headers(init?.headers);
      webhookCalls.push({
        url: String(input),
        eventIdHeader: headers.get("X-Stockroom-Event-Id"),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch);

    const badSub = await mcpRequest(companyA.accessToken, "events/subscribe", {
      eventTypes: ["order.created"],
      deliveryMode: "webhook",
      webhookUrl: "https://169.254.169.254/metadata",
    });
    expect(badSub.body.error).toBeDefined();

    const subA = await mcpRequest<{
      subscription: { subscriptionId: string; deliveryMode: string };
      cacheScope: string;
    }>(companyA.accessToken, "events/subscribe", {
      eventTypes: ["order.created", "sales.threshold_reached"],
      deliveryMode: "webhook",
      webhookUrl: "https://hooks.company-a.example/stockroom-events",
    });
    expect(subA.body.error).toBeUndefined();
    expect(subA.body.result?.cacheScope).toBe("private");
    const subAId = subA.body.result!.subscription.subscriptionId;

    const subB = await mcpRequest<{
      subscription: { subscriptionId: string };
    }>(companyB.accessToken, "events/subscribe", {
      eventTypes: ["order.created", "sales.threshold_reached"],
      deliveryMode: "poll",
    });
    expect(subB.body.error).toBeUndefined();

    const listBSubs = await mcpRequest<{
      subscriptions: Array<{ subscriptionId: string }>;
    }>(companyB.accessToken, "events/list", {});
    expect(
      listBSubs.body.result?.subscriptions.some(
        (s) => s.subscriptionId === subAId,
      ),
    ).toBe(false);

    const createOrder1 = await mcpRequest<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_01",
          orderDate: "2026-11-10",
          status: "completed",
          items: [{ productId: "prod_01", quantity: 50 }],
        },
      },
    );
    expect(createOrder1.body.error).toBeUndefined();
    expect(createOrder1.body.result?.isError).toBeUndefined();
    expect(queuedMessages.length).toBe(2);

    const orderCreatedMsg = queuedMessages.find(
      (m) => m.event.eventType === "order.created",
    )!;
    const thresholdMsg = queuedMessages.find(
      (m) => m.event.eventType === "sales.threshold_reached",
    )!;
    expect(orderCreatedMsg).toBeDefined();
    expect(thresholdMsg).toBeDefined();
    expect(orderCreatedMsg.orgId).toBe(companyA.orgId);
    expect(orderCreatedMsg.eventId.startsWith("evt_")).toBe(true);
    expect(Object.keys(orderCreatedMsg.event.payload).sort()).toEqual([
      "currency",
      "customerName",
      "orderId",
      "total",
    ]);
    expect(JSON.stringify(orderCreatedMsg.event.payload)).not.toContain("@");
    expect(thresholdMsg.event.payload).toEqual({
      month: "2026-11",
      total: 12500,
      threshold: 10000,
      currency: "USD",
    });

    const userStateA = getUserStateStub(env, {
      orgId: companyA.orgId,
      userId: companyA.userId,
    });
    const lastSent = await userStateA.getLastThresholdSent();
    expect(lastSent["2026-11:10000"]?.eventId).toBe(thresholdMsg.eventId);

    const createOrder2 = await mcpRequest<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_01",
          orderDate: "2026-11-15",
          status: "completed",
          items: [{ productId: "prod_01", quantity: 10 }],
        },
      },
    );
    expect(createOrder2.body.error).toBeUndefined();
    expect(queuedMessages.length).toBe(3);
    expect(
      queuedMessages.filter((m) => m.event.eventType === "sales.threshold_reached")
        .length,
    ).toBe(1);

    const firstBatch = makeQueueBatch([...queuedMessages]);
    const firstSummary = await handleDomainEventsQueueBatch(
      firstBatch.batch,
      env,
    );
    expect(firstSummary.persisted).toBe(3);
    expect(firstSummary.delivered).toBe(3);
    expect(firstSummary.duplicatesIgnored).toBe(0);
    expect(firstSummary.webhooksSent).toBe(3);
    expect(webhookCalls.length).toBe(3);
    expect(webhookCalls[0]?.eventIdHeader).toBe(queuedMessages[0]?.eventId);

    const duplicateBatch = makeQueueBatch([orderCreatedMsg]);
    const dupSummary = await handleDomainEventsQueueBatch(
      duplicateBatch.batch,
      env,
    );
    expect(dupSummary.persisted).toBe(0);
    expect(dupSummary.delivered).toBe(0);
    expect(dupSummary.duplicatesIgnored).toBe(1);
    expect(webhookCalls.length).toBe(3);

    const pollB = await mcpRequest<{
      events: Array<{ eventId: string }>;
      count: number;
    }>(companyB.accessToken, "events/poll", {});
    expect(pollB.body.error).toBeUndefined();
    expect(pollB.body.result?.count).toBe(0);
    expect(pollB.body.result?.events).toEqual([]);

    const pollA = await mcpRequest<{
      events: Array<{
        eventId: string;
        eventType: string;
        suggestedAction: { toolName: string; widgetName: string | null };
      }>;
      count: number;
      cacheScope: string;
    }>(companyA.accessToken, "events/poll", {});
    expect(pollA.body.error).toBeUndefined();
    expect(pollA.body.result?.cacheScope).toBe("private");
    expect(pollA.body.result?.count).toBe(3);
    const thresholdPolled = pollA.body.result!.events.find(
      (e) => e.eventType === "sales.threshold_reached",
    );
    expect(thresholdPolled?.suggestedAction.toolName).toBe(
      "generate_sales_report",
    );
    expect(thresholdPolled?.suggestedAction.widgetName).toBe("SalesChart");

    const recentA = await mcpRequest<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      {
        name: "list_recent_events",
        arguments: { limit: 10 },
      },
    );
    expect(recentA.body.error).toBeUndefined();
    expect(recentA.body.result?.isError).toBeUndefined();
    const recentAStructured = recentA.body.result!.structuredContent as {
      returnedCount: number;
      events: Array<{ eventId: string; eventType: string }>;
      cacheScope: string;
    };
    expect(recentAStructured.cacheScope).toBe("private");
    expect(recentAStructured.returnedCount).toBe(3);

    const recentAThresholdOnly = await mcpRequest<CallToolPayload>(
      companyA.accessToken,
      "tools/call",
      {
        name: "list_recent_events",
        arguments: { eventType: "sales.threshold_reached", limit: 10 },
      },
    );
    const recentAThresholdStructured = recentAThresholdOnly.body.result!
      .structuredContent as { returnedCount: number };
    expect(recentAThresholdStructured.returnedCount).toBe(1);

    const recentB = await mcpRequest<CallToolPayload>(
      companyB.accessToken,
      "tools/call",
      {
        name: "list_recent_events",
        arguments: { limit: 10 },
      },
    );
    const recentBStructured = recentB.body.result!.structuredContent as {
      returnedCount: number;
      events: unknown[];
    };
    expect(recentBStructured.returnedCount).toBe(0);
    expect(recentBStructured.events).toEqual([]);

    const unsubA = await mcpRequest<{
      subscriptionId: string;
      unsubscribed: boolean;
    }>(companyA.accessToken, "events/unsubscribe", {
      subscriptionId: subAId,
    });
    expect(unsubA.body.error).toBeUndefined();
    expect(unsubA.body.result?.unsubscribed).toBe(true);
  });
});
