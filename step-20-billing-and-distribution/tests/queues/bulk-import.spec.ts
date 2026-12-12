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
  IMPORT_BATCH_SIZE,
  ORDER_IMPORTS_DLQ_NAME,
  ORDER_IMPORTS_QUEUE_NAME,
  handleImportQueueBatch,
  setTestQueueProducer,
  type ImportBatchMessage,
} from "../../src/imports";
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
  is_active: boolean;
}

interface SimOrder {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  status: string;
  import_id: string | null;
  import_row_number: number | null;
}

interface SimOrderItem {
  org_id: string;
  order_id: string;
  product_id: string;
  quantity: number;
  unit_price: number;
}

interface SimImportHeader {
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
}

interface SimImportRow {
  org_id: string;
  import_id: string;
  row_number: number;
  status: "succeeded" | "failed" | "refused";
  order_id: string | null;
  error_reason: string | null;
  raw_summary: string;
}

interface SimDb {
  customers: SimCustomer[];
  products: SimProduct[];
  orders: SimOrder[];
  orderItems: SimOrderItem[];
  orderImports: SimImportHeader[];
  orderImportRows: SimImportRow[];
  transientErrorRemaining: number;
}

interface MockQueueMessage<T> extends Message<T> {
  acked: boolean;
  retried: boolean;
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
            name: "vitest-step12-client",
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
    if (db.transientErrorRemaining > 0) {
      db.transientErrorRemaining -= 1;
      const err = new Error("Connection terminated unexpectedly (ECONNRESET)");
      err.name = "ConnectionError";
      throw err;
    }

    const tx: SqlExecutor = {
      async query<R extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) {
        const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();

        if (normalized.startsWith("insert into public.tenants")) {
          return { rows: [] };
        }

        if (normalized.startsWith("insert into public.order_imports")) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const startedBy = String(params[2]);
          const totalRows = Number(params[3]);
          const totalBatches = Number(params[4]);
          if (orgId !== tenant.orgId) {
            throw new Error("RLS violation on order_imports insert");
          }
          const nowIso = new Date().toISOString();
          db.orderImports.push({
            org_id: orgId,
            import_id: importId,
            started_by_user_id: startedBy,
            status: "queued",
            total_rows: totalRows,
            total_batches: totalBatches,
            processed_rows: 0,
            succeeded_rows: 0,
            failed_rows: 0,
            refused_rows: 0,
            refusal_reason: null,
            created_at: nowIso,
            updated_at: nowIso,
            completed_at: null,
          });
          return { rows: [] };
        }

        if (
          normalized.includes("from public.order_imports") &&
          normalized.includes("started_by_user_id = $3")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const userId = String(params[2]);
          const match = db.orderImports.find(
            (h) =>
              h.org_id === tenant.orgId &&
              h.org_id === orgId &&
              h.import_id === importId &&
              h.started_by_user_id === userId,
          );
          return { rows: (match ? [{ ...match }] : []) as unknown as R[] };
        }

        if (normalized.includes("from public.order_imports")) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const match = db.orderImports.find(
            (h) =>
              h.org_id === tenant.orgId &&
              h.org_id === orgId &&
              h.import_id === importId,
          );
          return { rows: (match ? [{ ...match }] : []) as unknown as R[] };
        }

        if (
          normalized.startsWith("update public.order_imports") &&
          normalized.includes("set status = 'processing'")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const header = db.orderImports.find(
            (h) =>
              h.org_id === tenant.orgId &&
              h.org_id === orgId &&
              h.import_id === importId &&
              h.status === "queued",
          );
          if (header) {
            header.status = "processing";
            header.updated_at = new Date().toISOString();
          }
          return { rows: [] };
        }

        if (
          normalized.startsWith("update public.order_imports") &&
          normalized.includes("set status = 'failed'")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const reason = String(params[2] ?? "");
          const header = db.orderImports.find(
            (h) =>
              h.org_id === tenant.orgId &&
              h.org_id === orgId &&
              h.import_id === importId,
          );
          if (header) {
            header.status = "failed";
            header.refusal_reason = reason;
            header.updated_at = new Date().toISOString();
            header.completed_at = header.completed_at ?? header.updated_at;
          }
          return { rows: [] };
        }

        if (normalized.startsWith("update public.order_imports")) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const nextStatus = String(params[2]);
          const processedRows = Number(params[3]);
          const succeededRows = Number(params[4]);
          const failedRows = Number(params[5]);
          const refusedRows = Number(params[6]);
          const refusalReason =
            params[7] === null || params[7] === undefined
              ? null
              : String(params[7]);
          const isTerminal = Boolean(params[8]);
          const header = db.orderImports.find(
            (h) =>
              h.org_id === tenant.orgId &&
              h.org_id === orgId &&
              h.import_id === importId,
          );
          if (header) {
            header.status = nextStatus;
            header.processed_rows = processedRows;
            header.succeeded_rows = succeededRows;
            header.failed_rows = failedRows;
            header.refused_rows = refusedRows;
            if (refusalReason) {
              header.refusal_reason = refusalReason;
            }
            const nowIso = new Date().toISOString();
            header.updated_at = nowIso;
            header.completed_at = isTerminal
              ? (header.completed_at ?? nowIso)
              : null;
          }
          return { rows: [] };
        }

        if (normalized.startsWith("insert into public.order_import_rows")) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const rowNumber = Number(params[2]);
          if (orgId !== tenant.orgId) {
            throw new Error("RLS violation on order_import_rows insert");
          }
          const exists = db.orderImportRows.some(
            (r) =>
              r.org_id === orgId &&
              r.import_id === importId &&
              r.row_number === rowNumber,
          );
          if (!exists) {
            if (normalized.includes("'succeeded'")) {
              db.orderImportRows.push({
                org_id: orgId,
                import_id: importId,
                row_number: rowNumber,
                status: "succeeded",
                order_id: String(params[3] ?? ""),
                error_reason: null,
                raw_summary: String(params[4] ?? ""),
              });
            } else if (normalized.includes("'refused'")) {
              db.orderImportRows.push({
                org_id: orgId,
                import_id: importId,
                row_number: rowNumber,
                status: "refused",
                order_id: null,
                error_reason: String(params[3] ?? ""),
                raw_summary: String(params[4] ?? ""),
              });
            } else {
              db.orderImportRows.push({
                org_id: orgId,
                import_id: importId,
                row_number: rowNumber,
                status: "failed",
                order_id: null,
                error_reason: String(params[3] ?? ""),
                raw_summary: String(params[4] ?? ""),
              });
            }
          }
          return { rows: [] };
        }

        if (
          normalized.includes("from public.order_import_rows") &&
          normalized.includes("filter (where status = 'succeeded')")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const matching = db.orderImportRows.filter(
            (r) =>
              r.org_id === tenant.orgId &&
              r.org_id === orgId &&
              r.import_id === importId,
          );
          return {
            rows: [
              {
                processed_rows: matching.length,
                succeeded_rows: matching.filter((r) => r.status === "succeeded")
                  .length,
                failed_rows: matching.filter((r) => r.status === "failed")
                  .length,
                refused_rows: matching.filter((r) => r.status === "refused")
                  .length,
              },
            ] as unknown as R[],
          };
        }

        if (
          normalized.includes("from public.order_import_rows") &&
          normalized.includes("group by")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const counts = new Map<string, number>();
          for (const row of db.orderImportRows) {
            if (
              row.org_id === tenant.orgId &&
              row.org_id === orgId &&
              row.import_id === importId &&
              row.status === "failed"
            ) {
              const reason = row.error_reason ?? "Unknown error";
              counts.set(reason, (counts.get(reason) ?? 0) + 1);
            }
          }
          const grouped = Array.from(counts.entries())
            .map(([reason, count]) => ({ reason, count }))
            .sort(
              (a, b) => b.count - a.count || a.reason.localeCompare(b.reason),
            )
            .slice(0, 10);
          return { rows: grouped as unknown as R[] };
        }

        if (
          normalized.includes("from public.order_import_rows") &&
          normalized.includes("status = 'failed'") &&
          normalized.includes("order by row_number asc")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const samples = db.orderImportRows
            .filter(
              (r) =>
                r.org_id === tenant.orgId &&
                r.org_id === orgId &&
                r.import_id === importId &&
                r.status === "failed",
            )
            .sort((a, b) => a.row_number - b.row_number)
            .slice(0, 10)
            .map((r) => ({
              row_number: r.row_number,
              error_reason: r.error_reason,
              raw_summary: r.raw_summary,
            }));
          return { rows: samples as unknown as R[] };
        }

        if (
          normalized.includes("from public.order_import_rows") &&
          normalized.includes("row_number = $3")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const rowNumber = Number(params[2]);
          const match = db.orderImportRows.find(
            (r) =>
              r.org_id === tenant.orgId &&
              r.org_id === orgId &&
              r.import_id === importId &&
              r.row_number === rowNumber,
          );
          return {
            rows: (match ? [{ row_number: match.row_number }] : []) as unknown as R[],
          };
        }

        if (normalized.includes("from public.customers")) {
          const orgId = String(params[0]);
          const customerId = String(params[1]);
          const match = db.customers.find(
            (c) =>
              c.org_id === tenant.orgId &&
              c.org_id === orgId &&
              c.customer_id === customerId,
          );
          return { rows: (match ? [match] : []) as unknown as R[] };
        }

        if (
          normalized.includes("from public.products") &&
          normalized.includes("lower(sku) = lower($2)")
        ) {
          const orgId = String(params[0]);
          const sku = String(params[1]).toLowerCase();
          const match = db.products.find(
            (p) =>
              p.org_id === tenant.orgId &&
              p.org_id === orgId &&
              p.sku.toLowerCase() === sku,
          );
          return { rows: (match ? [match] : []) as unknown as R[] };
        }

        if (normalized.startsWith("insert into public.orders")) {
          const orgId = String(params[0]);
          const orderId = String(params[1]);
          const customerId = String(params[2]);
          const orderDate = String(params[3]);
          const status = String(params[4]);
          const importId = params[5] ? String(params[5]) : null;
          const importRowNumber =
            params[6] !== undefined && params[6] !== null
              ? Number(params[6])
              : null;

          if (orgId !== tenant.orgId) {
            throw new Error("RLS violation on orders insert");
          }

          const duplicate = db.orders.some(
            (o) =>
              o.org_id === orgId &&
              importId !== null &&
              importRowNumber !== null &&
              o.import_id === importId &&
              o.import_row_number === importRowNumber,
          );
          if (duplicate) {
            return { rows: [] };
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

        if (
          normalized.includes("from public.orders") &&
          normalized.includes("import_id = $2")
        ) {
          const orgId = String(params[0]);
          const importId = String(params[1]);
          const rowNum = Number(params[2]);
          const match = db.orders.find(
            (o) =>
              o.org_id === tenant.orgId &&
              o.org_id === orgId &&
              o.import_id === importId &&
              o.import_row_number === rowNum,
          );
          return {
            rows: (match ? [{ order_id: match.order_id }] : []) as unknown as R[],
          };
        }

        if (normalized.startsWith("insert into public.order_items")) {
          const orgId = String(params[0]);
          const orderId = String(params[1]);
          const productId = String(params[2]);
          const quantity = Number(params[3]);
          const unitPrice = Number(params[4]);
          const exists = db.orderItems.some(
            (item) =>
              item.org_id === orgId &&
              item.order_id === orderId &&
              item.product_id === productId,
          );
          if (!exists) {
            db.orderItems.push({
              org_id: orgId,
              order_id: orderId,
              product_id: productId,
              quantity,
              unit_price: unitPrice,
            });
          }
          return { rows: [] };
        }

        return { rows: [] };
      },
    };

    return fn(tx);
  };
}

function createCapturingQueue(): {
  queue: Queue<ImportBatchMessage>;
  sent: ImportBatchMessage[];
} {
  const sent: ImportBatchMessage[] = [];
  const queue = {
    async send(body: ImportBatchMessage) {
      sent.push(structuredClone(body));
    },
    async sendBatch(messages: Iterable<MessageSendRequest<ImportBatchMessage>>) {
      for (const item of messages) {
        sent.push(structuredClone(item.body));
      }
    },
  } as unknown as Queue<ImportBatchMessage>;
  return { queue, sent };
}

function createMockBatch<T>(
  bodies: T[],
  queueName: string = ORDER_IMPORTS_QUEUE_NAME,
): {
  batch: MessageBatch<T>;
  messages: MockQueueMessage<T>[];
} {
  const messages: MockQueueMessage<T>[] = bodies.map((body, idx) => {
    const msg: MockQueueMessage<T> = {
      id: `msg_${idx + 1}_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      acked: false,
      retried: false,
      ack() {
        this.acked = true;
      },
      retry() {
        this.retried = true;
      },
    };
    return msg;
  });

  const batch: MessageBatch<T> = {
    queue: queueName,
    messages,
    metadata: {
      metrics: {
        backlogCount: messages.length,
        backlogBytes: 0,
      },
    },
    ackAll() {
      for (const m of messages) {
        m.ack();
      }
    },
    retryAll() {
      for (const m of messages) {
        m.retry();
      }
    },
  };

  return { batch, messages };
}

describe("Step 12: Background Bulk Order Imports with Cloudflare Queues", () => {
  let clientId = "";
  let aliceA: TokenBundle;
  let colleagueA: TokenBundle;
  let bobB: TokenBundle;
  let revocableA: TokenBundle;

  beforeAll(async () => {
    const testEnv = env as unknown as TestEnv;
    await applyD1Migrations(env.AUTH_DB, testEnv.TEST_MIGRATIONS);
    clientId = await registerPublicClient("Step 12 Queues Test Client");

    const aliceSignUp = await signUpUser({
      name: "Alice Queue Lead",
      email: "alice.q12@company-a.test",
      password: "Password123!A",
    });
    aliceA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: aliceSignUp.cookieHeader,
      userId: aliceSignUp.userId,
      email: "alice.q12@company-a.test",
    });

    const colleagueSignUp = await signUpUser({
      name: "Charlie Colleague",
      email: "charlie.q12@company-a.test",
      password: "Password123!C",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        aliceA.orgId,
        colleagueSignUp.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    colleagueA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: colleagueSignUp.cookieHeader,
      userId: colleagueSignUp.userId,
      email: "charlie.q12@company-a.test",
      targetOrgId: aliceA.orgId,
    });

    const revocableSignUp = await signUpUser({
      name: "Dana Revocable",
      email: "dana.q12@company-a.test",
      password: "Password123!D",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        aliceA.orgId,
        revocableSignUp.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    revocableA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: revocableSignUp.cookieHeader,
      userId: revocableSignUp.userId,
      email: "dana.q12@company-a.test",
      targetOrgId: aliceA.orgId,
    });

    const bobSignUp = await signUpUser({
      name: "Bob Company B",
      email: "bob.q12@company-b.test",
      password: "Password123!B",
    });
    bobB = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: bobSignUp.cookieHeader,
      userId: bobSignUp.userId,
      email: "bob.q12@company-b.test",
    });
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
    setTestQueueProducer(null);
    setTestSubscriptionOverride(null);
  });

  function createSeededSimDb(): SimDb {
    return {
      customers: [
        {
          org_id: aliceA.orgId,
          customer_id: "cust_a1",
          name: "Acme Retail",
          city: "Karachi",
        },
        {
          org_id: bobB.orgId,
          customer_id: "cust_b1",
          name: "Beacon Supply",
          city: "Lahore",
        },
      ],
      products: [
        {
          org_id: aliceA.orgId,
          product_id: "prod_a1",
          sku: "SKU-A1",
          name: "Thermal Label Roll",
          catalog_price: 24.5,
          is_active: true,
        },
        {
          org_id: aliceA.orgId,
          product_id: "prod_a_inactive",
          sku: "SKU-OLD",
          name: "Discontinued Tape",
          catalog_price: 9.0,
          is_active: false,
        },
        {
          org_id: bobB.orgId,
          product_id: "prod_b1",
          sku: "SKU-B1",
          name: "Cold Pack Box",
          catalog_price: 42.0,
          is_active: true,
        },
      ],
      orders: [],
      orderItems: [],
      orderImports: [],
      orderImportRows: [],
      transientErrorRemaining: 0,
    };
  }

  it("reports queue bindings in /health and exposes ORDER_IMPORTS_QUEUE binding", async () => {
    const res = await exports.default.fetch(`${BASE_URL}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      service: string;
      queues: { producer: string; dlq: string; bound: boolean };
    };
    expect(body.service).toBe("learn-mcp-step-20");
    expect(body.queues).toMatchObject({
      producer: ORDER_IMPORTS_QUEUE_NAME,
      dlq: ORDER_IMPORTS_DLQ_NAME,
      bound: true,
    });
    expect(env.ORDER_IMPORTS_QUEUE).toBeDefined();
  });

  it("splits CSV into batches of 50 with tenant envelopes, applies DB catalog pricing, records bad rows, and reports compact status", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const csvLines = ["customer_id,product_sku,quantity,status,order_date"];
    for (let i = 1; i <= 40; i += 1) {
      csvLines.push(`cust_a1,SKU-A1,${(i % 5) + 1},completed,2026-11-15`);
    }
    for (let i = 1; i <= 5; i += 1) {
      csvLines.push(`cust_missing_${i},SKU-A1,2,completed,2026-11-15`);
    }
    for (let i = 1; i <= 4; i += 1) {
      csvLines.push(`cust_a1,SKU-NOPE-${i},2,completed,2026-11-15`);
    }
    csvLines.push("cust_a1,SKU-A1,-3,completed,2026-11-15");
    csvLines.push("cust_a1,SKU-A1,2,completed,2026-02-30");
    csvLines.push("cust_a1,SKU-OLD,2,completed,2026-11-15");
    csvLines.push("cust_a1,SKU-A1,3,invalid_status,2026-11-15");
    csvLines.push("cust_a1,SKU-A1,4,,");
    csvLines.push("cust_a1,SKU-A1,2,pending,2026-11-16");

    const enqueueRes = await mcpCall<CallToolPayload>(
      aliceA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: csvLines.join("\n") },
      },
    );
    expect(enqueueRes.status).toBe(200);
    expect(enqueueRes.body.result?.isError).toBeUndefined();
    const enqueued = enqueueRes.body.result?.structuredContent as {
      importId: string;
      status: string;
      totalRows: number;
      totalBatches: number;
      batchSize: number;
    };
    expect(enqueued.importId).toMatch(/^IMP-/);
    expect(enqueued.status).toBe("queued");
    expect(enqueued.totalRows).toBe(55);
    expect(enqueued.totalBatches).toBe(2);
    expect(enqueued.batchSize).toBe(IMPORT_BATCH_SIZE);

    expect(sent).toHaveLength(2);
    expect(sent[0]!.rows).toHaveLength(50);
    expect(sent[1]!.rows).toHaveLength(5);
    expect(sent[0]!.orgId).toBe(aliceA.orgId);
    expect(sent[0]!.userId).toBe(aliceA.userId);
    expect(sent[0]!.requestId).toBeTruthy();

    const { batch, messages } = createMockBatch(sent);
    const processSummary = await handleImportQueueBatch(batch, env);
    expect(processSummary.acked).toBe(2);
    expect(processSummary.retried).toBe(0);
    expect(messages.every((m) => m.acked && !m.retried)).toBe(true);

    expect(db.orders).toHaveLength(42);
    expect(db.orderItems).toHaveLength(42);
    expect(db.orderItems.every((item) => item.unit_price === 24.5)).toBe(true);

    const statusRes = await mcpCall<CallToolPayload>(
      aliceA.accessToken,
      "tools/call",
      {
        name: "get_import_status",
        arguments: { importId: enqueued.importId },
      },
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.result?.isError).toBeUndefined();
    const status = statusRes.body.result?.structuredContent as {
      status: string;
      finished: boolean;
      totalRows: number;
      processedRows: number;
      succeededRows: number;
      failedRows: number;
      refusedRows: number;
      failedRowSamples: Array<{ rowNumber: number; errorReason: string }>;
      truncatedFailedRows: number;
    };
    expect(status.status).toBe("completed_with_errors");
    expect(status.finished).toBe(true);
    expect(status.totalRows).toBe(55);
    expect(status.processedRows).toBe(55);
    expect(status.succeededRows).toBe(42);
    expect(status.failedRows).toBe(13);
    expect(status.refusedRows).toBe(0);
    expect(status.failedRowSamples).toHaveLength(10);
    expect(status.truncatedFailedRows).toBe(3);
  });

  it("is strictly idempotent when the exact same queue batch is delivered twice", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const csv = [
      "customer_id,product_sku,quantity,status,order_date",
      "cust_a1,SKU-A1,3,completed,2026-11-18",
      "cust_a1,SKU-A1,5,pending,2026-11-19",
      "cust_missing,SKU-A1,2,completed,2026-11-19",
    ].join("\n");

    const enqueueRes = await mcpCall<CallToolPayload>(
      aliceA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv },
      },
    );
    const importId = String(
      enqueueRes.body.result?.structuredContent?.importId ?? "",
    );
    expect(sent).toHaveLength(1);

    const first = createMockBatch(sent);
    await handleImportQueueBatch(first.batch, env);
    expect(first.messages[0]!.acked).toBe(true);
    expect(db.orders).toHaveLength(2);
    expect(db.orderItems).toHaveLength(2);

    const duplicate = createMockBatch(sent);
    await handleImportQueueBatch(duplicate.batch, env);
    expect(duplicate.messages[0]!.acked).toBe(true);
    expect(db.orders).toHaveLength(2);
    expect(db.orderItems).toHaveLength(2);

    const statusRes = await mcpCall<CallToolPayload>(
      aliceA.accessToken,
      "tools/call",
      {
        name: "get_import_status",
        arguments: { importId },
      },
    );
    const status = statusRes.body.result?.structuredContent as {
      processedRows: number;
      succeededRows: number;
      failedRows: number;
    };
    expect(status.processedRows).toBe(3);
    expect(status.succeededRows).toBe(2);
    expect(status.failedRows).toBe(1);
  });

  it("refuses remaining batches when the initiating user is removed from D1 mid-import", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const csvLines = ["customer_id,product_sku,quantity,status,order_date"];
    for (let i = 1; i <= 55; i += 1) {
      csvLines.push(`cust_a1,SKU-A1,1,completed,2026-11-20`);
    }

    const enqueueRes = await mcpCall<CallToolPayload>(
      revocableA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: csvLines.join("\n") },
      },
    );
    expect(enqueueRes.status).toBe(200);
    expect(enqueueRes.body.result?.isError).toBeUndefined();
    const importId = String(
      enqueueRes.body.result?.structuredContent?.importId ?? "",
    );
    expect(sent).toHaveLength(2);
    expect(sent[0]!.rows).toHaveLength(50);
    expect(sent[1]!.rows).toHaveLength(5);

    const firstDelivery = createMockBatch([sent[0]!]);
    const firstSummary = await handleImportQueueBatch(firstDelivery.batch, env);
    expect(firstSummary.acked).toBe(1);
    expect(firstSummary.refused).toBe(0);
    expect(db.orders).toHaveLength(50);

    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(revocableA.orgId, revocableA.userId)
      .run();

    const secondDelivery = createMockBatch([sent[1]!]);
    const secondSummary = await handleImportQueueBatch(secondDelivery.batch, env);
    expect(secondSummary.acked).toBe(1);
    expect(secondSummary.retried).toBe(0);
    expect(secondSummary.refused).toBe(1);
    expect(secondDelivery.messages[0]!.acked).toBe(true);
    expect(secondDelivery.messages[0]!.retried).toBe(false);

    expect(db.orders).toHaveLength(50);
    const header = db.orderImports.find((h) => h.import_id === importId);
    expect(header?.status).toBe("refused");
    expect(header?.succeeded_rows).toBe(50);
    expect(header?.refused_rows).toBe(5);
    expect(header?.processed_rows).toBe(55);
    expect(header?.refusal_reason).toContain("no longer an authorized member");
  });

  it("refuses remaining batches when the initiating user is demoted to an unauthorized role mid-import", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const demoteSignUp = await signUpUser({
      name: "Evan Demotable",
      email: "evan.q12@company-a.test",
      password: "Password123!E",
    });
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        aliceA.orgId,
        demoteSignUp.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    const demotableA = await issueOAuthTokenForSession({
      clientId,
      cookieHeader: demoteSignUp.cookieHeader,
      userId: demoteSignUp.userId,
      email: "evan.q12@company-a.test",
      targetOrgId: aliceA.orgId,
    });

    const csvLines = ["customer_id,product_sku,quantity,status,order_date"];
    for (let i = 1; i <= 55; i += 1) {
      csvLines.push(`cust_a1,SKU-A1,1,completed,2026-11-20`);
    }

    const enqueueRes = await mcpCall<CallToolPayload>(
      demotableA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: csvLines.join("\n") },
      },
    );
    expect(enqueueRes.status).toBe(200);
    const importId = String(
      enqueueRes.body.result?.structuredContent?.importId ?? "",
    );
    expect(sent).toHaveLength(2);

    const firstDelivery = createMockBatch([sent[0]!]);
    await handleImportQueueBatch(firstDelivery.batch, env);
    expect(db.orders).toHaveLength(50);

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("viewer", demotableA.orgId, demotableA.userId)
      .run();

    const secondDelivery = createMockBatch([sent[1]!]);
    const secondSummary = await handleImportQueueBatch(secondDelivery.batch, env);
    expect(secondSummary.acked).toBe(1);
    expect(secondSummary.retried).toBe(0);
    expect(secondSummary.refused).toBe(1);
    expect(db.orders).toHaveLength(50);

    const header = db.orderImports.find((h) => h.import_id === importId);
    expect(header?.status).toBe("refused");
    expect(header?.succeeded_rows).toBe(50);
    expect(header?.refused_rows).toBe(5);
    expect(header?.refusal_reason).toContain("no longer an authorized member");
  });

  it("blocks cross-tenant queue tampering, cross-company status reads, and cross-user status reads", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const csv = [
      "customer_id,product_sku,quantity,status,order_date",
      "cust_a1,SKU-A1,2,completed,2026-11-21",
    ].join("\n");

    const enqueueRes = await mcpCall<CallToolPayload>(
      aliceA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv },
      },
    );
    const importId = String(
      enqueueRes.body.result?.structuredContent?.importId ?? "",
    );

    const tamperedMessage: ImportBatchMessage = {
      ...sent[0]!,
      orgId: bobB.orgId,
      userId: bobB.userId,
      rows: [
        {
          rowNumber: 1,
          customerId: "cust_b1",
          productSku: "SKU-B1",
          quantity: 10,
          status: "completed",
          orderDate: "2026-11-21",
        },
      ],
    };

    const tamperedBatch = createMockBatch([tamperedMessage]);
    const tamperedSummary = await handleImportQueueBatch(tamperedBatch.batch, env);
    expect(tamperedSummary.acked).toBe(1);
    expect(tamperedSummary.ignored).toBe(1);
    expect(db.orders.filter((o) => o.org_id === bobB.orgId)).toHaveLength(0);

    const bobRead = await mcpCall<CallToolPayload>(
      bobB.accessToken,
      "tools/call",
      {
        name: "get_import_status",
        arguments: { importId },
      },
    );
    expect(bobRead.body.result?.isError).toBe(true);
    expect(bobRead.body.result?.content[0]?.text).toBe("Import not found.");

    const colleagueRead = await mcpCall<CallToolPayload>(
      colleagueA.accessToken,
      "tools/call",
      {
        name: "get_import_status",
        arguments: { importId },
      },
    );
    expect(colleagueRead.body.result?.isError).toBe(true);
    expect(colleagueRead.body.result?.content[0]?.text).toBe("Import not found.");
  });

  it("retries transient DB errors while acking malformed poison messages without retrying", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const csv = [
      "customer_id,product_sku,quantity",
      "cust_a1,SKU-A1,2",
    ].join("\n");

    await mcpCall<CallToolPayload>(aliceA.accessToken, "tools/call", {
      name: "bulk_import_orders",
      arguments: { csv },
    });

    db.transientErrorRemaining = 1;
    const transientDelivery = createMockBatch([sent[0]!]);
    const transientSummary = await handleImportQueueBatch(
      transientDelivery.batch,
      env,
    );
    expect(transientSummary.retried).toBe(1);
    expect(transientSummary.acked).toBe(0);
    expect(transientDelivery.messages[0]!.retried).toBe(true);
    expect(transientDelivery.messages[0]!.acked).toBe(false);

    const retryDelivery = createMockBatch([sent[0]!]);
    const retrySummary = await handleImportQueueBatch(retryDelivery.batch, env);
    expect(retrySummary.acked).toBe(1);
    expect(retrySummary.retried).toBe(0);
    expect(db.orders).toHaveLength(1);

    const poisonBatch = createMockBatch([
      {
        orgId: "bad org!",
        importId: "not-valid",
      } as unknown as ImportBatchMessage,
    ]);
    const poisonSummary = await handleImportQueueBatch(poisonBatch.batch, env);
    expect(poisonSummary.acked).toBe(1);
    expect(poisonSummary.retried).toBe(0);
    expect(poisonSummary.ignored).toBe(1);
    expect(poisonBatch.messages[0]!.acked).toBe(true);
    expect(poisonBatch.messages[0]!.retried).toBe(false);
  });

  it("validates CSV headers, rejects price overrides and strict-schema tenant overrides, and enforces write rate limits", async () => {
    const db = createSeededSimDb();
    const { queue, sent } = createCapturingQueue();
    setTestTenantRunner(createSimRunner(db));
    setTestTenantRoutingLookup(async () => ({
      tier: "shared",
      databaseBindingName: "HYPERDRIVE_SHARED",
    }));
    setTestQueueProducer(queue);

    const missingHeaderRes = await mcpCall<CallToolPayload>(
      colleagueA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: { csv: "customer_id,quantity\ncust_a1,2" },
      },
    );
    expect(missingHeaderRes.body.result?.isError).toBe(true);
    expect(missingHeaderRes.body.result?.content[0]?.text).toContain(
      "Missing required CSV header column",
    );
    expect(sent).toHaveLength(0);

    const priceOverrideRes = await mcpCall<CallToolPayload>(
      colleagueA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: {
          csv: "customer_id,product_sku,quantity,unit_price\ncust_a1,SKU-A1,2,0.01",
        },
      },
    );
    expect(priceOverrideRes.body.result?.isError).toBe(true);
    expect(priceOverrideRes.body.result?.content[0]?.text).toContain(
      "catalog",
    );
    expect(sent).toHaveLength(0);

    const orgOverrideRes = await mcpCall<CallToolPayload>(
      colleagueA.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: {
          csv: "customer_id,product_sku,quantity\ncust_a1,SKU-A1,1",
          org_id: bobB.orgId,
        },
      },
    );
    expect(
      orgOverrideRes.body.error !== undefined ||
        orgOverrideRes.body.result?.isError === true,
    ).toBe(true);
    expect(sent).toHaveLength(0);

    for (let i = 0; i < MAX_WRITES_PER_MINUTE; i += 1) {
      await mcpCall<CallToolPayload>(bobB.accessToken, "tools/call", {
        name: "bulk_import_orders",
        arguments: {
          csv: "customer_id,product_sku,quantity\ncust_b1,SKU-B1,1",
        },
      });
    }
    const rateLimitedRes = await mcpCall<CallToolPayload>(
      bobB.accessToken,
      "tools/call",
      {
        name: "bulk_import_orders",
        arguments: {
          csv: "customer_id,product_sku,quantity\ncust_b1,SKU-B1,1",
        },
      },
    );
    expect(rateLimitedRes.body.result?.isError).toBe(true);
    expect(rateLimitedRes.body.result?.content[0]?.text).toContain(
      "Rate limit exceeded",
    );
  });
});
