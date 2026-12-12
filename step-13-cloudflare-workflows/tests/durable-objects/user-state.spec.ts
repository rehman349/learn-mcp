import {
  applyD1Migrations,
  runDurableObjectAlarm,
  runInDurableObject,
  type D1Migration,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";
import {
  DRAFT_TTL_MS,
  MAX_WRITES_PER_MINUTE,
  getUserStateObjectName,
  getUserStateStub,
} from "../../src/user-state";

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
  is_active: boolean;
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

interface SimDb {
  customers: SimCustomer[];
  products: SimProduct[];
  orders: SimOrder[];
  orderItems: SimOrderItem[];
  failNextOrderInsert?: boolean;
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
  const res = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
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
  });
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
    const consentSubmit = await exports.default.fetch(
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
    expect(consentSubmit.status).toBe(200);
    const consentJson = (await consentSubmit.json()) as {
      redirect?: boolean;
      url?: string;
      uri?: string;
    };
    const redirectBack = new URL(consentJson.url ?? consentJson.uri ?? "", BASE_URL);
    code = redirectBack.searchParams.get("code") ?? "";
  }

  expect(code.length).toBeGreaterThan(0);

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: params.clientId,
        code_verifier: pkce.verifier,
        resource: MCP_RESOURCE,
      }).toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenJson.access_token);
  const resolvedOrgId = String(claims.org_id ?? "");
  expect(resolvedOrgId.length).toBeGreaterThan(0);

  return {
    accessToken: tokenJson.access_token,
    cookieHeader,
    userId: params.userId,
    orgId: resolvedOrgId,
    email: params.email,
  };
}

async function mcpCall<T = unknown>(
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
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

  const response = await exports.default.fetch(MCP_RESOURCE, {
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
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest-step11-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });
  const text = await response.text();
  const body = JSON.parse(text) as JsonRpcResponse<T>;
  return { status: response.status, body };
}

function createSimRunner(db: SimDb): TenantTransactionRunner {
  return async (tenant, fn) => {
    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();

        if (normalized.includes("from public.company_settings")) {
          return {
            rows: [
              {
                currency: "USD",
                fiscal_year_start_month: 1,
                sales_threshold: 10000,
              },
            ] as unknown as R[],
          };
        }

        if (normalized.includes("from public.customers")) {
          const customerId = String(params[1] ?? "");
          const match = db.customers.find(
            (c) => c.org_id === tenant.orgId && c.customer_id === customerId,
          );
          return { rows: (match ? [match] : []) as unknown as R[] };
        }

        if (normalized.includes("from public.products")) {
          const requestedIds = (params[1] as string[]) ?? [];
          const matches = db.products
            .filter(
              (p) =>
                p.org_id === tenant.orgId && requestedIds.includes(p.product_id),
            )
            .map((p) => ({
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              catalog_price: p.catalog_price.toFixed(2),
              is_active: p.is_active,
            }));
          return { rows: matches as unknown as R[] };
        }

        if (normalized.startsWith("insert into public.orders")) {
          if (db.failNextOrderInsert) {
            db.failNextOrderInsert = false;
            throw new Error("Simulated Postgres write failure.");
          }
          db.orders.push({
            org_id: String(params[0]),
            order_id: String(params[1]),
            customer_id: String(params[2]),
            order_date: String(params[3]),
            status: String(params[4]),
          });
          return { rows: [] as R[] };
        }

        if (normalized.startsWith("insert into public.order_items")) {
          db.orderItems.push({
            org_id: String(params[0]),
            order_id: String(params[1]),
            product_id: String(params[2]),
            quantity: Number(params[3]),
            unit_price: Number(params[4]),
          });
          return { rows: [] as R[] };
        }

        if (normalized.includes("from public.orders o")) {
          const rows = db.orders
            .filter((o) => o.org_id === tenant.orgId)
            .map((o) => {
              const customer = db.customers.find(
                (c) => c.org_id === o.org_id && c.customer_id === o.customer_id,
              );
              const items = db.orderItems.filter(
                (i) => i.org_id === o.org_id && i.order_id === o.order_id,
              );
              return {
                order_id: o.order_id,
                order_date: o.order_date,
                status: o.status,
                customer_id: o.customer_id,
                customer_name: customer?.name ?? "Unknown",
                customer_city: customer?.city ?? "Unknown",
                item_count: items.length,
                total_units: items.reduce((sum, i) => sum + i.quantity, 0),
                order_total: items.reduce(
                  (sum, i) => sum + i.quantity * i.unit_price,
                  0,
                ),
              };
            });
          return { rows: rows as unknown as R[] };
        }

        return { rows: [] as R[] };
      },
    };
    return fn(tx);
  };
}

beforeAll(async () => {
  const testEnv = env as unknown as TestEnv;
  await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  setTestTenantRunner(null);
  setTestTenantRoutingLookup(null);
});

describe("UserState Durable Object: tenant isolation, draft orders, rate limits, and 24h alarms", () => {
  it("isolates UserState by (orgId, userId) so the same userId in Company A and Company B never share draft state or rate limits", async () => {
    const tenantA = { orgId: "org_a", userId: "user_shared_123" };
    const tenantB = { orgId: "org_b", userId: "user_shared_123" };

    expect(getUserStateObjectName(tenantA)).toBe("org:org_a:user:user_shared_123");
    expect(getUserStateObjectName(tenantB)).toBe("org:org_b:user:user_shared_123");

    const stubA = getUserStateStub(env, tenantA);
    const stubB = getUserStateStub(env, tenantB);

    const addedA = await stubA.addToDraft({
      customerId: "CUST-A1",
      notes: "Urgent Company A restock",
      items: [{ productId: "PROD-A1", quantity: 4 }],
    });
    expect(addedA.ok).toBe(true);

    for (let i = 0; i < MAX_WRITES_PER_MINUTE; i += 1) {
      const rl = await stubA.consumeWriteRateLimit("add_to_draft");
      expect(rl.allowed).toBe(true);
    }
    const blockedA = await stubA.consumeWriteRateLimit("add_to_draft");
    expect(blockedA.allowed).toBe(false);
    expect(blockedA.retryAfterSeconds).toBeGreaterThan(0);

    const draftB = await stubB.getDraft();
    expect(draftB).toBeNull();

    const rlB = await stubB.consumeWriteRateLimit("add_to_draft");
    expect(rlB.allowed).toBe(true);
    expect(rlB.currentCount).toBe(1);
    expect(rlB.remaining).toBe(MAX_WRITES_PER_MINUTE - 1);

    const draftA = await stubA.getDraft();
    expect(draftA?.customerId).toBe("CUST-A1");
    expect(draftA?.items).toEqual([{ productId: "PROD-A1", quantity: 4 }]);
  });

  it("enforces strongly consistent atomic write rate limiting under parallel calls", async () => {
    const stub = getUserStateStub(env, {
      orgId: "org_parallel_01",
      userId: "user_parallel_01",
    });

    const results = await Promise.all(
      Array.from({ length: 25 }, () =>
        stub.consumeWriteRateLimit("create_order"),
      ),
    );

    const allowedCount = results.filter((r) => r.allowed).length;
    const deniedResults = results.filter((r) => !r.allowed);

    expect(allowedCount).toBe(MAX_WRITES_PER_MINUTE);
    expect(deniedResults).toHaveLength(5);
    for (const denied of deniedResults) {
      expect(denied.retryAfterSeconds).toBeGreaterThan(0);
      expect(denied.remaining).toBe(0);
      expect(Date.parse(denied.resetAt)).toBeGreaterThan(Date.now());
    }
  });

  it("schedules a 24h alarm on draft writes, preserves fresh drafts on early alarm, clears stale drafts after 24h, and cancels alarm on clear", async () => {
    const stub = getUserStateStub(env, {
      orgId: "org_alarm_01",
      userId: "user_alarm_01",
    });

    const beforeCreate = Date.now();
    const added = await stub.addToDraft({
      customerId: "CUST-1",
      items: [{ productId: "PROD-1", quantity: 2 }],
    });
    expect(added.ok).toBe(true);

    const scheduledAlarm = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(scheduledAlarm).not.toBeNull();
    expect(scheduledAlarm!).toBeGreaterThanOrEqual(
      beforeCreate + DRAFT_TTL_MS - 5000,
    );

    const ranEarly = await runDurableObjectAlarm(stub);
    expect(ranEarly).toBe(true);
    const stillFresh = await stub.getDraft();
    expect(stillFresh).not.toBeNull();
    expect(stillFresh?.items).toEqual([{ productId: "PROD-1", quantity: 2 }]);

    const staleUpdatedAt = new Date(
      Date.now() - DRAFT_TTL_MS - 60_000,
    ).toISOString();
    const staleExpiresAt = new Date(Date.now() - 60_000).toISOString();
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE draft_order SET updated_at = ?, expires_at = ? WHERE id = 1",
        staleUpdatedAt,
        staleExpiresAt,
      );
      await state.storage.setAlarm(Date.now() + 1000);
    });

    const ranStale = await runDurableObjectAlarm(stub);
    expect(ranStale).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    const alarmAfterStaleCleanup = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm(),
    );
    expect(alarmAfterStaleCleanup).toBeNull();

    await stub.addToDraft({
      customerId: "CUST-1",
      items: [{ productId: "PROD-1", quantity: 1 }],
    });
    const cleared = await stub.clearDraft();
    expect(cleared.cleared).toBe(true);
    const alarmAfterClear = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm(),
    );
    expect(alarmAfterClear).toBeNull();
  });

  it("supports end-to-end multi-call draft lifecycle, preserves drafts on validation/DB failure, isolates same user across two companies, and enforces 20/min write rate limit over /mcp", async () => {
    const clientId = await registerPublicClient("Vitest Step 11 Client");

    const userA = await signUpUser({
      name: "Nadia Rep",
      email: "nadia-step11@stockroom.example",
      password: "Password123!",
    });
    const tokenOrgA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: userA.cookieHeader,
      userId: userA.userId,
      email: "nadia-step11@stockroom.example",
    });

    const orgBId = "org_second_company_11";
    const nowIso = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      ).bind(orgBId, "Second Company 11", "second-company-11", nowIso),
      env.AUTH_DB.prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      ).bind("mem_nadia_org_b", orgBId, userA.userId, "member", nowIso),
    ]);

    const tokenOrgB = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: tokenOrgA.cookieHeader,
      userId: userA.userId,
      email: "nadia-step11@stockroom.example",
      targetOrgId: orgBId,
    });

    const userOther = await signUpUser({
      name: "Tariq Colleague",
      email: "tariq-step11@stockroom.example",
      password: "Password123!",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind("mem_tariq_org_a", tokenOrgA.orgId, userOther.userId, "member", nowIso)
      .run();

    const tokenColleagueOrgA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: userOther.cookieHeader,
      userId: userOther.userId,
      email: "tariq-step11@stockroom.example",
      targetOrgId: tokenOrgA.orgId,
    });

    const simDb: SimDb = {
      customers: [
        {
          org_id: tokenOrgA.orgId,
          customer_id: "CUST-001",
          name: "Crescent Grocers",
          city: "Karachi",
        },
        {
          org_id: orgBId,
          customer_id: "CUST-B01",
          name: "Alpine Distributors",
          city: "Lahore",
        },
      ],
      products: [
        {
          org_id: tokenOrgA.orgId,
          product_id: "PROD-001",
          sku: "SKU-TEA-01",
          name: "Assam Loose Tea 1kg",
          catalog_price: 18.5,
          is_active: true,
        },
        {
          org_id: tokenOrgA.orgId,
          product_id: "PROD-002",
          sku: "SKU-OIL-02",
          name: "Olive Oil 5L Tin",
          catalog_price: 42.0,
          is_active: true,
        },
        {
          org_id: orgBId,
          product_id: "PROD-B01",
          sku: "SKU-COLD-09",
          name: "Insulated Vaccine Box",
          catalog_price: 120.0,
          is_active: true,
        },
      ],
      orders: [],
      orderItems: [],
    };

    setTestTenantRunner(createSimRunner(simDb));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const spoofRes = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          org_id: orgBId,
          items: [{ productId: "PROD-001", quantity: 1 }],
        },
      },
    );
    expect(spoofRes.status).toBe(200);
    expect(spoofRes.body.result?.isError).toBe(true);

    const crossTenantProdRes = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          items: [{ productId: "PROD-B01", quantity: 1 }],
        },
      },
    );
    expect(crossTenantProdRes.body.result?.isError).toBe(true);
    expect(crossTenantProdRes.body.result?.content[0]?.text).toContain(
      "Product not found.",
    );

    const addCall1 = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          notes: "Deliver before noon",
          items: [{ productId: "PROD-001", quantity: 2 }],
        },
      },
    );
    expect(addCall1.body.result?.isError).toBeFalsy();

    const submitMissingCustomer = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "submit_draft",
        arguments: {},
      },
    );
    expect(submitMissingCustomer.body.result?.isError).toBe(true);
    expect(submitMissingCustomer.body.result?.content[0]?.text).toContain(
      "no customer is selected",
    );

    const viewAfterFailedSubmit = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "view_draft",
        arguments: {},
      },
    );
    expect(viewAfterFailedSubmit.body.result?.isError).toBeFalsy();
    expect(viewAfterFailedSubmit.body.result?.structuredContent?.hasDraft).toBe(
      true,
    );

    const addCall2 = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customerId: "CUST-001",
          items: [
            { productId: "PROD-001", quantity: 3 },
            { productId: "PROD-002", quantity: 1 },
          ],
        },
      },
    );
    expect(addCall2.body.result?.isError).toBeFalsy();

    const viewOrgA = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "view_draft",
        arguments: {},
      },
    );
    expect(viewOrgA.body.result?.isError).toBeFalsy();
    const draftData = viewOrgA.body.result?.structuredContent?.draft as {
      customerId: string;
      customerName: string;
      notes: string;
      itemCount: number;
      totalUnits: number;
      estimatedTotal: number;
      items: Array<{ productId: string; quantity: number; unitPrice: number }>;
    };
    expect(draftData.customerId).toBe("CUST-001");
    expect(draftData.customerName).toBe("Crescent Grocers");
    expect(draftData.notes).toBe("Deliver before noon");
    expect(draftData.itemCount).toBe(2);
    expect(draftData.totalUnits).toBe(6);
    expect(draftData.estimatedTotal).toBe(134.5);

    const viewOrgB = await mcpCall<CallToolPayload>(
      tokenOrgB.accessToken,
      "tools/call",
      {
        name: "view_draft",
        arguments: {},
      },
    );
    expect(viewOrgB.body.result?.isError).toBeFalsy();
    expect(viewOrgB.body.result?.structuredContent?.hasDraft).toBe(false);

    simDb.failNextOrderInsert = true;
    const submitDbFailure = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "submit_draft",
        arguments: { status: "pending" },
      },
    );
    expect(submitDbFailure.body.result?.isError).toBe(true);
    expect(simDb.orders).toHaveLength(0);

    const viewAfterDbFailure = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "view_draft",
        arguments: {},
      },
    );
    expect(viewAfterDbFailure.body.result?.structuredContent?.hasDraft).toBe(
      true,
    );

    const submitSuccess = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "submit_draft",
        arguments: { status: "pending" },
      },
    );
    expect(submitSuccess.body.result?.isError).toBeFalsy();
    expect(submitSuccess.body.result?.structuredContent?.orderTotal).toBe(134.5);
    expect(submitSuccess.body.result?.structuredContent?.draftCleared).toBe(true);
    expect(simDb.orders).toHaveLength(1);
    expect(simDb.orderItems).toHaveLength(2);

    const viewAfterCommit = await mcpCall<CallToolPayload>(
      tokenOrgA.accessToken,
      "tools/call",
      {
        name: "view_draft",
        arguments: {},
      },
    );
    expect(viewAfterCommit.body.result?.structuredContent?.hasDraft).toBe(false);

    const alarmAfterCommit = await runInDurableObject(
      getUserStateStub(env, { orgId: tokenOrgA.orgId, userId: tokenOrgA.userId }),
      async (_instance, state) => state.storage.getAlarm(),
    );
    expect(alarmAfterCommit).toBeNull();

    const rateUser = await signUpUser({
      name: "Hamza RateTest",
      email: "hamza-ratelimit@stockroom.example",
      password: "Password123!",
    });
    const rateToken = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: rateUser.cookieHeader,
      userId: rateUser.userId,
      email: "hamza-ratelimit@stockroom.example",
    });

    for (let i = 1; i <= MAX_WRITES_PER_MINUTE; i += 1) {
      const res = await mcpCall<CallToolPayload>(
        rateToken.accessToken,
        "tools/call",
        {
          name: "clear_draft",
          arguments: {},
        },
      );
      expect(res.body.result?.isError, `call ${i} should succeed`).toBeFalsy();
    }

    const call21 = await mcpCall<CallToolPayload>(
      rateToken.accessToken,
      "tools/call",
      {
        name: "clear_draft",
        arguments: {},
      },
    );
    expect(call21.body.result?.isError).toBe(true);
    const limitText = call21.body.result?.content[0]?.text ?? "";
    expect(limitText).toContain("maximum 20 write calls per minute");
    expect(limitText).toMatch(/Retry after \d+ second\(s\)/);
    expect(limitText).toContain("resetAt:");

    const readWhileLimited1 = await mcpCall<CallToolPayload>(
      rateToken.accessToken,
      "tools/call",
      {
        name: "view_draft",
        arguments: {},
      },
    );
    expect(readWhileLimited1.body.result?.isError).toBeFalsy();

    const readWhileLimited2 = await mcpCall<CallToolPayload>(
      rateToken.accessToken,
      "tools/call",
      {
        name: "list_orders",
        arguments: {},
      },
    );
    expect(readWhileLimited2.body.result?.isError).toBeFalsy();

    const colleagueWrite = await mcpCall<CallToolPayload>(
      tokenColleagueOrgA.accessToken,
      "tools/call",
      {
        name: "clear_draft",
        arguments: {},
      },
    );
    expect(colleagueWrite.body.result?.isError).toBeFalsy();

    const orgBWrite = await mcpCall<CallToolPayload>(
      tokenOrgB.accessToken,
      "tools/call",
      {
        name: "add_to_draft",
        arguments: {
          customerId: "CUST-B01",
          items: [{ productId: "PROD-B01", quantity: 2 }],
        },
      },
    );
    expect(orgBWrite.body.result?.isError).toBeFalsy();
  });
});
