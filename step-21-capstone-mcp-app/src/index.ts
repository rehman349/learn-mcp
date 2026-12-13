import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/server/ext/skills";
import {
  createMcpHandler,
  type StatelessMcpHandler,
} from "agents/mcp/server";
import { z } from "zod";
import { createAuth, resolveOrigin } from "./auth";
import {
  DatabaseConfigError,
  ResourceNotFoundError,
  ToolValidationError,
  resolveDatabaseUrl,
  resolveTenantRunner,
} from "./db";
import { WIDGET_HTML } from "./generated/widgets";
import {
  cancelPurchaseOrder,
  enrichPoDraft,
  getInventoryKpis,
  getPurchaseOrder,
  getTenantConfig,
  insertPurchaseOrderFromDraft,
  listPurchaseOrders,
  listStockLevels,
  listSuppliers,
  recordStockMovement,
  validatePoDraftRefs,
  writeOffExpiredBatch,
} from "./inventory";
import {
  getCurrentTraceId,
  logToolCall,
  resolveRuntimeMetadata,
  resolveTraceId,
  runWithTraceContext,
  withTraceSpan,
} from "./observability";
import {
  htmlResponse,
  renderAuthErrorPage,
  renderConsentPage,
  renderLoginPage,
} from "./pages";
import {
  MAX_DRAFT_ITEMS,
  MAX_DRAFT_QTY,
  PurchaseOrderDraft,
  getPoDraftStub,
} from "./po-draft-do";
import {
  PO_APPROVAL_EVENT_TYPE,
  PO_DELIVERY_EVENT_TYPE,
  PoApprovalWorkflow,
  resolvePoWorkflow,
  resolvePoWorkflowName,
} from "./po-workflow";
import {
  CONFIRMATION_TTL_SECONDS,
  UNTRUSTED_DATA_POLICY,
  collectKnownSecrets,
  hasRequiredScope,
  recordToolAuditLog,
  redactSecrets,
  resolveConfirmationHmacSecret,
  sealConfirmationState,
  verifyConfirmationState,
  verifyTokenClaimsStrict,
  wrapUntrustedTextLine,
  type ToolScope,
} from "./security";
import {
  buildCompanyPlaybookSkillUri,
  createInventorySkillsExtension,
} from "./skills";
import {
  ensurePersonalOrganization,
  isManagerRole,
  listUserOrganizations,
  lookupActiveMembership,
  type TenantContext,
} from "./tenant";

export { PoApprovalWorkflow, PurchaseOrderDraft };

export const KPI_DASHBOARD_RESOURCE_URI =
  "ui://stockroom-inv/kpi-dashboard.html";
export const STOCK_TABLE_RESOURCE_URI = "ui://stockroom-inv/stock-table.html";
export const REORDER_FORM_RESOURCE_URI = "ui://stockroom-inv/reorder-form.html";
export const PO_CARD_RESOURCE_URI = "ui://stockroom-inv/po-card.html";

const WIDGET_RESOURCE_META = {
  ui: {
    prefersBorder: true,
    csp: {
      connectDomains: [] as string[],
      resourceDomains: [] as string[],
      frameDomains: [] as string[],
      baseUriDomains: [] as string[],
    },
  },
};

const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Trace-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id, X-Trace-Id",
  "Access-Control-Max-Age": "86400",
};

const MCP_RESPONSE_HEADERS: Record<string, string> = {
  ...MCP_CORS_HEADERS,
  "Cache-Control": "private, no-store",
};

const OAUTH_PUBLIC_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
  "Access-Control-Max-Age": "86400",
};

function withHeaders(
  response: Response,
  extra: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isPublicOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register" ||
    pathname === "/api/auth/oauth2/introspect" ||
    pathname === "/api/auth/oauth2/revoke" ||
    pathname === "/api/auth/oauth2/userinfo"
  );
}

function requireTenantContext(authInfo: AuthInfo | undefined): TenantContext {
  const candidate = authInfo?.extra?.tenantContext;
  if (typeof candidate !== "object" || candidate === null) {
    throw new Error("Missing verified tenant context.");
  }
  const rec = candidate as Record<string, unknown>;
  if (
    typeof rec.orgId !== "string" ||
    typeof rec.userId !== "string" ||
    (rec.orgRole !== "owner" &&
      rec.orgRole !== "admin" &&
      rec.orgRole !== "member") ||
    (rec.role !== "manager" && rec.role !== "staff")
  ) {
    throw new Error("Invalid verified tenant context.");
  }
  return {
    orgId: rec.orgId,
    userId: rec.userId,
    orgRole: rec.orgRole,
    role: rec.role,
  };
}

function formatToolError(error: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  const knownSecrets = collectKnownSecrets(env);
  if (
    error instanceof ToolValidationError ||
    error instanceof ResourceNotFoundError
  ) {
    return {
      isError: true,
      content: [
        { type: "text", text: redactSecrets(error.message, knownSecrets) },
      ],
    };
  }
  if (error instanceof DatabaseConfigError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Inventory database is not configured. Verify DATABASE_URL secret.",
        },
      ],
    };
  }
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Failed to complete inventory operation. Verify database connectivity and permissions.",
      },
    ],
  };
}

function forbiddenManagerResponse(action: string, role: string): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Forbidden (403): Only warehouse managers (company owner/admin) can ${action}. Your current role is "${role}".`,
      },
    ],
  };
}

const TOOL_SECURITY_POLICY: Record<
  string,
  { scope: ToolScope; access: "read" | "write" }
> = {
  get_inventory_kpis: { scope: "inventory:read", access: "read" },
  list_stock_levels: { scope: "inventory:read", access: "read" },
  record_stock_movement: { scope: "inventory:write", access: "write" },
  list_suppliers: { scope: "inventory:read", access: "read" },
  list_purchase_orders: { scope: "po:read", access: "read" },
  get_purchase_order: { scope: "po:read", access: "read" },
  cancel_purchase_order: { scope: "po:cancel", access: "write" },
  write_off_expired_batch: { scope: "inventory:write", access: "write" },
  get_po_draft: { scope: "po:read", access: "read" },
  add_to_po_draft: { scope: "po:write", access: "write" },
  remove_from_po_draft: { scope: "po:write", access: "write" },
  submit_po_draft: { scope: "po:write", access: "write" },
  approve_purchase_order: { scope: "po:approve", access: "write" },
  confirm_po_delivery: { scope: "po:write", access: "write" },
  get_reorder_playbook: { scope: "inventory:read", access: "read" },
};

function createServer(
  ctx: TenantContext,
  grantedScopes: readonly string[] = [],
): McpServer {
  const runtimeMeta = resolveRuntimeMetadata(env);
  const server = new McpServer({
    name: "learn-mcp-step-21",
    version: runtimeMeta.releaseVersion,
  });

  const runForTenant = resolveTenantRunner(env);
  const draftStub = getPoDraftStub(env, ctx);
  const knownSecrets = collectKnownSecrets(env);

  createInventorySkillsExtension(ctx, runForTenant).attach(server);

  const rawRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((
    toolName: string,
    config: unknown,
    cb: (args: unknown, extra: unknown) => Promise<unknown>,
  ) => {
    const policy = TOOL_SECURITY_POLICY[toolName];
    const wrappedCb = async (args: unknown, extra: unknown) => {
      const startMs = Date.now();
      const traceId = getCurrentTraceId();

      if (policy && !hasRequiredScope(grantedScopes, policy.scope)) {
        await recordToolAuditLog(runForTenant, ctx, {
          toolName,
          outcome: "denied",
          errorCode: "FORBIDDEN_SCOPE",
        });
        logToolCall({
          traceId,
          tool: toolName,
          orgId: ctx.orgId,
          userId: ctx.userId,
          durationMs: Date.now() - startMs,
          outcome: "denied",
          errorCode: "FORBIDDEN_SCOPE",
          knownSecrets,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Missing required scope "${policy.scope}" to call "${toolName}".`,
            },
          ],
        };
      }

      if (policy) {
        const rateLimit =
          policy.access === "read"
            ? await draftStub.consumeReadRateLimit()
            : await draftStub.consumeWriteRateLimit();
        if (!rateLimit.allowed) {
          const code =
            policy.access === "read" ? "RATE_LIMIT_READ" : "RATE_LIMIT_WRITE";
          await recordToolAuditLog(runForTenant, ctx, {
            toolName,
            outcome: "denied",
            errorCode: code,
          });
          logToolCall({
            traceId,
            tool: toolName,
            orgId: ctx.orgId,
            userId: ctx.userId,
            durationMs: Date.now() - startMs,
            outcome: "denied",
            errorCode: code,
            knownSecrets,
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Rate limit exceeded for ${policy.access} tool "${toolName}" (${rateLimit.currentCount}/${rateLimit.limit} per minute). Retry after ${rateLimit.retryAfterSeconds}s.`,
              },
            ],
          };
        }
      }

      try {
        const rawResult = (await cb(args, extra)) as {
          isError?: boolean;
          content?: Array<{ type: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
        };
        if (rawResult?.isError && Array.isArray(rawResult.content)) {
          for (const item of rawResult.content) {
            if (typeof item.text === "string") {
              item.text = redactSecrets(item.text, knownSecrets);
            }
          }
          const firstText = rawResult.content[0]?.text ?? "";
          const outcome = firstText.includes("Forbidden (403)")
            ? "denied"
            : "error";
          const errorCode =
            outcome === "denied" ? "FORBIDDEN" : "TOOL_ERROR";
          await recordToolAuditLog(runForTenant, ctx, {
            toolName,
            outcome,
            errorCode,
          });
          logToolCall({
            traceId,
            tool: toolName,
            orgId: ctx.orgId,
            userId: ctx.userId,
            durationMs: Date.now() - startMs,
            outcome,
            errorCode,
            knownSecrets,
          });
        } else if (rawResult?.structuredContent?.status === "input_required") {
          await recordToolAuditLog(runForTenant, ctx, {
            toolName,
            outcome: "input_required",
            errorCode: null,
          });
          logToolCall({
            traceId,
            tool: toolName,
            orgId: ctx.orgId,
            userId: ctx.userId,
            durationMs: Date.now() - startMs,
            outcome: "input_required",
            errorCode: null,
            knownSecrets,
          });
        } else {
          await recordToolAuditLog(runForTenant, ctx, {
            toolName,
            outcome: "ok",
            errorCode: null,
          });
          logToolCall({
            traceId,
            tool: toolName,
            orgId: ctx.orgId,
            userId: ctx.userId,
            durationMs: Date.now() - startMs,
            outcome: "ok",
            errorCode: null,
            knownSecrets,
          });
        }
        return rawResult;
      } catch (error) {
        await recordToolAuditLog(runForTenant, ctx, {
          toolName,
          outcome: "error",
          errorCode: "UNHANDLED_ERROR",
        });
        logToolCall({
          traceId,
          tool: toolName,
          orgId: ctx.orgId,
          userId: ctx.userId,
          durationMs: Date.now() - startMs,
          outcome: "error",
          errorCode: "UNHANDLED_ERROR",
          knownSecrets,
        });
        return formatToolError(error);
      }
    };
    return (
      rawRegisterTool as unknown as (
        n: string,
        c: unknown,
        h: (a: unknown, e: unknown) => Promise<unknown>,
      ) => unknown
    )(toolName, config, wrappedCb);
  }) as typeof server.registerTool;

  registerAppTool(
    server,
    "get_inventory_kpis",
    {
      title: "Get Inventory KPIs",
      description:
        "Fetch headline warehouse KPIs for the signed-in company (total stock valuation, low-stock SKUs, FEFO batches expiring within 14 days, expired batches, pending-approval POs, and caller's active PO draft item count) and render the InventoryKpiCard widget. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: KPI_DASHBOARD_RESOURCE_URI },
      },
    },
    async () => {
      try {
        const [kpis, draft] = await Promise.all([
          runForTenant(ctx, (tx) => getInventoryKpis(tx, ctx), "read_only"),
          withTraceSpan({ orgId: ctx.orgId, userId: ctx.userId }, "do.draft.get", {}, () =>
            draftStub.getDraft(),
          ),
        ]);
        const activeDraftItemCount = draft?.items.length ?? 0;
        const valueDollars = (kpis.totalInventoryValueCents / 100).toFixed(2);
        const text = [
          `${kpis.companyName} Inventory KPIs (${kpis.currency}):`,
          `- Total Inventory Value: ${kpis.currency} ${valueDollars} across ${kpis.totalSkuCount} SKU(s)`,
          `- Low-Stock SKUs: ${kpis.lowStockSkuCount}`,
          `- Expiring within 14 days (FEFO): ${kpis.expiringBatchesCount} batch(es) | Expired: ${kpis.expiredBatchesCount}`,
          `- Pending Approval POs: ${kpis.pendingApprovalPoCount} (Total Open POs: ${kpis.openPoCount})`,
          `- Your Active PO Draft: ${activeDraftItemCount} item(s)`,
        ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ...kpis,
            activeDraftItemCount,
            userRole: ctx.role,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "list_stock_levels",
    {
      title: "List Stock Levels and FEFO Batches",
      description:
        "List products for the signed-in company with live on-hand quantities, Days-of-Stock Runway, nearest FEFO expiry date and risk pill (safe, expiring_soon, expired), and batch breakdown, rendering the StockTable widget. Supports filtering by lowStockOnly, expiringWithinDays, category, and search. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          lowStockOnly: z
            .boolean()
            .optional()
            .describe("When true, return only SKUs at or below reorder point."),
          expiringWithinDays: z
            .number()
            .int()
            .min(0)
            .max(365)
            .optional()
            .describe("Return only SKUs with a batch expiring within this many days (including already expired)."),
          category: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe("Optional exact category filter."),
          search: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe("Optional SKU, name, or category substring filter."),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: STOCK_TABLE_RESOURCE_URI },
      },
    },
    async (args) => {
      try {
        const [items, tenant] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => listStockLevels(tx, ctx, args),
            "read_only",
          ),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);
        const text =
          items.length === 0
            ? "No stock items matched your filter for this company."
            : [
                `Showing ${items.length} SKU(s) for ${tenant.companyName} (${tenant.currency}):`,
                ...items.map(
                  (i) =>
                    `- ${i.sku} (${i.name}): ${i.quantityOnHand} ${i.unit} on hand (reorder ${i.reorderPoint}, runway ${i.daysOfStockRunway}d, nearest expiry ${i.nearestExpiryDate ?? "none"} [${i.fefoRisk}])`,
                ),
              ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            tableMode: "stock" as const,
            currency: tenant.currency,
            items,
            returnedCount: items.length,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record Stock Movement",
      description:
        "Record a transactional stock receipt, sale deduction, or inventory adjustment against an existing batch in Neon for the signed-in company. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          sku: z.string().trim().min(1).max(64),
          batchId: z.string().trim().min(1).max(64),
          movementType: z.enum(["receipt", "sale", "adjustment"]),
          quantityDelta: z.number().int().min(-100000).max(100000),
          note: z.string().trim().max(400).optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const res = await runForTenant(
          ctx,
          (tx) => recordStockMovement(tx, ctx, args),
          "read_write",
        );
        return {
          content: [
            {
              type: "text",
              text: `Recorded ${args.movementType} (${args.quantityDelta > 0 ? "+" : ""}${args.quantityDelta}) on batch ${res.batchId} (${res.sku}). New on-hand quantity: ${res.newQuantityOnHand}. Movement ID: ${res.movementId}.`,
            },
          ],
          structuredContent: {
            ...res,
            movementType: args.movementType,
            quantityDelta: args.quantityDelta,
            note: args.note ?? "",
            untrustedData: true as const,
            dataPolicy: UNTRUSTED_DATA_POLICY,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "list_suppliers",
    {
      title: "List Company Suppliers",
      description:
        "List suppliers for the signed-in company with lead times, payment terms, SKU counts, and supplier notes wrapped as untrusted data, rendering the StockTable widget in suppliers mode. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: STOCK_TABLE_RESOURCE_URI },
      },
    },
    async () => {
      try {
        const suppliers = await runForTenant(
          ctx,
          (tx) => listSuppliers(tx, ctx),
          "read_only",
        );
        const text =
          suppliers.length === 0
            ? "No suppliers configured for your company."
            : [
                `Suppliers (${suppliers.length}):`,
                ...suppliers.map(
                  (s) =>
                    `- ${s.name} (${s.supplierId}): lead time ${s.leadTimeDays}d, terms ${s.paymentTerms}, ${s.skuCount} SKU(s), notes: ${wrapUntrustedTextLine(s.notes)}`,
                ),
              ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            tableMode: "suppliers" as const,
            suppliers,
            returnedCount: suppliers.length,
            untrustedData: true as const,
            dataPolicy: UNTRUSTED_DATA_POLICY,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description:
        "List purchase orders for the signed-in company (optionally filtered by status) with line items, unit-cost variance indicators vs catalog baseline, and Workflow status, rendering the PurchaseOrderCard widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          status: z
            .enum([
              "draft",
              "pending_approval",
              "approved",
              "sent",
              "delivered",
              "cancelled",
              "refused",
            ])
            .optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_RESOURCE_URI },
      },
    },
    async ({ status }) => {
      try {
        const [orders, tenant] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => listPurchaseOrders(tx, ctx, status),
            "read_only",
          ),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);
        const text =
          orders.length === 0
            ? "No purchase orders found for your company."
            : [
                `Purchase orders (${orders.length}):`,
                ...orders.map(
                  (po) =>
                    `- ${po.poId} | ${po.supplierName} | ${po.status} | ${tenant.currency} ${(po.totalCents / 100).toFixed(2)} | notes: ${wrapUntrustedTextLine(po.notes)}`,
                ),
              ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: tenant.currency,
            userRole: ctx.role,
            purchaseOrder: orders[0] ?? null,
            purchaseOrders: orders,
            untrustedData: true as const,
            dataPolicy: UNTRUSTED_DATA_POLICY,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get Purchase Order Detail",
      description:
        "Inspect a single purchase order belonging to the signed-in company with line items, baseline unit-cost variance check, and Workflow progress, rendering the PurchaseOrderCard widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          poId: z.string().trim().min(1).max(64),
        })
        .strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_RESOURCE_URI },
      },
    },
    async ({ poId }) => {
      try {
        const [po, tenant] = await Promise.all([
          runForTenant(ctx, (tx) => getPurchaseOrder(tx, ctx, poId), "read_only"),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);
        const text = [
          `PO ${po.poId} (${po.status}) - ${po.supplierName}: ${tenant.currency} ${(po.totalCents / 100).toFixed(2)}`,
          `Notes: ${wrapUntrustedTextLine(po.notes)}`,
          ...po.items.map(
            (i) =>
              `- ${i.sku} (${i.productName}): ${i.quantity} x ${(i.unitCostCents / 100).toFixed(2)} (baseline ${(i.baselineUnitCostCents / 100).toFixed(2)}, variance ${i.costVariancePercent >= 0 ? "+" : ""}${i.costVariancePercent}%)`,
          ),
        ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: tenant.currency,
            userRole: ctx.role,
            purchaseOrder: po,
            purchaseOrders: [po],
            untrustedData: true as const,
            dataPolicy: UNTRUSTED_DATA_POLICY,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order (Manager Only)",
      description:
        "Destructive manager-only action to cancel an open purchase order. Requires explicit form-mode elicitation confirmation via HMAC-sealed requestState (with two-call fallback). Never accepts a company or user ID.",
      inputSchema: z
        .object({
          poId: z.string().trim().min(1).max(64),
          confirm: z.boolean().optional(),
          confirmText: z.string().trim().max(64).optional(),
          requestState: z.string().trim().max(1024).optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ poId, confirm, confirmText, requestState }) => {
      if (!isManagerRole(ctx.role)) {
        return forbiddenManagerResponse("cancel purchase orders", ctx.role);
      }
      try {
        const existing = await runForTenant(
          ctx,
          (tx) => getPurchaseOrder(tx, ctx, poId),
          "read_only",
        );
        const secret = resolveConfirmationHmacSecret(env);
        const expectedPhrase = `CANCEL ${poId}`;

        if (!confirm || !requestState) {
          const sealed = await sealConfirmationState(secret, {
            orgId: ctx.orgId,
            userId: ctx.userId,
            toolName: "cancel_purchase_order",
            args: { poId },
            confirmPhrase: expectedPhrase,
          });
          const msg = `Confirm cancellation of purchase order ${poId} (${existing.supplierName}, ${(existing.totalCents / 100).toFixed(2)}). Type "${expectedPhrase}" and submit requestState to proceed.`;
          return {
            content: [{ type: "text", text: msg }],
            structuredContent: {
              status: "input_required" as const,
              elicitation: {
                mode: "form" as const,
                message: msg,
                requestedSchema: {
                  type: "object",
                  properties: {
                    confirm: { type: "boolean", title: `Cancel ${poId}` },
                    confirmText: {
                      type: "string",
                      title: `Type "${expectedPhrase}"`,
                    },
                  },
                  required: ["confirm", "confirmText"],
                },
              },
              requestState: sealed,
              confirmPhrase: expectedPhrase,
              expiresInSeconds: CONFIRMATION_TTL_SECONDS,
            },
          };
        }

        const verified = await verifyConfirmationState(secret, requestState, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          toolName: "cancel_purchase_order",
          args: { poId },
          confirmText: confirmText ?? expectedPhrase,
        });
        if (!verified.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: verified.message }],
          };
        }

        const nonceConsumption = await getPoDraftStub(
          env,
          ctx,
        ).consumeConfirmationNonce(
          verified.payload.nonce,
          verified.payload.exp * 1000,
        );
        if (!nonceConsumption.consumed) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Forbidden (403): Confirmation token has already been used (replay rejected). Request a new confirmation.",
              },
            ],
          };
        }

        const cancelled = await runForTenant(
          ctx,
          (tx) => cancelPurchaseOrder(tx, ctx, poId),
          "read_write",
        );
        return {
          content: [
            {
              type: "text",
              text: `Cancelled purchase order ${cancelled.poId} (${cancelled.supplierName}).`,
            },
          ],
          structuredContent: {
            poId: cancelled.poId,
            status: cancelled.status,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "write_off_expired_batch",
    {
      title: "Write Off Expired Batch (Manager Only)",
      description:
        "Destructive manager-only action to zero out an expired stock batch and record a write_off stock movement. Requires HMAC-sealed elicitation confirmation (+ two-call fallback). Never accepts a company or user ID.",
      inputSchema: z
        .object({
          batchId: z.string().trim().min(1).max(64),
          reason: z.string().trim().min(3).max(300),
          confirm: z.boolean().optional(),
          confirmText: z.string().trim().max(64).optional(),
          requestState: z.string().trim().max(1024).optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ batchId, reason, confirm, confirmText, requestState }) => {
      if (!isManagerRole(ctx.role)) {
        return forbiddenManagerResponse("write off expired stock batches", ctx.role);
      }
      try {
        const secret = resolveConfirmationHmacSecret(env);
        const expectedPhrase = `WRITEOFF ${batchId}`;
        if (!confirm || !requestState) {
          const sealed = await sealConfirmationState(secret, {
            orgId: ctx.orgId,
            userId: ctx.userId,
            toolName: "write_off_expired_batch",
            args: { batchId, reason },
            confirmPhrase: expectedPhrase,
          });
          const msg = `Confirm permanent write-off of batch ${batchId} (reason: ${reason}). Re-call with confirm=true, confirmText="${expectedPhrase}", and requestState.`;
          return {
            content: [{ type: "text", text: msg }],
            structuredContent: {
              status: "input_required" as const,
              elicitation: {
                mode: "form" as const,
                message: msg,
                requestedSchema: {
                  type: "object",
                  properties: {
                    confirm: { type: "boolean", title: `Write off ${batchId}` },
                    confirmText: {
                      type: "string",
                      title: `Type "${expectedPhrase}"`,
                    },
                  },
                  required: ["confirm", "confirmText"],
                },
              },
              requestState: sealed,
              confirmPhrase: expectedPhrase,
              expiresInSeconds: CONFIRMATION_TTL_SECONDS,
            },
          };
        }

        const verified = await verifyConfirmationState(secret, requestState, {
          orgId: ctx.orgId,
          userId: ctx.userId,
          toolName: "write_off_expired_batch",
          args: { batchId, reason },
          confirmText: confirmText ?? expectedPhrase,
        });
        if (!verified.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: verified.message }],
          };
        }

        const nonceConsumption = await getPoDraftStub(
          env,
          ctx,
        ).consumeConfirmationNonce(
          verified.payload.nonce,
          verified.payload.exp * 1000,
        );
        if (!nonceConsumption.consumed) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Forbidden (403): Confirmation token has already been used (replay rejected). Request a new confirmation.",
              },
            ],
          };
        }

        const result = await runForTenant(
          ctx,
          (tx) => writeOffExpiredBatch(tx, ctx, { batchId, reason }),
          "read_write",
        );
        return {
          content: [
            {
              type: "text",
              text: `Wrote off ${result.unitsWrittenOff} unit(s) from expired batch ${result.batchId} (${result.sku}). Movement ID: ${result.movementId}.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_po_draft",
    {
      title: "Get Purchase Order Draft",
      description:
        "Inspect the signed-in user's live PurchaseOrderDraft Durable Object together with company suppliers and catalog SKUs, rendering the ReorderForm widget. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: REORDER_FORM_RESOURCE_URI },
      },
    },
    async () => {
      try {
        const [rawDraft, tenant, suppliers, stock] = await Promise.all([
          withTraceSpan({ orgId: ctx.orgId, userId: ctx.userId }, "do.draft.get", {}, () =>
            draftStub.getDraft(),
          ),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
          runForTenant(ctx, (tx) => listSuppliers(tx, ctx), "read_only"),
          runForTenant(ctx, (tx) => listStockLevels(tx, ctx, {}), "read_only"),
        ]);

        const enriched = rawDraft
          ? await runForTenant(
              ctx,
              (tx) => enrichPoDraft(tx, ctx, rawDraft),
              "read_only",
            )
          : null;

        const text = enriched
          ? `Active PO draft for ${enriched.supplierName ?? enriched.supplierId ?? "unassigned supplier"}: ${enriched.itemCount} SKU(s), ${enriched.totalUnits} unit(s), est. ${tenant.currency} ${(enriched.estimatedTotalCents / 100).toFixed(2)}.`
          : "No active purchase order draft yet. Use add_to_po_draft or the ReorderForm widget to start one.";

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: tenant.currency,
            hasDraft: Boolean(enriched && enriched.itemCount > 0),
            draft: enriched,
            suppliers: suppliers.map((s) => ({
              supplierId: s.supplierId,
              name: s.name,
              leadTimeDays: s.leadTimeDays,
            })),
            catalog: stock.map((p) => ({
              sku: p.sku,
              name: p.name,
              defaultSupplierId: p.defaultSupplierId,
              unitCostCents: p.unitCostCents,
              quantityOnHand: p.quantityOnHand,
              reorderPoint: p.reorderPoint,
            })),
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "add_to_po_draft",
    {
      title: "Add Items to Purchase Order Draft",
      description:
        "Add or update supplier, notes, and SKU quantities in the signed-in user's PurchaseOrderDraft Durable Object (validated against the signed-in company's Neon catalog) and render the ReorderForm widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          supplierId: z.string().trim().min(1).max(64).optional(),
          notes: z.string().trim().max(400).optional(),
          items: z
            .array(
              z
                .object({
                  sku: z.string().trim().min(1).max(64),
                  quantity: z.number().int().min(1).max(MAX_DRAFT_QTY),
                  unitCostCents: z.number().int().min(0).optional(),
                })
                .strict(),
            )
            .min(1)
            .max(MAX_DRAFT_ITEMS)
            .optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: REORDER_FORM_RESOURCE_URI },
      },
    },
    async (args) => {
      try {
        await runForTenant(
          ctx,
          (tx) =>
            validatePoDraftRefs(tx, ctx, {
              supplierId: args.supplierId,
              skus: (args.items ?? []).map((i) => i.sku),
            }),
          "read_only",
        );

        const updated = await withTraceSpan(
          { orgId: ctx.orgId, userId: ctx.userId },
          "do.draft.add",
          { itemCount: args.items?.length ?? 0 },
          () => draftStub.addToDraft(args),
        );

        const [enriched, tenant] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => enrichPoDraft(tx, ctx, updated),
            "read_only",
          ),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);

        return {
          content: [
            {
              type: "text",
              text: `Updated PO draft (${enriched.itemCount} SKU(s), ${enriched.totalUnits} units, est. ${tenant.currency} ${(enriched.estimatedTotalCents / 100).toFixed(2)}).`,
            },
          ],
          structuredContent: {
            currency: tenant.currency,
            hasDraft: enriched.itemCount > 0,
            draft: enriched,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "remove_from_po_draft",
    {
      title: "Remove SKU from Purchase Order Draft",
      description:
        "Remove a SKU line from the signed-in user's PurchaseOrderDraft Durable Object and render the updated ReorderForm widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          sku: z.string().trim().min(1).max(64),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: REORDER_FORM_RESOURCE_URI },
      },
    },
    async ({ sku }) => {
      try {
        const updated = await draftStub.removeItem(sku);
        const [enriched, tenant] = await Promise.all([
          updated
            ? runForTenant(
                ctx,
                (tx) => enrichPoDraft(tx, ctx, updated),
                "read_only",
              )
            : Promise.resolve(null),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);
        return {
          content: [
            {
              type: "text",
              text: `Removed ${sku} from your PO draft.`,
            },
          ],
          structuredContent: {
            currency: tenant.currency,
            hasDraft: Boolean(enriched && enriched.itemCount > 0),
            draft: enriched,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "submit_po_draft",
    {
      title: "Submit Purchase Order Draft",
      description:
        "Convert the signed-in user's PurchaseOrderDraft Durable Object into a Neon purchase order in 'pending_approval' status, start the durable PoApprovalWorkflow, clear the draft, and render the PurchaseOrderCard widget. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_RESOURCE_URI },
      },
    },
    async () => {
      try {
        const rawDraft = await draftStub.getDraft();
        if (!rawDraft || rawDraft.items.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Your PO draft is empty. Call add_to_po_draft first.",
              },
            ],
          };
        }

        const [enriched, tenant] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => enrichPoDraft(tx, ctx, rawDraft),
            "read_only",
          ),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);

        const workflowInstanceId = `wf_po_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
        const createdPo = await runForTenant(
          ctx,
          (tx) =>
            insertPurchaseOrderFromDraft(tx, ctx, enriched, workflowInstanceId),
          "read_write",
        );

        const wf = resolvePoWorkflow(env.PO_APPROVAL_WORKFLOW);
        if (wf) {
          await withTraceSpan(
            { orgId: ctx.orgId, userId: ctx.userId },
            "workflow.po.start",
            { poId: createdPo.poId, workflowInstanceId },
            () =>
              wf.create({
                id: workflowInstanceId,
                params: {
                  orgId: ctx.orgId,
                  poId: createdPo.poId,
                  createdByUserId: ctx.userId,
                  requestId: getCurrentTraceId(),
                },
              }),
          );
        }

        await draftStub.clearDraft();

        return {
          content: [
            {
              type: "text",
              text: `Submitted PO ${createdPo.poId} for ${createdPo.supplierName} (${tenant.currency} ${(createdPo.totalCents / 100).toFixed(2)}) -> status: pending_approval. Workflow instance: ${workflowInstanceId}.`,
            },
          ],
          structuredContent: {
            currency: tenant.currency,
            userRole: ctx.role,
            purchaseOrder: createdPo,
            purchaseOrders: [createdPo],
            draftCleared: true,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve Purchase Order (Manager Only)",
      description:
        "Manager-only tool to approve a pending purchase order and signal PoApprovalWorkflow to advance it to 'sent'. Re-verifies manager role live in D1 both at tool time and inside the Workflow step. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          poId: z.string().trim().min(1).max(64),
          note: z.string().trim().max(300).optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_RESOURCE_URI },
      },
    },
    async ({ poId, note }) => {
      if (!isManagerRole(ctx.role)) {
        return forbiddenManagerResponse("approve purchase orders", ctx.role);
      }
      try {
        const [po, tenant] = await Promise.all([
          runForTenant(ctx, (tx) => getPurchaseOrder(tx, ctx, poId), "read_only"),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);
        if (po.status !== "pending_approval") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `PO ${poId} is "${po.status}" and cannot be approved.`,
              },
            ],
          };
        }

        const wf = resolvePoWorkflow(env.PO_APPROVAL_WORKFLOW);
        if (wf && po.workflowInstanceId) {
          try {
            const inst = await wf.get(po.workflowInstanceId);
            await inst.sendEvent({
              type: PO_APPROVAL_EVENT_TYPE,
              payload: {
                approved: true,
                approverUserId: ctx.userId,
                approverOrgId: ctx.orgId,
                note,
              },
            });
          } catch {
          }
        }

        const updated = await runForTenant(
          ctx,
          async (tx) => {
            await tx.query(
              `UPDATE public.purchase_orders
               SET status = 'sent', approved_by_user_id = $3
               WHERE org_id = $1 AND po_id = $2`,
              [ctx.orgId, poId, ctx.userId],
            );
            return getPurchaseOrder(tx, ctx, poId);
          },
          "read_write",
        );

        return {
          content: [
            {
              type: "text",
              text: `Approved PO ${updated.poId} (${updated.supplierName}). Status is now "sent" and awaiting delivery confirmation.`,
            },
          ],
          structuredContent: {
            currency: tenant.currency,
            userRole: ctx.role,
            purchaseOrder: updated,
            purchaseOrders: [updated],
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "confirm_po_delivery",
    {
      title: "Confirm Purchase Order Delivery",
      description:
        "Confirm physical delivery of a 'sent' purchase order, signal PoApprovalWorkflow, receive FEFO stock batches and receipt movements into Neon, and mark the PO 'delivered', rendering the PurchaseOrderCard widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          poId: z.string().trim().min(1).max(64),
          warehouseBin: z.string().trim().min(1).max(32).default("RECV-01"),
          expiresInDays: z.number().int().min(1).max(1825).default(180),
          note: z.string().trim().max(300).optional(),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_RESOURCE_URI },
      },
    },
    async ({ poId, warehouseBin, expiresInDays, note }) => {
      try {
        const [po, tenant] = await Promise.all([
          runForTenant(ctx, (tx) => getPurchaseOrder(tx, ctx, poId), "read_only"),
          runForTenant(ctx, (tx) => getTenantConfig(tx, ctx), "read_only"),
        ]);
        if (po.status !== "sent" && po.status !== "approved") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `PO ${poId} must be in "sent" status before confirming delivery (current status: "${po.status}").`,
              },
            ],
          };
        }

        const wf = resolvePoWorkflow(env.PO_APPROVAL_WORKFLOW);
        if (wf && po.workflowInstanceId) {
          try {
            const inst = await wf.get(po.workflowInstanceId);
            await inst.sendEvent({
              type: PO_DELIVERY_EVENT_TYPE,
              payload: {
                confirmedByUserId: ctx.userId,
                confirmedByOrgId: ctx.orgId,
                warehouseBin,
                expiresInDays,
                note,
              },
            });
          } catch {
          }
        }

        const expiresOn = new Date(Date.now() + expiresInDays * 86_400_000)
          .toISOString()
          .slice(0, 10);

        const updated = await runForTenant(
          ctx,
          async (tx) => {
            for (const item of po.items) {
              const batchId = `BAT-${poId.slice(-6)}-${item.sku.replace(/[^A-Z0-9]/gi, "").slice(0, 8)}`;
              const movementId = `MOV-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
              await tx.query(
                `INSERT INTO public.stock_batches (org_id, batch_id, sku, quantity_on_hand, expires_on, warehouse_bin)
                 VALUES ($1, $2, $3, $4, $5::date, $6)
                 ON CONFLICT (org_id, batch_id) DO UPDATE SET
                   quantity_on_hand = public.stock_batches.quantity_on_hand + EXCLUDED.quantity_on_hand`,
                [
                  ctx.orgId,
                  batchId,
                  item.sku,
                  item.quantity,
                  expiresOn,
                  warehouseBin,
                ],
              );
              await tx.query(
                `INSERT INTO public.stock_movements (org_id, movement_id, sku, batch_id, movement_type, quantity_delta, actor_user_id, note)
                 VALUES ($1, $2, $3, $4, 'receipt', $5, $6, $7)`,
                [
                  ctx.orgId,
                  movementId,
                  item.sku,
                  batchId,
                  item.quantity,
                  ctx.userId,
                  note?.trim() || `Received from ${poId}`,
                ],
              );
            }
            await tx.query(
              `UPDATE public.purchase_orders
               SET status = 'delivered', delivered_at = NOW()
               WHERE org_id = $1 AND po_id = $2`,
              [ctx.orgId, poId],
            );
            return getPurchaseOrder(tx, ctx, poId);
          },
          "read_write",
        );

        return {
          content: [
            {
              type: "text",
              text: `Confirmed delivery for PO ${updated.poId}. Recorded ${updated.items.length} FEFO stock batch(es) into bin ${warehouseBin} (expiry ${expiresOn}).`,
            },
          ],
          structuredContent: {
            currency: tenant.currency,
            userRole: ctx.role,
            purchaseOrder: updated,
            purchaseOrders: [updated],
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "get_reorder_playbook",
    {
      title: "Get Company Reorder Playbook",
      description:
        "Plain-tool fallback for clients without Skills over MCP support. Returns the signed-in company's FEFO reorder rules, approval threshold, and weekly review procedure strictly scoped to the caller's company. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const config = await runForTenant(
          ctx,
          (tx) => getTenantConfig(tx, ctx),
          "read_only",
        );
        const skillUri = buildCompanyPlaybookSkillUri(ctx.orgId);
        return {
          content: [
            {
              type: "text",
              text: [
                `${config.companyName} Reorder Playbook (threshold: ${config.currency} ${(config.reorderApprovalThresholdCents / 100).toFixed(2)}):`,
                config.playbookMarkdown,
              ].join("\n\n"),
            },
          ],
          structuredContent: {
            companyName: config.companyName,
            currency: config.currency,
            reorderApprovalThresholdCents: config.reorderApprovalThresholdCents,
            playbookMarkdown: config.playbookMarkdown,
            skillUri,
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppResource(
    server,
    "Stockroom Inventory KPI Dashboard",
    KPI_DASHBOARD_RESOURCE_URI,
    {
      description:
        "Executive InventoryKpiCard widget displaying total stock valuation, low-stock SKUs, FEFO batches expiring within 14 days, pending approval POs, and active PO draft count.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: KPI_DASHBOARD_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.kpiDashboard,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom FEFO Stock Table",
    STOCK_TABLE_RESOURCE_URI,
    {
      description:
        "Interactive StockTable widget showing SKUs with Days-of-Stock Runway bars, FEFO expiry risk pills (Safe, Expiring Soon, Expired), quick filters, and supplier directory view.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: STOCK_TABLE_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.stockTable,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Reorder Form",
    REORDER_FORM_RESOURCE_URI,
    {
      description:
        "Interactive ReorderForm widget connected to the caller's PurchaseOrderDraft Durable Object via add_to_po_draft and submit_po_draft.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: REORDER_FORM_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.reorderForm,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Purchase Order Card",
    PO_CARD_RESOURCE_URI,
    {
      description:
        "PurchaseOrderCard widget displaying PO header, line items, baseline unit-cost variance indicators, PoApprovalWorkflow steps (Pending Approval -> Sent -> Delivered), and manager/delivery action buttons.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: PO_CARD_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.poCard,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  return server;
}

const mcpHandler: StatelessMcpHandler = createMcpHandler(
  ({ authInfo }) =>
    createServer(requireTenantContext(authInfo), authInfo?.scopes ?? []),
  {
    route: "/mcp",
    corsOptions: {
      origin: "*",
      headers: MCP_CORS_HEADERS["Access-Control-Allow-Headers"],
      methods: MCP_CORS_HEADERS["Access-Control-Allow-Methods"],
      exposeHeaders: MCP_CORS_HEADERS["Access-Control-Expose-Headers"],
    },
  },
);

function jsonRpcErrorResponse(
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    {
      status,
      headers: { "Content-Type": "application/json", ...extraHeaders },
    },
  );
}

function buildSignedQueryFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("sig")) {
    return null;
  }
  const names = params.getAll("ba_param");
  if (names.length === 0) {
    return null;
  }
  const allowed = new Set(names);
  const out = new URLSearchParams();
  for (const [k, v] of params.entries()) {
    if (k === "sig" || k === "ba_param" || allowed.has(k)) {
      out.append(k, v);
    }
  }
  return out.toString();
}

async function handleSelectCompany(
  request: Request,
  workerEnv: Env,
  auth: ReturnType<typeof createAuth>,
): Promise<Response> {
  try {
    const sessionResult = await auth.api.getSession({ headers: request.headers });
    if (!sessionResult?.user || !sessionResult.session) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    let body: { orgId?: unknown };
    try {
      body = (await request.json()) as { orgId?: unknown };
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON." }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const requestedOrgId =
      typeof body.orgId === "string" ? body.orgId.trim() : "";
    const membership = requestedOrgId
      ? await lookupActiveMembership(
          workerEnv.AUTH_DB,
          requestedOrgId,
          sessionResult.user.id,
        )
      : null;
    if (!membership) {
      return new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    await workerEnv.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?',
    )
      .bind(requestedOrgId, sessionResult.session.id)
      .run();
    return new Response(JSON.stringify({ ok: true, orgId: requestedOrgId }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const knownSecrets = collectKnownSecrets(workerEnv);
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "auth.company_select.error",
        error: redactSecrets(detail, knownSecrets),
      }),
    );
    return new Response(
      JSON.stringify({ error: "Failed to switch company." }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
}

async function handleConsentPage(
  request: Request,
  workerEnv: Env,
  auth: ReturnType<typeof createAuth>,
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const signedQuery = buildSignedQueryFromSearch(url.search);
    if (!signedQuery) {
      return htmlResponse(
        renderAuthErrorPage(
          "Invalid OAuth request",
          "Missing or malformed signed authorization parameters.",
        ),
        400,
      );
    }
    const verified = await verifyOAuthQueryParams(
      signedQuery,
      workerEnv.BETTER_AUTH_SECRET,
    );
    if (!verified) {
      return htmlResponse(
        renderAuthErrorPage(
          "Expired OAuth request",
          "This authorization link has expired or could not be verified.",
        ),
        400,
      );
    }
    const sessionResult = await auth.api.getSession({ headers: request.headers });
    if (!sessionResult?.user || !sessionResult.session) {
      return Response.redirect(new URL(`/login${url.search}`, url.origin), 302);
    }
    let activeOrgId =
      typeof sessionResult.session.activeOrganizationId === "string" &&
      sessionResult.session.activeOrganizationId.length > 0
        ? sessionResult.session.activeOrganizationId
        : await ensurePersonalOrganization(workerEnv.AUTH_DB, {
            id: sessionResult.user.id,
            name: sessionResult.user.name,
            email: sessionResult.user.email,
          });
    let membership = await lookupActiveMembership(
      workerEnv.AUTH_DB,
      activeOrgId,
      sessionResult.user.id,
    );
    if (!membership) {
      activeOrgId = await ensurePersonalOrganization(workerEnv.AUTH_DB, {
        id: sessionResult.user.id,
        name: sessionResult.user.name,
        email: sessionResult.user.email,
      });
      membership = await lookupActiveMembership(
        workerEnv.AUTH_DB,
        activeOrgId,
        sessionResult.user.id,
      );
    }
    if (!membership) {
      return htmlResponse(
        renderAuthErrorPage(
          "Membership required",
          "Your account is not associated with an active company.",
        ),
        403,
      );
    }
    const allCompanies = await listUserOrganizations(
      workerEnv.AUTH_DB,
      sessionResult.user.id,
    );
    const scopes = (url.searchParams.get("scope") ?? "")
      .split(" ")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return htmlResponse(
      renderConsentPage({
        clientId: url.searchParams.get("client_id") ?? "MCP Client",
        scopes,
        companyName: membership.organizationName,
        companyRole: membership.role,
        activeOrgId,
        companies: allCompanies.map((c) => ({
          orgId: c.orgId,
          name: c.organizationName,
          role: c.role,
        })),
        userEmail: sessionResult.user.email,
      }),
    );
  } catch (error) {
    const knownSecrets = collectKnownSecrets(workerEnv);
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "auth.consent.error",
        error: redactSecrets(detail, knownSecrets),
      }),
    );
    return htmlResponse(
      renderAuthErrorPage(
        "Authorization error",
        "Unable to load the consent screen right now.",
      ),
      500,
    );
  }
}

export default {
  async fetch(
    request: Request,
    workerEnv: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      if (request.method === "OPTIONS") {
        if (pathname === "/mcp") {
          return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
        }
        if (isPublicOAuthPath(pathname)) {
          return new Response(null, {
            status: 204,
            headers: OAUTH_PUBLIC_CORS_HEADERS,
          });
        }
      }

      if (request.method === "GET" && pathname === "/health") {
        const runtimeMeta = resolveRuntimeMetadata(workerEnv);
        return new Response(
          JSON.stringify({
            status: "ok",
            service: "learn-mcp-step-21",
            product: "Stockroom Inventory",
            environment: runtimeMeta.environment,
            releaseVersion: runtimeMeta.releaseVersion,
            databaseConfigured: Boolean(resolveDatabaseUrl(workerEnv)),
            widgetsCount: 4,
            extras: {
              durableObject: "PurchaseOrderDraft",
              workflow: resolvePoWorkflowName(runtimeMeta.environment),
              skillsExtension: SKILLS_EXTENSION_ID,
            },
            bindings: {
              poDraftDo: Boolean(workerEnv.PO_DRAFT),
              poApprovalWorkflow: Boolean(workerEnv.PO_APPROVAL_WORKFLOW),
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          },
        );
      }

      if (request.method === "GET" && pathname === "/login") {
        return htmlResponse(renderLoginPage());
      }

      if (request.method === "GET" && pathname === "/consent") {
        const signedQuery = buildSignedQueryFromSearch(url.search);
        if (!signedQuery) {
          return htmlResponse(
            renderAuthErrorPage(
              "Invalid OAuth request",
              "Missing or malformed signed authorization parameters.",
            ),
            400,
          );
        }
        const origin = resolveOrigin(request, workerEnv.BETTER_AUTH_URL);
        const auth = createAuth(workerEnv, origin);
        return handleConsentPage(request, workerEnv, auth);
      }

      const origin = resolveOrigin(request, workerEnv.BETTER_AUTH_URL);
      const auth = createAuth(workerEnv, origin);

      if (request.method === "POST" && pathname === "/api/company/select") {
        return handleSelectCompany(request, workerEnv, auth);
      }

      if (
        pathname.startsWith("/.well-known/") ||
        pathname.startsWith("/api/auth")
      ) {
        const response = await auth.handler(request);
        if (isPublicOAuthPath(pathname)) {
          return withHeaders(response, OAUTH_PUBLIC_CORS_HEADERS);
        }
        return response;
      }

      if (pathname === "/mcp") {
        const traceId = resolveTraceId(request);
        const knownSecrets = collectKnownSecrets(workerEnv);
        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, claims) => {
            const claimCheck = verifyTokenClaimsStrict(
              claims as Record<string, unknown>,
              origin,
              `${origin}/mcp`,
            );
            if (!claimCheck.ok) {
              return jsonRpcErrorResponse(
                401,
                claimCheck.message ??
                  "Unauthorized (401): Invalid token claims.",
                {
                  ...MCP_CORS_HEADERS,
                  "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
                },
              );
            }

            const userId =
              typeof claims.sub === "string" && claims.sub.length > 0
                ? claims.sub
                : null;
            const orgId =
              typeof claims.org_id === "string" && claims.org_id.length > 0
                ? claims.org_id
                : null;
            if (!userId || !orgId) {
              return jsonRpcErrorResponse(
                403,
                "Forbidden: Access token is missing verified user or company identity.",
                MCP_CORS_HEADERS,
              );
            }

            const membership = await lookupActiveMembership(
              workerEnv.AUTH_DB,
              orgId,
              userId,
            );
            if (!membership) {
              return jsonRpcErrorResponse(
                403,
                "Forbidden: Caller is no longer an active member of this company.",
                MCP_CORS_HEADERS,
              );
            }

            const tenantContext: TenantContext = {
              userId,
              orgId,
              orgRole: membership.orgRole,
              role: membership.role,
            };
            const token = (authedRequest.headers.get("authorization") ?? "")
              .replace(/^Bearer\s+/i, "")
              .trim();
            const scopes =
              typeof claims.scope === "string"
                ? claims.scope.split(" ").filter((s) => s.length > 0)
                : [];
            const authInfo: AuthInfo = {
              token,
              clientId:
                typeof claims.azp === "string"
                  ? claims.azp
                  : typeof claims.client_id === "string"
                    ? claims.client_id
                    : "unknown-client",
              scopes,
              expiresAt:
                typeof claims.exp === "number" ? claims.exp : undefined,
              resource: new URL(`${origin}/mcp`),
              extra: { tenantContext },
            };

            const runtimeMeta = resolveRuntimeMetadata(workerEnv);
            return runWithTraceContext(
              {
                traceId,
                orgId,
                userId,
                environment: runtimeMeta.environment,
                releaseVersion: runtimeMeta.releaseVersion,
                knownSecrets,
              },
              () => mcpHandler.fetch(authedRequest, { authInfo }),
            );
          },
          {
            issuer: origin,
            resource: `${origin}/mcp`,
          },
        );

        const response = await protectedMcp(request);
        return withHeaders(response, {
          ...MCP_RESPONSE_HEADERS,
          "X-Trace-Id": traceId,
        });
      }

      return new Response("Not Found", { status: 404 });
    } catch (error) {
      const knownSecrets = collectKnownSecrets(workerEnv);
      const detail = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          event: "worker.fetch.error",
          path: pathname,
          error: redactSecrets(detail, knownSecrets),
        }),
      );
      const accept = request.headers.get("accept") ?? "";
      if (
        pathname === "/login" ||
        pathname === "/consent" ||
        accept.includes("text/html")
      ) {
        return htmlResponse(
          renderAuthErrorPage(
            "Service temporarily unavailable",
            "An unexpected error occurred while processing your request.",
          ),
          500,
        );
      }
      const corsHeaders =
        pathname === "/mcp"
          ? MCP_CORS_HEADERS
          : isPublicOAuthPath(pathname)
            ? OAUTH_PUBLIC_CORS_HEADERS
            : {};
      return new Response(
        JSON.stringify({
          error: "server_error",
          error_description: "Internal server error.",
        }),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            ...corsHeaders,
          },
        },
      );
    }
  },
} satisfies ExportedHandler<Env>;
