import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  resolveTenantDbConnections,
  selectConnectionForTenant,
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";
import { tenantKey } from "../../src/tenant";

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

interface ToolDefinition {
  name: string;
  inputSchema: {
    properties?: Record<string, unknown>;
    additionalProperties?: boolean;
  };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface ListToolsPayload {
  tools: ToolDefinition[];
}

interface CallToolPayload {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface ReadResourcePayload {
  contents: Array<{ uri: string; mimeType?: string; text?: string }>;
}

interface GetPromptPayload {
  messages: Array<{
    role: string;
    content: { type: string; text?: string };
  }>;
}

interface TokenBundle {
  accessToken: string;
  cookieHeader: string;
  userId: string;
  orgId: string;
  email: string;
}

interface SimDatabase {
  customers: Array<{
    org_id: string;
    customer_id: string;
    name: string;
    email: string;
    city: string;
  }>;
  products: Array<{
    org_id: string;
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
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
  settings: Map<
    string,
    {
      currency: string;
      fiscal_year_start_month: number;
      sales_threshold: number;
    }
  >;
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

function extractSignedOAuthQuery(urlString: string): string {
  const parsed = new URL(urlString, BASE_URL);
  const params = parsed.searchParams;
  const names = params.getAll("ba_param");
  const allowed = new Set(names);
  const out = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || allowed.has(key)) {
      out.append(key, value);
    }
  }
  return out.toString();
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie();
  return setCookies
    .map((entry) => entry.split(";")[0]?.trim())
    .filter((entry): entry is string => Boolean(entry))
    .join("; ");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  const payload = parts[1] ?? "";
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "=",
  );
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function registerPublicClient(name: string): Promise<string> {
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
      }),
    },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

async function completeOAuthForNewUser(input: {
  clientId: string;
  name: string;
  email: string;
  password: string;
  existingOrgId?: string;
  existingRole?: "admin" | "member";
}): Promise<TokenBundle> {
  const { verifier, challenge } = await createPkcePair();
  const state = `st_${crypto.randomUUID()}`;

  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", input.clientId);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set(
    "scope",
    "openid profile email sales:read sales:write",
  );
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", MCP_RESOURCE);

  const authzRes = await exports.default.fetch(authorizeUrl.toString(), {
    method: "GET",
    redirect: "manual",
  });
  expect(authzRes.status).toBe(302);
  const loginLocation = authzRes.headers.get("location")!;
  const loginQuery = extractSignedOAuthQuery(loginLocation);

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
        name: input.name,
        email: input.email,
        password: input.password,
        oauth_query: loginQuery,
      }),
    },
  );
  expect(signUpRes.status).toBe(200);
  const cookieHeader = extractCookieHeader(signUpRes);
  const signUpBody = (await signUpRes.json()) as { url?: string };
  expect(signUpBody.url).toContain("/consent?");

  const userRow = await env.AUTH_DB.prepare(
    'SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1',
  )
    .bind(input.email)
    .first<{ id: string }>();

  if (input.existingOrgId && input.existingRole && userRow) {
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        input.existingOrgId,
        userRow.id,
        input.existingRole,
        new Date().toISOString(),
      )
      .run();

    await env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?',
    )
      .bind(input.existingOrgId, userRow.id)
      .run();
  }

  const consentQuery = extractSignedOAuthQuery(signUpBody.url!);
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
  const consentBody = (await consentRes.json()) as { url?: string };
  const code = new URL(consentBody.url!).searchParams.get("code")!;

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
        client_id: input.clientId,
        code_verifier: verifier,
        resource: MCP_RESOURCE,
      }).toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenBody.access_token);

  return {
    accessToken: tokenBody.access_token,
    cookieHeader,
    userId: claims.sub as string,
    orgId: claims.org_id as string,
    email: input.email,
  };
}

async function callMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  const response = await exports.default.fetch(MCP_RESOURCE, {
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
            name: "vitest-tenancy-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, headers: response.headers, body };
}

function createDualTierSimulator(
  sharedDb: SimDatabase,
  enterpriseDb: SimDatabase,
  routedBindings: Array<{ orgId: string; binding: string }>,
): TenantTransactionRunner {
  return async (tenant, fn, mode = "read_only") => {
    routedBindings.push({
      orgId: tenant.orgId,
      binding: tenant.databaseBindingName,
    });
    const db =
      tenant.databaseBindingName === "HYPERDRIVE_ENTERPRISE"
        ? enterpriseDb
        : sharedDb;
    const activeOrg = tenant.orgId;

    const tx: SqlExecutor = {
      async query<T extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        const customers = db.customers.filter((c) => c.org_id === activeOrg);
        const products = db.products.filter((p) => p.org_id === activeOrg);
        const orders = db.orders.filter((o) => o.org_id === activeOrg);
        const items = db.orderItems.filter((i) => i.org_id === activeOrg);

        if (sql.includes("FROM public.company_settings")) {
          const row = db.settings.get(activeOrg);
          return { rows: (row ? [row] : []) as unknown as T[] };
        }

        if (sql.includes("INSERT INTO public.company_settings")) {
          if (mode !== "read_write") {
            throw new Error("read-only transaction");
          }
          const [orgId, currency, month, threshold] = params as [
            string,
            string,
            number,
            number,
          ];
          if (orgId !== activeOrg) {
            throw new Error("RLS violation");
          }
          db.settings.set(orgId, {
            currency,
            fiscal_year_start_month: Number(month),
            sales_threshold: Number(threshold),
          });
          return { rows: [] as T[] };
        }

        if (
          sql.includes("FROM public.orders o") &&
          sql.includes("AND o.order_id = $2")
        ) {
          const targetId = params[1] as string;
          const found = orders
            .filter((o) => o.order_id === targetId)
            .map((o) => {
              const cust = customers.find(
                (c) => c.customer_id === o.customer_id,
              )!;
              return {
                order_id: o.order_id,
                order_date: o.order_date,
                status: o.status,
                customer_id: cust.customer_id,
                customer_name: cust.name,
                customer_city: cust.city,
              };
            });
          return { rows: found as unknown as T[] };
        }

        if (
          sql.includes("FROM public.order_items oi") &&
          sql.includes("AND oi.order_id = $2")
        ) {
          const targetId = params[1] as string;
          const found = items
            .filter((i) => i.order_id === targetId)
            .map((i) => {
              const prod = products.find((p) => p.product_id === i.product_id)!;
              return {
                product_id: prod.product_id,
                sku: prod.sku,
                product_name: prod.name,
                quantity: i.quantity,
                unit_price: i.unit_price,
              };
            });
          return { rows: found as unknown as T[] };
        }

        if (sql.includes("AS item_count") && sql.includes("AS order_total")) {
          const rows = orders.map((o) => {
            const cust = customers.find(
              (c) => c.customer_id === o.customer_id,
            )!;
            const orderLines = items.filter((i) => i.order_id === o.order_id);
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_city: cust.city,
              item_count: orderLines.length,
              total_units: orderLines.reduce((s, i) => s + i.quantity, 0),
              order_total: orderLines.reduce(
                (s, i) => s + i.quantity * i.unit_price,
                0,
              ),
            };
          });
          return { rows: rows as unknown as T[] };
        }

        if (sql.includes("FROM pg_class c")) {
          return {
            rows: [
              {
                schema_name: "public",
                table_name: "orders",
                rls_enabled: true,
                rls_forced: true,
              },
              {
                schema_name: "public",
                table_name: "company_settings",
                rls_enabled: true,
                rls_forced: true,
              },
            ] as unknown as T[],
          };
        }

        if (sql.startsWith("SELECT COUNT(*)::int AS row_count FROM")) {
          return { rows: [{ row_count: orders.length } as unknown as T] };
        }

        return { rows: [] as T[] };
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

describe("Cross-tenant MCP isolation, KV scoping, routing, and membership lifecycle", () => {
  it("reports dual Hyperdrive bindings with caching disabled on /health and verifies router connection selection", async () => {
    const healthRes = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      service: "learn-mcp-step-07",
      sharedDbTransport: "hyperdrive",
      enterpriseDbTransport: "hyperdrive",
      queryCaching: "disabled",
      settingsCache: "kv",
    });

    const conns = resolveTenantDbConnections({
      DATABASE_SHARED_URL: "postgresql://app:pass@shared/neondb",
      DATABASE_ENTERPRISE_URL:
        "postgresql://app:pass@enterprise/stockroom_enterprise",
    });
    expect(
      selectConnectionForTenant(
        { tier: "shared", databaseBindingName: "HYPERDRIVE_SHARED" },
        conns,
      ),
    ).toContain("/neondb");
    expect(
      selectConnectionForTenant(
        { tier: "enterprise", databaseBindingName: "HYPERDRIVE_ENTERPRISE" },
        conns,
      ),
    ).toContain("/stockroom_enterprise");
  });

  it("blocks guessed order IDs, resource URIs, KV cross-reads, orgId/userId spoofing, unauthorized company switch, demoted admins, and removed members", async () => {
    const clientId = await registerPublicClient("Vitest Tenancy Client");

    const ownerA = await completeOAuthForNewUser({
      clientId,
      name: "Amina Shared Owner",
      email: "amina-t7@shared-a.example",
      password: "Password123!",
    });

    const ownerB = await completeOAuthForNewUser({
      clientId,
      name: "Bilal Enterprise Owner",
      email: "bilal-t7@enterprise-b.example",
      password: "Password123!",
    });

    const memberA = await completeOAuthForNewUser({
      clientId,
      name: "Cyrus Shared Member",
      email: "cyrus-t7@shared-a.example",
      password: "Password123!",
      existingOrgId: ownerA.orgId,
      existingRole: "member",
    });

    const adminA = await completeOAuthForNewUser({
      clientId,
      name: "Dina Shared Admin",
      email: "dina-t7@shared-a.example",
      password: "Password123!",
      existingOrgId: ownerA.orgId,
      existingRole: "admin",
    });

    expect(ownerA.orgId).not.toBe(ownerB.orgId);

    setTestTenantRoutingLookup(async (orgId) =>
      orgId === ownerB.orgId
        ? { tier: "enterprise", databaseBindingName: "HYPERDRIVE_ENTERPRISE" }
        : { tier: "shared", databaseBindingName: "HYPERDRIVE_SHARED" },
    );

    const sharedDb: SimDatabase = {
      customers: [
        {
          org_id: ownerA.orgId,
          customer_id: "cust_a1",
          name: "Alpha Distributors",
          email: "orders@alpha.example",
          city: "Karachi",
        },
      ],
      products: [
        {
          org_id: ownerA.orgId,
          product_id: "prod_a1",
          sku: "SKU-A1",
          name: "Alpha Rice",
          category_name: "Grains",
          catalog_price: 50,
          is_active: true,
        },
      ],
      orders: [
        {
          org_id: ownerA.orgId,
          order_id: "ORD-SHARED-A1",
          customer_id: "cust_a1",
          order_date: "2025-11-10",
          status: "completed",
        },
      ],
      orderItems: [
        {
          org_id: ownerA.orgId,
          order_id: "ORD-SHARED-A1",
          product_id: "prod_a1",
          quantity: 4,
          unit_price: 50,
        },
      ],
      settings: new Map(),
    };

    const enterpriseDb: SimDatabase = {
      customers: [
        {
          org_id: ownerB.orgId,
          customer_id: "cust_b1",
          name: "Enterprise Retail Co",
          email: "buy@ent.example",
          city: "Lahore",
        },
      ],
      products: [
        {
          org_id: ownerB.orgId,
          product_id: "prod_b1",
          sku: "SKU-B1",
          name: "Enterprise Saffron",
          category_name: "Spices",
          catalog_price: 200,
          is_active: true,
        },
      ],
      orders: [
        {
          org_id: ownerB.orgId,
          order_id: "ORD-ENT-B1",
          customer_id: "cust_b1",
          order_date: "2025-11-12",
          status: "completed",
        },
      ],
      orderItems: [
        {
          org_id: ownerB.orgId,
          order_id: "ORD-ENT-B1",
          product_id: "prod_b1",
          quantity: 2,
          unit_price: 200,
        },
      ],
      settings: new Map(),
    };

    const routedBindings: Array<{ orgId: string; binding: string }> = [];
    setTestTenantRunner(
      createDualTierSimulator(sharedDb, enterpriseDb, routedBindings),
    );

    const toolsRes = await callMcp<ListToolsPayload>(
      1,
      "tools/list",
      {},
      ownerA.accessToken,
    );
    expect(toolsRes.status).toBe(200);
    const tools = toolsRes.body.result?.tools ?? [];
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("userId");
      expect(props).not.toContain("user_id");
    }

    const spoofOrgArg = await callMcp<CallToolPayload>(
      2,
      "tools/call",
      { name: "list_orders", arguments: { orgId: ownerB.orgId } },
      ownerA.accessToken,
    );
    expect(
      Boolean(spoofOrgArg.body.error) || Boolean(spoofOrgArg.body.result?.isError),
    ).toBe(true);

    const spoofSnakeArg = await callMcp<CallToolPayload>(
      3,
      "tools/call",
      {
        name: "get_order",
        arguments: { orderId: "ORD-ENT-B1", org_id: ownerB.orgId },
      },
      ownerA.accessToken,
    );
    expect(
      Boolean(spoofSnakeArg.body.error) ||
        Boolean(spoofSnakeArg.body.result?.isError),
    ).toBe(true);

    const guessedCrossOrder = await callMcp<CallToolPayload>(
      4,
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-ENT-B1" } },
      ownerA.accessToken,
    );
    const missingOrder = await callMcp<CallToolPayload>(
      5,
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-NONEXISTENT" } },
      ownerA.accessToken,
    );
    expect(guessedCrossOrder.body.result?.isError).toBe(true);
    expect(missingOrder.body.result?.isError).toBe(true);
    expect(guessedCrossOrder.body.result?.content[0]?.text).toBe(
      "Order not found.",
    );
    expect(missingOrder.body.result?.content[0]?.text).toBe("Order not found.");

    const ownOrderA = await callMcp<CallToolPayload>(
      6,
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-SHARED-A1" } },
      ownerA.accessToken,
    );
    expect(ownOrderA.body.result?.isError).toBeFalsy();
    expect(ownOrderA.body.result?.structuredContent?.orderTotal).toBe(200);

    const schemaA = await callMcp<CallToolPayload>(
      7,
      "tools/call",
      { name: "describe_schema", arguments: { schema: "public" } },
      ownerA.accessToken,
    );
    expect(schemaA.body.result?.structuredContent?.databaseTier).toBe("shared");
    expect(schemaA.body.result?.structuredContent?.routingTarget).toBe(
      "HYPERDRIVE_SHARED",
    );

    const schemaB = await callMcp<CallToolPayload>(
      8,
      "tools/call",
      { name: "describe_schema", arguments: { schema: "public" } },
      ownerB.accessToken,
    );
    expect(schemaB.body.result?.structuredContent?.databaseTier).toBe(
      "enterprise",
    );
    expect(schemaB.body.result?.structuredContent?.routingTarget).toBe(
      "HYPERDRIVE_ENTERPRISE",
    );

    const guessedResource = await callMcp<ReadResourcePayload>(
      9,
      "resources/read",
      { uri: "stockroom://orders/ORD-ENT-B1" },
      ownerA.accessToken,
    );
    const missingResource = await callMcp<ReadResourcePayload>(
      90,
      "resources/read",
      { uri: "stockroom://orders/ORD-MISSING" },
      ownerA.accessToken,
    );
    expect(guessedResource.body.error?.message).toContain("Order not found.");
    expect(missingResource.body.error?.message).toBe(
      guessedResource.body.error?.message,
    );

    const ownResource = await callMcp<ReadResourcePayload>(
      10,
      "resources/read",
      { uri: "stockroom://orders/ORD-SHARED-A1" },
      ownerA.accessToken,
    );
    expect(ownResource.body.error).toBeUndefined();
    expect(ownResource.body.result?.contents[0]?.text).toContain(
      "ORD-SHARED-A1",
    );

    const promptA = await callMcp<GetPromptPayload>(
      11,
      "prompts/get",
      { name: "sales_review_prompt", arguments: { focus: "revenue" } },
      ownerA.accessToken,
    );
    expect(promptA.body.result?.messages[0]?.content.text).toContain(
      ownerA.orgId,
    );
    expect(promptA.body.result?.messages[0]?.content.text).not.toContain(
      ownerB.orgId,
    );

    const memberUpdateDenied = await callMcp<CallToolPayload>(
      12,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "GBP" },
      },
      memberA.accessToken,
    );
    expect(memberUpdateDenied.body.result?.isError).toBe(true);
    expect(memberUpdateDenied.body.result?.content[0]?.text).toContain("403");

    const ownerAUpdate = await callMcp<CallToolPayload>(
      13,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "EUR",
          fiscalYearStartMonth: 4,
          salesThreshold: 55000,
        },
      },
      ownerA.accessToken,
    );
    expect(ownerAUpdate.body.result?.isError).toBeFalsy();

    const settingsAFirst = await callMcp<CallToolPayload>(
      14,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      ownerA.accessToken,
    );
    expect(settingsAFirst.body.result?.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStartMonth: 4,
      salesThreshold: 55000,
      source: "database",
    });

    const settingsACached = await callMcp<CallToolPayload>(
      15,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      ownerA.accessToken,
    );
    expect(settingsACached.body.result?.structuredContent?.source).toBe(
      "kv_cache",
    );
    expect(
      await env.TENANT_SETTINGS.get(tenantKey({ orgId: ownerA.orgId }, "settings")),
    ).toContain("EUR");

    const settingsB = await callMcp<CallToolPayload>(
      16,
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      ownerB.accessToken,
    );
    expect(settingsB.body.result?.structuredContent).toEqual({
      currency: "USD",
      fiscalYearStartMonth: 1,
      salesThreshold: 10000,
      source: "database",
    });

    const unauthorizedSwitch = await exports.default.fetch(
      `${BASE_URL}/api/company/select`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: ownerA.cookieHeader,
        },
        body: JSON.stringify({ orgId: ownerB.orgId }),
      },
    );
    expect(unauthorizedSwitch.status).toBe(403);

    const memberInviteDenied = await callMcp<CallToolPayload>(
      17,
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: ownerB.email, role: "member" },
      },
      memberA.accessToken,
    );
    expect(memberInviteDenied.body.result?.isError).toBe(true);
    expect(memberInviteDenied.body.result?.content[0]?.text).toContain("403");

    const inviteOwnerB = await callMcp<CallToolPayload>(
      18,
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: ownerB.email, role: "member" },
      },
      ownerA.accessToken,
    );
    expect(inviteOwnerB.body.result?.isError).toBeFalsy();
    expect(inviteOwnerB.body.result?.structuredContent?.joinedImmediately).toBe(
      true,
    );

    const companiesB = await callMcp<CallToolPayload>(
      19,
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      ownerB.accessToken,
    );
    expect(companiesB.body.result?.isError).toBeFalsy();
    const companyListB = companiesB.body.result?.structuredContent as {
      companies: Array<{ orgId: string; tier: string; role: string }>;
      switchingGuidance: string;
    };
    expect(companyListB.companies).toHaveLength(2);
    expect(companyListB.switchingGuidance).toContain("reconnect");

    const authorizedSwitch = await exports.default.fetch(
      `${BASE_URL}/api/company/select`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: ownerB.cookieHeader,
        },
        body: JSON.stringify({ orgId: ownerA.orgId }),
      },
    );
    expect(authorizedSwitch.status).toBe(200);

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = \'member\' WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(ownerA.orgId, adminA.userId)
      .run();

    const demotedUpdate = await callMcp<CallToolPayload>(
      20,
      "tools/call",
      { name: "update_company_settings", arguments: { currency: "PKR" } },
      adminA.accessToken,
    );
    expect(demotedUpdate.body.result?.isError).toBe(true);
    expect(demotedUpdate.body.result?.content[0]?.text).toContain("403");

    const demotedInvite = await callMcp<CallToolPayload>(
      21,
      "tools/call",
      { name: "invite_member", arguments: { email: "new@example.com" } },
      adminA.accessToken,
    );
    expect(demotedInvite.body.result?.isError).toBe(true);
    expect(demotedInvite.body.result?.content[0]?.text).toContain("403");

    const demotedRemove = await callMcp<CallToolPayload>(
      22,
      "tools/call",
      { name: "remove_member", arguments: { email: memberA.email } },
      adminA.accessToken,
    );
    expect(demotedRemove.body.result?.isError).toBe(true);
    expect(demotedRemove.body.result?.content[0]?.text).toContain("403");

    const removeMissing = await callMcp<CallToolPayload>(
      23,
      "tools/call",
      { name: "remove_member", arguments: { email: "nobody@other.example" } },
      ownerA.accessToken,
    );
    expect(removeMissing.body.result?.isError).toBe(true);
    expect(removeMissing.body.result?.content[0]?.text).toBe(
      "Member not found.",
    );

    const removeMemberRes = await callMcp<CallToolPayload>(
      24,
      "tools/call",
      { name: "remove_member", arguments: { email: memberA.email } },
      ownerA.accessToken,
    );
    expect(removeMemberRes.body.result?.isError).toBeFalsy();

    const deniedAfterRemoval = await callMcp<CallToolPayload>(
      25,
      "tools/call",
      { name: "list_orders", arguments: {} },
      memberA.accessToken,
    );
    expect(deniedAfterRemoval.status).toBe(403);
    expect(deniedAfterRemoval.body.error?.message).toContain(
      "no longer an active member",
    );

    const cannotRemoveLastOwner = await callMcp<CallToolPayload>(
      26,
      "tools/call",
      { name: "remove_member", arguments: { email: ownerA.email } },
      ownerA.accessToken,
    );
    expect(cannotRemoveLastOwner.body.result?.isError).toBe(true);
    expect(cannotRemoveLastOwner.body.result?.content[0]?.text).toContain(
      "last company admin or owner",
    );

    expect(
      routedBindings.some(
        (r) => r.orgId === ownerA.orgId && r.binding === "HYPERDRIVE_SHARED",
      ),
    ).toBe(true);
    expect(
      routedBindings.some(
        (r) =>
          r.orgId === ownerB.orgId && r.binding === "HYPERDRIVE_ENTERPRISE",
      ),
    ).toBe(true);
  });
});
