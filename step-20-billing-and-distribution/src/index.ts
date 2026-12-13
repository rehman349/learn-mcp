import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import {
  McpServer,
  ResourceTemplate,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import { SKILLS_EXTENSION_ID } from "@modelcontextprotocol/server/ext/skills";
import {
  createMcpHandler,
  type StatelessMcpHandler,
} from "agents/mcp/server";
import { z } from "zod";
import { createAuth, resolveOrigin } from "./auth";
import {
  PLAN_EXEMPT_TOOLS,
  UPGRADE_TARGET_PLAN_IDS,
  buildPlanUsagePayload,
  createCheckoutSessionForCompany,
  enforcePlanAndUsage,
  getCompanySubscription,
  handleStripeWebhookRequest,
} from "./billing";
import {
  DatabaseConfigError,
  ResourceNotFoundError,
  ToolValidationError,
  lookupTenantRouting,
  resolveTenantDbConnections,
  resolveTenantRunner,
} from "./db";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingError,
  embed,
  toPgVectorLiteral,
} from "./embeddings";
import {
  DOMAIN_EVENT_TYPES,
  EVENTS_EXTENSION_ID,
  attachEventsExtension,
  handleDomainEventsQueueBatch,
  listRecentDomainEvents,
  publishOrderDomainEvents,
  resolveDomainEventsQueue,
  resolveDomainEventsQueueNames,
  type DomainEventQueueMessage,
} from "./events";
import { WIDGET_HTML } from "./generated/widgets";
import {
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_ROWS,
  enqueueBulkOrderImport,
  getImportStatus,
  handleImportQueueBatch,
  resolveImportQueue,
  resolveOrderImportsQueueNames,
  type ImportBatchMessage,
} from "./imports";
import {
  getCurrentTraceId,
  logToolCall,
  resolveRuntimeMetadata,
  resolveTraceId,
  runWithTraceContext,
} from "./observability";
import { htmlResponse, renderConsentPage, renderLoginPage } from "./pages";
import {
  DEFAULT_REPORT_MONTHS,
  DEFAULT_REPORT_YEAR,
  GenerateSalesReportWorkflow,
  MAX_APPROVAL_NOTE_LENGTH,
  MAX_PAUSE_SECONDS,
  MAX_REPORT_MONTHS,
  MAX_REPORT_YEAR,
  MIN_REPORT_MONTHS,
  MIN_REPORT_YEAR,
  approveSalesReport,
  getSalesReportStatus,
  resolveSalesReportWorkflow,
  resolveSalesReportWorkflowName,
  startSalesReport,
} from "./reports-workflow";
import {
  DEFAULT_POLICY_LIMIT,
  DEFAULT_PRODUCT_LIMIT,
  POLICY_DOCUMENT_ID_PATTERN,
  preparePolicyDocument,
  queryProductsByVector,
  querySalesPolicyByVector,
  resolvePolicySimilarityThreshold,
  savePolicyDocument,
} from "./retrieval";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  NEW_ORDER_STATUSES,
  ORDER_STATUSES,
  SCHEMA_FILTERS,
  SUMMARY_GROUP_BY,
  answerBusinessQuestion,
  cancelOrder,
  compareDesigns,
  createOrder,
  describeSchema,
  enrichDraftWithCatalog,
  getCompanySettings,
  getOrder,
  getOrderFormData,
  getSalesForecast,
  getSalesKpis,
  getSalesSummary,
  getTopProducts,
  listCustomers,
  listOrders,
  updateCompanySettings,
  validateDraftReferences,
  type EnrichedDraftOrder,
} from "./sales";
import {
  AUDIT_OUTCOMES,
  CONFIRMATION_TTL_SECONDS,
  UNTRUSTED_DATA_POLICY,
  collectKnownSecrets,
  hasRequiredScope,
  listToolAuditLogs,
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
  COMPANY_PLAYBOOK_SKILL_NAME,
  MAX_PLAYBOOK_FIELD_LENGTH,
  buildCompanyPlaybookSkillUri,
  computePlaybookVersion,
  createTenantSkillsExtension,
  upsertCompanyPlaybookInDb,
} from "./skills";
import {
  DEFAULT_TASK_POLL_INTERVAL_MS,
  DEFAULT_TASK_TTL_MS,
  TASK_STATUS_RESOURCE_URI,
  TASKS_EXTENSION_ID,
  attachTasksExtension,
  buildTaskStatusWidgetPayload,
  formatTaskStatusText,
  mapReportStatusToTaskStatus,
  resolveApprovalStatus,
} from "./tasks";
import {
  ensurePersonalOrganization,
  inviteCompanyMember,
  isAdminRole,
  listCompanyMembers,
  listUserOrganizations,
  lookupActiveMembership,
  removeCompanyMember,
  type TenantContext,
} from "./tenant";
import {
  OrgUsage,
  getOrgUsageStub,
} from "./org-usage";
import {
  MAX_DRAFT_ITEMS,
  MAX_DRAFT_ITEM_QUANTITY,
  MAX_DRAFT_NOTES_LENGTH,
  UserState,
  getUserStateStub,
  type WriteRateLimitResult,
} from "./user-state";

export { GenerateSalesReportWorkflow, OrgUsage, UserState };

const KPI_CARD_RESOURCE_URI = "ui://stockroom/kpi-card.html";
const DATA_TABLE_RESOURCE_URI = "ui://stockroom/data-table.html";
const SALES_CHART_RESOURCE_URI = "ui://stockroom/sales-chart.html";
const ORDER_FORM_RESOURCE_URI = "ui://stockroom/order-form.html";
const REPORT_VIEW_RESOURCE_URI = "ui://stockroom/report-view.html";
const PLAN_USAGE_RESOURCE_URI = "ui://stockroom/plan-usage.html";
const MAX_WIDGET_PAYLOAD_BYTES = 130_000;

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

function byteLengthOfJson(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.");

const schemaFilterSchema = z.enum(SCHEMA_FILTERS);
const businessQuestionSchema = z.enum(BUSINESS_QUESTIONS);
const designComparisonSchema = z.enum(DESIGN_COMPARISONS);
const orderStatusSchema = z.enum(ORDER_STATUSES);
const newOrderStatusSchema = z.enum(NEW_ORDER_STATUSES);
const summaryGroupBySchema = z.enum(SUMMARY_GROUP_BY);

const companyMemberOutputSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["owner", "admin", "member"]),
  joinedAt: z.string(),
});

const orderSummaryOutputSchema = z.object({
  orderId: z.string(),
  orderDate: z.string(),
  status: orderStatusSchema,
  customerId: z.string(),
  customerName: z.string(),
  customerCity: z.string(),
  itemCount: z.number().int(),
  totalUnits: z.number().int(),
  orderTotal: z.number(),
});

const orderLineOutputSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number(),
  lineTotal: z.number(),
});

const draftOrderOutputSchema = z.object({
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  customerCity: z.string().nullable(),
  notes: z.string().nullable(),
  itemCount: z.number().int(),
  totalUnits: z.number().int(),
  estimatedTotal: z.number(),
  items: z.array(orderLineOutputSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
});

function formatEnrichedDraftText(
  draft: EnrichedDraftOrder,
  currency: string,
): string {
  const customerLine = draft.customerId
    ? draft.customerName
      ? `Customer: ${draft.customerName} (${draft.customerId}${draft.customerCity ? `, ${draft.customerCity}` : ""})`
      : `Customer: ${draft.customerId}`
    : "Customer: not selected yet";

  const lines = [
    customerLine,
    ...(draft.notes ? [`Notes: ${wrapUntrustedTextLine(draft.notes)}`] : []),
    `Items: ${draft.itemCount} line(s), ${draft.totalUnits} unit(s), estimated total ${currency} ${draft.estimatedTotal.toFixed(2)}.`,
    ...draft.items.map(
      (item) =>
        `- ${item.productName} (${item.sku}, ${item.productId}): ${item.quantity} x ${currency} ${item.unitPrice.toFixed(2)} = ${currency} ${item.lineTotal.toFixed(2)}`,
    ),
    `Updated: ${draft.updatedAt} | Expires: ${draft.expiresAt}`,
  ];
  return lines.join("\n");
}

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
    throw new Error("Missing verified tenant context on authenticated request.");
  }
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.userId !== "string" ||
    typeof record.orgId !== "string" ||
    (record.role !== "owner" &&
      record.role !== "admin" &&
      record.role !== "member") ||
    (record.tier !== "shared" && record.tier !== "enterprise") ||
    (record.databaseBindingName !== "HYPERDRIVE_SHARED" &&
      record.databaseBindingName !== "HYPERDRIVE_ENTERPRISE")
  ) {
    throw new Error("Invalid verified tenant context on authenticated request.");
  }
  return {
    userId: record.userId,
    orgId: record.orgId,
    role: record.role,
    tier: record.tier,
    databaseBindingName: record.databaseBindingName,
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
      content: [{ type: "text", text: redactSecrets(error.message, knownSecrets) }],
    };
  }
  if (error instanceof EmbeddingError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: redactSecrets(`Embedding service error: ${error.message}`, knownSecrets),
        },
      ],
    };
  }
  if (error instanceof DatabaseConfigError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: error.message.includes("binding is not configured")
            ? redactSecrets(error.message, knownSecrets)
            : "Sales database is not configured for this tenant tier. Verify Hyperdrive bindings or local .dev.vars settings.",
        },
      ],
    };
  }
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Failed to access the Stockroom sales database. Verify connectivity, migrations, and tenant permissions.",
      },
    ],
  };
}

function forbiddenToolResponse(action: string, role: string): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Forbidden (403): Only company admins or owners can ${action}. Your current role is "${role}".`,
      },
    ],
  };
}

const TOOL_SECURITY_POLICY: Record<
  string,
  { scope: ToolScope; access: "read" | "write" }
> = {
  get_sales_kpis: { scope: "reports:read", access: "read" },
  get_sales_forecast: { scope: "reports:read", access: "read" },
  list_customers: { scope: "orders:read", access: "read" },
  get_top_products: { scope: "reports:read", access: "read" },
  get_draft: { scope: "orders:read", access: "read" },
  get_my_plan: { scope: "orders:read", access: "read" },
  request_plan_upgrade: { scope: "orders:write", access: "write" },
  list_orders: { scope: "orders:read", access: "read" },
  get_order: { scope: "orders:read", access: "read" },
  get_sales_summary: { scope: "reports:read", access: "read" },
  open_order_form: { scope: "orders:read", access: "read" },
  create_order: { scope: "orders:write", access: "write" },
  cancel_order: { scope: "orders:cancel", access: "write" },
  add_to_draft: { scope: "orders:write", access: "write" },
  view_draft: { scope: "orders:read", access: "read" },
  clear_draft: { scope: "orders:write", access: "write" },
  submit_draft: { scope: "orders:write", access: "write" },
  list_recent_events: { scope: "events:read", access: "read" },
  list_audit_logs: { scope: "events:read", access: "read" },
  list_my_companies: { scope: "orders:read", access: "read" },
  get_company_settings: { scope: "orders:read", access: "read" },
  update_company_settings: { scope: "orders:write", access: "write" },
  invite_member: { scope: "orders:write", access: "write" },
  remove_member: { scope: "orders:write", access: "write" },
  list_company_members: { scope: "orders:read", access: "read" },
  describe_schema: { scope: "reports:read", access: "read" },
  answer_business_question: { scope: "reports:read", access: "read" },
  compare_designs: { scope: "reports:read", access: "read" },
  search_sales_policy: { scope: "policies:read", access: "read" },
  find_products: { scope: "orders:read", access: "read" },
  add_policy_document: { scope: "policies:write", access: "write" },
  update_company_playbook: { scope: "policies:write", access: "write" },
  bulk_import_orders: { scope: "orders:write", access: "write" },
  get_import_status: { scope: "orders:read", access: "read" },
  generate_sales_report: { scope: "reports:write", access: "write" },
  start_sales_report: { scope: "reports:write", access: "write" },
  get_report_status: { scope: "reports:read", access: "read" },
  approve_report: { scope: "reports:approve", access: "write" },
};

function createServer(
  ctx: TenantContext,
  grantedScopes: readonly string[] = [],
  serverOrigin = "http://localhost",
): McpServer {
  const runtimeMeta = resolveRuntimeMetadata(env);
  const server = new McpServer({
    name: "learn-mcp-step-20",
    version: runtimeMeta.releaseVersion,
  });

  const dbConnections = resolveTenantDbConnections(env);
  const runForTenant = resolveTenantRunner(dbConnections);
  const userState = getUserStateStub(env, ctx);
  const orgUsage = getOrgUsageStub(env, ctx.orgId);
  const knownSecrets = collectKnownSecrets(env);
  createTenantSkillsExtension(ctx, runForTenant).attach(server);
  attachTasksExtension(server, {
    authDb: env.AUTH_DB,
    workflow: resolveSalesReportWorkflow(env.SALES_REPORT_WORKFLOW),
    runForTenant,
    tenant: ctx,
    resolveCurrency: resolveCompanyCurrency,
  });
  attachEventsExtension(server, {
    authDb: env.AUTH_DB,
    userState,
    tenant: ctx,
  });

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
              text: `Forbidden (403): Missing required scope "${policy.scope}" to call tool "${toolName}".`,
            },
          ],
        };
      }

      if (!PLAN_EXEMPT_TOOLS.has(toolName)) {
        const planCheck = await enforcePlanAndUsage({
          workerEnv: env,
          runForTenant,
          ctx,
          toolName,
          origin: serverOrigin,
          metricKind: "toolCalls",
        });
        if (!planCheck.allowed) {
          await recordToolAuditLog(runForTenant, ctx, {
            toolName,
            outcome: "denied",
            errorCode: planCheck.errorCode,
          });
          logToolCall({
            traceId,
            tool: toolName,
            orgId: ctx.orgId,
            userId: ctx.userId,
            durationMs: Date.now() - startMs,
            outcome: "denied",
            errorCode: planCheck.errorCode,
            knownSecrets,
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: planCheck.message,
              },
            ],
          };
        }
      }

      if (policy?.access === "read") {
        const readRateLimit = await userState.consumeReadRateLimit(toolName);
        if (!readRateLimit.allowed) {
          await recordToolAuditLog(runForTenant, ctx, {
            toolName,
            outcome: "denied",
            errorCode: "RATE_LIMIT_READ",
          });
          logToolCall({
            traceId,
            tool: toolName,
            orgId: ctx.orgId,
            userId: ctx.userId,
            durationMs: Date.now() - startMs,
            outcome: "denied",
            errorCode: "RATE_LIMIT_READ",
            knownSecrets,
          });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Rate limit exceeded for read tool "${toolName}": maximum ${readRateLimit.limit} read calls per minute (${readRateLimit.currentCount}/${readRateLimit.limit} used in the last ${readRateLimit.windowSeconds}s). Retry after ${readRateLimit.retryAfterSeconds} second(s) (resetAt: ${readRateLimit.resetAt}).`,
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
          const isDenied =
            firstText.includes("Forbidden (403)") ||
            firstText.includes("Rate limit exceeded");
          const errorCode = firstText.includes("Rate limit exceeded")
            ? "RATE_LIMITED"
            : firstText.includes("Forbidden (403)")
              ? "FORBIDDEN"
              : "TOOL_ERROR";
          const outcome = isDenied ? "denied" : "error";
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
        name: string,
        cfg: unknown,
        handler: (a: unknown, e: unknown) => Promise<unknown>,
      ) => unknown
    )(toolName, config, wrappedCb);
  }) as typeof server.registerTool;

  function rateLimitErrorResponse(
    toolName: string,
    result: WriteRateLimitResult,
  ): {
    isError: true;
    content: Array<{ type: "text"; text: string }>;
  } {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Rate limit exceeded for write tool "${toolName}": maximum ${result.limit} write calls per minute (${result.currentCount}/${result.limit} used in the last ${result.windowSeconds}s). Retry after ${result.retryAfterSeconds} second(s) (resetAt: ${result.resetAt}). Read-only tools such as view_draft and list_orders remain available.`,
        },
      ],
    };
  }

  async function enforceWriteRateLimit(
    toolName: string,
  ): Promise<
    | {
        isError: true;
        content: Array<{ type: "text"; text: string }>;
      }
    | null
  > {
    const rateLimit = await userState.consumeWriteRateLimit(toolName);
    if (!rateLimit.allowed) {
      return rateLimitErrorResponse(toolName, rateLimit);
    }
    return null;
  }

  async function resolveCompanyCurrency(): Promise<string> {
    const settings = await getCompanySettings(
      env.TENANT_SETTINGS,
      runForTenant,
      ctx,
      env.ENVIRONMENT,
    );
    return settings.currency;
  }

  async function checkHeavyQuotaCostConfirmation(params: {
    toolName: string;
    metricKind: "reports" | "imports";
    argsForSeal: Record<string, unknown>;
    months?: number;
    confirmCost?: boolean;
    requestState?: string;
  }): Promise<
    | { ok: true }
    | {
        ok: false;
        response: {
          isError?: true;
          content: Array<{ type: "text"; text: string }>;
          structuredContent?: Record<string, unknown>;
        };
      }
  > {
    const [subscription, usage] = await Promise.all([
      runForTenant(ctx, (tx) => getCompanySubscription(tx, ctx), "read_only"),
      orgUsage.getUsage(),
    ]);

    const limit =
      params.metricKind === "reports"
        ? subscription.monthlyReportLimit
        : subscription.monthlyImportLimit;
    const used =
      params.metricKind === "reports" ? usage.reports : usage.imports;
    const sharePercent = limit > 0 ? Math.round((1 / limit) * 100) : 100;
    const isLargeShare =
      sharePercent >= 25 ||
      (params.metricKind === "reports" &&
        subscription.planId !== "team" &&
        (params.months ?? 0) >= 12);

    if (!isLargeShare) {
      return { ok: true };
    }

    const hmacSecret = resolveConfirmationHmacSecret(env);
    if (!params.confirmCost || !params.requestState) {
      const sealedState = await sealConfirmationState(hmacSecret, {
        orgId: ctx.orgId,
        userId: ctx.userId,
        toolName: params.toolName,
        args: params.argsForSeal,
        confirmPhrase: "CONFIRM_COST",
      });
      const unitLabel =
        params.metricKind === "reports" ? "monthly sales report" : "monthly bulk import";
      const promptMessage = `This ${params.toolName} action consumes 1 ${unitLabel} (${sharePercent}% of your ${subscription.displayName} plan limit; current usage ${used}/${limit} in ${usage.periodMonth}). Confirm to proceed.`;
      return {
        ok: false,
        response: {
          content: [
            {
              type: "text",
              text: `${promptMessage}\nRe-call ${params.toolName} with confirmCost=true and requestState="${sealedState}" to proceed.`,
            },
          ],
          structuredContent: {
            status: "input_required",
            elicitation: {
              mode: "form",
              message: promptMessage,
              requestedSchema: {
                type: "object",
                properties: {
                  confirmCost: {
                    type: "boolean",
                    title: `Consume 1 ${unitLabel} (${sharePercent}% of monthly limit)`,
                  },
                },
                required: ["confirmCost"],
              },
            },
            requestState: sealedState,
            quotaKind: params.metricKind,
            quotaUsed: used,
            quotaLimit: limit,
            quotaSharePercent: sharePercent,
            planId: subscription.planId,
            expiresInSeconds: CONFIRMATION_TTL_SECONDS,
          },
        },
      };
    }

    const verified = await verifyConfirmationState(
      hmacSecret,
      params.requestState,
      {
        orgId: ctx.orgId,
        userId: ctx.userId,
        toolName: params.toolName,
        args: params.argsForSeal,
        confirmText: "CONFIRM_COST",
      },
    );
    if (!verified.ok) {
      return {
        ok: false,
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: `${verified.statusCode === 403 ? "Forbidden (403)" : "Bad Request (400)"}: ${verified.message}`,
            },
          ],
        },
      };
    }

    const nonceConsumption = await getUserStateStub(
      env,
      ctx,
    ).consumeConfirmationNonce(
      verified.payload.nonce,
      verified.payload.exp * 1000,
    );
    if (!nonceConsumption.consumed) {
      return {
        ok: false,
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Forbidden (403): Confirmation token has already been used (replay rejected). Request a new confirmation.",
            },
          ],
        },
      };
    }

    return { ok: true };
  }

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get Company Plan and Usage",
      description:
        "Show the signed-in company's active subscription tier (free, pro, or team), current monthly tool call, report, and bulk import usage against limits, and an external upgrade link outside the chat, rendering the PlanUsage widget. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        planId: z.enum(["free", "pro", "team"]),
        displayName: z.string(),
        status: z.enum(["active", "past_due", "canceled"]),
        monthlyPriceUsd: z.number(),
        periodMonth: z.string(),
        usage: z.object({
          toolCalls: z.number().int(),
          toolLimit: z.number().int(),
          reports: z.number().int(),
          reportLimit: z.number().int(),
          imports: z.number().int(),
          importLimit: z.number().int(),
        }),
        canUpgrade: z.boolean(),
        recommendedTargetPlan: z.enum(["pro", "team"]),
        upgradeUrl: z.string(),
        checkoutInWidget: z.literal(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PLAN_USAGE_RESOURCE_URI,
        },
      },
    },
    async () => {
      try {
        const [subscription, usage] = await Promise.all([
          runForTenant(ctx, (tx) => getCompanySubscription(tx, ctx), "read_only"),
          orgUsage.getUsage(),
        ]);
        const payload = buildPlanUsagePayload({
          subscription,
          usage,
          origin: serverOrigin,
        });
        const text = [
          `Company plan: ${payload.displayName} ($${payload.monthlyPriceUsd}/mo, status=${payload.status}) for ${payload.periodMonth}.`,
          `Usage: tool calls ${payload.usage.toolCalls}/${payload.usage.toolLimit}, sales reports ${payload.usage.reports}/${payload.usage.reportLimit}, bulk imports ${payload.usage.imports}/${payload.usage.importLimit}.`,
          payload.canUpgrade
            ? `Upgrade outside the chat: ${payload.upgradeUrl} (or call request_plan_upgrade as an admin/owner).`
            : "Your company is on the highest self-serve plan (Team).",
        ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: payload,
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "request_plan_upgrade",
    {
      title: "Request Company Plan Upgrade",
      description:
        "Admin/owner-only tool that creates a Stripe Test Mode Checkout session for upgrading the signed-in company to Pro ($29/mo) or Team ($99/mo), stores the session against the company in Neon, and returns input_required with URL-mode elicitation plus a plain external link fallback. Payment never passes through the chat, and the company's plan changes only after the signed Stripe webhook arrives. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          targetPlan: z
            .enum(UPGRADE_TARGET_PLAN_IDS)
            .describe("Target paid plan tier: 'pro' ($29/mo) or 'team' ($99/mo)."),
        })
        .strict(),
      outputSchema: z.object({
        status: z.literal("input_required"),
        targetPlan: z.enum(UPGRADE_TARGET_PLAN_IDS),
        sessionId: z.string(),
        checkoutUrl: z.string(),
        elicitation: z.object({
          mode: z.literal("url"),
          url: z.string(),
          message: z.string(),
        }),
        planChangedImmediately: z.literal(false),
        message: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ targetPlan }) => {
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("upgrade the company plan", ctx.role);
      }
      try {
        const session = await createCheckoutSessionForCompany({
          workerEnv: env,
          runForTenant,
          ctx,
          targetPlan,
          origin: serverOrigin,
        });
        const message = `Open Stripe Checkout outside the chat to upgrade your company to ${targetPlan.toUpperCase()}: ${session.checkoutUrl}. Your plan will activate automatically once Stripe confirms payment via webhook.`;
        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            status: "input_required" as const,
            targetPlan,
            sessionId: session.sessionId,
            checkoutUrl: session.checkoutUrl,
            elicitation: {
              mode: "url" as const,
              url: session.checkoutUrl,
              message: `Complete Stripe Test Mode Checkout for the ${targetPlan.toUpperCase()} plan in your browser.`,
            },
            planChangedImmediately: false as const,
            message,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_sales_kpis",
    {
      title: "Get Sales and Operations KPIs",
      description:
        "Fetch headline business and operational KPIs for the signed-in company (completed revenue, order count, average order value, period delta vs prior month, caller's active Durable Object draft count, active bulk import count, and sales report workflow counts) and render the KpiCard widget. Use when the user asks how sales are performing overall or wants a quarterly or monthly executive snapshot. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          startDate: isoDateSchema
            .optional()
            .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
          endDate: isoDateSchema
            .optional()
            .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
        })
        .strict(),
      outputSchema: z.object({
        currency: z.string(),
        periodLabel: z.string(),
        startDate: z.string().nullable(),
        endDate: z.string().nullable(),
        totalRevenue: z.number(),
        completedOrderCount: z.number().int(),
        pendingOrderCount: z.number().int(),
        cancelledOrderCount: z.number().int(),
        totalUnitsSold: z.number().int(),
        averageOrderValue: z.number(),
        previousPeriodRevenue: z.number().nullable(),
        revenueDeltaPercent: z.number().nullable(),
        salesThreshold: z.number(),
        thresholdMet: z.boolean(),
        activeDraft: z.object({
          hasDraft: z.boolean(),
          itemCount: z.number().int(),
          totalUnits: z.number().int(),
          estimatedTotal: z.number(),
          customerName: z.string().nullable(),
        }),
        operations: z.object({
          activeImportsCount: z.number().int(),
          latestImportStatus: z.string().nullable(),
          activeReportsCount: z.number().int(),
          awaitingApprovalReportsCount: z.number().int(),
          latestReportStatus: z.string().nullable(),
        }),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: KPI_CARD_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const [kpis, settings, rawDraft] = await Promise.all([
          runForTenant(ctx, (tx) => getSalesKpis(tx, ctx, args), "read_only"),
          getCompanySettings(
            env.TENANT_SETTINGS,
            runForTenant,
            ctx,
            env.ENVIRONMENT,
          ),
          userState.getDraft(),
        ]);

        let activeDraft = {
          hasDraft: false,
          itemCount: 0,
          totalUnits: 0,
          estimatedTotal: 0,
          customerName: null as string | null,
        };
        if (rawDraft) {
          const enriched = await runForTenant(
            ctx,
            (tx) => enrichDraftWithCatalog(tx, ctx, rawDraft),
            "read_only",
          );
          activeDraft = {
            hasDraft: true,
            itemCount: enriched.itemCount,
            totalUnits: enriched.totalUnits,
            estimatedTotal: enriched.estimatedTotal,
            customerName: enriched.customerName,
          };
        }

        const thresholdMet = kpis.totalRevenue >= settings.salesThreshold;
        const deltaText =
          kpis.revenueDeltaPercent !== null
            ? ` (${kpis.revenueDeltaPercent >= 0 ? "+" : ""}${kpis.revenueDeltaPercent.toFixed(1)}% vs prior month)`
            : "";

        const text = [
          `Sales KPIs (${kpis.periodLabel}): ${settings.currency} ${kpis.totalRevenue.toFixed(2)} completed revenue across ${kpis.completedOrderCount} completed order(s)${deltaText}.`,
          `Average order value: ${settings.currency} ${kpis.averageOrderValue.toFixed(2)} | Pending orders: ${kpis.pendingOrderCount} | Cancelled: ${kpis.cancelledOrderCount}.`,
          `Active draft: ${activeDraft.hasDraft ? `${activeDraft.itemCount} line(s), est. ${settings.currency} ${activeDraft.estimatedTotal.toFixed(2)}` : "none"} | Active imports: ${kpis.operations.activeImportsCount} | Reports awaiting approval: ${kpis.operations.awaitingApprovalReportsCount}.`,
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: settings.currency,
            ...kpis,
            salesThreshold: settings.salesThreshold,
            thresholdMet,
            activeDraft,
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
    "get_sales_forecast",
    {
      title: "Get Sales Forecast",
      description:
        "Compute a linear revenue forecast from the signed-in company's historical completed monthly orders in Neon and project the next 3 to 12 months, rendering the SalesChart widget in forecast mode. Use when the user asks for a sales forecast, next quarter projection, or revenue trajectory. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          horizonMonths: z
            .number()
            .int("horizonMonths must be an integer.")
            .min(1)
            .max(12)
            .optional()
            .describe("Number of future months to project (1 to 12, default 3 for next quarter)."),
          lookbackMonths: z
            .number()
            .int("lookbackMonths must be an integer.")
            .min(2)
            .max(24)
            .optional()
            .describe("Historical months to fit the linear trend over (2 to 24, default 12)."),
        })
        .strict(),
      outputSchema: z.object({
        chartMode: z.literal("forecast"),
        currency: z.string(),
        horizonMonths: z.number().int(),
        historical: z.array(
          z.object({
            month: z.string(),
            revenue: z.number(),
            orderCount: z.number().int().nullable(),
            projected: z.boolean(),
          }),
        ),
        projected: z.array(
          z.object({
            month: z.string(),
            revenue: z.number(),
            orderCount: z.number().int().nullable(),
            projected: z.boolean(),
          }),
        ),
        historicalTotalRevenue: z.number(),
        projectedNextQuarterTotal: z.number(),
        monthlySlope: z.number(),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const [forecast, currency] = await Promise.all([
          runForTenant(ctx, (tx) => getSalesForecast(tx, ctx, args), "read_only"),
          resolveCompanyCurrency(),
        ]);

        const text = [
          `Sales forecast (${forecast.historical.length} historical month(s), ${forecast.horizonMonths}-month linear projection):`,
          `Projected next ${forecast.horizonMonths} month(s) total: ${currency} ${forecast.projectedNextQuarterTotal.toFixed(2)} (monthly slope ${forecast.monthlySlope >= 0 ? "+" : ""}${currency} ${forecast.monthlySlope.toFixed(2)}/mo).`,
          ...forecast.projected.map(
            (p) => `- ${p.month} (projected): ${currency} ${p.revenue.toFixed(2)}`,
          ),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ...forecast,
            currency,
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
    "list_customers",
    {
      title: "List Company Customers",
      description:
        "List customers for the signed-in company ranked by completed order revenue with order counts and last order dates, rendering the sortable DataTable widget. Use when the user asks who top customers are or wants a customer directory. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          search: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe("Optional customer name or city substring filter."),
          limit: z
            .number()
            .int("limit must be an integer.")
            .min(1)
            .max(50)
            .optional()
            .describe("Maximum customers to return (1 to 50, default 20)."),
        })
        .strict(),
      outputSchema: z.object({
        tableType: z.literal("customers"),
        currency: z.string(),
        customers: z.array(
          z.object({
            customerId: z.string(),
            customerName: z.string(),
            city: z.string(),
            orderCount: z.number().int(),
            completedRevenue: z.number(),
            lastOrderDate: z.string().nullable(),
          }),
        ),
        returnedCount: z.number().int(),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: DATA_TABLE_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const [customers, currency] = await Promise.all([
          runForTenant(ctx, (tx) => listCustomers(tx, ctx, args), "read_only"),
          resolveCompanyCurrency(),
        ]);

        const text =
          customers.length === 0
            ? "No matching customers found for your company."
            : [
                `Showing ${customers.length} customer(s) ranked by completed spend (${currency}):`,
                ...customers.map(
                  (c) =>
                    `- ${wrapUntrustedTextLine(c.customerName)} (${c.customerId}, ${wrapUntrustedTextLine(c.city)}) | ${c.orderCount} order(s) | ${currency} ${c.completedRevenue.toFixed(2)}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            tableType: "customers" as const,
            currency,
            customers,
            returnedCount: customers.length,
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
    "get_top_products",
    {
      title: "Get Top Products",
      description:
        "Rank the signed-in company's top-selling products by completed revenue and units sold, rendering the sortable DataTable widget. Use when the user asks for best-selling SKUs or product performance rankings. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          startDate: isoDateSchema
            .optional()
            .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
          endDate: isoDateSchema
            .optional()
            .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
          limit: z
            .number()
            .int("limit must be an integer.")
            .min(1)
            .max(50)
            .optional()
            .describe("Maximum products to return (1 to 50, default 10)."),
        })
        .strict(),
      outputSchema: z.object({
        tableType: z.literal("products"),
        currency: z.string(),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            productName: z.string(),
            categoryName: z.string(),
            unitsSold: z.number().int(),
            orderCount: z.number().int(),
            totalRevenue: z.number(),
          }),
        ),
        returnedCount: z.number().int(),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: DATA_TABLE_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const [products, currency] = await Promise.all([
          runForTenant(ctx, (tx) => getTopProducts(tx, ctx, args), "read_only"),
          resolveCompanyCurrency(),
        ]);

        const text =
          products.length === 0
            ? "No completed product sales found for your company in this window."
            : [
                `Top ${products.length} product(s) by completed revenue (${currency}):`,
                ...products.map(
                  (p) =>
                    `- ${p.sku} | ${wrapUntrustedTextLine(p.productName)} (${p.categoryName}) | ${p.unitsSold} units across ${p.orderCount} order(s) | ${currency} ${p.totalRevenue.toFixed(2)}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            tableType: "products" as const,
            currency,
            products,
            returnedCount: products.length,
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
    "get_draft",
    {
      title: "Get Draft Order",
      description:
        "Inspect the signed-in user's current Durable Object draft order together with company customers and products, rendering the interactive OrderForm widget. Never accepts a company or user ID.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        hasDraft: z.boolean(),
        currency: z.string(),
        draft: draftOrderOutputSchema.nullable(),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async () => {
      try {
        const [draft, currency] = await Promise.all([
          userState.getDraft(),
          resolveCompanyCurrency(),
        ]);

        if (!draft) {
          return {
            content: [
              {
                type: "text",
                text: "You do not have an active draft order. Use add_to_draft or the OrderForm widget to start building one.",
              },
            ],
            structuredContent: {
              hasDraft: false,
              currency,
              draft: null,
              untrustedData: true as const,
              dataPolicy: UNTRUSTED_DATA_POLICY,
            },
          };
        }

        const enriched = await runForTenant(
          ctx,
          (tx) => enrichDraftWithCatalog(tx, ctx, draft),
          "read_only",
        );

        return {
          content: [
            {
              type: "text",
              text: [
                "Current draft order:",
                formatEnrichedDraftText(enriched, currency),
              ].join("\n"),
            },
          ],
          structuredContent: {
            hasDraft: true,
            currency,
            draft: enriched,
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
    "list_orders",
    {
      title: "List Company Orders",
      description:
        "List or filter orders for the signed-in company with cursor pagination and render the interactive DataTable widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          startDate: isoDateSchema
            .optional()
            .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
          endDate: isoDateSchema
            .optional()
            .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe("Optional exact customer ID filter."),
          customerName: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .optional()
            .describe("Optional case-insensitive customer name substring filter."),
          productId: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe("Optional product ID filter."),
          sku: z
            .string()
            .trim()
            .min(1)
            .max(64)
            .optional()
            .describe("Optional exact product SKU filter (case-insensitive)."),
          status: orderStatusSchema
            .optional()
            .describe("Optional order status filter: completed, pending, or cancelled."),
          limit: z
            .number()
            .int("Limit must be an integer.")
            .min(1)
            .max(50)
            .optional()
            .describe("Page size (1 to 50, default 10)."),
          cursor: z
            .string()
            .trim()
            .min(1)
            .max(256)
            .optional()
            .describe("Opaque tenant-scoped cursor returned by a previous list_orders call."),
        })
        .strict(),
      outputSchema: z.object({
        orders: z.array(orderSummaryOutputSchema),
        returnedCount: z.number().int(),
        limit: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
        currency: z.string(),
        appliedStatus: z.enum(["all", ...ORDER_STATUSES]),
        truncated: z.boolean(),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: DATA_TABLE_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const [result, currency] = await Promise.all([
          runForTenant(ctx, (tx) => listOrders(tx, ctx, args), "read_only"),
          resolveCompanyCurrency(),
        ]);

        let orders = result.orders;
        let truncated = false;
        while (
          orders.length > 0 &&
          byteLengthOfJson({ orders }) > MAX_WIDGET_PAYLOAD_BYTES
        ) {
          orders = orders.slice(0, -1);
          truncated = true;
        }

        const text =
          orders.length === 0
            ? "No matching orders found for your company."
            : [
                `Showing ${orders.length} order(s) (currency=${currency}, limit=${result.limit}, hasMore=${result.hasMore}):`,
                ...orders.map(
                  (o) =>
                    `- ${o.orderId} | ${o.orderDate} | ${o.status} | ${o.customerName} (${o.customerId}, ${o.customerCity}) | ${o.itemCount} item(s), ${o.totalUnits} units | ${currency} ${o.orderTotal.toFixed(2)}`,
                ),
                result.nextCursor
                  ? `Next cursor: ${result.nextCursor}`
                  : "End of results.",
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            orders,
            returnedCount: orders.length,
            limit: result.limit,
            hasMore: result.hasMore,
            nextCursor: result.nextCursor,
            currency,
            appliedStatus: args.status ?? "all",
            truncated,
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
    "get_order",
    {
      title: "Get Order Details",
      description:
        "Fetch one order and its line items by orderId strictly within the signed-in user's company (also called by the OrdersTable widget when expanding an order row). Returns an identical 'Order not found.' error whether the order does not exist or belongs to another company.",
      inputSchema: z
        .object({
          orderId: z
            .string()
            .trim()
            .min(1, "orderId is required.")
            .max(80, "orderId is too long.")
            .describe("Order ID belonging to the signed-in company."),
        })
        .strict(),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        status: orderStatusSchema,
        customerId: z.string(),
        customerName: z.string(),
        customerCity: z.string(),
        itemCount: z.number().int(),
        totalUnits: z.number().int(),
        orderTotal: z.number(),
        currency: z.string(),
        items: z.array(orderLineOutputSchema),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ orderId }) => {
      try {
        const [result, currency] = await Promise.all([
          runForTenant(ctx, (tx) => getOrder(tx, ctx, orderId), "read_only"),
          resolveCompanyCurrency(),
        ]);

        const lines = [
          `Order ${result.orderId} (${result.status}) on ${result.orderDate} for ${result.customerName} (${result.customerCity}):`,
          `Total: ${result.itemCount} line(s), ${result.totalUnits} unit(s), ${currency} ${result.orderTotal.toFixed(2)}.`,
          ...result.items.map(
            (item) =>
              `- ${item.productName} (${item.sku}): ${item.quantity} x ${currency} ${item.unitPrice.toFixed(2)} = ${currency} ${item.lineTotal.toFixed(2)}`,
          ),
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            orderId: result.orderId,
            orderDate: result.orderDate,
            status: result.status,
            customerId: result.customerId,
            customerName: result.customerName,
            customerCity: result.customerCity,
            itemCount: result.itemCount,
            totalUnits: result.totalUnits,
            orderTotal: result.orderTotal,
            currency,
            items: result.items,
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
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Aggregate completed, pending, or cancelled sales revenue, order count, and units sold by month, product, or customer for the signed-in company, rendering the interactive SalesChart widget.",
      inputSchema: z
        .object({
          groupBy: summaryGroupBySchema.describe(
            "Grouping dimension: 'month', 'product', or 'customer'.",
          ),
          startDate: isoDateSchema
            .optional()
            .describe("Optional inclusive start date filter (YYYY-MM-DD)."),
          endDate: isoDateSchema
            .optional()
            .describe("Optional inclusive end date filter (YYYY-MM-DD)."),
          status: orderStatusSchema
            .optional()
            .describe("Order status to summarize (default 'completed')."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe("Maximum number of summary groups to return (1 to 50, default 12)."),
        })
        .strict(),
      outputSchema: z.object({
        groupBy: summaryGroupBySchema,
        status: orderStatusSchema,
        startDate: z.string().nullable(),
        endDate: z.string().nullable(),
        totals: z.object({
          orderCount: z.number().int(),
          unitsSold: z.number().int(),
          revenue: z.number(),
        }),
        groupCount: z.number().int(),
        groups: z.array(
          z.record(
            z.string(),
            z.union([z.string(), z.number(), z.boolean(), z.null()]),
          ),
        ),
        currency: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const [result, currency] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => getSalesSummary(tx, ctx, args),
            "read_only",
          ),
          resolveCompanyCurrency(),
        ]);

        const text =
          result.groupCount === 0
            ? `No ${result.status} sales found for the requested filters.`
            : [
                `Sales summary by ${result.groupBy} (${result.status}, ${currency}): ${result.totals.orderCount} order(s), ${result.totals.unitsSold} unit(s), ${currency} ${result.totals.revenue.toFixed(2)} total revenue.`,
                ...result.groups.map(
                  (row, index) => `${index + 1}. ${JSON.stringify(row)}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            groupBy: result.groupBy,
            status: result.status,
            startDate: result.startDate,
            endDate: result.endDate,
            totals: result.totals,
            groupCount: result.groupCount,
            groups: result.groups,
            currency,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open New Order Form",
      description:
        "Open the interactive OrderForm widget so staff can create a new sales order. Loads only the signed-in company's customers, active products with DB catalog prices, and company currency, and submits create_order from inside the widget. Use this whenever the user asks to create, place, enter, or open a form for a new order.",
      inputSchema: z
        .object({
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe("Optional preselected customer ID belonging to the signed-in company."),
        })
        .strict(),
      outputSchema: z.object({
        currency: z.string(),
        defaultOrderDate: z.string(),
        selectedCustomerId: z.string().nullable(),
        customers: z.array(
          z.object({
            customerId: z.string(),
            name: z.string(),
            city: z.string(),
          }),
        ),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            categoryName: z.string(),
            catalogPrice: z.number(),
          }),
        ),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async ({ customerId }) => {
      try {
        const currency = await resolveCompanyCurrency();
        const formData = await runForTenant(
          ctx,
          (tx) => getOrderFormData(tx, ctx, currency, customerId),
          "read_only",
        );

        let customers = formData.customers;
        let products = formData.products;
        let truncated = formData.truncated;
        while (
          byteLengthOfJson({ customers, products }) > MAX_WIDGET_PAYLOAD_BYTES &&
          (products.length > 1 || customers.length > 1)
        ) {
          if (products.length >= customers.length && products.length > 1) {
            products = products.slice(0, -1);
          } else if (customers.length > 1) {
            customers = customers.slice(0, -1);
          }
          truncated = true;
        }

        const text = [
          `Order form ready (${currency}): ${customers.length} customer(s) and ${products.length} active product(s).`,
          ...customers.slice(0, 10).map(
            (c) => `- Customer ${c.customerId}: ${c.name} (${c.city})`,
          ),
          ...products.slice(0, 10).map(
            (p) =>
              `- Product ${p.productId} (${p.sku}): ${p.name} @ ${currency} ${p.catalogPrice.toFixed(2)}`,
          ),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: formData.currency,
            defaultOrderDate: formData.defaultOrderDate,
            selectedCustomerId: formData.selectedCustomerId,
            customers,
            products,
            truncated,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new order and its order_items atomically in one Postgres transaction for the signed-in user's company, copying each product's current catalog_price into unit_price, and render confirmation in the OrderForm widget.",
      inputSchema: z
        .object({
          customerId: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .describe("Existing customer ID belonging to the signed-in company."),
          orderDate: isoDateSchema
            .optional()
            .describe("Optional order date (YYYY-MM-DD). Defaults to today's UTC date."),
          status: newOrderStatusSchema
            .optional()
            .describe("Initial order status: 'pending' (default) or 'completed'."),
          items: z
            .array(
              z
                .object({
                  productId: z
                    .string()
                    .trim()
                    .min(1)
                    .max(80)
                    .describe("Existing active product ID belonging to the signed-in company."),
                  quantity: z
                    .number()
                    .int()
                    .min(1)
                    .max(10000)
                    .describe("Units to order (positive integer)."),
                })
                .strict(),
            )
            .min(1)
            .max(25)
            .describe("Line items to include in the order (distinct productId per line)."),
        })
        .strict(),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        status: newOrderStatusSchema,
        customerId: z.string(),
        customerName: z.string(),
        itemCount: z.number().int(),
        totalUnits: z.number().int(),
        orderTotal: z.number(),
        currency: z.string(),
        items: z.array(orderLineOutputSchema),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit("create_order");
      if (rateLimitError) {
        return rateLimitError;
      }
      try {
        const [result, settings] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => createOrder(tx, ctx, args),
            "read_write",
          ),
          getCompanySettings(
            env.TENANT_SETTINGS,
            runForTenant,
            ctx,
            env.ENVIRONMENT,
          ),
        ]);
        const currency = settings.currency;

        await publishOrderDomainEvents({
          queue: resolveDomainEventsQueue(env.DOMAIN_EVENTS_QUEUE),
          userState,
          tenant: ctx,
          order: result,
          currency,
          salesThreshold: settings.salesThreshold,
        });

        const lines = [
          `Created order ${result.orderId} (${result.status}) on ${result.orderDate} for ${result.customerName} (${result.customerId}).`,
          `Total: ${result.itemCount} line(s), ${result.totalUnits} unit(s), ${currency} ${result.orderTotal.toFixed(2)}.`,
          ...result.items.map(
            (item) =>
              `- ${item.productName} (${item.sku}): ${item.quantity} x ${currency} ${item.unitPrice.toFixed(2)} = ${currency} ${item.lineTotal.toFixed(2)}`,
          ),
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            orderId: result.orderId,
            orderDate: result.orderDate,
            status: result.status,
            customerId: result.customerId,
            customerName: result.customerName,
            itemCount: result.itemCount,
            totalUnits: result.totalUnits,
            orderTotal: result.orderTotal,
            currency,
            items: result.items,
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
    "add_to_draft",
    {
      title: "Add To Draft Order",
      description:
        "Create or update the signed-in user's per-user draft order stored in their UserState Durable Object (customerId, optional notes, and/or line items) and render the live OrderForm widget. Merges quantities for existing products, validates every customerId and productId against the signed-in company's Neon catalog, and refreshes the 24-hour expiration alarm. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          customerId: z
            .string()
            .trim()
            .min(1, "customerId must not be empty.")
            .max(80, "customerId is too long.")
            .optional()
            .describe("Optional customer ID belonging to the signed-in company."),
          notes: z
            .string()
            .trim()
            .max(
              MAX_DRAFT_NOTES_LENGTH,
              `notes must be at most ${MAX_DRAFT_NOTES_LENGTH} characters.`,
            )
            .optional()
            .describe("Optional short rep note attached to the draft order (max 500 characters)."),
          items: z
            .array(
              z
                .object({
                  productId: z
                    .string()
                    .trim()
                    .min(1, "productId must not be empty.")
                    .max(80, "productId is too long.")
                    .describe("Existing active product ID belonging to the signed-in company."),
                  quantity: z
                    .number()
                    .int("quantity must be an integer.")
                    .min(1, "quantity must be at least 1.")
                    .max(
                      MAX_DRAFT_ITEM_QUANTITY,
                      `quantity cannot exceed ${MAX_DRAFT_ITEM_QUANTITY}.`,
                    )
                    .describe("Units to add for this product (merged with existing draft quantity)."),
                })
                .strict(),
            )
            .min(1, "Provide at least one item when items is specified.")
            .max(
              MAX_DRAFT_ITEMS,
              `At most ${MAX_DRAFT_ITEMS} items can be added in one call.`,
            )
            .optional()
            .describe("Optional line items to add to or merge into the user's draft order."),
        })
        .strict(),
      outputSchema: z.object({
        currency: z.string(),
        draft: draftOrderOutputSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit("add_to_draft");
      if (rateLimitError) {
        return rateLimitError;
      }
      if (
        args.customerId === undefined &&
        args.notes === undefined &&
        (args.items === undefined || args.items.length === 0)
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Provide at least one of customerId, notes, or items to update your draft order.",
            },
          ],
        };
      }
      try {
        await runForTenant(
          ctx,
          (tx) =>
            validateDraftReferences(tx, ctx, {
              customerId: args.customerId,
              productIds: (args.items ?? []).map((item) => item.productId),
            }),
          "read_only",
        );

        const updated = await userState.addToDraft({
          customerId: args.customerId,
          notes: args.notes,
          items: args.items,
        });

        if (!updated.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: updated.error }],
          };
        }

        const [enriched, currency] = await Promise.all([
          runForTenant(
            ctx,
            (tx) => enrichDraftWithCatalog(tx, ctx, updated.draft),
            "read_only",
          ),
          resolveCompanyCurrency(),
        ]);

        const text = [
          "Updated your draft order:",
          formatEnrichedDraftText(enriched, currency),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency,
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
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Inspect the signed-in user's current draft order from their UserState Durable Object, enriched with live customer details and DB catalog prices from Neon, rendering the OrderForm widget. Read-only and never consumes a write rate-limit token.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        hasDraft: z.boolean(),
        currency: z.string(),
        draft: draftOrderOutputSchema.nullable(),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_RESOURCE_URI,
        },
      },
    },
    async () => {
      try {
        const [draft, currency] = await Promise.all([
          userState.getDraft(),
          resolveCompanyCurrency(),
        ]);

        if (!draft) {
          return {
            content: [
              {
                type: "text",
                text: "You do not have an active draft order. Use add_to_draft to start building one.",
              },
            ],
            structuredContent: {
              hasDraft: false,
              currency,
              draft: null,
              untrustedData: true as const,
              dataPolicy: UNTRUSTED_DATA_POLICY,
            },
          };
        }

        const enriched = await runForTenant(
          ctx,
          (tx) => enrichDraftWithCatalog(tx, ctx, draft),
          "read_only",
        );

        const text = [
          "Current draft order:",
          formatEnrichedDraftText(enriched, currency),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            hasDraft: true,
            currency,
            draft: enriched,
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
    "cancel_order",
    {
      title: "Cancel Sales Order",
      description:
        "Irreversibly cancel an order for the signed-in company. Requires the orders:cancel scope and admin or owner role. First call returns input_required with form-mode elicitation and a sealed HMAC requestState / confirmationToken (5-minute expiry) requiring the user to type the exact orderId. Never asks for passwords, tokens, or payment details.",
      inputSchema: z
        .object({
          orderId: z
            .string()
            .trim()
            .min(1, "orderId is required.")
            .max(80, "orderId is too long.")
            .describe("Order ID belonging to the signed-in company to cancel."),
          reason: z
            .string()
            .trim()
            .min(1)
            .max(300)
            .optional()
            .describe("Optional short reason for cancelling the order."),
          requestState: z
            .string()
            .trim()
            .min(1)
            .max(2048)
            .optional()
            .describe("Sealed HMAC requestState returned on the first call for elicitation retry."),
          confirmationToken: z
            .string()
            .trim()
            .min(1)
            .max(2048)
            .optional()
            .describe("Sealed confirmation token fallback for clients without native elicitation."),
          confirmOrderId: z
            .string()
            .trim()
            .min(1)
            .max(80)
            .optional()
            .describe("User-typed exact orderId confirming irreversible cancellation."),
        })
        .strict(),
      outputSchema: z.union([
        z.object({
          status: z.literal("input_required"),
          orderId: z.string(),
          customerName: z.string(),
          orderTotal: z.number(),
          currency: z.string(),
          expiresInSeconds: z.number().int(),
          requestState: z.string(),
          confirmationToken: z.string(),
          elicitation: z.object({
            mode: z.literal("form"),
            message: z.string(),
            requestedSchema: z.object({
              type: z.literal("object"),
              properties: z.object({
                confirmOrderId: z.object({
                  type: z.literal("string"),
                  title: z.string(),
                  description: z.string(),
                }),
              }),
              required: z.array(z.string()),
            }),
          }),
          fallbackInstructions: z.string(),
          untrustedData: z.literal(true),
          dataPolicy: z.string(),
        }),
        z.object({
          status: z.literal("cancelled"),
          orderId: z.string(),
          previousStatus: orderStatusSchema,
          orderDate: z.string(),
          customerId: z.string(),
          customerName: z.string(),
          itemCount: z.number().int(),
          totalUnits: z.number().int(),
          orderTotal: z.number(),
          currency: z.string(),
          reason: z.string().nullable(),
          untrustedData: z.literal(true),
          dataPolicy: z.string(),
        }),
      ]),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("cancel orders", ctx.role);
      }
      const rateLimitError = await enforceWriteRateLimit("cancel_order");
      if (rateLimitError) {
        return rateLimitError;
      }
      try {
        const hmacSecret = resolveConfirmationHmacSecret(env);
        const [order, currency] = await Promise.all([
          runForTenant(ctx, (tx) => getOrder(tx, ctx, args.orderId), "read_only"),
          resolveCompanyCurrency(),
        ]);

        const canonicalArgs = {
          orderId: order.orderId,
          reason: args.reason ?? "",
        };

        const sealedToken = args.requestState ?? args.confirmationToken;
        if (!sealedToken) {
          if (order.status === "cancelled") {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Bad Request (400): Order ${order.orderId} is already cancelled.`,
                },
              ],
            };
          }
          const requestState = await sealConfirmationState(hmacSecret, {
            orgId: ctx.orgId,
            userId: ctx.userId,
            toolName: "cancel_order",
            args: canonicalArgs,
            confirmPhrase: order.orderId,
            ttlSeconds: CONFIRMATION_TTL_SECONDS,
          });
          const message = `Irreversible action: cancelling order ${order.orderId} (${currency} ${order.orderTotal.toFixed(2)}, ${order.itemCount} item(s)) sets its status to 'cancelled'. Type the exact orderId "${order.orderId}" to confirm. Never enter passwords, tokens, or payment details.`;
          return {
            content: [
              {
                type: "text",
                text: `${message}\nConfirmation expires in ${CONFIRMATION_TTL_SECONDS}s. Retry cancel_order with requestState (or confirmationToken) and confirmOrderId="${order.orderId}".`,
              },
            ],
            structuredContent: {
              status: "input_required" as const,
              orderId: order.orderId,
              customerName: order.customerName,
              orderTotal: order.orderTotal,
              currency,
              expiresInSeconds: CONFIRMATION_TTL_SECONDS,
              requestState,
              confirmationToken: requestState,
              elicitation: {
                mode: "form" as const,
                message,
                requestedSchema: {
                  type: "object" as const,
                  properties: {
                    confirmOrderId: {
                      type: "string" as const,
                      title: "Confirm Order ID",
                      description: `Type "${order.orderId}" exactly to confirm cancellation.`,
                    },
                  },
                  required: ["confirmOrderId"],
                },
              },
              fallbackInstructions: `Clients without native elicitation should call cancel_order again with orderId="${order.orderId}", confirmationToken="<token>", and confirmOrderId="${order.orderId}".`,
              untrustedData: true as const,
              dataPolicy: UNTRUSTED_DATA_POLICY,
            },
          };
        }

        const verification = await verifyConfirmationState(
          hmacSecret,
          sealedToken,
          {
            orgId: ctx.orgId,
            userId: ctx.userId,
            toolName: "cancel_order",
            args: canonicalArgs,
            confirmText: args.confirmOrderId ?? "",
          },
        );
        if (!verification.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: verification.message }],
          };
        }

        const nonceConsumption = await getUserStateStub(
          env,
          ctx,
        ).consumeConfirmationNonce(
          verification.payload.nonce,
          verification.payload.exp * 1000,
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

        if (order.status === "cancelled") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Bad Request (400): Order ${order.orderId} is already cancelled.`,
              },
            ],
          };
        }

        const cancelled = await runForTenant(
          ctx,
          (tx) => cancelOrder(tx, ctx, order.orderId),
          "read_write",
        );

        return {
          content: [
            {
              type: "text",
              text: `Cancelled order ${cancelled.orderId} (previous status: ${cancelled.previousStatus}, total: ${currency} ${cancelled.orderTotal.toFixed(2)}).`,
            },
          ],
          structuredContent: {
            status: "cancelled" as const,
            orderId: cancelled.orderId,
            previousStatus: cancelled.previousStatus,
            orderDate: cancelled.orderDate,
            customerId: cancelled.customerId,
            customerName: cancelled.customerName,
            itemCount: cancelled.itemCount,
            totalUnits: cancelled.totalUnits,
            orderTotal: cancelled.orderTotal,
            currency,
            reason: args.reason ?? null,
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
    "list_audit_logs",
    {
      title: "List Company Tool Audit Logs",
      description:
        "Inspect recent tool call audit log entries (userId, toolName, outcome, errorCode, timestamp) strictly for the signed-in company via Forced RLS. Admin or owner role and events:read scope required. Never stores secrets, tokens, or PII.",
      inputSchema: z
        .object({
          toolName: z.string().trim().min(1).max(80).optional(),
          outcome: z.enum(AUDIT_OUTCOMES).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        })
        .strict(),
      outputSchema: z.object({
        logs: z.array(
          z.object({
            auditId: z.string(),
            userId: z.string(),
            toolName: z.string(),
            outcome: z.enum(AUDIT_OUTCOMES),
            errorCode: z.string().nullable(),
            createdAt: z.string(),
          }),
        ),
        returnedCount: z.number().int(),
        cacheScope: z.literal("private"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("view company audit logs", ctx.role);
      }
      try {
        const logs = await runForTenant(
          ctx,
          (tx) => listToolAuditLogs(tx, ctx, args),
          "read_only",
        );
        const text =
          logs.length === 0
            ? "No tool audit logs recorded for your company."
            : [
                `Audit logs (${logs.length}):`,
                ...logs.map(
                  (row) =>
                    `- ${row.createdAt} | ${row.userId} | ${row.toolName} | ${row.outcome}${row.errorCode ? ` (${row.errorCode})` : ""}`,
                ),
              ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            logs,
            returnedCount: logs.length,
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Delete the signed-in user's current draft order from their UserState Durable Object and cancel its 24-hour expiration alarm.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        cleared: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const rateLimitError = await enforceWriteRateLimit("clear_draft");
      if (rateLimitError) {
        return rateLimitError;
      }
      const result = await userState.clearDraft();
      const text = result.cleared
        ? "Cleared your draft order and cancelled its expiration alarm."
        : "You had no active draft order to clear.";
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          cleared: result.cleared,
        },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate the signed-in user's draft order in UserState, persist it into Neon using the atomic create_order transaction with live DB catalog pricing and Forced RLS, and clear the draft ONLY after Neon commits successfully.",
      inputSchema: z
        .object({
          orderDate: isoDateSchema
            .optional()
            .describe("Optional order date (YYYY-MM-DD). Defaults to today's UTC date."),
          status: newOrderStatusSchema
            .optional()
            .describe("Initial order status: 'pending' (default) or 'completed'."),
        })
        .strict(),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        status: newOrderStatusSchema,
        customerId: z.string(),
        customerName: z.string(),
        itemCount: z.number().int(),
        totalUnits: z.number().int(),
        orderTotal: z.number(),
        currency: z.string(),
        items: z.array(orderLineOutputSchema),
        notes: z.string().nullable(),
        draftCleared: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit("submit_draft");
      if (rateLimitError) {
        return rateLimitError;
      }
      try {
        const draft = await userState.getDraft();
        if (!draft) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Cannot submit draft: you have no active draft order. Use add_to_draft to select a customer and add items first.",
              },
            ],
          };
        }
        if (!draft.customerId) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Cannot submit draft: no customer is selected yet. Call add_to_draft with a valid customerId first; your existing draft items have been preserved.",
              },
            ],
          };
        }
        if (draft.items.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Cannot submit draft: the draft has no line items yet. Call add_to_draft with at least one product first; your draft has been preserved.",
              },
            ],
          };
        }

        const settings = await getCompanySettings(
          env.TENANT_SETTINGS,
          runForTenant,
          ctx,
          env.ENVIRONMENT,
        );
        const currency = settings.currency;
        const created = await runForTenant(
          ctx,
          (tx) =>
            createOrder(tx, ctx, {
              customerId: draft.customerId!,
              orderDate: args.orderDate,
              status: args.status,
              items: draft.items,
            }),
          "read_write",
        );

        await userState.clearDraft();

        await publishOrderDomainEvents({
          queue: resolveDomainEventsQueue(env.DOMAIN_EVENTS_QUEUE),
          userState,
          tenant: ctx,
          order: created,
          currency,
          salesThreshold: settings.salesThreshold,
        });

        const lines = [
          `Submitted draft and created order ${created.orderId} (${created.status}) on ${created.orderDate} for ${created.customerName} (${created.customerId}).`,
          ...(draft.notes ? [`Draft notes: ${draft.notes}`] : []),
          `Total: ${created.itemCount} line(s), ${created.totalUnits} unit(s), ${currency} ${created.orderTotal.toFixed(2)}.`,
          ...created.items.map(
            (item) =>
              `- ${item.productName} (${item.sku}): ${item.quantity} x ${currency} ${item.unitPrice.toFixed(2)} = ${currency} ${item.lineTotal.toFixed(2)}`,
          ),
          "Draft cleared from UserState after Postgres commit.",
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            orderId: created.orderId,
            orderDate: created.orderDate,
            status: created.status,
            customerId: created.customerId,
            customerName: created.customerName,
            itemCount: created.itemCount,
            totalUnits: created.totalUnits,
            orderTotal: created.orderTotal,
            currency,
            items: created.items,
            notes: draft.notes ?? null,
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
    "list_recent_events",
    {
      title: "List Recent Company Events",
      description:
        "List recent domain events (order.created and sales.threshold_reached) strictly for the signed-in user's company via Forced RLS and render the ReportView widget, along with suggested reactive next steps. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          eventType: z
            .enum(DOMAIN_EVENT_TYPES)
            .optional()
            .describe(
              "Optional event type filter: 'order.created' or 'sales.threshold_reached'.",
            ),
          limit: z
            .number()
            .int("limit must be an integer.")
            .min(1)
            .max(50)
            .optional()
            .describe("Maximum number of recent events to return (1 to 50, default 20)."),
        })
        .strict(),
      outputSchema: z.object({
        events: z.array(
          z.object({
            eventId: z.string(),
            eventType: z.enum(DOMAIN_EVENT_TYPES),
            actorUserId: z.string(),
            occurredAt: z.string(),
            payload: z.union([
              z.object({
                orderId: z.string(),
                total: z.number(),
                currency: z.string(),
                customerName: z.string(),
              }),
              z.object({
                month: z.string(),
                total: z.number(),
                threshold: z.number(),
                currency: z.string(),
              }),
            ]),
            suggestedAction: z.object({
              toolName: z.string(),
              widgetName: z.string().nullable(),
              summary: z.string(),
              suggestedArguments: z.record(
                z.string(),
                z.union([z.string(), z.number()]),
              ),
            }),
          }),
        ),
        returnedCount: z.number().int(),
        eventTypeFilter: z.enum(["all", ...DOMAIN_EVENT_TYPES]),
        reactiveWorkflowGuide: z.object({
          onThresholdReached: z.string(),
          onOrderCreated: z.string(),
        }),
        cacheScope: z.literal("private"),
        untrustedData: z.literal(true),
        dataPolicy: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: REPORT_VIEW_RESOURCE_URI,
        },
      },
    },
    async (args) => {
      try {
        const events = await runForTenant(
          ctx,
          (tx) => listRecentDomainEvents(tx, ctx, args),
          "read_only",
        );

        const reactiveWorkflowGuide = {
          onThresholdReached:
            "When sales.threshold_reached fires, call generate_sales_report for that year to launch an MCP Task workflow and/or call get_sales_summary (groupBy='month') to render the SalesChart widget.",
          onOrderCreated:
            "When order.created fires, call list_orders to render the OrdersTable widget or call get_order with the event's orderId for line-item details.",
        };

        const text =
          events.length === 0
            ? "No recent domain events recorded for your company."
            : [
                `Recent company events (${events.length}):`,
                ...events.map((ev) => {
                  if (ev.eventType === "order.created") {
                    const p = ev.payload as {
                      orderId: string;
                      total: number;
                      currency: string;
                      customerName: string;
                    };
                    return `- ${ev.eventId} | ${ev.eventType} | ${ev.occurredAt} | Order ${p.orderId} for ${p.customerName} (${p.currency} ${p.total.toFixed(2)}) -> Next: ${ev.suggestedAction.toolName} (${ev.suggestedAction.widgetName ?? "tool"})`;
                  }
                  const p = ev.payload as {
                    month: string;
                    total: number;
                    threshold: number;
                    currency: string;
                  };
                  return `- ${ev.eventId} | ${ev.eventType} | ${ev.occurredAt} | Month ${p.month} reached ${p.currency} ${p.total.toFixed(2)} (threshold ${p.currency} ${p.threshold.toFixed(2)}) -> Next: ${ev.suggestedAction.toolName} (${ev.suggestedAction.widgetName ?? "tool"})`;
                }),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            events,
            returnedCount: events.length,
            eventTypeFilter: args.eventType ?? "all",
            reactiveWorkflowGuide,
            cacheScope: "private" as const,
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
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List every company the signed-in user belongs to, along with their role, isolation tier, and which company is active for the current token. No tool changes the active company: to work in another company, reconnect the connector.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        activeOrgId: z.string(),
        activeTier: z.enum(["shared", "enterprise"]),
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            slug: z.string(),
            role: z.enum(["owner", "admin", "member"]),
            tier: z.enum(["shared", "enterprise"]),
            isActive: z.boolean(),
            joinedAt: z.string(),
          }),
        ),
        switchingGuidance: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const memberships = await listUserOrganizations(env.AUTH_DB, ctx.userId);
      const companies = [];
      for (const m of memberships) {
        const routing =
          m.orgId === ctx.orgId
            ? { tier: ctx.tier, databaseBindingName: ctx.databaseBindingName }
            : await lookupTenantRouting(dbConnections, m.orgId, ctx.userId);
        companies.push({
          orgId: m.orgId,
          name: m.organizationName,
          slug: m.slug,
          role: m.role,
          tier: routing.tier,
          isActive: m.orgId === ctx.orgId,
          joinedAt: m.joinedAt,
        });
      }

      const switchingGuidance =
        "To work in another company, disconnect and reconnect this MCP connector and choose the target company during authorization. No tool changes the company bound to an existing access token.";

      const lines = [
        `You belong to ${companies.length} company(ies):`,
        ...companies.map(
          (c) =>
            `- ${c.name} (${c.orgId}) | role=${c.role} | tier=${c.tier}${c.isActive ? " [ACTIVE]" : ""}`,
        ),
        switchingGuidance,
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          activeOrgId: ctx.orgId,
          activeTier: ctx.tier,
          companies,
          switchingGuidance,
        },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Retrieve currency, fiscalYearStartMonth, and salesThreshold for the signed-in user's company. Reads from Workers KV at tenantKey(ctx, 'settings') and falls back to Postgres through the Tenant Router.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.number(),
        source: z.enum(["kv_cache", "database"]),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const result = await getCompanySettings(
          env.TENANT_SETTINGS,
          runForTenant,
          ctx,
          env.ENVIRONMENT,
        );
        const text = `Company settings (${result.source}): currency=${result.currency}, fiscalYearStartMonth=${result.fiscalYearStartMonth}, salesThreshold=${result.salesThreshold.toFixed(2)}.`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: result.currency,
            fiscalYearStartMonth: result.fiscalYearStartMonth,
            salesThreshold: result.salesThreshold,
            source: result.source,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Admin-only tool to update currency, fiscalYearStartMonth, or salesThreshold for the signed-in user's company in Postgres and invalidate the company's Workers KV settings cache.",
      inputSchema: z
        .object({
          currency: z
            .string()
            .trim()
            .regex(/^[A-Za-z]{3}$/, "currency must be a 3-letter ISO code.")
            .optional()
            .describe("Three-letter ISO currency code (for example USD, EUR, PKR)."),
          fiscalYearStartMonth: z
            .number()
            .int()
            .min(1)
            .max(12)
            .optional()
            .describe("Month number (1 to 12) when the company's fiscal year begins."),
          salesThreshold: z
            .number()
            .min(0)
            .max(1_000_000_000)
            .optional()
            .describe("Sales alert threshold amount in the company's currency."),
        })
        .strict(),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStartMonth: z.number().int(),
        salesThreshold: z.number(),
        cacheInvalidated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit(
        "update_company_settings",
      );
      if (rateLimitError) {
        return rateLimitError;
      }
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("update company settings", ctx.role);
      }
      try {
        const result = await updateCompanySettings(
          env.TENANT_SETTINGS,
          runForTenant,
          ctx,
          args,
          env.ENVIRONMENT,
        );
        const text = `Updated company settings: currency=${result.currency}, fiscalYearStartMonth=${result.fiscalYearStartMonth}, salesThreshold=${result.salesThreshold.toFixed(2)} (KV cache invalidated).`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            currency: result.currency,
            fiscalYearStartMonth: result.fiscalYearStartMonth,
            salesThreshold: result.salesThreshold,
            cacheInvalidated: true,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Admin-only tool to invite a colleague by email to the signed-in user's active company as a member or admin using Better Auth's organization tables in D1.",
      inputSchema: z
        .object({
          email: z
            .string()
            .trim()
            .email("Provide a valid email address.")
            .max(160)
            .describe("Work email address of the person to invite."),
          role: z
            .enum(["member", "admin"])
            .optional()
            .describe("Company role to assign: 'member' (default) or 'admin'."),
        })
        .strict(),
      outputSchema: z.object({
        invitationId: z.string(),
        email: z.string(),
        role: z.enum(["member", "admin"]),
        status: z.enum(["pending", "accepted"]),
        expiresAt: z.string(),
        joinedImmediately: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const rateLimitError = await enforceWriteRateLimit("invite_member");
      if (rateLimitError) {
        return rateLimitError;
      }
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("invite company members", ctx.role);
      }
      try {
        const result = await inviteCompanyMember(env.AUTH_DB, ctx, {
          email,
          role: role ?? "member",
        });
        const text = result.joinedImmediately
          ? `Added existing account ${result.email} to your company as "${result.role}" (invitation ${result.invitationId}). They can reconnect their MCP connector to choose this company.`
          : `Created pending invitation ${result.invitationId} for ${result.email} as "${result.role}" (expires ${result.expiresAt}).`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            invitationId: result.invitationId,
            email: result.email,
            role: result.role,
            status: result.status,
            expiresAt: result.expiresAt,
            joinedImmediately: result.joinedImmediately,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Failed to invite member.",
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Admin-only destructive tool to remove a member by email from the signed-in user's active company. Their existing token is denied on the very next request. Cannot remove the last company admin or owner.",
      inputSchema: z
        .object({
          email: z
            .string()
            .trim()
            .email("Provide a valid email address.")
            .max(160)
            .describe("Work email address of the member to remove."),
        })
        .strict(),
      outputSchema: z.object({
        removedEmail: z.string(),
        previousRole: z.enum(["owner", "admin", "member"]),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const rateLimitError = await enforceWriteRateLimit("remove_member");
      if (rateLimitError) {
        return rateLimitError;
      }
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("remove company members", ctx.role);
      }
      try {
        const result = await removeCompanyMember(env.AUTH_DB, ctx, email);
        if (!result) {
          return {
            isError: true,
            content: [{ type: "text", text: "Member not found." }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `Removed ${result.removedEmail} (previous role: ${result.previousRole}) from your company. Any active access token for this company will be denied on the next request.`,
            },
          ],
          structuredContent: {
            removedEmail: result.removedEmail,
            previousRole: result.previousRole,
          },
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Failed to remove member.",
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool that lists all members belonging to the signed-in caller's active company from D1.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        orgId: z.string(),
        memberCount: z.number().int(),
        members: z.array(companyMemberOutputSchema),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("list company members", ctx.role);
      }

      const members = await listCompanyMembers(env.AUTH_DB, ctx.orgId);

      const summaryText =
        members.length === 0
          ? "No members found in your company."
          : [
              `Found ${members.length} member(s) in your company:`,
              ...members.map(
                (member) =>
                  `- ${member.name} <${member.email}> [${member.role}] (joined ${member.joinedAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          orgId: ctx.orgId,
          memberCount: members.length,
          members,
        },
      };
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect Stockroom's Neon Postgres schema, forced row-level security status, company-scoped row counts, and non-secret database routing tier (shared vs enterprise) for the signed-in user's company.",
      inputSchema: z
        .object({
          schema: schemaFilterSchema
            .optional()
            .describe(
              "Optional schema filter: 'public', 'staging', or 'all' (default).",
            ),
        })
        .strict(),
      outputSchema: z.object({
        schemaFilter: schemaFilterSchema,
        orgId: z.string(),
        databaseTier: z.enum(["shared", "enterprise"]),
        routingTarget: z.enum(["HYPERDRIVE_SHARED", "HYPERDRIVE_ENTERPRISE"]),
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            rlsEnabled: z.boolean(),
            rlsForced: z.boolean(),
            rowCount: z.number().int(),
            columns: z.array(
              z.object({
                name: z.string(),
                dataType: z.string(),
                nullable: z.boolean(),
              }),
            ),
            constraints: z.array(
              z.object({
                name: z.string(),
                type: z.enum(["PRIMARY KEY", "FOREIGN KEY", "UNIQUE", "CHECK"]),
                definition: z.string(),
              }),
            ),
          }),
        ),
        normalizationNotes: z.array(z.string()),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ schema }) => {
      try {
        const filter = schema ?? "all";
        const result = await runForTenant(
          ctx,
          (tx) => describeSchema(tx, ctx, filter),
          "read_only",
        );

        const lines = [
          `Stockroom sales schema (${result.schemaFilter}) for company ${result.orgId} [tier=${result.databaseTier}, routingTarget=${result.routingTarget}]:`,
          ...result.tables.map((tbl) => {
            const pk = tbl.constraints
              .filter((c) => c.type === "PRIMARY KEY")
              .map((c) => c.definition)
              .join("; ");
            const fkCount = tbl.constraints.filter(
              (c) => c.type === "FOREIGN KEY",
            ).length;
            return `- ${tbl.schema}.${tbl.table}: ${tbl.columns.length} columns, ${tbl.rowCount} row(s), RLS=${tbl.rlsEnabled ? "on" : "off"} (forced=${tbl.rlsForced ? "yes" : "no"}), PK=${pk || "none"}, FKs=${fkCount}`;
          }),
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            schemaFilter: result.schemaFilter,
            orgId: result.orgId,
            databaseTier: result.databaseTier,
            routingTarget: result.routingTarget,
            tables: result.tables,
            normalizationNotes: result.normalizationNotes,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten fixed, parameterized Stockroom business questions from the signed-in user's company's Neon Postgres database.",
      inputSchema: z
        .object({
          question: businessQuestionSchema.describe(
            "Named business question to execute using a fixed parameterized query.",
          ),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe("Maximum number of ranked rows to return (1 to 50, default 10)."),
        })
        .strict(),
      outputSchema: z.object({
        question: businessQuestionSchema,
        title: z.string(),
        description: z.string(),
        rowCount: z.number().int(),
        rows: z.array(
          z.record(
            z.string(),
            z.union([z.string(), z.number(), z.boolean(), z.null()]),
          ),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      try {
        const safeLimit = limit ?? 10;
        const result = await runForTenant(
          ctx,
          (tx) => answerBusinessQuestion(tx, ctx, question, safeLimit),
          "read_only",
        );

        const text =
          result.rowCount === 0
            ? `${result.title}: No sales rows found for your company (${ctx.orgId}).`
            : [
                `${result.title} (${result.rowCount} row(s)):`,
                ...result.rows.map(
                  (row, index) => `${index + 1}. ${JSON.stringify(row)}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question: result.question,
            title: result.title,
            description: result.description,
            rowCount: result.rowCount,
            rows: result.rows,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Design",
      description:
        "Compare staging.flat_sales against Stockroom's normalized 3NF tables for the signed-in user's company on one of four named checks.",
      inputSchema: z
        .object({
          comparison: designComparisonSchema.describe(
            "Named comparison check: 'customer_cities', 'product_revenue_and_1nf', 'category_tax_consistency', or 'historical_vs_catalog_price'.",
          ),
        })
        .strict(),
      outputSchema: z.object({
        comparison: designComparisonSchema,
        title: z.string(),
        flatSummary: z.record(z.string(), z.unknown()),
        normalizedSummary: z.record(z.string(), z.unknown()),
        anomaliesDetected: z.number().int(),
        explanation: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      try {
        const result = await runForTenant(
          ctx,
          (tx) => compareDesigns(tx, ctx, comparison),
          "read_only",
        );

        const text = [
          `${result.title}`,
          `Anomalies detected: ${result.anomaliesDetected}`,
          `Explanation: ${result.explanation}`,
          `Flat staging summary: ${JSON.stringify(result.flatSummary)}`,
          `Normalized 3NF summary: ${JSON.stringify(result.normalizedSummary)}`,
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            comparison: result.comparison,
            title: result.title,
            flatSummary: result.flatSummary,
            normalizedSummary: result.normalizedSummary,
            anomaliesDetected: result.anomaliesDetected,
            explanation: result.explanation,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Company Sales Policies",
      description:
        "Search the signed-in company's sales policies by meaning using pgvector cosine similarity. Returns up to 3 passages with [document:line] citations, or abstained=true when below threshold.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(2, "Provide a policy question of at least 2 characters.")
            .max(500, "Query must be at most 500 characters.")
            .describe(
              "Natural-language question about discounts, returns, credit terms, or storage handling.",
            ),
          limit: z
            .number()
            .int()
            .min(1)
            .max(3)
            .optional()
            .describe("Maximum policy passages to return (1 to 3, default 3)."),
        })
        .strict(),
      outputSchema: z.object({
        query: z.string(),
        threshold: z.number(),
        topSimilarity: z.number().nullable(),
        abstained: z.boolean(),
        passages: z.array(
          z.object({
            document: z.string(),
            title: z.string(),
            line: z.number().int(),
            content: z.string(),
            similarity: z.number(),
          }),
        ),
        guidance: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const cleanQuery = query.trim();
        const [queryVector] = await embed([cleanQuery], env);
        const vectorLiteral = toPgVectorLiteral(queryVector!);
        const threshold = resolvePolicySimilarityThreshold(env);

        const result = await runForTenant(
          ctx,
          (tx) =>
            querySalesPolicyByVector(tx, ctx, cleanQuery, vectorLiteral, {
              limit: limit ?? DEFAULT_POLICY_LIMIT,
              threshold,
            }),
          "read_only",
        );

        const text = result.abstained
          ? `Abstained (topSimilarity=${result.topSimilarity ?? "none"}, threshold=${result.threshold}). ${result.guidance}`
          : [
              `Found ${result.passages.length} matching policy passage(s) (threshold=${result.threshold}):`,
              ...result.passages.map(
                (p) =>
                  `- [${p.document}:${p.line}] (${p.title}, similarity=${p.similarity}): ${p.content}`,
              ),
              result.guidance,
            ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            query: result.query,
            threshold: result.threshold,
            topSimilarity: result.topSimilarity,
            abstained: result.abstained,
            passages: result.passages,
            guidance: result.guidance,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning",
      description:
        "Search the signed-in company's product catalog by meaning and exact SKU match, returning matching SKUs, prices, and descriptions.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(2, "Provide a product search query of at least 2 characters.")
            .max(300, "Query must be at most 300 characters.")
            .describe(
              "Product need, storage requirement, or SKU (for example 'something for keeping vaccines cold' or 'SKU-VAX-208').",
            ),
          limit: z
            .number()
            .int()
            .min(1)
            .max(10)
            .optional()
            .describe("Maximum matching products to return (1 to 10, default 5)."),
        })
        .strict(),
      outputSchema: z.object({
        query: z.string(),
        mode: z.enum(["vector", "hybrid"]),
        returnedCount: z.number().int(),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            categoryName: z.string(),
            catalogPrice: z.number(),
            isActive: z.boolean(),
            description: z.string(),
            similarity: z.number(),
            matchType: z.enum(["semantic", "hybrid", "sku_exact"]),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const cleanQuery = query.trim();
        const [queryVector] = await embed([cleanQuery], env);
        const vectorLiteral = toPgVectorLiteral(queryVector!);

        const result = await runForTenant(
          ctx,
          (tx) =>
            queryProductsByVector(tx, ctx, cleanQuery, vectorLiteral, {
              limit: limit ?? DEFAULT_PRODUCT_LIMIT,
              mode: "hybrid",
            }),
          "read_only",
        );

        const text =
          result.returnedCount === 0
            ? "No embedded products found in your company catalog."
            : [
                `Top ${result.returnedCount} matching product(s) (${result.mode} search):`,
                ...result.products.map(
                  (p) =>
                    `- ${p.sku} | ${p.name} ($${p.catalogPrice.toFixed(2)}, ${p.categoryName}, similarity=${p.similarity}, match=${p.matchType}): ${p.description}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            query: result.query,
            mode: result.mode,
            returnedCount: result.returnedCount,
            products: result.products,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or Replace Policy Document",
      description:
        "Admin-only tool to split a sales policy document into one passage per numbered rule, embed every passage with Workers AI bge-m3 (1,024 dimensions), and atomically replace any prior version of that documentId for the signed-in company in one transaction.",
      inputSchema: z
        .object({
          documentId: z
            .string()
            .trim()
            .regex(
              POLICY_DOCUMENT_ID_PATTERN,
              "documentId must be 2 to 64 lowercase characters using letters, digits, dots, underscores, or hyphens.",
            )
            .describe(
              "Stable document identifier for citations (for example 'discounts', 'returns', or 'credit-terms').",
            ),
          title: z
            .string()
            .trim()
            .min(2, "title must be at least 2 characters.")
            .max(160, "title must be at most 160 characters.")
            .describe("Human-readable policy document title."),
          content: z
            .string()
            .trim()
            .min(1, "content must contain at least one rule.")
            .describe(
              "Numbered list of policy rules, one rule per line (max 32 KB and max 50 rules).",
            ),
        })
        .strict(),
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        version: z.number().int(),
        passageCount: z.number().int(),
        replacedPrevious: z.boolean(),
        updatedAt: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit("add_policy_document");
      if (rateLimitError) {
        return rateLimitError;
      }
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse(
          "add or update company policy documents",
          ctx.role,
        );
      }
      try {
        const prepared = await preparePolicyDocument(args, env);
        const result = await runForTenant(
          ctx,
          (tx) => savePolicyDocument(tx, ctx, prepared),
          "read_write",
        );

        const text = `${result.replacedPrevious ? "Replaced" : "Added"} policy document "${result.documentId}" (${result.title}) at version ${result.version} with ${result.passageCount} embedded passage(s).`;

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            documentId: result.documentId,
            title: result.title,
            version: result.version,
            passageCount: result.passageCount,
            replacedPrevious: result.replacedPrevious,
            updatedAt: result.updatedAt,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        "Admin-only tool to update the signed-in company's playbook (sales targets, product terminology, and sign-off steps) in Postgres. Atomically increments the playbook version so the dynamic company-playbook skill publishes a new version and digest. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          salesTargets: z
            .string()
            .trim()
            .min(1, "salesTargets must not be empty.")
            .max(
              MAX_PLAYBOOK_FIELD_LENGTH,
              `salesTargets must be at most ${MAX_PLAYBOOK_FIELD_LENGTH} characters.`,
            )
            .describe(
              "Plain-text monthly or quarterly sales targets for this company (1 to 500 characters).",
            ),
          productTerms: z
            .string()
            .trim()
            .min(1, "productTerms must not be empty.")
            .max(
              MAX_PLAYBOOK_FIELD_LENGTH,
              `productTerms must be at most ${MAX_PLAYBOOK_FIELD_LENGTH} characters.`,
            )
            .describe(
              "Plain-text product terminology, packaging conventions, or pricing terms (1 to 500 characters).",
            ),
          signOffSteps: z
            .string()
            .trim()
            .min(1, "signOffSteps must not be empty.")
            .max(
              MAX_PLAYBOOK_FIELD_LENGTH,
              `signOffSteps must be at most ${MAX_PLAYBOOK_FIELD_LENGTH} characters.`,
            )
            .describe(
              "Plain-text month-end or discount sign-off workflow for this company (1 to 500 characters).",
            ),
        })
        .strict(),
      outputSchema: z.object({
        skillName: z.string(),
        skillUri: z.string(),
        version: z.number().int(),
        skillVersion: z.string(),
        salesTargets: z.string(),
        productTerms: z.string(),
        signOffSteps: z.string(),
        updatedAt: z.string(),
        reapprovalNotice: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const rateLimitError = await enforceWriteRateLimit(
        "update_company_playbook",
      );
      if (rateLimitError) {
        return rateLimitError;
      }
      if (!isAdminRole(ctx.role)) {
        return forbiddenToolResponse("update the company playbook", ctx.role);
      }
      try {
        const saved = await runForTenant(
          ctx,
          (tx) => upsertCompanyPlaybookInDb(tx, ctx, args),
          "read_write",
        );
        const skillVersion = await computePlaybookVersion(saved);
        const skillUri = buildCompanyPlaybookSkillUri(ctx.orgId);
        const reapprovalNotice =
          "The company-playbook skill version and file digest have changed. MCP clients that pin skill versions or digests may prompt users to re-approve the updated skill.";

        const text = [
          `Updated company playbook to version ${saved.version} (skill version ${skillVersion}).`,
          `Skill URI: ${skillUri}`,
          reapprovalNotice,
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            skillName: COMPANY_PLAYBOOK_SKILL_NAME,
            skillUri,
            version: saved.version,
            skillVersion,
            salesTargets: saved.salesTargets,
            productTerms: saved.productTerms,
            signOffSteps: saved.signOffSteps,
            updatedAt: saved.updatedAt,
            reapprovalNotice,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders (CSV)",
      description:
        "Validate CSV order rows and enqueue them in batches of 50 to the background Cloudflare Queue (order-imports) for the signed-in company. Required CSV columns: customer_id,product_sku,quantity (optional: status,order_date). Catalog prices are always enforced server-side. Subject to the per-user write rate limit. Returns an importId immediately; call get_import_status to check progress and any failed rows. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          csv: z
            .string()
            .min(1, "csv is required.")
            .max(
              MAX_IMPORT_CSV_BYTES * 2,
              `csv exceeds maximum accepted payload size (${MAX_IMPORT_CSV_BYTES} bytes).`,
            )
            .describe(
              `CSV text with header row (customer_id,product_sku,quantity,status,order_date), up to ${MAX_IMPORT_ROWS} data rows and ${MAX_IMPORT_CSV_BYTES} bytes.`,
            ),
          confirmCost: z
            .boolean()
            .optional()
            .describe("Set true together with requestState after confirming heavy monthly import quota usage."),
          requestState: z
            .string()
            .trim()
            .min(1)
            .max(1024)
            .optional()
            .describe("HMAC-sealed requestState returned by the cost confirmation prompt."),
        })
        .strict(),
      outputSchema: z.union([
        z.object({
          importId: z.string(),
          status: z.literal("queued"),
          totalRows: z.number().int(),
          totalBatches: z.number().int(),
          batchSize: z.number().int(),
          message: z.string(),
        }),
        z.object({
          status: z.literal("input_required"),
          elicitation: z.object({
            mode: z.literal("form"),
            message: z.string(),
            requestedSchema: z.record(z.string(), z.unknown()),
          }),
          requestState: z.string(),
          quotaKind: z.literal("imports"),
          quotaUsed: z.number().int(),
          quotaLimit: z.number().int(),
          quotaSharePercent: z.number().int(),
          planId: z.enum(["free", "pro", "team"]),
          expiresInSeconds: z.number().int(),
        }),
      ]),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv, confirmCost, requestState }) => {
      const blocked = await enforceWriteRateLimit("bulk_import_orders");
      if (blocked) {
        return blocked;
      }

      try {
        const costCheck = await checkHeavyQuotaCostConfirmation({
          toolName: "bulk_import_orders",
          metricKind: "imports",
          argsForSeal: { csvLength: csv.length },
          confirmCost,
          requestState,
        });
        if (!costCheck.ok) {
          return costCheck.response;
        }

        const quotaCheck = await enforcePlanAndUsage({
          workerEnv: env,
          runForTenant,
          ctx,
          toolName: "bulk_import_orders",
          origin: serverOrigin,
          metricKind: "imports",
        });
        if (!quotaCheck.allowed) {
          return {
            isError: true,
            content: [{ type: "text", text: quotaCheck.message }],
          };
        }

        const result = await enqueueBulkOrderImport({
          authDb: env.AUTH_DB,
          queue: resolveImportQueue(env.ORDER_IMPORTS_QUEUE),
          runForTenant,
          tenant: ctx,
          csv,
        });

        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: {
            importId: result.importId,
            status: result.status,
            totalRows: result.totalRows,
            totalBatches: result.totalBatches,
            batchSize: IMPORT_BATCH_SIZE,
            message: result.message,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_import_status",
    {
      title: "Get Bulk Import Status",
      description:
        "Check progress, counts, refusal reason, grouped failure reasons, and up to 10 sample failed rows for a bulk order import started by the signed-in user in their active company, rendering the ReportView widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          importId: z
            .string()
            .trim()
            .min(1, "importId is required.")
            .max(80, "importId is too long.")
            .describe("Import ID returned by bulk_import_orders (for example IMP-...)."),
        })
        .strict(),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum([
          "queued",
          "processing",
          "completed",
          "completed_with_errors",
          "refused",
          "failed",
        ]),
        finished: z.boolean(),
        totalRows: z.number().int(),
        totalBatches: z.number().int(),
        processedRows: z.number().int(),
        succeededRows: z.number().int(),
        failedRows: z.number().int(),
        refusedRows: z.number().int(),
        refusalReason: z.string().nullable(),
        failureReasons: z.array(
          z.object({
            reason: z.string(),
            count: z.number().int(),
          }),
        ),
        failedRowSamples: z.array(
          z.object({
            rowNumber: z.number().int(),
            errorReason: z.string(),
            rawSummary: z.string(),
          }),
        ),
        truncatedFailedRows: z.number().int(),
        createdAt: z.string(),
        updatedAt: z.string(),
        completedAt: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: REPORT_VIEW_RESOURCE_URI,
        },
      },
    },
    async ({ importId }) => {
      try {
        const result = await runForTenant(
          ctx,
          (tx) => getImportStatus(tx, ctx, importId),
          "read_only",
        );

        const lines = [
          `Import ${result.importId}: status=${result.status}, finished=${result.finished}.`,
          `Progress: ${result.processedRows}/${result.totalRows} row(s) across ${result.totalBatches} batch(es) (succeeded=${result.succeededRows}, failed=${result.failedRows}, refused=${result.refusedRows}).`,
        ];
        if (result.refusalReason) {
          lines.push(`Refusal reason: ${result.refusalReason}`);
        }
        if (result.failureReasons.length > 0) {
          lines.push("Failure summary:");
          for (const group of result.failureReasons) {
            lines.push(`- (${group.count}) ${group.reason}`);
          }
        }
        if (result.failedRowSamples.length > 0) {
          lines.push("Failed row samples:");
          for (const sample of result.failedRowSamples) {
            lines.push(
              `- Row ${sample.rowNumber}: ${sample.errorReason} [${sample.rawSummary}]`,
            );
          }
          if (result.truncatedFailedRows > 0) {
            lines.push(
              `...and ${result.truncatedFailedRows} additional failed row(s) omitted to keep the response compact.`,
            );
          }
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            importId: result.importId,
            status: result.status,
            finished: result.finished,
            totalRows: result.totalRows,
            totalBatches: result.totalBatches,
            processedRows: result.processedRows,
            succeededRows: result.succeededRows,
            failedRows: result.failedRows,
            refusedRows: result.refusedRows,
            refusalReason: result.refusalReason,
            failureReasons: result.failureReasons,
            failedRowSamples: result.failedRowSamples,
            truncatedFailedRows: result.truncatedFailedRows,
            createdAt: result.createdAt,
            updatedAt: result.updatedAt,
            completedAt: result.completedAt,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  const reportMonthAggregateSchema = z.object({
    month: z.string(),
    orderCount: z.number().int(),
    completedOrders: z.number().int(),
    pendingOrders: z.number().int(),
    cancelledOrders: z.number().int(),
    completedRevenue: z.number(),
  });

  const reportProductAggregateSchema = z.object({
    productId: z.string(),
    sku: z.string(),
    productName: z.string(),
    unitsSold: z.number().int(),
    completedRevenue: z.number(),
  });

  const reportCustomerAggregateSchema = z.object({
    customerId: z.string(),
    customerName: z.string(),
    customerCity: z.string(),
    orderCount: z.number().int(),
    completedRevenue: z.number(),
  });

  const salesReportSummarySchema = z.object({
    year: z.number().int(),
    months: z.number().int().optional(),
    rangeStart: z.string().optional(),
    rangeEndExclusive: z.string().optional(),
    totalCompletedRevenue: z.number(),
    totalOrders: z.number().int(),
    completedOrders: z.number().int(),
    pendingOrders: z.number().int(),
    cancelledOrders: z.number().int(),
    byMonth: z.array(reportMonthAggregateSchema),
    topProducts: z.array(reportProductAggregateSchema),
    topCustomers: z.array(reportCustomerAggregateSchema),
  });

  const reportInputRequestSchema = z.object({
    mode: z.literal("form"),
    kind: z.literal("large_report_confirmation"),
    message: z.string(),
    year: z.number().int(),
    months: z.number().int(),
    rangeStart: z.string(),
    rangeEndExclusive: z.string(),
    estimatedOrderCount: z.number().int(),
    requestedSchema: z.record(z.string(), z.unknown()),
  });

  const taskProgressOutputSchema = z.object({
    percent: z.number().int(),
    message: z.string(),
    step: z.string(),
    pagesFetched: z.number().int(),
    ordersScanned: z.number().int(),
  });

  const generateSalesReportTool = registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate Sales Report (MCP Task)",
      description:
        "Start a long-running sales report for the signed-in company backed by a Cloudflare Workflow and exposed as an MCP Task. Returns a task handle immediately so clients can poll progress via tasks/get, submit large-report (>12 months) confirmation via tasks/update, fetch results via tasks/result, cancel via tasks/cancel, and render the TaskStatus widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          year: z
            .number()
            .int()
            .min(MIN_REPORT_YEAR)
            .max(MAX_REPORT_YEAR)
            .optional()
            .describe(
              `Ending calendar year to report on (${MIN_REPORT_YEAR}-${MAX_REPORT_YEAR}). Defaults to ${DEFAULT_REPORT_YEAR}.`,
            ),
          months: z
            .number()
            .int()
            .min(MIN_REPORT_MONTHS)
            .max(MAX_REPORT_MONTHS)
            .optional()
            .describe(
              `Number of months to include ending at the end of year (${MIN_REPORT_MONTHS}-${MAX_REPORT_MONTHS}, default ${DEFAULT_REPORT_MONTHS}). Values above 12 pause in input_required for explicit confirmation via tasks/update.`,
            ),
          pauseSeconds: z
            .number()
            .int()
            .min(0)
            .max(MAX_PAUSE_SECONDS)
            .optional()
            .describe(
              `Optional durable pause in seconds (0-${MAX_PAUSE_SECONDS}) before entering manager approval wait. Defaults to 0.`,
            ),
          confirmCost: z
            .boolean()
            .optional()
            .describe("Set true together with requestState after confirming heavy monthly report quota usage."),
          requestState: z
            .string()
            .trim()
            .min(1)
            .max(1024)
            .optional()
            .describe("HMAC-sealed requestState returned by the cost confirmation prompt."),
        })
        .strict(),
      outputSchema: z.union([
        z.object({
        task: z.object({
          taskId: z.string(),
          status: z.enum([
            "working",
            "input_required",
            "completed",
            "failed",
            "cancelled",
          ]),
          statusMessage: z.string(),
          ttl: z.number().int(),
          createdAt: z.string(),
          lastUpdatedAt: z.string(),
          pollInterval: z.number().int(),
        }),
        taskId: z.string(),
        runId: z.string(),
        year: z.number().int(),
        months: z.number().int(),
        status: z.literal("working"),
        reportStatus: z.literal("queued"),
        approvalStatus: z.null(),
        currentStep: z.string(),
        workflowStatus: z.string(),
        pollIntervalMs: z.number().int(),
        progress: taskProgressOutputSchema,
        inputRequest: reportInputRequestSchema.nullable(),
        confirmationReceivedAt: z.string().nullable(),
        cancelledAt: z.string().nullable(),
        cancellationReason: z.string().nullable(),
        refusalReason: z.string().nullable(),
        errorMessage: z.string().nullable(),
        approvedByUserId: z.string().nullable(),
        approvalNote: z.string().nullable(),
        publishedAt: z.string().nullable(),
        createdAt: z.string(),
        updatedAt: z.string(),
        currency: z.string(),
        summary: salesReportSummarySchema.nullable(),
        message: z.string(),
      }),
      z.object({
        status: z.literal("input_required"),
        elicitation: z.object({
          mode: z.literal("form"),
          message: z.string(),
          requestedSchema: z.record(z.string(), z.unknown()),
        }),
        requestState: z.string(),
        quotaKind: z.literal("reports"),
        quotaUsed: z.number().int(),
        quotaLimit: z.number().int(),
        quotaSharePercent: z.number().int(),
        planId: z.enum(["free", "pro", "team"]),
        expiresInSeconds: z.number().int(),
      }),
      ]),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_RESOURCE_URI,
        },
        "io.modelcontextprotocol/tasks": {
          taskSupport: "optional",
        },
      },
    },
    async ({ year, months, pauseSeconds, confirmCost, requestState }) => {
      try {
        const rateLimitError = await enforceWriteRateLimit(
          "generate_sales_report",
        );
        if (rateLimitError) {
          return rateLimitError;
        }

        const effectiveYear = year ?? DEFAULT_REPORT_YEAR;
        const effectiveMonths = months ?? DEFAULT_REPORT_MONTHS;
        const costCheck = await checkHeavyQuotaCostConfirmation({
          toolName: "generate_sales_report",
          metricKind: "reports",
          argsForSeal: { year: effectiveYear, months: effectiveMonths },
          months: effectiveMonths,
          confirmCost,
          requestState,
        });
        if (!costCheck.ok) {
          return costCheck.response;
        }

        const quotaCheck = await enforcePlanAndUsage({
          workerEnv: env,
          runForTenant,
          ctx,
          toolName: "generate_sales_report",
          origin: serverOrigin,
          metricKind: "reports",
        });
        if (!quotaCheck.allowed) {
          return {
            isError: true,
            content: [{ type: "text", text: quotaCheck.message }],
          };
        }

        const [result, currency] = await Promise.all([
          startSalesReport({
            authDb: env.AUTH_DB,
            workflow: resolveSalesReportWorkflow(env.SALES_REPORT_WORKFLOW),
            runForTenant,
            tenant: ctx,
            year: year ?? DEFAULT_REPORT_YEAR,
            months: months ?? DEFAULT_REPORT_MONTHS,
            pauseSeconds: pauseSeconds ?? 0,
            idPrefix: "TSK",
          }),
          resolveCompanyCurrency(),
        ]);

        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: {
            task: {
              taskId: result.runId,
              status: "working" as const,
              statusMessage: "Queued",
              ttl: DEFAULT_TASK_TTL_MS,
              createdAt: result.createdAt,
              lastUpdatedAt: result.createdAt,
              pollInterval: DEFAULT_TASK_POLL_INTERVAL_MS,
            },
            taskId: result.runId,
            runId: result.runId,
            year: result.year,
            months: result.months,
            status: "working" as const,
            reportStatus: "queued" as const,
            approvalStatus: null,
            currentStep: "queued",
            workflowStatus: "queued",
            pollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS,
            progress: {
              percent: 0,
              message: "Queued",
              step: "queued",
              pagesFetched: 0,
              ordersScanned: 0,
            },
            inputRequest: null,
            confirmationReceivedAt: null,
            cancelledAt: null,
            cancellationReason: null,
            refusalReason: null,
            errorMessage: null,
            approvedByUserId: null,
            approvalNote: null,
            publishedAt: null,
            createdAt: result.createdAt,
            updatedAt: result.createdAt,
            currency,
            summary: null,
            message: result.message,
          },
          _meta: {
            "io.modelcontextprotocol/related-task": {
              taskId: result.runId,
            },
            ui: {
              resourceUri: TASK_STATUS_RESOURCE_URI,
            },
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );
  generateSalesReportTool.execution = { taskSupport: "optional" };

  server.registerTool(
    "start_sales_report",
    {
      title: "Start Durable Sales Report",
      description:
        "Fallback tool for clients without MCP Tasks support. Starts a durable Cloudflare Workflow that reads the signed-in company's Neon sales orders in pages, computes monthly, product, and customer totals, saves a draft report, and waits for a company admin to approve before publishing. Returns a runId immediately. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          year: z
            .number()
            .int()
            .min(MIN_REPORT_YEAR)
            .max(MAX_REPORT_YEAR)
            .optional()
            .describe(
              `Calendar year to report on (${MIN_REPORT_YEAR}-${MAX_REPORT_YEAR}). Defaults to ${DEFAULT_REPORT_YEAR}.`,
            ),
          months: z
            .number()
            .int()
            .min(MIN_REPORT_MONTHS)
            .max(MAX_REPORT_MONTHS)
            .optional()
            .describe(
              `Optional month span (${MIN_REPORT_MONTHS}-${MAX_REPORT_MONTHS}). Defaults to ${DEFAULT_REPORT_MONTHS}.`,
            ),
          pauseSeconds: z
            .number()
            .int()
            .min(0)
            .max(MAX_PAUSE_SECONDS)
            .optional()
            .describe(
              `Optional durable pause in seconds (0-${MAX_PAUSE_SECONDS}) before entering approval wait via step.sleep. Defaults to 0.`,
            ),
          confirmCost: z
            .boolean()
            .optional()
            .describe("Set true together with requestState after confirming heavy monthly report quota usage."),
          requestState: z
            .string()
            .trim()
            .min(1)
            .max(1024)
            .optional()
            .describe("HMAC-sealed requestState returned by the cost confirmation prompt."),
        })
        .strict(),
      outputSchema: z.union([
        z.object({
          runId: z.string(),
          year: z.number().int(),
          months: z.number().int(),
          status: z.literal("queued"),
          pauseSeconds: z.number().int(),
          message: z.string(),
        }),
        z.object({
          status: z.literal("input_required"),
          elicitation: z.object({
            mode: z.literal("form"),
            message: z.string(),
            requestedSchema: z.record(z.string(), z.unknown()),
          }),
          requestState: z.string(),
          quotaKind: z.literal("reports"),
          quotaUsed: z.number().int(),
          quotaLimit: z.number().int(),
          quotaSharePercent: z.number().int(),
          planId: z.enum(["free", "pro", "team"]),
          expiresInSeconds: z.number().int(),
        }),
      ]),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year, months, pauseSeconds, confirmCost, requestState }) => {
      try {
        const rateLimitError = await enforceWriteRateLimit("start_sales_report");
        if (rateLimitError) {
          return rateLimitError;
        }

        const effectiveYear = year ?? DEFAULT_REPORT_YEAR;
        const effectiveMonths = months ?? DEFAULT_REPORT_MONTHS;
        const costCheck = await checkHeavyQuotaCostConfirmation({
          toolName: "start_sales_report",
          metricKind: "reports",
          argsForSeal: { year: effectiveYear, months: effectiveMonths },
          months: effectiveMonths,
          confirmCost,
          requestState,
        });
        if (!costCheck.ok) {
          return costCheck.response;
        }

        const quotaCheck = await enforcePlanAndUsage({
          workerEnv: env,
          runForTenant,
          ctx,
          toolName: "start_sales_report",
          origin: serverOrigin,
          metricKind: "reports",
        });
        if (!quotaCheck.allowed) {
          return {
            isError: true,
            content: [{ type: "text", text: quotaCheck.message }],
          };
        }

        const result = await startSalesReport({
          authDb: env.AUTH_DB,
          workflow: resolveSalesReportWorkflow(env.SALES_REPORT_WORKFLOW),
          runForTenant,
          tenant: ctx,
          year: year ?? DEFAULT_REPORT_YEAR,
          months: months ?? DEFAULT_REPORT_MONTHS,
          pauseSeconds: pauseSeconds ?? 0,
        });

        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: {
            runId: result.runId,
            year: result.year,
            months: result.months,
            status: result.status,
            pauseSeconds: result.pauseSeconds,
            message: result.message,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Get Sales Report Status",
      description:
        "Fallback status tool and widget refresh tool for sales report runs. Returns progress, input_required prompt if paused for confirmation, workflow state, and (when awaiting_approval or published) a compact summary of monthly, product, and customer totals, rendering the TaskStatus widget. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          runId: z
            .string()
            .trim()
            .min(1, "runId is required.")
            .max(80, "runId is too long.")
            .describe(
              'Report run ID or task ID returned by generate_sales_report or start_sales_report (for example "TSK-..." or "RPT-...").',
            ),
        })
        .strict(),
      outputSchema: z.object({
        taskId: z.string(),
        runId: z.string(),
        year: z.number().int(),
        months: z.number().int(),
        status: z.enum([
          "queued",
          "running",
          "input_required",
          "awaiting_approval",
          "published",
          "refused",
          "cancelled",
          "failed",
        ]),
        taskStatus: z.enum([
          "working",
          "input_required",
          "completed",
          "failed",
          "cancelled",
        ]),
        reportStatus: z.enum([
          "queued",
          "running",
          "input_required",
          "awaiting_approval",
          "published",
          "refused",
          "cancelled",
          "failed",
        ]),
        approvalStatus: z
          .enum(["awaiting_approval", "published"])
          .nullable(),
        currentStep: z.string(),
        progressPercent: z.number().int(),
        progressMessage: z.string(),
        pagesFetched: z.number().int(),
        progress: taskProgressOutputSchema,
        workflowStatus: z.string(),
        ordersScanned: z.number().int(),
        inputRequest: reportInputRequestSchema.nullable(),
        confirmationReceivedAt: z.string().nullable(),
        cancelledAt: z.string().nullable(),
        cancellationReason: z.string().nullable(),
        refusalReason: z.string().nullable(),
        errorMessage: z.string().nullable(),
        approvedByUserId: z.string().nullable(),
        approvalNote: z.string().nullable(),
        publishedAt: z.string().nullable(),
        createdAt: z.string(),
        updatedAt: z.string(),
        currency: z.string(),
        summary: salesReportSummarySchema.nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_RESOURCE_URI,
        },
      },
    },
    async ({ runId }) => {
      try {
        const [result, currency] = await Promise.all([
          getSalesReportStatus({
            authDb: env.AUTH_DB,
            workflow: resolveSalesReportWorkflow(env.SALES_REPORT_WORKFLOW),
            runForTenant,
            tenant: ctx,
            runId,
          }),
          resolveCompanyCurrency(),
        ]);

        const widgetPayload = buildTaskStatusWidgetPayload(result, currency);
        const text = formatTaskStatusText(widgetPayload);

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            taskId: result.runId,
            runId: result.runId,
            year: result.year,
            months: result.months,
            status: result.status,
            taskStatus: mapReportStatusToTaskStatus(result.status),
            reportStatus: result.status,
            approvalStatus: resolveApprovalStatus(result.status),
            currentStep: result.currentStep,
            progressPercent: result.progressPercent,
            progressMessage: result.progressMessage,
            pagesFetched: result.pagesFetched,
            progress: widgetPayload.progress,
            workflowStatus: result.workflowStatus,
            ordersScanned: result.ordersScanned,
            inputRequest: result.inputRequest,
            confirmationReceivedAt: result.confirmationReceivedAt,
            cancelledAt: result.cancelledAt,
            cancellationReason: result.cancellationReason,
            refusalReason: result.refusalReason,
            errorMessage: result.errorMessage,
            approvedByUserId: result.approvedByUserId,
            approvalNote: result.approvalNote,
            publishedAt: result.publishedAt,
            createdAt: result.createdAt,
            updatedAt: result.updatedAt,
            currency,
            summary: result.summary,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and Publish Sales Report",
      description:
        "Admin-only tool that sends the manager approval event to a waiting sales report Workflow in the signed-in company so it can re-verify company authority and publish the report. Refuses non-admins and runs outside the caller's company. Never accepts a company or user ID.",
      inputSchema: z
        .object({
          runId: z
            .string()
            .trim()
            .min(1, "runId is required.")
            .max(80, "runId is too long.")
            .describe(
              'Report run ID returned by start_sales_report (for example "RPT-...").',
            ),
          note: z
            .string()
            .trim()
            .max(
              MAX_APPROVAL_NOTE_LENGTH,
              `note must be at most ${MAX_APPROVAL_NOTE_LENGTH} characters.`,
            )
            .optional()
            .describe("Optional short approval note recorded on the published report."),
        })
        .strict(),
      outputSchema: z.object({
        runId: z.string(),
        status: z.literal("approval_sent"),
        approvedByUserId: z.string(),
        note: z.string().nullable(),
        message: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId, note }) => {
      try {
        const rateLimitError = await enforceWriteRateLimit("approve_report");
        if (rateLimitError) {
          return rateLimitError;
        }

        const result = await approveSalesReport({
          authDb: env.AUTH_DB,
          workflow: resolveSalesReportWorkflow(env.SALES_REPORT_WORKFLOW),
          runForTenant,
          tenant: ctx,
          runId,
          note,
        });

        return {
          content: [{ type: "text", text: result.message }],
          structuredContent: {
            runId: result.runId,
            status: result.status,
            approvedByUserId: result.approvedByUserId,
            note: result.note,
            message: result.message,
          },
        };
      } catch (error) {
        return formatToolError(error);
      }
    },
  );

  server.registerResource(
    "company_settings",
    "stockroom://company/settings",
    {
      title: "Active Company Settings",
      description:
        "Current company settings (currency, fiscal year start month, sales threshold) scoped strictly to the signed-in company.",
      mimeType: "application/json",
    },
    async (uri) => {
      const settings = await getCompanySettings(
        env.TENANT_SETTINGS,
        runForTenant,
        ctx,
        env.ENVIRONMENT,
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({
              orgId: ctx.orgId,
              tier: ctx.tier,
              currency: settings.currency,
              fiscalYearStartMonth: settings.fiscalYearStartMonth,
              salesThreshold: settings.salesThreshold,
              source: settings.source,
            }),
          },
        ],
      };
    },
  );

  server.registerResource(
    "company_order",
    new ResourceTemplate("stockroom://orders/{orderId}", {
      list: undefined,
    }),
    {
      title: "Company Order Record",
      description:
        "Read one order by orderId strictly within the signed-in company. Fails with 'Order not found.' for missing or cross-tenant order IDs.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = variables.orderId;
      const orderId = Array.isArray(rawId) ? rawId[0] ?? "" : String(rawId ?? "");
      const detail = await runForTenant(
        ctx,
        (tx) => getOrder(tx, ctx, orderId),
        "read_only",
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(detail),
          },
        ],
      };
    },
  );

  registerAppResource(
    server,
    "Stockroom KPI Card",
    KPI_CARD_RESOURCE_URI,
    {
      description:
        "Executive KpiCard widget displaying headline completed revenue, order counts, average order value, period delta, caller's active Durable Object draft summary, and active bulk import and sales report counts.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: KPI_CARD_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.kpiCard,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Data Table",
    DATA_TABLE_RESOURCE_URI,
    {
      description:
        "Sortable, filterable DataTable widget for company orders, customers ranked by spend, top-selling products, or bulk import failed rows, with status badges and safe plain-text escaping.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: DATA_TABLE_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.dataTable,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Sales Chart",
    SALES_CHART_RESOURCE_URI,
    {
      description:
        "Executive SalesChart SVG bar and trend-line widget supporting monthly, product, and customer revenue breakdowns as well as linear next-quarter sales forecast projections.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.salesChart,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Order Form",
    ORDER_FORM_RESOURCE_URI,
    {
      description:
        "Interactive OrderForm widget for building and submitting the signed-in user's Durable Object draft order or placing a direct order into Neon strictly under caller authority.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.orderForm,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Report View",
    REPORT_VIEW_RESOURCE_URI,
    {
      description:
        "Unified operational ReportView widget displaying Workflow sales report progress and summary with admin approval controls, Queue bulk import status and failed rows, and recent company domain events.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: REPORT_VIEW_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.reportView,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Plan Usage",
    PLAN_USAGE_RESOURCE_URI,
    {
      description:
        "Read-only PlanUsage widget displaying the signed-in company's active subscription plan, monthly tool/report/import usage meters, and an external Stripe upgrade link outside the chat.",
      _meta: WIDGET_RESOURCE_META,
    },
    async () => ({
      contents: [
        {
          uri: PLAN_USAGE_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: WIDGET_HTML.planUsage,
          _meta: WIDGET_RESOURCE_META,
        },
      ],
    }),
  );

  server.registerPrompt(
    "sales_review_prompt",
    {
      title: "Company Sales Review Prompt",
      description:
        "Generate a tenant-scoped sales review instruction for the signed-in company without accepting any company override.",
      argsSchema: z
        .object({
          focus: z
            .enum(["revenue", "customers", "products"])
            .optional()
            .describe("Optional area to emphasize in the review."),
        })
        .strict(),
    },
    async ({ focus }) => {
      const area = focus ?? "revenue";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Review ${area} performance for company ${ctx.orgId} (tier: ${ctx.tier}) using get_company_settings, get_sales_summary, and list_orders. Never reference or request data outside the active authenticated company.`,
            },
          },
        ],
      };
    },
  );

  return server;
}

const mcpHandler: StatelessMcpHandler = createMcpHandler(
  ({ authInfo }) =>
    createServer(
      requireTenantContext(authInfo),
      authInfo?.scopes ?? [],
      authInfo?.resource?.origin ?? env.BETTER_AUTH_URL ?? "http://localhost",
    ),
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
      error: {
        code: -32000,
        message,
      },
      id: null,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        ...extraHeaders,
      },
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
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || allowed.has(key)) {
      out.append(key, value);
    }
  }
  return out.toString();
}

async function handleSelectCompany(
  request: Request,
  workerEnv: Env,
  auth: ReturnType<typeof createAuth>,
): Promise<Response> {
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
    return new Response(JSON.stringify({ error: "Invalid JSON payload." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const requestedOrgId =
    typeof body.orgId === "string" ? body.orgId.trim() : "";
  if (!requestedOrgId) {
    return new Response(JSON.stringify({ error: "orgId is required." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const membership = await lookupActiveMembership(
    workerEnv.AUTH_DB,
    requestedOrgId,
    sessionResult.user.id,
  );
  if (!membership) {
    return new Response(
      JSON.stringify({
        error: "Forbidden: You are not an active member of the requested company.",
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  await workerEnv.AUTH_DB.prepare(
    'UPDATE "session" SET "activeOrganizationId" = ? WHERE "id" = ?',
  )
    .bind(requestedOrgId, sessionResult.session.id)
    .run();

  return new Response(
    JSON.stringify({
      ok: true,
      activeOrganizationId: requestedOrgId,
      companyName: membership.organizationName,
      role: membership.role,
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

async function handleConsentPage(
  request: Request,
  workerEnv: Env,
  auth: ReturnType<typeof createAuth>,
): Promise<Response> {
  const url = new URL(request.url);
  const sessionResult = await auth.api.getSession({ headers: request.headers });
  if (!sessionResult?.user || !sessionResult.session) {
    return Response.redirect(new URL(`/login${url.search}`, url.origin), 302);
  }

  const signedQuery = buildSignedQueryFromSearch(url.search);
  if (
    !signedQuery ||
    !(await verifyOAuthQueryParams(signedQuery, workerEnv.BETTER_AUTH_SECRET))
  ) {
    return htmlResponse(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invalid Authorization Request</title></head><body><h1>Invalid or expired authorization request</h1><p>Please restart sign-in from your MCP client.</p></body></html>',
      400,
    );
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
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Company Membership Required</title></head><body><h1>No active company membership found</h1><p>Please contact your company admin or restart sign-in.</p></body></html>',
      403,
    );
  }

  const allCompanies = await listUserOrganizations(
    workerEnv.AUTH_DB,
    sessionResult.user.id,
  );

  const clientId = url.searchParams.get("client_id") ?? "Unknown client";
  const rawScopes = url.searchParams.get("scope") ?? "";
  const scopes = rawScopes
    .split(" ")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  return htmlResponse(
    renderConsentPage({
      clientId,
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
}

async function constantTimeSecretEqual(
  provided: string,
  expected: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

async function handleInternalEmbed(
  request: Request,
  workerEnv: Env,
): Promise<Response> {
  const expectedToken = workerEnv.EMBED_ADMIN_TOKEN?.trim();
  if (!expectedToken || expectedToken.length < 32) {
    return new Response("Not Found", { status: 404 });
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const providedToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : "";

  if (
    !providedToken ||
    !(await constantTimeSecretEqual(providedToken, expectedToken))
  ) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  }

  let body: { texts?: unknown };
  try {
    body = (await request.json()) as { texts?: unknown };
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON payload." }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (
    !Array.isArray(body.texts) ||
    body.texts.length === 0 ||
    body.texts.length > 64 ||
    body.texts.some(
      (item) => typeof item !== "string" || item.trim().length === 0 || item.length > 4000,
    )
  ) {
    return new Response(
      JSON.stringify({
        error: "texts must be a non-empty array of 1 to 64 non-empty strings.",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  try {
    const vectors = await embed(body.texts as string[], workerEnv);
    return new Response(
      JSON.stringify({
        model: EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        embeddings: vectors,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      },
    );
  } catch (error) {
    return new Response(
      JSON.stringify({
        error:
          error instanceof Error ? error.message : "Embedding generation failed.",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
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
      const dbConnections = resolveTenantDbConnections(workerEnv);
      const runtimeMeta = resolveRuntimeMetadata(workerEnv);
      const importQueues = resolveOrderImportsQueueNames(runtimeMeta.environment);
      const eventQueues = resolveDomainEventsQueueNames(runtimeMeta.environment);
      const salesReportWorkflow = resolveSalesReportWorkflowName(
        runtimeMeta.environment,
      );
      return new Response(
        JSON.stringify({
          status: "ok",
          service: "learn-mcp-step-20",
          environment: runtimeMeta.environment,
          releaseVersion: runtimeMeta.releaseVersion,
          sharedDbTransport: dbConnections.shared.transport,
          enterpriseDbTransport: dbConnections.enterprise.transport,
          queryCaching: "disabled",
          settingsCache: "kv",
          embeddingsModel: EMBEDDING_MODEL,
          aiBinding: Boolean(workerEnv.AI),
          widgetsCount: 6,
          skillsExtension: SKILLS_EXTENSION_ID,
          tasksExtension: TASKS_EXTENSION_ID,
          eventsExtension: EVENTS_EXTENSION_ID,
          securityHardening: true,
          observability: {
            structuredLogs: true,
            customSpans: true,
          },
          userStateDurableObject: Boolean(workerEnv.USER_STATE),
          orgUsageDurableObject: Boolean(workerEnv.ORG_USAGE),
          billing: {
            provider: "stripe",
            mode: "test",
            webhookPath: "/billing/webhook",
          },
          queues: {
            producer: importQueues.queue,
            dlq: importQueues.dlq,
            bound: Boolean(workerEnv.ORDER_IMPORTS_QUEUE),
            domainEventsProducer: eventQueues.queue,
            domainEventsDlq: eventQueues.dlq,
            domainEventsBound: Boolean(workerEnv.DOMAIN_EVENTS_QUEUE),
          },
          workflows: {
            salesReport: salesReportWorkflow,
            bound: Boolean(workerEnv.SALES_REPORT_WORKFLOW),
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

    if (request.method === "POST" && pathname === "/billing/webhook") {
      const result = await handleStripeWebhookRequest(request, workerEnv);
      return new Response(JSON.stringify(result), {
        status: result.statusCode,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method === "GET" && pathname === "/billing/upgrade") {
      const plan = url.searchParams.get("plan") === "team" ? "Team ($99/mo)" : "Pro ($29/mo)";
      return htmlResponse(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Stockroom Plan Upgrade</title></head><body style="font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px"><h1>Upgrade Stockroom Plan</h1><p>Selected tier: <strong>${plan}</strong> (Stripe Test Mode).</p><p>To start a company-bound Stripe Checkout session, ask your assistant to run <code>request_plan_upgrade</code> as a company admin or owner.</p></body></html>`,
      );
    }

    if (request.method === "GET" && pathname === "/billing/success") {
      return htmlResponse(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Upgrade Submitted</title></head><body style="font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px"><h1>Checkout Complete</h1><p>Your company plan updates automatically as soon as the signed Stripe webhook is received. Return to Claude or ChatGPT and call <code>get_my_plan</code>.</p></body></html>`,
      );
    }

    if (request.method === "GET" && pathname === "/billing/cancel") {
      return htmlResponse(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Upgrade Cancelled</title></head><body style="font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px"><h1>Checkout Cancelled</h1><p>No changes were made to your company subscription.</p></body></html>`,
      );
    }

    if (request.method === "POST" && pathname === "/api/internal/embed") {
      return handleInternalEmbed(request, workerEnv);
    }

    if (request.method === "GET" && pathname === "/login") {
      return htmlResponse(renderLoginPage());
    }

    const origin = resolveOrigin(request, workerEnv.BETTER_AUTH_URL);
    const auth = createAuth(workerEnv, origin);

    if (request.method === "GET" && pathname === "/consent") {
      return handleConsentPage(request, workerEnv, auth);
    }

    if (request.method === "POST" && pathname === "/api/company/select") {
      return handleSelectCompany(request, workerEnv, auth);
    }

    if (pathname.startsWith("/.well-known/") || pathname.startsWith("/api/auth")) {
      const response = await auth.handler(request);
      if (isPublicOAuthPath(pathname)) {
        return withHeaders(response, OAUTH_PUBLIC_CORS_HEADERS);
      }
      return response;
    }

    if (pathname === "/mcp") {
      const traceId = resolveTraceId(request);
      const knownSecrets = collectKnownSecrets(workerEnv);
      const dbConnections = resolveTenantDbConnections(workerEnv);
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
              claimCheck.message ?? "Unauthorized (401): Invalid token claims.",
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
              "Forbidden: Caller is no longer an active member of the authorized company.",
              MCP_CORS_HEADERS,
            );
          }

          const routing = await lookupTenantRouting(
            dbConnections,
            orgId,
            userId,
          );

          const tenantContext: TenantContext = {
            userId,
            orgId,
            role: membership.role,
            tier: routing.tier,
            databaseBindingName: routing.databaseBindingName,
          };

          const bearerHeader = authedRequest.headers.get("authorization") ?? "";
          const token = bearerHeader.replace(/^Bearer\s+/i, "").trim();
          const clientId =
            typeof claims.azp === "string"
              ? claims.azp
              : typeof claims.client_id === "string"
                ? claims.client_id
                : "unknown-client";
          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(" ").filter((item) => item.length > 0)
              : [];

          const authInfo: AuthInfo = {
            token,
            clientId,
            scopes,
            expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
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
  },

  async queue(
    batch: MessageBatch<ImportBatchMessage | DomainEventQueueMessage>,
    workerEnv: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    if (batch.queue.startsWith("domain-events-")) {
      await handleDomainEventsQueueBatch(
        batch as MessageBatch<DomainEventQueueMessage>,
        workerEnv,
      );
      return;
    }
    await handleImportQueueBatch(
      batch as MessageBatch<ImportBatchMessage>,
      workerEnv,
    );
  },
} satisfies ExportedHandler<Env, ImportBatchMessage | DomainEventQueueMessage>;
