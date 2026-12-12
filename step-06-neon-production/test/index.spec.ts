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
  resolveDbConnection,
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

interface SimCustomer {
  org_id: string;
  customer_id: string;
  name: string;
  email: string;
  city: string;
}

interface SimProduct {
  org_id: string;
  product_id: string;
  sku: string;
  name: string;
  category_name: string;
  tax_rate: number;
  catalog_price: number;
  is_active: boolean;
}

interface SimOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: "completed" | "pending" | "cancelled";
}

interface SimOrderItem {
  org_id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface SimStore {
  customers: SimCustomer[];
  products: SimProduct[];
  orders: SimOrder[];
  orderItems: SimOrderItem[];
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

function createTransactionalRlsSimulator(
  store: SimStore,
  auditLog: Array<{
    tenantId: string;
    userId: string;
    mode: string;
    sql: string;
  }>,
): TenantTransactionRunner {
  return async (caller, fn, mode = "read_only") => {
    const activeOrg = caller.orgId;
    const pendingOrders: SimOrder[] = [];
    const pendingItems: SimOrderItem[] = [];

    const tx: SqlExecutor = {
      async query<T extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        auditLog.push({
          tenantId: activeOrg,
          userId: caller.userId,
          mode,
          sql,
        });

        const visibleCustomers = store.customers.filter(
          (c) => c.org_id === activeOrg,
        );
        const visibleProducts = store.products.filter(
          (p) => p.org_id === activeOrg,
        );
        const visibleOrders = [...store.orders, ...pendingOrders].filter(
          (o) => o.org_id === activeOrg,
        );
        const visibleItems = [...store.orderItems, ...pendingItems].filter(
          (i) => i.org_id === activeOrg,
        );

        if (sql.includes("INSERT INTO public.orders")) {
          if (mode !== "read_write") {
            throw new Error("cannot execute INSERT in a read-only transaction");
          }
          const [orgId, orderId, customerId, orderDate, status] = params as [
            string,
            string,
            string,
            string,
            "completed" | "pending" | "cancelled",
          ];
          if (orgId !== activeOrg) {
            throw new Error("new row violates row-level security policy");
          }
          pendingOrders.push({
            org_id: orgId,
            order_id: orderId,
            customer_id: customerId,
            order_date: orderDate,
            status,
          });
          return { rows: [] as T[] };
        }

        if (sql.includes("INSERT INTO public.order_items")) {
          if (mode !== "read_write") {
            throw new Error("cannot execute INSERT in a read-only transaction");
          }
          const [orgId, orderId, productId, quantity, unitPrice] = params as [
            string,
            string,
            string,
            number,
            string | number,
          ];
          if (orgId !== activeOrg) {
            throw new Error("new row violates row-level security policy");
          }
          pendingItems.push({
            org_id: orgId,
            order_id: orderId,
            product_id: productId,
            quantity: Number(quantity),
            unit_price: Number(unitPrice),
          });
          return { rows: [] as T[] };
        }

        if (
          sql.includes("SELECT customer_id, name") &&
          sql.includes("FROM public.customers")
        ) {
          const customerId = params[1] as string;
          const found = visibleCustomers.filter(
            (c) => c.customer_id === customerId,
          );
          return { rows: found as unknown as T[] };
        }

        if (
          sql.includes("SELECT product_id, sku, name, catalog_price") &&
          sql.includes("FROM public.products")
        ) {
          const ids = new Set(params[1] as string[]);
          const found = visibleProducts
            .filter((p) => ids.has(p.product_id))
            .map((p) => ({
              product_id: p.product_id,
              sku: p.sku,
              name: p.name,
              catalog_price: p.catalog_price.toFixed(2),
              is_active: p.is_active,
            }));
          return { rows: found as unknown as T[] };
        }

        if (sql.includes("AS item_count") && sql.includes("AS order_total")) {
          const limit = Number(params[params.length - 1]);
          let rows = visibleOrders.map((o) => {
            const cust = visibleCustomers.find(
              (c) => c.customer_id === o.customer_id,
            )!;
            const items = visibleItems.filter((i) => i.order_id === o.order_id);
            const totalUnits = items.reduce((s, i) => s + i.quantity, 0);
            const orderTotal = Number(
              items.reduce((s, i) => s + i.quantity * i.unit_price, 0).toFixed(2),
            );
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              status: o.status,
              customer_id: cust.customer_id,
              customer_name: cust.name,
              customer_city: cust.city,
              item_count: items.length,
              total_units: totalUnits,
              order_total: orderTotal,
              items,
            };
          });

          const matchParam = (pattern: RegExp): unknown => {
            const m = sql.match(pattern);
            if (!m) {
              return undefined;
            }
            return params[Number(m[1]) - 1];
          };

          const startDate = matchParam(/o\.order_date >= \$(\d+)/) as
            | string
            | undefined;
          const endDate = matchParam(/o\.order_date <= \$(\d+)/) as
            | string
            | undefined;
          const customerId = matchParam(/o\.customer_id = \$(\d+)/) as
            | string
            | undefined;
          const status = matchParam(/o\.status = \$(\d+)/) as string | undefined;
          const cursorMatch = sql.match(
            /o\.order_date < \$(\d+)::date OR \(o\.order_date = \$\d+::date AND o\.order_id < \$(\d+)\)/,
          );

          if (startDate) {
            rows = rows.filter((r) => r.order_date >= startDate);
          }
          if (endDate) {
            rows = rows.filter((r) => r.order_date <= endDate);
          }
          if (customerId) {
            rows = rows.filter((r) => r.customer_id === customerId);
          }
          if (status) {
            rows = rows.filter((r) => r.status === status);
          }
          if (cursorMatch) {
            const cDate = params[Number(cursorMatch[1]) - 1] as string;
            const cId = params[Number(cursorMatch[2]) - 1] as string;
            rows = rows.filter(
              (r) =>
                r.order_date < cDate ||
                (r.order_date === cDate && r.order_id < cId),
            );
          }

          rows.sort((a, b) => {
            if (a.order_date !== b.order_date) {
              return b.order_date.localeCompare(a.order_date);
            }
            return b.order_id.localeCompare(a.order_id);
          });

          return { rows: rows.slice(0, limit) as unknown as T[] };
        }

        if (
          sql.includes("COUNT(DISTINCT o.order_id)::int AS order_count") &&
          !sql.includes("GROUP BY")
        ) {
          const status = params[1] as string;
          const matchingOrders = visibleOrders.filter(
            (o) => o.status === status,
          );
          const orderIds = new Set(matchingOrders.map((o) => o.order_id));
          const items = visibleItems.filter((i) => orderIds.has(i.order_id));
          const units = items.reduce((s, i) => s + i.quantity, 0);
          const rev = Number(
            items.reduce((s, i) => s + i.quantity * i.unit_price, 0).toFixed(2),
          );
          return {
            rows: [
              {
                order_count: matchingOrders.length,
                units_sold: units,
                revenue: rev,
              } as unknown as T,
            ],
          };
        }

        if (sql.includes("AS month") && sql.includes("AS revenue")) {
          const status =
            params.length >= 2 && typeof params[1] === "string"
              ? params[1]
              : "completed";
          const byMonth = new Map<
            string,
            { orderIds: Set<string>; units: number; revenue: number }
          >();
          for (const o of visibleOrders.filter((row) => row.status === status)) {
            const month = o.order_date.slice(0, 7);
            const items = visibleItems.filter((i) => i.order_id === o.order_id);
            const entry = byMonth.get(month) ?? {
              orderIds: new Set(),
              units: 0,
              revenue: 0,
            };
            entry.orderIds.add(o.order_id);
            for (const item of items) {
              entry.units += item.quantity;
              entry.revenue += item.quantity * item.unit_price;
            }
            byMonth.set(month, entry);
          }
          return {
            rows: [...byMonth.entries()].map(([month, v]) => ({
              month,
              order_count: v.orderIds.size,
              units_sold: v.units,
              revenue: Number(v.revenue.toFixed(2)),
            })) as unknown as T[],
          };
        }

        if (sql.includes("p.catalog_price::float8 AS catalog_price")) {
          const status = params[1] as string;
          const validIds = new Set(
            visibleOrders
              .filter((o) => o.status === status)
              .map((o) => o.order_id),
          );
          const byProd = new Map<
            string,
            {
              product: SimProduct;
              orderIds: Set<string>;
              units: number;
              revenue: number;
            }
          >();
          for (const item of visibleItems.filter((i) =>
            validIds.has(i.order_id),
          )) {
            const prod = visibleProducts.find(
              (p) => p.product_id === item.product_id,
            )!;
            const entry = byProd.get(prod.product_id) ?? {
              product: prod,
              orderIds: new Set(),
              units: 0,
              revenue: 0,
            };
            entry.orderIds.add(item.order_id);
            entry.units += item.quantity;
            entry.revenue += item.quantity * item.unit_price;
            byProd.set(prod.product_id, entry);
          }
          return {
            rows: [...byProd.values()].map((v) => ({
              product_id: v.product.product_id,
              sku: v.product.sku,
              product_name: v.product.name,
              category_name: v.product.category_name,
              catalog_price: v.product.catalog_price,
              order_count: v.orderIds.size,
              units_sold: v.units,
              revenue: Number(v.revenue.toFixed(2)),
            })) as unknown as T[],
          };
        }

        if (sql.includes("FROM pg_class c")) {
          const requestedSchemas = (params[0] as string[]) ?? [
            "public",
            "staging",
          ];
          const allTables = [
            {
              schema_name: "public",
              table_name: "categories",
              rls_enabled: true,
              rls_forced: true,
            },
            {
              schema_name: "public",
              table_name: "customers",
              rls_enabled: true,
              rls_forced: true,
            },
            {
              schema_name: "public",
              table_name: "order_items",
              rls_enabled: true,
              rls_forced: true,
            },
            {
              schema_name: "public",
              table_name: "orders",
              rls_enabled: true,
              rls_forced: true,
            },
            {
              schema_name: "public",
              table_name: "products",
              rls_enabled: true,
              rls_forced: true,
            },
            {
              schema_name: "staging",
              table_name: "flat_sales",
              rls_enabled: true,
              rls_forced: true,
            },
          ].filter((row) => requestedSchemas.includes(row.schema_name));
          return { rows: allTables as unknown as T[] };
        }

        if (
          sql.includes("FROM information_schema.columns") ||
          sql.includes("FROM pg_constraint con")
        ) {
          return { rows: [] as T[] };
        }

        if (sql.startsWith("SELECT COUNT(*)::int AS row_count FROM")) {
          return { rows: [{ row_count: visibleOrders.length } as unknown as T] };
        }

        return { rows: [] as T[] };
      },
    };

    const output = await fn(tx);
    store.orders.push(...pendingOrders);
    store.orderItems.push(...pendingItems);
    return output;
  };
}

beforeAll(async () => {
  const testEnv = env as unknown as TestEnv;
  await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
});

afterEach(() => {
  setTestTenantRunner(null);
});

describe("learn-mcp-step-06 Hyperdrive health, OAuth, production tools, and isolation", () => {
  it("reports hyperdrive transport and disabled query caching on /health and 401 RFC 9728 on /mcp", async () => {
    const healthRes = await exports.default.fetch(`${BASE_URL}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      status: "ok",
      service: "learn-mcp-step-06",
      dbTransport: "hyperdrive",
      queryCaching: "disabled",
    });

    expect(
      resolveDbConnection({
        DATABASE_URL: "postgresql://stockroom_app:pass@dev-host/neondb",
      }).transport,
    ).toBe("local_dev_direct");
    expect(resolveDbConnection({}).transport).toBe("unconfigured");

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
  });

  it("registers production tools with exact annotations, cursor pagination, transactional writes, and cross-tenant isolation", async () => {
    const clientId = await registerPublicClient("Vitest Step 06 Client");

    const userA = await completeOAuthForNewUser({
      clientId,
      name: "Amina Owner",
      email: "amina-s6@company-a.example",
      password: "Password123!",
    });

    const userB = await completeOAuthForNewUser({
      clientId,
      name: "Bilal Owner",
      email: "bilal-s6@company-b.example",
      password: "Password123!",
    });

    const userCMember = await completeOAuthForNewUser({
      clientId,
      name: "Cyrus Member",
      email: "cyrus-s6@company-a.example",
      password: "Password123!",
      existingOrgId: userA.orgId,
      existingRole: "member",
    });

    expect(userA.orgId).not.toBe(userB.orgId);
    expect(userCMember.orgId).toBe(userA.orgId);

    const store: SimStore = {
      customers: [
        {
          org_id: userA.orgId,
          customer_id: "cust_a1",
          name: "Karachi Foods",
          email: "orders@karachifoods.pk",
          city: "Karachi",
        },
        {
          org_id: userB.orgId,
          customer_id: "cust_b1",
          name: "Lahore Mart",
          email: "buy@lahoremart.pk",
          city: "Lahore",
        },
      ],
      products: [
        {
          org_id: userA.orgId,
          product_id: "prod_a1",
          sku: "SKU-RICE-25",
          name: "Basmati Rice 25kg",
          category_name: "Grains",
          tax_rate: 5,
          catalog_price: 46,
          is_active: true,
        },
        {
          org_id: userA.orgId,
          product_id: "prod_a2",
          sku: "SKU-FLOUR-20",
          name: "Whole Wheat Flour 20kg",
          category_name: "Grains",
          tax_rate: 5,
          catalog_price: 18.5,
          is_active: true,
        },
        {
          org_id: userB.orgId,
          product_id: "prod_b1",
          sku: "SKU-SAFFRON-50G",
          name: "Kashmiri Saffron 50g",
          category_name: "Spices",
          tax_rate: 10,
          catalog_price: 125,
          is_active: true,
        },
      ],
      orders: [
        {
          org_id: userA.orgId,
          order_id: "ORD-A03",
          customer_id: "cust_a1",
          order_date: "2025-09-15",
          status: "completed",
        },
        {
          org_id: userA.orgId,
          order_id: "ORD-A02",
          customer_id: "cust_a1",
          order_date: "2025-06-10",
          status: "completed",
        },
        {
          org_id: userA.orgId,
          order_id: "ORD-A01",
          customer_id: "cust_a1",
          order_date: "2025-03-01",
          status: "pending",
        },
        {
          org_id: userB.orgId,
          order_id: "ORD-B01",
          customer_id: "cust_b1",
          order_date: "2025-05-05",
          status: "completed",
        },
      ],
      orderItems: [
        {
          org_id: userA.orgId,
          order_id: "ORD-A03",
          product_id: "prod_a1",
          quantity: 4,
          unit_price: 46,
        },
        {
          org_id: userA.orgId,
          order_id: "ORD-A02",
          product_id: "prod_a1",
          quantity: 10,
          unit_price: 42,
        },
        {
          org_id: userA.orgId,
          order_id: "ORD-A01",
          product_id: "prod_a2",
          quantity: 2,
          unit_price: 18.5,
        },
        {
          org_id: userB.orgId,
          order_id: "ORD-B01",
          product_id: "prod_b1",
          quantity: 3,
          unit_price: 125,
        },
      ],
    };

    const auditLog: Array<{
      tenantId: string;
      userId: string;
      mode: string;
      sql: string;
    }> = [];
    setTestTenantRunner(createTransactionalRlsSimulator(store, auditLog));

    const toolsRes = await callMcp<ListToolsPayload>(
      10,
      "tools/list",
      {},
      userA.accessToken,
    );
    expect(toolsRes.status).toBe(200);
    const tools = toolsRes.body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_orders",
      "get_sales_summary",
      "create_order",
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_company_members",
    ]);

    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("userId");
      if (tool.name === "create_order") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        });
      } else {
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.annotations?.destructiveHint).toBe(false);
      }
    }

    const page1 = await callMcp<CallToolPayload>(
      11,
      "tools/call",
      { name: "list_orders", arguments: { limit: 2 } },
      userA.accessToken,
    );
    expect(page1.body.result?.isError).toBeFalsy();
    const p1Data = page1.body.result?.structuredContent as {
      orders: Array<{ orderId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(p1Data.orders.map((o) => o.orderId)).toEqual(["ORD-A03", "ORD-A02"]);
    expect(p1Data.hasMore).toBe(true);
    expect(p1Data.nextCursor).toBeTruthy();

    const page2 = await callMcp<CallToolPayload>(
      12,
      "tools/call",
      { name: "list_orders", arguments: { limit: 2, cursor: p1Data.nextCursor } },
      userA.accessToken,
    );
    expect(page2.body.result?.isError).toBeFalsy();
    const p2Data = page2.body.result?.structuredContent as {
      orders: Array<{ orderId: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(p2Data.orders.map((o) => o.orderId)).toEqual(["ORD-A01"]);
    expect(p2Data.hasMore).toBe(false);
    expect(p2Data.nextCursor).toBeNull();

    const crossCursor = await callMcp<CallToolPayload>(
      13,
      "tools/call",
      { name: "list_orders", arguments: { cursor: p1Data.nextCursor } },
      userB.accessToken,
    );
    expect(crossCursor.body.result?.isError).toBe(true);
    expect(crossCursor.body.result?.content[0]?.text).toBe(
      "Invalid pagination cursor. Omit cursor to start from the first page.",
    );

    const summaryProd = await callMcp<CallToolPayload>(
      14,
      "tools/call",
      { name: "get_sales_summary", arguments: { groupBy: "product" } },
      userA.accessToken,
    );
    expect(summaryProd.body.result?.isError).toBeFalsy();
    const summaryData = summaryProd.body.result?.structuredContent as {
      totals: { orderCount: number; revenue: number };
      groups: Array<{ product_id: string; catalog_price: number }>;
    };
    expect(summaryData.totals.orderCount).toBe(2);
    expect(summaryData.totals.revenue).toBe(604);
    expect(summaryData.groups[0]?.product_id).toBe("prod_a1");

    const created = await callMcp<CallToolPayload>(
      15,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_a1",
          orderDate: "2025-11-20",
          status: "completed",
          items: [
            { productId: "prod_a1", quantity: 2 },
            { productId: "prod_a2", quantity: 4 },
          ],
        },
      },
      userA.accessToken,
    );
    expect(created.body.result?.isError).toBeFalsy();
    const createdData = created.body.result?.structuredContent as {
      orderId: string;
      orderTotal: number;
      items: Array<{ unitPrice: number }>;
    };
    expect(createdData.orderId).toMatch(/^ORD-/);
    expect(createdData.items[0]?.unitPrice).toBe(46);
    expect(createdData.items[1]?.unitPrice).toBe(18.5);
    expect(createdData.orderTotal).toBe(166);

    const crossCustErr = await callMcp<CallToolPayload>(
      16,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_a1",
          items: [{ productId: "prod_b1", quantity: 1 }],
        },
      },
      userB.accessToken,
    );
    const missingCustErr = await callMcp<CallToolPayload>(
      17,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_nonexistent",
          items: [{ productId: "prod_b1", quantity: 1 }],
        },
      },
      userB.accessToken,
    );
    expect(crossCustErr.body.result?.isError).toBe(true);
    expect(missingCustErr.body.result?.isError).toBe(true);
    expect(crossCustErr.body.result?.content[0]?.text).toBe(
      "Customer not found.",
    );
    expect(missingCustErr.body.result?.content[0]?.text).toBe(
      crossCustErr.body.result?.content[0]?.text,
    );

    const crossProdErr = await callMcp<CallToolPayload>(
      18,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_b1",
          items: [{ productId: "prod_a1", quantity: 1 }],
        },
      },
      userB.accessToken,
    );
    const missingProdErr = await callMcp<CallToolPayload>(
      19,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_b1",
          items: [{ productId: "prod_nonexistent", quantity: 1 }],
        },
      },
      userB.accessToken,
    );
    expect(crossProdErr.body.result?.content[0]?.text).toBe("Product not found.");
    expect(missingProdErr.body.result?.content[0]?.text).toBe(
      crossProdErr.body.result?.content[0]?.text,
    );

    const dupItemsErr = await callMcp<CallToolPayload>(
      20,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_a1",
          items: [
            { productId: "prod_a1", quantity: 1 },
            { productId: "prod_a1", quantity: 2 },
          ],
        },
      },
      userA.accessToken,
    );
    expect(dupItemsErr.body.result?.isError).toBe(true);
    expect(dupItemsErr.body.result?.content[0]?.text).toContain("Duplicate");

    const invalidDateRange = await callMcp<CallToolPayload>(
      21,
      "tools/call",
      {
        name: "list_orders",
        arguments: {
          startDate: "2025-12-01",
          endDate: "2025-01-01",
        },
      },
      userA.accessToken,
    );
    expect(invalidDateRange.body.result?.isError).toBe(true);
    expect(invalidDateRange.body.result?.content[0]?.text).toContain(
      "startDate",
    );

    const memberForbidden = await callMcp<CallToolPayload>(
      22,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      userCMember.accessToken,
    );
    expect(memberForbidden.body.result?.isError).toBe(true);
    expect(memberForbidden.body.result?.content[0]?.text).toContain("403");

    expect(BUSINESS_QUESTIONS).toHaveLength(10);
    expect(DESIGN_COMPARISONS).toHaveLength(4);
    expect(auditLog.some((e) => e.mode === "read_write")).toBe(true);
    expect(auditLog.some((e) => e.mode === "read_only")).toBe(true);
  });

  it("preserves CIMD SSRF guards and rejects forTenant without database config", async () => {
    expect(isPublicRoutableHostname("127.0.0.1")).toBe(false);
    expect(isPublicRoutableHostname("169.254.169.254")).toBe(false);
    expect(isPublicRoutableHostname("client.example.com")).toBe(true);
    expect(resolveOrigin(new Request("https://example.workers.dev/mcp"))).toBe(
      "https://example.workers.dev",
    );

    await expect(
      workerFetchClientMetadataResource("http://client.example.com/meta.json"),
    ).rejects.toThrow("HTTPS");

    await expect(
      forTenant(
        {
          connectionString: "",
          caller: { orgId: "org_x", userId: "usr_x", role: "owner" },
        },
        async () => "unreachable",
      ),
    ).rejects.toThrow("Database connection is not configured");
  });
});
