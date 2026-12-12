import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  setTestTenantRoutingLookup,
  setTestTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "../../src/db";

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
  description?: string;
  inputSchema: {
    properties?: Record<string, unknown>;
  };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  _meta?: {
    ui?: {
      resourceUri?: string;
    };
    "ui/resourceUri"?: string;
  };
}

interface ResourceDefinition {
  uri: string;
  name: string;
  mimeType?: string;
  _meta?: {
    ui?: {
      prefersBorder?: boolean;
      csp?: {
        connectDomains?: string[];
        resourceDomains?: string[];
        frameDomains?: string[];
        baseUriDomains?: string[];
      };
    };
  };
}

interface CallToolPayload {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface ReadResourcePayload {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
    _meta?: {
      ui?: {
        prefersBorder?: boolean;
        csp?: {
          connectDomains?: string[];
          resourceDomains?: string[];
          frameDomains?: string[];
          baseUriDomains?: string[];
        };
      };
    };
  }>;
}

interface TokenBundle {
  accessToken: string;
  userId: string;
  orgId: string;
  email: string;
}

interface SimStore {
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
  return response.headers
    .getSetCookie()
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
  const loginQuery = extractSignedOAuthQuery(authzRes.headers.get("location")!);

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
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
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
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: ["text/html;profile=mcp-app"],
              },
            },
          },
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest-widget-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, body };
}

function createWidgetTestRunner(store: SimStore): TenantTransactionRunner {
  return async (tenant, fn, mode = "read_only") => {
    const activeOrg = tenant.orgId;
    const tx: SqlExecutor = {
      async query<T extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        const customers = store.customers.filter((c) => c.org_id === activeOrg);
        const products = store.products.filter((p) => p.org_id === activeOrg);
        const orders = store.orders.filter((o) => o.org_id === activeOrg);
        const items = store.orderItems.filter((i) => i.org_id === activeOrg);

        if (sql.includes("FROM public.company_settings")) {
          const row = store.settings.get(activeOrg);
          return { rows: (row ? [row] : []) as unknown as T[] };
        }

        if (
          sql.includes("SELECT customer_id") &&
          sql.includes("FROM public.customers") &&
          sql.includes("AND customer_id = $2")
        ) {
          const targetId = params[1] as string;
          const found = customers
            .filter((c) => c.customer_id === targetId)
            .map((c) => ({ customer_id: c.customer_id, name: c.name }));
          return { rows: found as unknown as T[] };
        }

        if (
          sql.includes("SELECT customer_id, name, city") &&
          sql.includes("FROM public.customers")
        ) {
          return {
            rows: customers
              .slice()
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((c) => ({
                customer_id: c.customer_id,
                name: c.name,
                city: c.city,
              })) as unknown as T[],
          };
        }

        if (
          sql.includes("FROM public.products p") &&
          sql.includes("p.is_active = true")
        ) {
          return {
            rows: products
              .filter((p) => p.is_active)
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((p) => ({
                product_id: p.product_id,
                sku: p.sku,
                name: p.name,
                category_name: p.category_name,
                catalog_price: p.catalog_price,
              })) as unknown as T[],
          };
        }

        if (
          sql.includes("FROM public.products") &&
          sql.includes("product_id = ANY($2::text[])")
        ) {
          const ids = params[1] as string[];
          return {
            rows: products
              .filter((p) => ids.includes(p.product_id))
              .map((p) => ({
                product_id: p.product_id,
                sku: p.sku,
                name: p.name,
                catalog_price: String(p.catalog_price),
                is_active: p.is_active,
              })) as unknown as T[],
          };
        }

        if (sql.includes("INSERT INTO public.orders")) {
          if (mode !== "read_write") {
            throw new Error("read-only transaction");
          }
          const [orgId, orderId, customerId, orderDate, status] = params as [
            string,
            string,
            string,
            string,
            "pending" | "completed",
          ];
          if (orgId !== activeOrg) {
            throw new Error("RLS violation");
          }
          store.orders.push({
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
            throw new Error("read-only transaction");
          }
          const [orgId, orderId, productId, quantity, unitPrice] = params as [
            string,
            string,
            string,
            number,
            string,
          ];
          if (orgId !== activeOrg) {
            throw new Error("RLS violation");
          }
          store.orderItems.push({
            org_id: orgId,
            order_id: orderId,
            product_id: productId,
            quantity: Number(quantity),
            unit_price: Number(unitPrice),
          });
          return { rows: [] as T[] };
        }

        if (sql.includes("AS item_count") && sql.includes("AS order_total")) {
          const rows = orders.map((o) => {
            const cust = customers.find((c) => c.customer_id === o.customer_id)!;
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

        if (
          sql.includes("FROM public.orders o") &&
          sql.includes("AND o.order_id = $2")
        ) {
          const targetId = params[1] as string;
          const found = orders
            .filter((o) => o.order_id === targetId)
            .map((o) => {
              const cust = customers.find((c) => c.customer_id === o.customer_id)!;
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

        if (sql.includes("COUNT(DISTINCT o.order_id)::int AS order_count")) {
          const status = params[1] as string;
          const matchingOrders = orders.filter((o) => o.status === status);
          const matchingIds = new Set(matchingOrders.map((o) => o.order_id));
          const matchingItems = items.filter((i) => matchingIds.has(i.order_id));

          if (sql.includes("AS revenue") && !sql.includes("GROUP BY")) {
            return {
              rows: [
                {
                  order_count: matchingOrders.length,
                  units_sold: matchingItems.reduce((s, i) => s + i.quantity, 0),
                  revenue: matchingItems.reduce(
                    (s, i) => s + i.quantity * i.unit_price,
                    0,
                  ),
                },
              ] as unknown as T[],
            };
          }

          if (sql.includes("date_trunc('month'")) {
            const byMonth = new Map<
              string,
              { orders: Set<string>; units: number; revenue: number }
            >();
            for (const o of matchingOrders) {
              const month = o.order_date.slice(0, 7);
              const entry = byMonth.get(month) ?? {
                orders: new Set<string>(),
                units: 0,
                revenue: 0,
              };
              entry.orders.add(o.order_id);
              for (const line of matchingItems.filter(
                (i) => i.order_id === o.order_id,
              )) {
                entry.units += line.quantity;
                entry.revenue += line.quantity * line.unit_price;
              }
              byMonth.set(month, entry);
            }
            return {
              rows: Array.from(byMonth.entries()).map(([month, v]) => ({
                month,
                order_count: v.orders.size,
                units_sold: v.units,
                revenue: v.revenue,
              })) as unknown as T[],
            };
          }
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

describe("MCP Apps widgets, ui:// resources, tool metadata, and tenant isolation", () => {
  it("exposes three self-contained ui:// resources and links list_orders, get_sales_summary, and open_order_form cleanly", async () => {
    const clientId = await registerPublicClient("Widget Test Client");
    const companyA = await completeOAuthForNewUser({
      clientId,
      name: "Nadia A",
      email: "nadia-w9@companya.example",
      password: "Password123!",
    });
    const companyB = await completeOAuthForNewUser({
      clientId,
      name: "Tariq B",
      email: "tariq-w9@companyb.example",
      password: "Password123!",
    });

    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));

    const store: SimStore = {
      customers: [
        {
          org_id: companyA.orgId,
          customer_id: "cust_a1",
          name: "Oasis Grocers",
          city: "Karachi",
        },
        {
          org_id: companyB.orgId,
          customer_id: "cust_b1",
          name: "Boreal Pharmacy",
          city: "Lahore",
        },
      ],
      products: [
        {
          org_id: companyA.orgId,
          product_id: "prod_a1",
          sku: "SKU-A-100",
          name: "Insulated Shipping Box",
          category_name: "Packaging",
          catalog_price: 45,
          is_active: true,
        },
        {
          org_id: companyA.orgId,
          product_id: "prod_a_inactive",
          sku: "SKU-A-OLD",
          name: "Retired Crate",
          category_name: "Packaging",
          catalog_price: 12,
          is_active: false,
        },
        {
          org_id: companyB.orgId,
          product_id: "prod_b1",
          sku: "SKU-B-999",
          name: "Ultra Freezer Unit",
          category_name: "Equipment",
          catalog_price: 1200,
          is_active: true,
        },
      ],
      orders: [
        {
          org_id: companyA.orgId,
          order_id: "ORD-A-001",
          customer_id: "cust_a1",
          order_date: "2026-10-15",
          status: "completed",
        },
        {
          org_id: companyB.orgId,
          order_id: "ORD-B-001",
          customer_id: "cust_b1",
          order_date: "2026-10-16",
          status: "completed",
        },
      ],
      orderItems: [
        {
          org_id: companyA.orgId,
          order_id: "ORD-A-001",
          product_id: "prod_a1",
          quantity: 3,
          unit_price: 45,
        },
        {
          org_id: companyB.orgId,
          order_id: "ORD-B-001",
          product_id: "prod_b1",
          quantity: 1,
          unit_price: 1200,
        },
      ],
      settings: new Map([
        [
          companyA.orgId,
          { currency: "EUR", fiscal_year_start_month: 1, sales_threshold: 5000 },
        ],
        [
          companyB.orgId,
          { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 9000 },
        ],
      ]),
    };

    setTestTenantRunner(createWidgetTestRunner(store));

    const resourcesRes = await callMcp<{ resources: ResourceDefinition[] }>(
      1,
      "resources/list",
      {},
      companyA.accessToken,
    );
    expect(resourcesRes.status).toBe(200);
    const uiResources = (resourcesRes.body.result?.resources ?? []).filter((r) =>
      r.uri.startsWith("ui://"),
    );
    expect(uiResources.map((r) => r.uri).sort()).toEqual([
      "ui://stockroom/data-table.html",
      "ui://stockroom/kpi-card.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/plan-usage.html",
      "ui://stockroom/report-view.html",
      "ui://stockroom/sales-chart.html",
    ]);
    for (const resMeta of uiResources) {
      expect(resMeta.mimeType).toBe("text/html;profile=mcp-app");
    }

    for (const uri of [
      "ui://stockroom/kpi-card.html",
      "ui://stockroom/data-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/order-form.html",
      "ui://stockroom/report-view.html",
    ]) {
      const readRes = await callMcp<ReadResourcePayload>(
        2,
        "resources/read",
        { uri },
        companyA.accessToken,
      );
      expect(readRes.status).toBe(200);
      const item = readRes.body.result?.contents[0];
      expect(item?.uri).toBe(uri);
      expect(item?.mimeType).toBe("text/html;profile=mcp-app");
      expect(item?._meta?.ui?.prefersBorder).toBe(true);
      expect(item?._meta?.ui?.csp).toEqual({
        connectDomains: [],
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      });
      const html = item?.text ?? "";
      expect(html).toContain("<!doctype html>");
      expect(html).toContain("<script type=\"module\"");
      expect(html).not.toMatch(/<(?:script|link|img|iframe)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i);
      expect(html).not.toContain("esm.sh");
      expect(html).not.toContain("window.openai");
      expect(html).not.toContain("Oasis Grocers");
      expect(html).not.toContain("Boreal Pharmacy");
      expect(html).not.toContain(companyA.orgId);
      expect(html).not.toContain(companyB.orgId);
    }

    const toolsRes = await callMcp<{ tools: ToolDefinition[] }>(
      3,
      "tools/list",
      {},
      companyA.accessToken,
    );
    expect(toolsRes.status).toBe(200);
    const toolsByName = new Map(
      (toolsRes.body.result?.tools ?? []).map((t) => [t.name, t]),
    );

    expect(toolsByName.get("list_orders")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/data-table.html",
    );
    expect(toolsByName.get("get_sales_summary")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/sales-chart.html",
    );
    expect(toolsByName.get("open_order_form")?._meta?.ui?.resourceUri).toBe(
      "ui://stockroom/order-form.html",
    );
    expect(toolsByName.get("open_order_form")?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(
      Object.keys(toolsByName.get("open_order_form")?.inputSchema.properties ?? {}),
    ).toEqual(["customerId"]);

    const spoofRes = await callMcp<CallToolPayload>(
      4,
      "tools/call",
      { name: "open_order_form", arguments: { orgId: companyB.orgId } },
      companyA.accessToken,
    );
    expect(
      Boolean(spoofRes.body.error) || Boolean(spoofRes.body.result?.isError),
    ).toBe(true);

    const crossCustomerForm = await callMcp<CallToolPayload>(
      5,
      "tools/call",
      { name: "open_order_form", arguments: { customerId: "cust_b1" } },
      companyA.accessToken,
    );
    expect(crossCustomerForm.body.result?.isError).toBe(true);
    expect(crossCustomerForm.body.result?.content[0]?.text).toBe(
      "Customer not found.",
    );

    const formA = await callMcp<CallToolPayload>(
      6,
      "tools/call",
      { name: "open_order_form", arguments: {} },
      companyA.accessToken,
    );
    expect(formA.body.result?.isError).toBeFalsy();
    expect(formA.body.result?.content[0]?.text).toContain("Order form ready (EUR)");
    const formPayloadA = formA.body.result?.structuredContent as {
      currency: string;
      customers: Array<{ customerId: string; name: string }>;
      products: Array<{ productId: string; sku: string; catalogPrice: number }>;
    };
    expect(formPayloadA.currency).toBe("EUR");
    expect(formPayloadA.customers.map((c) => c.customerId)).toEqual(["cust_a1"]);
    expect(formPayloadA.products.map((p) => p.sku)).toEqual(["SKU-A-100"]);
    expect(
      new TextEncoder().encode(JSON.stringify(formPayloadA)).byteLength,
    ).toBeLessThan(130_000);

    const createdFromWidget = await callMcp<CallToolPayload>(
      7,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_a1",
          status: "completed",
          items: [{ productId: "prod_a1", quantity: 2 }],
        },
      },
      companyA.accessToken,
    );
    expect(createdFromWidget.body.result?.isError).toBeFalsy();
    const createdOrderId = createdFromWidget.body.result?.structuredContent
      ?.orderId as string;
    expect(createdOrderId).toMatch(/^ORD-/);
    expect(createdFromWidget.body.result?.structuredContent?.orderTotal).toBe(90);
    expect(createdFromWidget.body.result?.structuredContent?.currency).toBe("EUR");

    const ordersListA = await callMcp<CallToolPayload>(
      8,
      "tools/call",
      { name: "list_orders", arguments: { limit: 10 } },
      companyA.accessToken,
    );
    expect(ordersListA.body.result?.isError).toBeFalsy();
    expect(ordersListA.body.result?.content[0]?.text).toContain("EUR");
    const ordersPayloadA = ordersListA.body.result?.structuredContent as {
      currency: string;
      orders: Array<{ orderId: string }>;
    };
    expect(ordersPayloadA.currency).toBe("EUR");
    expect(ordersPayloadA.orders.map((o) => o.orderId)).toContain(createdOrderId);
    expect(ordersPayloadA.orders.map((o) => o.orderId)).not.toContain(
      "ORD-B-001",
    );

    const summaryA = await callMcp<CallToolPayload>(
      9,
      "tools/call",
      { name: "get_sales_summary", arguments: { groupBy: "month" } },
      companyA.accessToken,
    );
    expect(summaryA.body.result?.isError).toBeFalsy();
    expect(summaryA.body.result?.content[0]?.text).toContain("EUR");
    expect(summaryA.body.result?.structuredContent?.currency).toBe("EUR");
    expect(
      (summaryA.body.result?.structuredContent?.totals as { revenue: number })
        .revenue,
    ).toBe(225);

    const companyBReadsNewOrder = await callMcp<CallToolPayload>(
      10,
      "tools/call",
      { name: "get_order", arguments: { orderId: createdOrderId } },
      companyB.accessToken,
    );
    expect(companyBReadsNewOrder.body.result?.isError).toBe(true);
    expect(companyBReadsNewOrder.body.result?.content[0]?.text).toBe(
      "Order not found.",
    );
  });
});
