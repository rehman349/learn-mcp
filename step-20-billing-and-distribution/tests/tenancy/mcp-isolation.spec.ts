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
import {
  EMBEDDING_MODEL,
  cosineSimilarity,
  deterministicEmbedOne,
} from "../../src/embeddings";
import { tenantKvKey } from "../../src/tenant";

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
    description?: string;
    description_embedding?: number[];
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
  policyDocuments: Array<{
    org_id: string;
    document_id: string;
    title: string;
    version: number;
    updated_at: string;
  }>;
  policyPassages: Array<{
    org_id: string;
    document_id: string;
    line: number;
    content: string;
    embedding: number[];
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

        if (sql.includes("FROM public.policy_passages pp")) {
          const vectorText = String(params[1] ?? "[]");
          const queryVec = JSON.parse(vectorText) as number[];
          const limit = Number(params[2] ?? 3);
          const docs = db.policyDocuments.filter((d) => d.org_id === activeOrg);
          const passages = db.policyPassages.filter(
            (p) => p.org_id === activeOrg,
          );
          const ranked = passages
            .map((p) => {
              const doc = docs.find((d) => d.document_id === p.document_id);
              return {
                document_id: p.document_id,
                document_title: doc?.title ?? p.document_id,
                line: p.line,
                content: p.content,
                similarity: cosineSimilarity(queryVec, p.embedding),
              };
            })
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);
          return { rows: ranked as unknown as T[] };
        }

        if (sql.includes("FROM public.products p") && sql.includes("description_embedding")) {
          const vectorText = String(params[1] ?? "[]");
          const queryVec = JSON.parse(vectorText) as number[];
          const isHybrid = sql.includes("sku_boost");
          const queryText = isHybrid ? String(params[2] ?? "").toLowerCase() : "";
          const limit = Number(isHybrid ? params[3] ?? 5 : params[2] ?? 5);
          const ranked = products
            .filter((p) => Array.isArray(p.description_embedding))
            .map((p) => {
              const vecSim = cosineSimilarity(queryVec, p.description_embedding!);
              const skuLower = p.sku.toLowerCase();
              const skuExact =
                isHybrid &&
                (skuLower === queryText || queryText.includes(skuLower));
              const sim = skuExact ? Math.max(vecSim, 0.95) : vecSim;
              return {
                product_id: p.product_id,
                sku: p.sku,
                name: p.name,
                category_name: p.category_name,
                catalog_price: p.catalog_price,
                is_active: p.is_active,
                description: p.description ?? "",
                similarity: sim,
                sku_matched: skuExact,
              };
            })
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);
          return { rows: ranked as unknown as T[] };
        }

        if (sql.includes("INSERT INTO public.policy_documents")) {
          if (mode !== "read_write") {
            throw new Error("read-only transaction");
          }
          const [orgId, documentId, title] = params as [string, string, string];
          if (orgId !== activeOrg) {
            throw new Error("RLS violation");
          }
          const existing = db.policyDocuments.find(
            (d) => d.org_id === orgId && d.document_id === documentId,
          );
          const nowIso = new Date().toISOString();
          if (existing) {
            existing.title = title;
            existing.version += 1;
            existing.updated_at = nowIso;
            return {
              rows: [
                { version: existing.version, updated_at: nowIso } as unknown as T,
              ],
            };
          }
          db.policyDocuments.push({
            org_id: orgId,
            document_id: documentId,
            title,
            version: 1,
            updated_at: nowIso,
          });
          return {
            rows: [{ version: 1, updated_at: nowIso } as unknown as T],
          };
        }

        if (sql.includes("DELETE FROM public.policy_passages")) {
          if (mode !== "read_write") {
            throw new Error("read-only transaction");
          }
          const [orgId, documentId] = params as [string, string];
          db.policyPassages = db.policyPassages.filter(
            (p) => !(p.org_id === orgId && p.document_id === documentId),
          );
          return { rows: [] as T[] };
        }

        if (sql.includes("INSERT INTO public.policy_passages")) {
          if (mode !== "read_write") {
            throw new Error("read-only transaction");
          }
          const [orgId, documentId, line, content, vectorText] = params as [
            string,
            string,
            number,
            string,
            string,
          ];
          if (orgId !== activeOrg) {
            throw new Error("RLS violation");
          }
          db.policyPassages.push({
            org_id: orgId,
            document_id: documentId,
            line: Number(line),
            content,
            embedding: JSON.parse(vectorText) as number[],
          });
          return { rows: [] as T[] };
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
      service: "learn-mcp-step-20",
      environment: env.ENVIRONMENT?.trim().toLowerCase() || "production",
      releaseVersion: "1.0.0",
      sharedDbTransport: expect.stringMatching(/^(hyperdrive|local_dev_direct)$/),
      enterpriseDbTransport: expect.stringMatching(
        /^(hyperdrive|local_dev_direct)$/,
      ),
      queryCaching: "disabled",
      settingsCache: "kv",
      embeddingsModel: EMBEDDING_MODEL,
      aiBinding: expect.any(Boolean),
      widgetsCount: 6,
      skillsExtension: "io.modelcontextprotocol/skills",
      tasksExtension: "io.modelcontextprotocol/tasks",
      eventsExtension: "io.modelcontextprotocol/events",
      securityHardening: true,
      observability: {
        structuredLogs: true,
        customSpans: true,
      },
      userStateDurableObject: true,
      orgUsageDurableObject: true,
      billing: {
        provider: "stripe",
        mode: "test",
        webhookPath: "/billing/webhook",
      },
      queues: {
        producer: "order-imports-step-20",
        dlq: "order-imports-step-20-dlq",
        bound: true,
        domainEventsProducer: "domain-events-step-20",
        domainEventsDlq: "domain-events-step-20-dlq",
        domainEventsBound: true,
      },
      workflows: {
        salesReport: "generate-sales-report-step-20",
        bound: true,
      },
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

    const sharedRuleA =
      "Sales representatives may grant up to a 5% discount on standard wholesale orders without prior approval.";
    const enterpriseRuleB =
      "Account executives may approve up to a 15% discount on qualified enterprise orders without escalation.";
    const sharedProdDescA =
      "Insulated wholesale cooler for keeping vaccines and chilled dairy between 2 and 8 degrees Celsius.";
    const enterpriseProdDescB =
      "Hospital-grade minus 40 degrees Celsius clinical vaccine freezer exclusively stocked by Company B.";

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
          sku: "SKU-ALN-771",
          name: "Alpha Vaccine Cooler",
          category_name: "Cold Chain",
          catalog_price: 290,
          is_active: true,
          description: sharedProdDescA,
          description_embedding: deterministicEmbedOne(
            `Alpha Vaccine Cooler (SKU-ALN-771, Cold Chain): ${sharedProdDescA}`,
          ),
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
      policyDocuments: [
        {
          org_id: ownerA.orgId,
          document_id: "discounts",
          title: "Company A Sales Discount Policy",
          version: 1,
          updated_at: "2026-11-30T00:00:00.000Z",
        },
      ],
      policyPassages: [
        {
          org_id: ownerA.orgId,
          document_id: "discounts",
          line: 1,
          content: sharedRuleA,
          embedding: deterministicEmbedOne(sharedRuleA),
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
          sku: "SKU-MER-882",
          name: "Meridian Clinical Freezer",
          category_name: "Cold Chain",
          catalog_price: 2850,
          is_active: true,
          description: enterpriseProdDescB,
          description_embedding: deterministicEmbedOne(
            `Meridian Clinical Freezer (SKU-MER-882, Cold Chain): ${enterpriseProdDescB}`,
          ),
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
      policyDocuments: [
        {
          org_id: ownerB.orgId,
          document_id: "discounts",
          title: "Company B Enterprise Discount Policy",
          version: 1,
          updated_at: "2026-11-30T00:00:00.000Z",
        },
      ],
      policyPassages: [
        {
          org_id: ownerB.orgId,
          document_id: "discounts",
          line: 1,
          content: enterpriseRuleB,
          embedding: deterministicEmbedOne(enterpriseRuleB),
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
      await env.TENANT_SETTINGS.get(
        tenantKvKey({ orgId: ownerA.orgId }, env.ENVIRONMENT, "settings"),
      ),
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

    const policySearchA = await callMcp<CallToolPayload>(
      27,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "What discount can a sales rep give without approval?" },
      },
      ownerA.accessToken,
    );
    expect(policySearchA.body.result?.isError).toBeFalsy();
    const policyPayloadA = policySearchA.body.result?.structuredContent as {
      abstained: boolean;
      passages: Array<{ document: string; line: number; content: string }>;
    };
    expect(policyPayloadA.abstained).toBe(false);
    expect(policyPayloadA.passages[0]?.content).toContain("5% discount");
    expect(policyPayloadA.passages.every((p) => !p.content.includes("15%"))).toBe(
      true,
    );

    const policySearchB = await callMcp<CallToolPayload>(
      28,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "What discount can an account executive approve without escalation?" },
      },
      ownerB.accessToken,
    );
    expect(policySearchB.body.result?.isError).toBeFalsy();
    const policyPayloadB = policySearchB.body.result?.structuredContent as {
      abstained: boolean;
      passages: Array<{ document: string; line: number; content: string }>;
    };
    expect(policyPayloadB.abstained).toBe(false);
    expect(policyPayloadB.passages[0]?.content).toContain("15% discount");
    expect(
      policyPayloadB.passages.every((p) => !p.content.includes("a 5% discount")),
    ).toBe(true);

    const offTopicAbstain = await callMcp<CallToolPayload>(
      29,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: {
          query: "What is our parental leave duration for newborn childcare?",
        },
      },
      ownerA.accessToken,
    );
    expect(offTopicAbstain.body.result?.isError).toBeFalsy();
    expect(offTopicAbstain.body.result?.structuredContent?.abstained).toBe(true);
    expect(offTopicAbstain.body.result?.structuredContent?.passages).toEqual([]);

    const productSearchA = await callMcp<CallToolPayload>(
      30,
      "tools/call",
      {
        name: "find_products",
        arguments: { query: "something for keeping vaccines cold" },
      },
      ownerA.accessToken,
    );
    expect(productSearchA.body.result?.isError).toBeFalsy();
    const productsA = (
      productSearchA.body.result?.structuredContent as {
        products: Array<{ sku: string }>;
      }
    ).products;
    expect(productsA.map((p) => p.sku)).toEqual(["SKU-ALN-771"]);

    const productSearchB = await callMcp<CallToolPayload>(
      31,
      "tools/call",
      {
        name: "find_products",
        arguments: { query: "clinical vaccine freezer" },
      },
      ownerB.accessToken,
    );
    expect(productSearchB.body.result?.isError).toBeFalsy();
    const productsB = (
      productSearchB.body.result?.structuredContent as {
        products: Array<{ sku: string }>;
      }
    ).products;
    expect(productsB.map((p) => p.sku)).toEqual(["SKU-MER-882"]);

    const memberAddPolicyDenied = await callMcp<CallToolPayload>(
      32,
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "shipping",
          title: "Shipping Rules",
          content: "1. Standard orders ship within 48 hours.",
        },
      },
      adminA.accessToken,
    );
    expect(memberAddPolicyDenied.body.result?.isError).toBe(true);
    expect(memberAddPolicyDenied.body.result?.content[0]?.text).toContain("403");

    const oversizedPolicy = await callMcp<CallToolPayload>(
      33,
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "oversized",
          title: "Too Big",
          content: "1. " + "a".repeat(33_000),
        },
      },
      ownerA.accessToken,
    );
    expect(oversizedPolicy.body.result?.isError).toBe(true);
    expect(oversizedPolicy.body.result?.content[0]?.text).toContain("too large");

    const replacedPolicyA = await callMcp<CallToolPayload>(
      34,
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "discounts",
          title: "Company A Sales Discount Policy v2",
          content:
            "1. Sales representatives may grant up to a 7% discount on wholesale orders without approval.\n2. Discounts above 7% require written Regional Sales Manager approval.",
        },
      },
      ownerA.accessToken,
    );
    expect(replacedPolicyA.body.result?.isError).toBeFalsy();
    expect(replacedPolicyA.body.result?.structuredContent?.version).toBe(2);
    expect(replacedPolicyA.body.result?.structuredContent?.replacedPrevious).toBe(
      true,
    );
    expect(replacedPolicyA.body.result?.structuredContent?.passageCount).toBe(2);

    const policyAfterReplaceA = await callMcp<CallToolPayload>(
      35,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "What discount can a sales rep grant without approval?" },
      },
      ownerA.accessToken,
    );
    const updatedPassagesA = (
      policyAfterReplaceA.body.result?.structuredContent as {
        passages: Array<{ content: string }>;
      }
    ).passages;
    expect(updatedPassagesA[0]?.content).toContain("7% discount");
    expect(updatedPassagesA.every((p) => !p.content.includes("5% discount"))).toBe(
      true,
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
