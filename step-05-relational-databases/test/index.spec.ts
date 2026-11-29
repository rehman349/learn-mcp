import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  isPublicRoutableHostname,
  resolveOrigin,
  workerFetchClientMetadataResource,
} from "../src/auth";
import {
  forTenant,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../src/db";
import { BUSINESS_QUESTIONS, DESIGN_COMPARISONS } from "../src/sales";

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

interface RegisteredClient {
  client_id: string;
}

interface TokenBundle {
  accessToken: string;
  userId: string;
  orgId: string;
}

interface SimulatedOrderRecord {
  org_id: string;
  order_id: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  category_name: string;
  tax_rate: number;
  product_sku: string;
  product_name: string;
  catalog_price: number;
  unit_price: number;
  quantity: number;
  order_date: string;
  status: "completed" | "pending" | "cancelled";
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
  const body = (await res.json()) as RegisteredClient;
  expect(body.client_id).toBeTruthy();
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
  authorizeUrl.searchParams.set("scope", "openid profile email sales:read");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", MCP_RESOURCE);

  const authzRes = await exports.default.fetch(authorizeUrl.toString(), {
    method: "GET",
    redirect: "manual",
  });
  expect(authzRes.status).toBe(302);
  const loginLocation = authzRes.headers.get("location");
  expect(loginLocation).toBeTruthy();
  expect(loginLocation).toContain("/login?");

  const loginQuery = extractSignedOAuthQuery(loginLocation!);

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
  expect(cookieHeader).toBeTruthy();
  const signUpBody = (await signUpRes.json()) as { url?: string };
  expect(signUpBody.url).toBeTruthy();
  expect(signUpBody.url).toContain("/consent?");

  const userRow = await env.AUTH_DB.prepare(
    'SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1',
  )
    .bind(input.email)
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();

  if (input.existingOrgId && input.existingRole) {
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        input.existingOrgId,
        userRow!.id,
        input.existingRole,
        new Date().toISOString(),
      )
      .run();

    await env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?',
    )
      .bind(input.existingOrgId, userRow!.id)
      .run();
  }

  const consentPageRes = await exports.default.fetch(
    new URL(signUpBody.url!, BASE_URL).toString(),
    {
      method: "GET",
      headers: { Cookie: cookieHeader },
    },
  );
  expect(consentPageRes.status).toBe(200);
  const consentHtml = await consentPageRes.text();
  expect(consentHtml).toContain("Authorize MCP Client");
  expect(consentHtml).toContain(input.email);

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
  expect(consentBody.url).toBeTruthy();
  const callbackUrl = new URL(consentBody.url!);
  expect(callbackUrl.origin + callbackUrl.pathname).toBe(REDIRECT_URI);
  expect(callbackUrl.searchParams.get("state")).toBe(state);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: REDIRECT_URI,
    client_id: input.clientId,
    code_verifier: verifier,
    resource: MCP_RESOURCE,
  });

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: tokenParams.toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as { access_token?: string };
  expect(tokenBody.access_token).toBeTruthy();

  const claims = decodeJwtPayload(tokenBody.access_token!);
  expect(typeof claims.sub).toBe("string");
  expect(typeof claims.org_id).toBe("string");

  return {
    accessToken: tokenBody.access_token!,
    userId: claims.sub as string,
    orgId: claims.org_id as string,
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
            name: "vitest-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, headers: response.headers, body };
}

function createRlsSimulatedRunner(
  records: SimulatedOrderRecord[],
  auditLog: Array<{ tenantId: string; userId: string; sql: string; params: readonly unknown[] }>,
): TenantTransactionRunner {
  return async (caller, fn) => {
    const activeTenantId = caller.orgId;
    const tx: SqlExecutor = {
      async query<T extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        auditLog.push({
          tenantId: activeTenantId,
          userId: caller.userId,
          sql,
          params,
        });

        const visible = activeTenantId
          ? records.filter((row) => row.org_id === activeTenantId)
          : [];

        if (sql.includes("FROM pg_class c")) {
          const requestedSchemas = (params[0] as string[]) ?? ["public", "staging"];
          const allTables = [
            { schema_name: "public", table_name: "categories", rls_enabled: true, rls_forced: true },
            { schema_name: "public", table_name: "customers", rls_enabled: true, rls_forced: true },
            { schema_name: "public", table_name: "order_items", rls_enabled: true, rls_forced: true },
            { schema_name: "public", table_name: "orders", rls_enabled: true, rls_forced: true },
            { schema_name: "public", table_name: "products", rls_enabled: true, rls_forced: true },
            { schema_name: "staging", table_name: "flat_sales", rls_enabled: true, rls_forced: true },
          ].filter((row) => requestedSchemas.includes(row.schema_name));
          return { rows: allTables as unknown as T[] };
        }

        if (sql.includes("FROM information_schema.columns")) {
          const requestedSchemas = (params[0] as string[]) ?? ["public", "staging"];
          const cols = [
            { schema_name: "public", table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "customers", column_name: "customer_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "customers", column_name: "city", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "categories", column_name: "org_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "categories", column_name: "tax_rate", data_type: "numeric", is_nullable: "NO" },
            { schema_name: "public", table_name: "products", column_name: "org_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "products", column_name: "catalog_price", data_type: "numeric", is_nullable: "NO" },
            { schema_name: "public", table_name: "orders", column_name: "org_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "orders", column_name: "order_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "order_items", column_name: "org_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "public", table_name: "order_items", column_name: "unit_price", data_type: "numeric", is_nullable: "NO" },
            { schema_name: "staging", table_name: "flat_sales", column_name: "org_id", data_type: "text", is_nullable: "NO" },
            { schema_name: "staging", table_name: "flat_sales", column_name: "customer_city", data_type: "text", is_nullable: "NO" },
          ].filter((row) => requestedSchemas.includes(row.schema_name));
          return { rows: cols as unknown as T[] };
        }

        if (sql.includes("FROM pg_constraint con")) {
          const requestedSchemas = (params[0] as string[]) ?? ["public", "staging"];
          const constraints = [
            { schema_name: "public", table_name: "customers", constraint_name: "customers_pkey", constraint_type: "p", definition: "PRIMARY KEY (org_id, customer_id)" },
            { schema_name: "public", table_name: "categories", constraint_name: "categories_pkey", constraint_type: "p", definition: "PRIMARY KEY (org_id, category_id)" },
            { schema_name: "public", table_name: "products", constraint_name: "products_pkey", constraint_type: "p", definition: "PRIMARY KEY (org_id, product_id)" },
            { schema_name: "public", table_name: "products", constraint_name: "products_org_id_category_id_fkey", constraint_type: "f", definition: "FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, category_id)" },
            { schema_name: "public", table_name: "orders", constraint_name: "orders_pkey", constraint_type: "p", definition: "PRIMARY KEY (org_id, order_id)" },
            { schema_name: "public", table_name: "orders", constraint_name: "orders_org_id_customer_id_fkey", constraint_type: "f", definition: "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)" },
            { schema_name: "public", table_name: "order_items", constraint_name: "order_items_pkey", constraint_type: "p", definition: "PRIMARY KEY (org_id, order_id, product_id)" },
            { schema_name: "staging", table_name: "flat_sales", constraint_name: "flat_sales_pkey", constraint_type: "p", definition: "PRIMARY KEY (org_id, row_id)" },
          ].filter((row) => requestedSchemas.includes(row.schema_name));
          return { rows: constraints as unknown as T[] };
        }

        if (sql.startsWith("SELECT COUNT(*)::int AS row_count FROM")) {
          return { rows: [{ row_count: visible.length } as unknown as T] };
        }

        const completed = visible.filter((row) => row.status === "completed");

        if (sql.includes("AS month") && sql.includes("AS revenue")) {
          const byMonth = new Map<string, { orderIds: Set<string>; units: number; revenue: number }>();
          for (const row of completed) {
            const month = row.order_date.slice(0, 7);
            const entry = byMonth.get(month) ?? { orderIds: new Set(), units: 0, revenue: 0 };
            entry.orderIds.add(row.order_id);
            entry.units += row.quantity;
            entry.revenue += row.quantity * row.unit_price;
            byMonth.set(month, entry);
          }
          const out = [...byMonth.entries()].map(([month, v]) => ({
            month,
            order_count: v.orderIds.size,
            units_sold: v.units,
            revenue: Number(v.revenue.toFixed(2)),
          }));
          return { rows: out as unknown as T[] };
        }

        if (sql.includes("AS total_spend") && sql.includes("AS completed_orders")) {
          const byCust = new Map<string, { name: string; city: string; orderIds: Set<string>; spend: number }>();
          for (const row of completed) {
            const entry = byCust.get(row.customer_email) ?? {
              name: row.customer_name,
              city: row.customer_city,
              orderIds: new Set(),
              spend: 0,
            };
            entry.orderIds.add(row.order_id);
            entry.spend += row.quantity * row.unit_price;
            byCust.set(row.customer_email, entry);
          }
          const out = [...byCust.entries()].map(([email, v]) => ({
            customer_id: email,
            customer_name: v.name,
            city: v.city,
            completed_orders: v.orderIds.size,
            total_spend: Number(v.spend.toFixed(2)),
          }));
          return { rows: out as unknown as T[] };
        }

        if (sql.includes("HAVING COUNT(DISTINCT customer_city) > 1")) {
          const citiesByEmail = new Map<string, { name: string; cities: Set<string> }>();
          for (const row of visible) {
            const entry = citiesByEmail.get(row.customer_email) ?? {
              name: row.customer_name,
              cities: new Set<string>(),
            };
            entry.cities.add(row.customer_city);
            citiesByEmail.set(row.customer_email, entry);
          }
          const conflicts = [...citiesByEmail.entries()]
            .filter(([, v]) => v.cities.size > 1)
            .map(([email, v]) => ({
              customer_email: email,
              customer_name: v.name,
              distinct_cities: v.cities.size,
              cities_found: [...v.cities].sort().join(", "),
            }));
          return { rows: conflicts as unknown as T[] };
        }

        if (sql.includes("COUNT(DISTINCT customer_city)::int AS distinct_cities")) {
          const cities = new Set(visible.map((row) => row.customer_city));
          return {
            rows: [
              {
                distinct_cities: cities.size,
                total_rows: visible.length,
              } as unknown as T,
            ],
          };
        }

        if (sql.includes("FROM public.customers") && sql.includes("ORDER BY name ASC")) {
          const unique = new Map<string, { email: string; name: string; city: string }>();
          for (const row of visible) {
            unique.set(row.customer_email, {
              email: row.customer_email,
              name: row.customer_name,
              city: row.customer_city,
            });
          }
          return { rows: [...unique.values()] as unknown as T[] };
        }

        if (sql.includes("multi_product_cell_rows")) {
          const multi = visible.filter((row) => row.product_sku.includes(","));
          const singleRev = completed
            .filter((row) => !row.product_sku.includes(","))
            .reduce((sum, row) => sum + row.quantity * row.unit_price, 0);
          return {
            rows: [
              {
                total_flat_rows: visible.length,
                multi_product_cell_rows: multi.length,
                naive_single_cell_revenue: Number(singleRev.toFixed(2)),
              } as unknown as T,
            ],
          };
        }

        if (sql.includes("exact_completed_revenue")) {
          const rev = completed.reduce(
            (sum, row) => sum + row.quantity * row.unit_price,
            0,
          );
          return {
            rows: [
              {
                total_order_items: visible.length,
                exact_completed_revenue: Number(rev.toFixed(2)),
              } as unknown as T,
            ],
          };
        }

        if (sql.includes("oi.unit_price <> p.catalog_price")) {
          const drifted = completed.filter(
            (row) => row.unit_price !== row.catalog_price,
          );
          const out = drifted.map((row) => ({
            sku: row.product_sku,
            product_name: row.product_name,
            catalog_price: row.catalog_price,
            current_catalog_price: row.catalog_price,
            historical_unit_price: row.unit_price,
            min_sold_price: row.unit_price,
            max_sold_price: row.unit_price,
            affected_lines: 1,
            lines_with_historical_price: 1,
            actual_billed_revenue: Number((row.quantity * row.unit_price).toFixed(2)),
            overwritten_catalog_revenue: Number((row.quantity * row.catalog_price).toFixed(2)),
            billed_revenue: Number((row.quantity * row.unit_price).toFixed(2)),
            revenue_if_repriced: Number((row.quantity * row.catalog_price).toFixed(2)),
          }));
          return { rows: out as unknown as T[] };
        }

        const genericRows = completed.map((row) => ({
          sku: row.product_sku,
          product_name: row.product_name,
          category_name: row.category_name,
          tax_rate: row.tax_rate,
          city: row.customer_city,
          status: row.status,
          order_count: 1,
          units_sold: row.quantity,
          revenue: Number((row.quantity * row.unit_price).toFixed(2)),
        }));
        return { rows: genericRows as unknown as T[] };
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
});

describe("learn-mcp-step-05 OAuth, relational tools, and tenant isolation", () => {
  it("returns 401 with RFC 9728 metadata when unauthenticated and serves hardened auth pages", async () => {
    const unauth = await callMcp(1, "tools/list");
    expect(unauth.status).toBe(401);
    const challenge = unauth.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );

    const prmRes = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe(MCP_RESOURCE);
    expect(prm.authorization_servers).toEqual([BASE_URL]);

    const healthRes = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      service: "learn-mcp-step-05",
    });

    const loginRes = await exports.default.fetch(`${BASE_URL}/login`);
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(await loginRes.text()).toContain("Stockroom Sales Assistant");
  });

  it("exposes strictly read-only sales tools without orgId/userId/sql inputs and enforces cross-tenant and role isolation", async () => {
    const clientId = await registerPublicClient("Vitest Step 05 Client");

    const userA = await completeOAuthForNewUser({
      clientId,
      name: "Amina Owner",
      email: "amina-s5@company-a.example",
      password: "Password123!",
    });

    const userB = await completeOAuthForNewUser({
      clientId,
      name: "Bilal Owner",
      email: "bilal-s5@company-b.example",
      password: "Password123!",
    });

    const userCMember = await completeOAuthForNewUser({
      clientId,
      name: "Cyrus Member",
      email: "cyrus-s5@company-a.example",
      password: "Password123!",
      existingOrgId: userA.orgId,
      existingRole: "member",
    });

    expect(userA.orgId).not.toBe(userB.orgId);
    expect(userCMember.orgId).toBe(userA.orgId);

    const auditLog: Array<{
      tenantId: string;
      userId: string;
      sql: string;
      params: readonly unknown[];
    }> = [];

    const simulatedRecords: SimulatedOrderRecord[] = [
      {
        org_id: userA.orgId,
        order_id: "ORD-A1",
        customer_name: "Karachi Foods",
        customer_email: "orders@karachifoods.pk",
        customer_city: "Hyderabad",
        category_name: "Grains",
        tax_rate: 5,
        product_sku: "SKU-RICE-25",
        product_name: "Basmati Rice 25kg",
        catalog_price: 46,
        unit_price: 42,
        quantity: 10,
        order_date: "2025-01-10",
        status: "completed",
      },
      {
        org_id: userA.orgId,
        order_id: "ORD-A2",
        customer_name: "Karachi Foods",
        customer_email: "orders@karachifoods.pk",
        customer_city: "Karachi",
        category_name: "Grains",
        tax_rate: 5,
        product_sku: "SKU-RICE-25, SKU-FLOUR-20",
        product_name: "Basmati Rice 25kg, Whole Wheat Flour 20kg",
        catalog_price: 46,
        unit_price: 46,
        quantity: 5,
        order_date: "2025-08-12",
        status: "completed",
      },
      {
        org_id: userB.orgId,
        order_id: "ORD-B1",
        customer_name: "Faisalabad Traders",
        customer_email: "buy@faisalabadtraders.pk",
        customer_city: "Faisalabad",
        category_name: "Spices",
        tax_rate: 10,
        product_sku: "SKU-SAFFRON-50G",
        product_name: "Kashmiri Saffron 50g",
        catalog_price: 125,
        unit_price: 125,
        quantity: 3,
        order_date: "2025-05-15",
        status: "completed",
      },
    ];

    setTestTenantRunner(createRlsSimulatedRunner(simulatedRecords, auditLog));

    const toolsRes = await callMcp<ListToolsPayload>(
      10,
      "tools/list",
      {},
      userA.accessToken,
    );
    expect(toolsRes.status).toBe(200);
    const tools = toolsRes.body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_company_members",
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("userId");
      expect(props).not.toContain("sql");
      expect(props).not.toContain("query");
    }

    const schemaA = await callMcp<CallToolPayload>(
      11,
      "tools/call",
      { name: "describe_schema", arguments: { schema: "all" } },
      userA.accessToken,
    );
    expect(schemaA.body.result?.isError).toBeFalsy();
    const schemaPayloadA = schemaA.body.result?.structuredContent as {
      orgId: string;
      tables: Array<{ table: string; rlsEnabled: boolean; rlsForced: boolean; rowCount: number }>;
    };
    expect(schemaPayloadA.orgId).toBe(userA.orgId);
    expect(schemaPayloadA.tables).toHaveLength(6);
    for (const tbl of schemaPayloadA.tables) {
      expect(tbl.rlsEnabled).toBe(true);
      expect(tbl.rlsForced).toBe(true);
      expect(tbl.rowCount).toBe(2);
    }

    const schemaB = await callMcp<CallToolPayload>(
      12,
      "tools/call",
      { name: "describe_schema", arguments: { schema: "public" } },
      userB.accessToken,
    );
    const schemaPayloadB = schemaB.body.result?.structuredContent as {
      orgId: string;
      tables: Array<{ rowCount: number }>;
    };
    expect(schemaPayloadB.orgId).toBe(userB.orgId);
    expect(schemaPayloadB.tables).toHaveLength(5);
    expect(schemaPayloadB.tables[0]?.rowCount).toBe(1);

    const bestA = await callMcp<CallToolPayload>(
      13,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "best_customers", limit: 5 },
      },
      userA.accessToken,
    );
    expect(bestA.body.result?.isError).toBeFalsy();
    const bestTextA = bestA.body.result?.content[0]?.text ?? "";
    expect(bestTextA).toContain("Karachi Foods");
    expect(bestTextA).not.toContain("Faisalabad Traders");

    const bestB = await callMcp<CallToolPayload>(
      14,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "best_customers", limit: 5 },
      },
      userB.accessToken,
    );
    expect(bestB.body.result?.isError).toBeFalsy();
    const bestTextB = bestB.body.result?.content[0]?.text ?? "";
    expect(bestTextB).toContain("Faisalabad Traders");
    expect(bestTextB).not.toContain("Karachi Foods");

    let rpcId = 20;
    for (const question of BUSINESS_QUESTIONS) {
      const res = await callMcp<CallToolPayload>(
        rpcId++,
        "tools/call",
        { name: "answer_business_question", arguments: { question } },
        userA.accessToken,
      );
      expect(res.status).toBe(200);
      expect(res.body.result?.isError).toBeFalsy();
    }

    for (const comparison of DESIGN_COMPARISONS) {
      const res = await callMcp<CallToolPayload>(
        rpcId++,
        "tools/call",
        { name: "compare_designs", arguments: { comparison } },
        userA.accessToken,
      );
      expect(res.status).toBe(200);
      expect(res.body.result?.isError).toBeFalsy();
    }

    const cityCompareA = await callMcp<CallToolPayload>(
      50,
      "tools/call",
      { name: "compare_designs", arguments: { comparison: "customer_cities" } },
      userA.accessToken,
    );
    const cityPayloadA = cityCompareA.body.result?.structuredContent as {
      anomaliesDetected: number;
      flatSummary: { conflictingCustomers: Array<{ cities_found: string }> };
    };
    expect(cityPayloadA.anomaliesDetected).toBe(1);
    expect(cityPayloadA.flatSummary.conflictingCustomers[0]?.cities_found).toBe(
      "Hyderabad, Karachi",
    );

    const cityCompareB = await callMcp<CallToolPayload>(
      51,
      "tools/call",
      { name: "compare_designs", arguments: { comparison: "customer_cities" } },
      userB.accessToken,
    );
    const cityPayloadB = cityCompareB.body.result?.structuredContent as {
      anomaliesDetected: number;
    };
    expect(cityPayloadB.anomaliesDetected).toBe(0);

    const invalidQuestion = await callMcp<CallToolPayload>(
      52,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "SELECT * FROM orders" },
      },
      userA.accessToken,
    );
    expect(invalidQuestion.body.error || invalidQuestion.body.result?.isError).toBeTruthy();

    const memberForbidden = await callMcp<CallToolPayload>(
      53,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      userCMember.accessToken,
    );
    expect(memberForbidden.body.result?.isError).toBe(true);
    expect(memberForbidden.body.result?.content[0]?.text).toContain("403");

    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(userCMember.orgId, userCMember.userId)
      .run();

    const removedCall = await callMcp(
      54,
      "tools/list",
      {},
      userCMember.accessToken,
    );
    expect(removedCall.status).toBe(403);

    expect(auditLog.length).toBeGreaterThan(10);
    for (const entry of auditLog) {
      expect([userA.orgId, userB.orgId]).toContain(entry.tenantId);
    }

    setTestTenantRunner(null);
    const missingDbCall = await callMcp<CallToolPayload>(
      55,
      "tools/call",
      { name: "describe_schema", arguments: {} },
      userA.accessToken,
    );
    expect(missingDbCall.body.result?.isError).toBe(true);
    expect(missingDbCall.body.result?.content[0]?.text).toContain("DATABASE_URL");
  });

  it("enforces fail-closed validation in forTenant and blocks SSRF targets in CIMD transport", async () => {
    await expect(
      forTenant(
        undefined,
        { orgId: "org_a", userId: "usr_a", role: "owner" },
        async () => "unreachable",
      ),
    ).rejects.toThrow(/DATABASE_URL/);

    await expect(
      forTenant(
        "postgresql://user:pass@example.neon.tech/neondb",
        { orgId: "", userId: "usr_a", role: "owner" },
        async () => "unreachable",
      ),
    ).rejects.toThrow(/Verified caller identity/);

    expect(isPublicRoutableHostname("claude.ai")).toBe(true);
    expect(isPublicRoutableHostname("127.0.0.1")).toBe(false);
    expect(isPublicRoutableHostname("169.254.169.254")).toBe(false);

    await expect(
      workerFetchClientMetadataResource("http://claude.ai/client.json"),
    ).rejects.toThrow(/HTTPS/);
    await expect(
      workerFetchClientMetadataResource("https://169.254.169.254/latest/meta-data"),
    ).rejects.toThrow(/public routable/);

    const spoofedRequest = new Request("https://evil.example.com/mcp", {
      headers: { Host: "evil.example.com" },
    });
    expect(
      resolveOrigin(
        spoofedRequest,
        "https://learn-mcp-step-05.ikhansahab23.workers.dev",
      ),
    ).toBe("https://learn-mcp-step-05.ikhansahab23.workers.dev");
  });
});
