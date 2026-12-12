import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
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
  resolveDbConnection,
  resolveTenantRunner,
} from "./db";
import { htmlResponse, renderConsentPage, renderLoginPage } from "./pages";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  NEW_ORDER_STATUSES,
  ORDER_STATUSES,
  SCHEMA_FILTERS,
  SUMMARY_GROUP_BY,
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  getSalesSummary,
  listOrders,
} from "./sales";
import {
  ensurePersonalOrganization,
  isAdminRole,
  listCompanyMembers,
  lookupActiveMembership,
  type VerifiedCaller,
} from "./tenant";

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

const createdOrderLineOutputSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number(),
  lineTotal: z.number(),
});

const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
  "Access-Control-Max-Age": "86400",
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

function requireVerifiedCaller(authInfo: AuthInfo | undefined): VerifiedCaller {
  const candidate = authInfo?.extra?.caller;
  if (typeof candidate !== "object" || candidate === null) {
    throw new Error("Missing verified caller context on authenticated request.");
  }
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.userId !== "string" ||
    typeof record.orgId !== "string" ||
    (record.role !== "owner" &&
      record.role !== "admin" &&
      record.role !== "member")
  ) {
    throw new Error("Invalid verified caller context on authenticated request.");
  }
  return {
    userId: record.userId,
    orgId: record.orgId,
    role: record.role,
  };
}

function formatDatabaseToolError(error: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (
    error instanceof ToolValidationError ||
    error instanceof ResourceNotFoundError
  ) {
    return {
      isError: true,
      content: [{ type: "text", text: error.message }],
    };
  }
  if (error instanceof DatabaseConfigError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Sales database is not configured yet. Bind HYPERDRIVE for production or set DATABASE_URL in .dev.vars for local development.",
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

function createServer(caller: VerifiedCaller): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  const dbConnection = resolveDbConnection(env);
  const runForTenant = resolveTenantRunner(dbConnection.connectionString);

  server.registerTool(
    "list_orders",
    {
      title: "List Company Orders",
      description:
        "List orders for the signed-in user's company with optional filters (startDate, endDate, customerId, customerName, productId, sku, status) and deterministic tenant-scoped cursor pagination. Returns compact order summaries (10 per page by default, max 50) to protect model context. Pass nextCursor to fetch the next page.",
      inputSchema: z.object({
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
          .describe("Optional product ID filter (orders containing this product)."),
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
          .min(1, "Limit must be at least 1.")
          .max(50, "Limit must be 50 or fewer.")
          .optional()
          .describe("Page size (1 to 50, default 10)."),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .optional()
          .describe("Opaque tenant-scoped cursor returned by a previous list_orders call."),
      }),
      outputSchema: z.object({
        orders: z.array(orderSummaryOutputSchema),
        returnedCount: z.number().int(),
        limit: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await runForTenant(
          caller,
          (tx) => listOrders(tx, caller, args),
          "read_only",
        );

        const text =
          result.returnedCount === 0
            ? "No matching orders found for your company."
            : [
                `Showing ${result.returnedCount} order(s) (limit ${result.limit}, hasMore=${result.hasMore}):`,
                ...result.orders.map(
                  (o) =>
                    `- ${o.orderId} | ${o.orderDate} | ${o.status} | ${o.customerName} (${o.customerId}, ${o.customerCity}) | ${o.itemCount} item(s), ${o.totalUnits} units | $${o.orderTotal.toFixed(2)}`,
                ),
                result.nextCursor
                  ? `Next cursor: ${result.nextCursor}`
                  : "End of results.",
              ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            orders: result.orders,
            returnedCount: result.returnedCount,
            limit: result.limit,
            hasMore: result.hasMore,
            nextCursor: result.nextCursor,
          },
        };
      } catch (error) {
        return formatDatabaseToolError(error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize sales totals (order count, units sold, revenue) for the signed-in user's company grouped by month, product, or customer, with optional date range, status (default completed), and row cap. Also returns customerId (when grouped by customer) and productId/sku/catalogPrice (when grouped by product) for creating orders.",
      inputSchema: z.object({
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
          .int("Limit must be an integer.")
          .min(1, "Limit must be at least 1.")
          .max(50, "Limit must be 50 or fewer.")
          .optional()
          .describe("Maximum number of summary groups to return (1 to 50, default 12)."),
      }),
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
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await runForTenant(
          caller,
          (tx) => getSalesSummary(tx, caller, args),
          "read_only",
        );

        const text =
          result.groupCount === 0
            ? `No ${result.status} sales found for the requested filters.`
            : [
                `Sales summary by ${result.groupBy} (${result.status}): ${result.totals.orderCount} order(s), ${result.totals.unitsSold} unit(s), $${result.totals.revenue.toFixed(2)} total revenue.`,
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
          },
        };
      } catch (error) {
        return formatDatabaseToolError(error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new order and its order_items atomically in one Postgres transaction for the signed-in user's company. Automatically copies each product's current catalog_price from Postgres into unit_price (never accepts caller-supplied prices). Use get_sales_summary (groupBy='customer' or 'product') or list_orders to look up valid customerId and productId values first.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1, "customerId is required.")
          .max(80, "customerId is too long.")
          .describe("Existing customer ID belonging to the signed-in company."),
        orderDate: isoDateSchema
          .optional()
          .describe("Optional order date (YYYY-MM-DD). Defaults to today's UTC date."),
        status: newOrderStatusSchema
          .optional()
          .describe("Initial order status: 'pending' (default) or 'completed'."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1, "productId is required.")
                .max(80, "productId is too long.")
                .describe("Existing active product ID belonging to the signed-in company."),
              quantity: z
                .number()
                .int("quantity must be an integer.")
                .min(1, "quantity must be at least 1.")
                .max(10000, "quantity must be 10000 or fewer.")
                .describe("Units to order (positive integer)."),
            }),
          )
          .min(1, "At least one item is required.")
          .max(25, "An order may contain at most 25 distinct line items.")
          .describe("Line items to include in the order (distinct productId per line)."),
      }),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        status: newOrderStatusSchema,
        customerId: z.string(),
        customerName: z.string(),
        itemCount: z.number().int(),
        totalUnits: z.number().int(),
        orderTotal: z.number(),
        items: z.array(createdOrderLineOutputSchema),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await runForTenant(
          caller,
          (tx) => createOrder(tx, caller, args),
          "read_write",
        );

        const lines = [
          `Created order ${result.orderId} (${result.status}) on ${result.orderDate} for ${result.customerName} (${result.customerId}).`,
          `Total: ${result.itemCount} line(s), ${result.totalUnits} unit(s), $${result.orderTotal.toFixed(2)}.`,
          ...result.items.map(
            (item) =>
              `- ${item.productName} (${item.sku}): ${item.quantity} x $${item.unitPrice.toFixed(2)} = $${item.lineTotal.toFixed(2)}`,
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
            items: result.items,
          },
        };
      } catch (error) {
        return formatDatabaseToolError(error);
      }
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect Stockroom's Neon Postgres relational schema for the signed-in user's company, returning tables, columns, primary keys, foreign keys, check/unique constraints, forced row-level security status, and company-scoped row counts. Use this when asked to explain the database design, keys, or normal forms.",
      inputSchema: z.object({
        schema: schemaFilterSchema
          .optional()
          .describe(
            "Optional schema filter: 'public' (normalized 3NF tables), 'staging' (flat_sales spreadsheet table), or 'all' (default).",
          ),
      }),
      outputSchema: z.object({
        schemaFilter: schemaFilterSchema,
        orgId: z.string(),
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
          caller,
          (tx) => describeSchema(tx, caller, filter),
          "read_only",
        );

        const lines = [
          `Stockroom sales schema (${result.schemaFilter}) for company ${result.orgId}:`,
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
            tables: result.tables,
            normalizationNotes: result.normalizationNotes,
          },
        };
      } catch (error) {
        return formatDatabaseToolError(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Answer one of ten fixed, parameterized Stockroom business questions from the signed-in user's company's normalized 3NF Neon Postgres tables. Never accepts arbitrary SQL. Prefer list_orders for paged order lookups or get_sales_summary for filtered totals by month, product, or customer.",
      inputSchema: z.object({
        question: businessQuestionSchema.describe(
          "Named business question to execute using a fixed parameterized query.",
        ),
        limit: z
          .number()
          .int("Limit must be an integer.")
          .min(1, "Limit must be at least 1.")
          .max(50, "Limit must be 50 or fewer.")
          .optional()
          .describe(
            "Maximum number of ranked rows to return for ranked questions (1 to 50, default 10).",
          ),
      }),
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
          caller,
          (tx) => answerBusinessQuestion(tx, caller, question, safeLimit),
          "read_only",
        );

        const text =
          result.rowCount === 0
            ? `${result.title}: No sales rows found for your company (${caller.orgId}).`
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
        return formatDatabaseToolError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Design",
      description:
        "Compare the unnormalized staging.flat_sales table against Stockroom's normalized 3NF tables for the signed-in user's company on one of four named checks (customer_cities, product_revenue_and_1nf, category_tax_consistency, historical_vs_catalog_price) and report the exact 1NF/2NF/3NF anomalies caused by the flat design.",
      inputSchema: z.object({
        comparison: designComparisonSchema.describe(
          "Named comparison check: 'customer_cities', 'product_revenue_and_1nf', 'category_tax_consistency', or 'historical_vs_catalog_price'.",
        ),
      }),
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
          caller,
          (tx) => compareDesigns(tx, caller, comparison),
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
        return formatDatabaseToolError(error);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool that lists all members belonging to the signed-in caller's active company from D1. Returns a 403-style forbidden error if the caller's current company role is not admin or owner.",
      inputSchema: z.object({}),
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
      if (!isAdminRole(caller.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Only company admins or owners can call list_company_members. Your current role is "${caller.role}".`,
            },
          ],
        };
      }

      const members = await listCompanyMembers(env.AUTH_DB, caller.orgId);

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
          orgId: caller.orgId,
          memberCount: members.length,
          members,
        },
      };
    },
  );

  return server;
}

const mcpHandler: StatelessMcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(requireVerifiedCaller(authInfo)),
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
      userEmail: sessionResult.user.email,
    }),
  );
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
      const dbConnection = resolveDbConnection(workerEnv);
      return new Response(
        JSON.stringify({
          status: "ok",
          service: "learn-mcp-step-06",
          dbTransport: dbConnection.transport,
          queryCaching: "disabled",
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

    const origin = resolveOrigin(request, workerEnv.BETTER_AUTH_URL);
    const auth = createAuth(workerEnv, origin);

    if (request.method === "GET" && pathname === "/consent") {
      return handleConsentPage(request, workerEnv, auth);
    }

    if (pathname.startsWith("/.well-known/") || pathname.startsWith("/api/auth")) {
      const response = await auth.handler(request);
      if (isPublicOAuthPath(pathname)) {
        return withHeaders(response, OAUTH_PUBLIC_CORS_HEADERS);
      }
      return response;
    }

    if (pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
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

          const caller: VerifiedCaller = {
            userId,
            orgId,
            role: membership.role,
          };

          const authInfo: AuthInfo = {
            token,
            clientId,
            scopes,
            expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
            resource: new URL(`${origin}/mcp`),
            extra: { caller },
          };

          return mcpHandler.fetch(authedRequest, { authInfo });
        },
        {
          issuer: origin,
          resource: `${origin}/mcp`,
        },
      );

      const response = await protectedMcp(request);
      return withHeaders(response, MCP_CORS_HEADERS);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
