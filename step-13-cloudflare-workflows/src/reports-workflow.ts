import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import {
  DatabaseConfigError,
  ResourceNotFoundError,
  ToolValidationError,
  lookupTenantRouting,
  resolveTenantDbConnections,
  resolveTenantRunner,
  type TenantTransactionRunner,
} from "./db";
import {
  createTenantEnvelope,
  isAdminRole,
  lookupActiveMembership,
  validateTenantEnvelope,
  type TenantContext,
} from "./tenant";

export const SALES_REPORT_WORKFLOW_NAME = "generate-sales-report";
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const REPORT_PAGE_SIZE = 50;
export const MAX_REPORT_PAGES = 200;
export const DEFAULT_REPORT_YEAR = 2025;
export const MIN_REPORT_YEAR = 2000;
export const MAX_REPORT_YEAR = 2100;
export const MAX_PAUSE_SECONDS = 60;
export const MAX_APPROVAL_NOTE_LENGTH = 300;
export const DEFAULT_APPROVAL_TIMEOUT = "24 hours";
export const TOP_SUMMARY_LIMIT = 10;

const SAFE_REPORT_RUN_ID_PATTERN = /^RPT-[A-Z0-9_-]{4,64}$/;

const STEP_RETRY_CONFIG: WorkflowStepConfig = {
  retries: {
    limit: 3,
    delay: "2 seconds",
    backoff: "exponential",
  },
};

export type SalesReportStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "failed";

export interface SalesReportWorkflowParams {
  orgId: string;
  userId: string;
  requestId?: string;
  runId: string;
  year: number;
  pauseSeconds?: number;
  approvalTimeout?: string;
}

export interface ReportApprovalPayload {
  approvedByUserId: string;
  approvedAt: string;
  note?: string;
}

export interface ReportMonthAggregate {
  month: string;
  orderCount: number;
  completedOrders: number;
  pendingOrders: number;
  cancelledOrders: number;
  completedRevenue: number;
}

export interface ReportProductAggregate {
  productId: string;
  sku: string;
  productName: string;
  unitsSold: number;
  completedRevenue: number;
}

export interface ReportCustomerAggregate {
  customerId: string;
  customerName: string;
  customerCity: string;
  orderCount: number;
  completedRevenue: number;
}

export interface SalesReportPageAggregate {
  pageIndex: number;
  ordersScanned: number;
  hasMore: boolean;
  nextAfterOrderDate: string | null;
  nextAfterOrderId: string | null;
  totalOrders: number;
  completedOrders: number;
  pendingOrders: number;
  cancelledOrders: number;
  totalCompletedRevenue: number;
  byMonth: ReportMonthAggregate[];
  byProduct: ReportProductAggregate[];
  byCustomer: ReportCustomerAggregate[];
}

export interface SalesReportSummary {
  year: number;
  totalCompletedRevenue: number;
  totalOrders: number;
  completedOrders: number;
  pendingOrders: number;
  cancelledOrders: number;
  byMonth: ReportMonthAggregate[];
  topProducts: ReportProductAggregate[];
  topCustomers: ReportCustomerAggregate[];
}

export interface VerifyStarterStepResult {
  authorized: boolean;
  refusalReason: string | null;
  tier: "shared" | "enterprise";
  databaseBindingName: "HYPERDRIVE_SHARED" | "HYPERDRIVE_ENTERPRISE";
}

export interface PublishStepResult {
  status: "published" | "refused";
  currentStep: string;
  approvedByUserId: string | null;
  approvalNote: string | null;
  refusalReason: string | null;
  publishedAt: string | null;
}

export interface SalesReportWorkflowRunResult {
  runId: string;
  year: number;
  status: SalesReportStatus;
  currentStep: string;
  ordersScanned: number;
  approvedByUserId: string | null;
  refusalReason: string | null;
  publishedAt: string | null;
}

export interface StartSalesReportResult {
  runId: string;
  year: number;
  status: "queued";
  pauseSeconds: number;
  message: string;
}

export interface SalesReportStatusResult {
  runId: string;
  year: number;
  status: SalesReportStatus;
  currentStep: string;
  workflowStatus: string;
  ordersScanned: number;
  refusalReason: string | null;
  errorMessage: string | null;
  approvedByUserId: string | null;
  approvalNote: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  summary: SalesReportSummary | null;
}

export interface ApproveSalesReportResult {
  runId: string;
  status: "approval_sent";
  approvedByUserId: string;
  note: string | null;
  message: string;
}

export interface SalesReportWorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: WorkflowStepConfig,
    callback: () => Promise<T>,
  ): Promise<T>;
  sleep(name: string, duration: WorkflowSleepDuration): Promise<void>;
  waitForEvent<T>(
    name: string,
    options: { type: string; timeout?: WorkflowSleepDuration | number },
  ): Promise<{ payload: T; timestamp: Date; type: string }>;
}

export type SalesReportWorkerEnv = Pick<
  Env,
  | "AUTH_DB"
  | "HYPERDRIVE_SHARED"
  | "HYPERDRIVE_ENTERPRISE"
  | "DATABASE_SHARED_URL"
  | "DATABASE_ENTERPRISE_URL"
>;

interface OrderPageRow extends Record<string, unknown> {
  order_id: string;
  customer_id: string;
  customer_name: string;
  customer_city: string;
  order_date: string | Date;
  status: string;
}

interface OrderLineRow extends Record<string, unknown> {
  order_id: string;
  product_id: string;
  sku: string;
  product_name: string;
  quantity: number | string;
  unit_price: number | string;
}

interface SalesReportDbRow extends Record<string, unknown> {
  run_id: string;
  started_by_user_id: string;
  report_year: number | string;
  status: string;
  current_step: string;
  orders_scanned: number | string;
  summary_json: unknown;
  approved_by_user_id: string | null;
  approval_note: string | null;
  refusal_reason: string | null;
  error_message: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  published_at: string | Date | null;
}

let testSalesReportWorkflowOverride:
  | Workflow<SalesReportWorkflowParams>
  | null = null;

export function setTestSalesReportWorkflow(
  workflow: Workflow<SalesReportWorkflowParams> | null,
): void {
  testSalesReportWorkflowOverride = workflow;
}

export function resolveSalesReportWorkflow(
  binding: Workflow<SalesReportWorkflowParams> | undefined,
): Workflow<SalesReportWorkflowParams> | undefined {
  return testSalesReportWorkflowOverride ?? binding;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function toIsoString(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function toDateOnlyString(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  const raw = String(value);
  return raw.length >= 10 ? raw.slice(0, 10) : raw;
}

function parseSummaryJson(value: unknown): SalesReportSummary | null {
  if (!value) {
    return null;
  }
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as SalesReportSummary;
    } catch {
      return null;
    }
  }
  if (typeof value === "object") {
    return value as SalesReportSummary;
  }
  return null;
}

export function validateReportRunId(runId: string): string {
  const trimmed = runId.trim();
  if (!SAFE_REPORT_RUN_ID_PATTERN.test(trimmed)) {
    throw new ToolValidationError(
      'Invalid runId format. Expected an identifier like "RPT-..." returned by start_sales_report.',
    );
  }
  return trimmed;
}

export function validateWorkflowParams(
  raw: SalesReportWorkflowParams,
): {
  orgId: string;
  userId: string;
  requestId: string;
  runId: string;
  year: number;
  pauseSeconds: number;
  approvalTimeout: WorkflowSleepDuration;
} {
  const envelope = validateTenantEnvelope({
    orgId: raw.orgId,
    userId: raw.userId,
    requestId: raw.requestId ?? `req_${raw.runId}`,
  });
  const runId = validateReportRunId(raw.runId);
  if (
    !Number.isInteger(raw.year) ||
    raw.year < MIN_REPORT_YEAR ||
    raw.year > MAX_REPORT_YEAR
  ) {
    throw new ToolValidationError(
      `report year must be an integer between ${MIN_REPORT_YEAR} and ${MAX_REPORT_YEAR}.`,
    );
  }
  const pauseSeconds = raw.pauseSeconds ?? 0;
  if (
    !Number.isInteger(pauseSeconds) ||
    pauseSeconds < 0 ||
    pauseSeconds > MAX_PAUSE_SECONDS
  ) {
    throw new ToolValidationError(
      `pauseSeconds must be an integer between 0 and ${MAX_PAUSE_SECONDS}.`,
    );
  }
  const timeoutValue = (raw.approvalTimeout?.trim() ||
    DEFAULT_APPROVAL_TIMEOUT) as WorkflowSleepDuration;

  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    requestId: envelope.requestId,
    runId,
    year: raw.year,
    pauseSeconds,
    approvalTimeout: timeoutValue,
  };
}

function buildTenantContextFromRouting(
  orgId: string,
  userId: string,
  role: "owner" | "admin" | "member",
  routing: {
    tier: "shared" | "enterprise";
    databaseBindingName: "HYPERDRIVE_SHARED" | "HYPERDRIVE_ENTERPRISE";
  },
): TenantContext {
  return {
    orgId,
    userId,
    role,
    tier: routing.tier,
    databaseBindingName: routing.databaseBindingName,
  };
}

export async function verifyStarterAndInitStep(
  params: {
    orgId: string;
    userId: string;
    runId: string;
    year: number;
  },
  workerEnv: SalesReportWorkerEnv,
): Promise<VerifyStarterStepResult> {
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const membership = await lookupActiveMembership(
    workerEnv.AUTH_DB,
    params.orgId,
    params.userId,
  );
  const routing = await lookupTenantRouting(
    dbConnections,
    params.orgId,
    params.userId,
  );

  if (!membership) {
    const refusalReason =
      "Report refused: initiating user is no longer an active member of this company.";
    const tenant = buildTenantContextFromRouting(
      params.orgId,
      params.userId,
      "member",
      routing,
    );
    await runForTenant(
      tenant,
      async (tx) => {
        await tx.query(
          `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (org_id) DO NOTHING`,
          [tenant.orgId, tenant.tier, tenant.databaseBindingName],
        );
        await tx.query(
          `INSERT INTO public.sales_reports (
             org_id,
             run_id,
             started_by_user_id,
             report_year,
             status,
             current_step,
             refusal_reason,
             updated_at
           )
           VALUES ($1, $2, $3, $4, 'refused', 'refused', $5, NOW())
           ON CONFLICT (org_id, run_id)
           DO UPDATE SET status = 'refused',
                         current_step = 'refused',
                         refusal_reason = EXCLUDED.refusal_reason,
                         updated_at = NOW()`,
          [
            params.orgId,
            params.runId,
            params.userId,
            params.year,
            refusalReason,
          ],
        );
      },
      "read_write",
    );
    return {
      authorized: false,
      refusalReason,
      tier: routing.tier,
      databaseBindingName: routing.databaseBindingName,
    };
  }

  const tenant = buildTenantContextFromRouting(
    params.orgId,
    params.userId,
    membership.role,
    routing,
  );

  await runForTenant(
    tenant,
    async (tx) => {
      await tx.query(
        `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (org_id) DO NOTHING`,
        [tenant.orgId, tenant.tier, tenant.databaseBindingName],
      );
      await tx.query(
        `INSERT INTO public.sales_reports (
           org_id,
           run_id,
           started_by_user_id,
           report_year,
           status,
           current_step,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'running', 'fetching_orders', NOW())
         ON CONFLICT (org_id, run_id)
         DO UPDATE SET status = CASE
                           WHEN public.sales_reports.status IN ('published', 'refused')
                             THEN public.sales_reports.status
                           ELSE 'running'
                         END,
                       current_step = CASE
                           WHEN public.sales_reports.status IN ('published', 'refused')
                             THEN public.sales_reports.current_step
                           ELSE 'fetching_orders'
                         END,
                       updated_at = NOW()`,
        [params.orgId, params.runId, params.userId, params.year],
      );
    },
    "read_write",
  );

  return {
    authorized: true,
    refusalReason: null,
    tier: routing.tier,
    databaseBindingName: routing.databaseBindingName,
  };
}

export async function fetchOrdersPageStep(
  params: {
    orgId: string;
    userId: string;
    year: number;
    pageIndex: number;
    afterOrderDate: string | null;
    afterOrderId: string | null;
    pageSize?: number;
  },
  workerEnv: SalesReportWorkerEnv,
): Promise<SalesReportPageAggregate> {
  const pageSize = params.pageSize ?? REPORT_PAGE_SIZE;
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const routing = await lookupTenantRouting(
    dbConnections,
    params.orgId,
    params.userId,
  );
  const tenant = buildTenantContextFromRouting(
    params.orgId,
    params.userId,
    "member",
    routing,
  );

  const yearStart = `${params.year}-01-01`;
  const nextYearStart = `${params.year + 1}-01-01`;

  return runForTenant(
    tenant,
    async (tx) => {
      const orderSql =
        params.afterOrderDate && params.afterOrderId
          ? `SELECT o.order_id,
                    o.customer_id,
                    c.name AS customer_name,
                    c.city AS customer_city,
                    o.order_date::text AS order_date,
                    o.status
             FROM public.orders o
             INNER JOIN public.customers c
               ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             WHERE o.org_id = $1
               AND o.order_date >= $2::date
               AND o.order_date < $3::date
               AND (
                 o.order_date > $4::date
                 OR (o.order_date = $4::date AND o.order_id > $5)
               )
             ORDER BY o.order_date ASC, o.order_id ASC
             LIMIT $6`
          : `SELECT o.order_id,
                    o.customer_id,
                    c.name AS customer_name,
                    c.city AS customer_city,
                    o.order_date::text AS order_date,
                    o.status
             FROM public.orders o
             INNER JOIN public.customers c
               ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             WHERE o.org_id = $1
               AND o.order_date >= $2::date
               AND o.order_date < $3::date
             ORDER BY o.order_date ASC, o.order_id ASC
             LIMIT $4`;

      const orderArgs =
        params.afterOrderDate && params.afterOrderId
          ? [
              params.orgId,
              yearStart,
              nextYearStart,
              params.afterOrderDate,
              params.afterOrderId,
              pageSize + 1,
            ]
          : [params.orgId, yearStart, nextYearStart, pageSize + 1];

      const ordersRes = await tx.query<OrderPageRow>(orderSql, orderArgs);
      const hasMore = ordersRes.rows.length > pageSize;
      const pageOrders = ordersRes.rows.slice(0, pageSize);

      if (pageOrders.length === 0) {
        return {
          pageIndex: params.pageIndex,
          ordersScanned: 0,
          hasMore: false,
          nextAfterOrderDate: null,
          nextAfterOrderId: null,
          totalOrders: 0,
          completedOrders: 0,
          pendingOrders: 0,
          cancelledOrders: 0,
          totalCompletedRevenue: 0,
          byMonth: [],
          byProduct: [],
          byCustomer: [],
        };
      }

      const orderIds = pageOrders.map((row) => row.order_id);
      const linesRes = await tx.query<OrderLineRow>(
        `SELECT oi.order_id,
                oi.product_id,
                p.sku,
                p.name AS product_name,
                oi.quantity,
                oi.unit_price::float8 AS unit_price
         FROM public.order_items oi
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND oi.order_id = ANY($2::text[])
         ORDER BY oi.order_id ASC, oi.product_id ASC`,
        [params.orgId, orderIds],
      );

      const linesByOrder = new Map<string, OrderLineRow[]>();
      for (const line of linesRes.rows) {
        const list = linesByOrder.get(line.order_id) ?? [];
        list.push(line);
        linesByOrder.set(line.order_id, list);
      }

      const monthMap = new Map<string, ReportMonthAggregate>();
      const productMap = new Map<string, ReportProductAggregate>();
      const customerMap = new Map<string, ReportCustomerAggregate>();

      let completedOrders = 0;
      let pendingOrders = 0;
      let cancelledOrders = 0;
      let totalCompletedRevenue = 0;

      for (const order of pageOrders) {
        const isoDate = toDateOnlyString(order.order_date);
        const month = isoDate.slice(0, 7);
        const isCompleted = order.status === "completed";
        const isPending = order.status === "pending";
        const isCancelled = order.status === "cancelled";

        if (isCompleted) {
          completedOrders += 1;
        } else if (isPending) {
          pendingOrders += 1;
        } else if (isCancelled) {
          cancelledOrders += 1;
        }

        const orderLines = linesByOrder.get(order.order_id) ?? [];
        let orderCompletedRevenue = 0;

        for (const line of orderLines) {
          const qty = Math.trunc(toNumber(line.quantity));
          const lineTotal = roundMoney(qty * toNumber(line.unit_price));
          if (isCompleted) {
            orderCompletedRevenue = roundMoney(orderCompletedRevenue + lineTotal);
            const existingProduct = productMap.get(line.product_id);
            if (existingProduct) {
              existingProduct.unitsSold += qty;
              existingProduct.completedRevenue = roundMoney(
                existingProduct.completedRevenue + lineTotal,
              );
            } else {
              productMap.set(line.product_id, {
                productId: line.product_id,
                sku: line.sku,
                productName: line.product_name,
                unitsSold: qty,
                completedRevenue: lineTotal,
              });
            }
          }
        }

        if (isCompleted) {
          totalCompletedRevenue = roundMoney(
            totalCompletedRevenue + orderCompletedRevenue,
          );
        }

        const existingMonth = monthMap.get(month);
        if (existingMonth) {
          existingMonth.orderCount += 1;
          existingMonth.completedOrders += isCompleted ? 1 : 0;
          existingMonth.pendingOrders += isPending ? 1 : 0;
          existingMonth.cancelledOrders += isCancelled ? 1 : 0;
          existingMonth.completedRevenue = roundMoney(
            existingMonth.completedRevenue + orderCompletedRevenue,
          );
        } else {
          monthMap.set(month, {
            month,
            orderCount: 1,
            completedOrders: isCompleted ? 1 : 0,
            pendingOrders: isPending ? 1 : 0,
            cancelledOrders: isCancelled ? 1 : 0,
            completedRevenue: orderCompletedRevenue,
          });
        }

        const existingCustomer = customerMap.get(order.customer_id);
        if (existingCustomer) {
          existingCustomer.orderCount += 1;
          existingCustomer.completedRevenue = roundMoney(
            existingCustomer.completedRevenue + orderCompletedRevenue,
          );
        } else {
          customerMap.set(order.customer_id, {
            customerId: order.customer_id,
            customerName: order.customer_name,
            customerCity: order.customer_city,
            orderCount: 1,
            completedRevenue: orderCompletedRevenue,
          });
        }
      }

      const lastOrder = pageOrders[pageOrders.length - 1]!;
      return {
        pageIndex: params.pageIndex,
        ordersScanned: pageOrders.length,
        hasMore,
        nextAfterOrderDate: hasMore
          ? toDateOnlyString(lastOrder.order_date)
          : null,
        nextAfterOrderId: hasMore ? lastOrder.order_id : null,
        totalOrders: pageOrders.length,
        completedOrders,
        pendingOrders,
        cancelledOrders,
        totalCompletedRevenue: roundMoney(totalCompletedRevenue),
        byMonth: Array.from(monthMap.values()).sort((a, b) =>
          a.month.localeCompare(b.month),
        ),
        byProduct: Array.from(productMap.values()).sort((a, b) =>
          a.productId.localeCompare(b.productId),
        ),
        byCustomer: Array.from(customerMap.values()).sort((a, b) =>
          a.customerId.localeCompare(b.customerId),
        ),
      };
    },
    "read_only",
  );
}

export function mergePageAggregates(
  year: number,
  pages: readonly SalesReportPageAggregate[],
): { summary: SalesReportSummary; ordersScanned: number } {
  const monthMap = new Map<string, ReportMonthAggregate>();
  const productMap = new Map<string, ReportProductAggregate>();
  const customerMap = new Map<string, ReportCustomerAggregate>();

  let ordersScanned = 0;
  let totalOrders = 0;
  let completedOrders = 0;
  let pendingOrders = 0;
  let cancelledOrders = 0;
  let totalCompletedRevenue = 0;

  for (const page of pages) {
    ordersScanned += page.ordersScanned;
    totalOrders += page.totalOrders;
    completedOrders += page.completedOrders;
    pendingOrders += page.pendingOrders;
    cancelledOrders += page.cancelledOrders;
    totalCompletedRevenue = roundMoney(
      totalCompletedRevenue + page.totalCompletedRevenue,
    );

    for (const m of page.byMonth) {
      const existing = monthMap.get(m.month);
      if (existing) {
        existing.orderCount += m.orderCount;
        existing.completedOrders += m.completedOrders;
        existing.pendingOrders += m.pendingOrders;
        existing.cancelledOrders += m.cancelledOrders;
        existing.completedRevenue = roundMoney(
          existing.completedRevenue + m.completedRevenue,
        );
      } else {
        monthMap.set(m.month, { ...m });
      }
    }

    for (const p of page.byProduct) {
      const existing = productMap.get(p.productId);
      if (existing) {
        existing.unitsSold += p.unitsSold;
        existing.completedRevenue = roundMoney(
          existing.completedRevenue + p.completedRevenue,
        );
      } else {
        productMap.set(p.productId, { ...p });
      }
    }

    for (const c of page.byCustomer) {
      const existing = customerMap.get(c.customerId);
      if (existing) {
        existing.orderCount += c.orderCount;
        existing.completedRevenue = roundMoney(
          existing.completedRevenue + c.completedRevenue,
        );
      } else {
        customerMap.set(c.customerId, { ...c });
      }
    }
  }

  const byMonth = Array.from(monthMap.values()).sort((a, b) =>
    a.month.localeCompare(b.month),
  );
  const topProducts = Array.from(productMap.values())
    .sort((a, b) => {
      if (b.completedRevenue !== a.completedRevenue) {
        return b.completedRevenue - a.completedRevenue;
      }
      if (b.unitsSold !== a.unitsSold) {
        return b.unitsSold - a.unitsSold;
      }
      return a.productId.localeCompare(b.productId);
    })
    .slice(0, TOP_SUMMARY_LIMIT);
  const topCustomers = Array.from(customerMap.values())
    .sort((a, b) => {
      if (b.completedRevenue !== a.completedRevenue) {
        return b.completedRevenue - a.completedRevenue;
      }
      if (b.orderCount !== a.orderCount) {
        return b.orderCount - a.orderCount;
      }
      return a.customerId.localeCompare(b.customerId);
    })
    .slice(0, TOP_SUMMARY_LIMIT);

  return {
    ordersScanned,
    summary: {
      year,
      totalCompletedRevenue: roundMoney(totalCompletedRevenue),
      totalOrders,
      completedOrders,
      pendingOrders,
      cancelledOrders,
      byMonth,
      topProducts,
      topCustomers,
    },
  };
}

export async function computeAndSaveReportStep(
  params: {
    orgId: string;
    userId: string;
    runId: string;
    year: number;
    pages: readonly SalesReportPageAggregate[];
  },
  workerEnv: SalesReportWorkerEnv,
): Promise<{ ordersScanned: number; summary: SalesReportSummary }> {
  const { ordersScanned, summary } = mergePageAggregates(
    params.year,
    params.pages,
  );
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const routing = await lookupTenantRouting(
    dbConnections,
    params.orgId,
    params.userId,
  );
  const tenant = buildTenantContextFromRouting(
    params.orgId,
    params.userId,
    "member",
    routing,
  );

  await runForTenant(
    tenant,
    async (tx) => {
      await tx.query(
        `INSERT INTO public.sales_reports (
           org_id,
           run_id,
           started_by_user_id,
           report_year,
           status,
           current_step,
           orders_scanned,
           summary_json,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'awaiting_approval', 'awaiting_approval', $5, $6::jsonb, NOW())
         ON CONFLICT (org_id, run_id)
         DO UPDATE SET orders_scanned = EXCLUDED.orders_scanned,
                       summary_json = EXCLUDED.summary_json,
                       status = CASE
                           WHEN public.sales_reports.status IN ('published', 'refused')
                             THEN public.sales_reports.status
                           ELSE 'awaiting_approval'
                         END,
                       current_step = CASE
                           WHEN public.sales_reports.status IN ('published', 'refused')
                             THEN public.sales_reports.current_step
                           ELSE 'awaiting_approval'
                         END,
                       error_message = NULL,
                       updated_at = NOW()`,
        [
          params.orgId,
          params.runId,
          params.userId,
          params.year,
          ordersScanned,
          JSON.stringify(summary),
        ],
      );
    },
    "read_write",
  );

  return { ordersScanned, summary };
}

export async function markApprovalTimedOutStep(
  params: {
    orgId: string;
    userId: string;
    runId: string;
  },
  workerEnv: SalesReportWorkerEnv,
): Promise<{ refusalReason: string }> {
  const refusalReason =
    "Approval window expired before a company admin approved this report.";
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const routing = await lookupTenantRouting(
    dbConnections,
    params.orgId,
    params.userId,
  );
  const tenant = buildTenantContextFromRouting(
    params.orgId,
    params.userId,
    "member",
    routing,
  );

  await runForTenant(
    tenant,
    async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = CASE WHEN status = 'published' THEN status ELSE 'refused' END,
             current_step = CASE WHEN status = 'published' THEN current_step ELSE 'expired' END,
             refusal_reason = CASE WHEN status = 'published' THEN refusal_reason ELSE $3 END,
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2`,
        [params.orgId, params.runId, refusalReason],
      );
    },
    "read_write",
  );

  return { refusalReason };
}

export async function recordWorkflowFailureStep(
  params: {
    orgId: string;
    userId: string;
    runId: string;
    errorMessage: string;
  },
  workerEnv: SalesReportWorkerEnv,
): Promise<void> {
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const routing = await lookupTenantRouting(
    dbConnections,
    params.orgId,
    params.userId,
  );
  const tenant = buildTenantContextFromRouting(
    params.orgId,
    params.userId,
    "member",
    routing,
  );
  const safeMessage = params.errorMessage.trim().slice(0, 500) ||
    "Sales report workflow step failed after exhausting retries.";

  await runForTenant(
    tenant,
    async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = CASE WHEN status IN ('published', 'refused') THEN status ELSE 'failed' END,
             current_step = CASE WHEN status IN ('published', 'refused') THEN current_step ELSE 'failed' END,
             error_message = CASE WHEN status IN ('published', 'refused') THEN error_message ELSE $3 END,
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2`,
        [params.orgId, params.runId, safeMessage],
      );
    },
    "read_write",
  );
}

export async function verifyAuthorityAndPublishStep(
  params: {
    orgId: string;
    startedByUserId: string;
    runId: string;
    approval: ReportApprovalPayload;
  },
  workerEnv: SalesReportWorkerEnv,
): Promise<PublishStepResult> {
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const [approverMembership, starterMembership, routing] = await Promise.all([
    lookupActiveMembership(
      workerEnv.AUTH_DB,
      params.orgId,
      params.approval.approvedByUserId,
    ),
    lookupActiveMembership(
      workerEnv.AUTH_DB,
      params.orgId,
      params.startedByUserId,
    ),
    lookupTenantRouting(dbConnections, params.orgId, params.startedByUserId),
  ]);

  let refusalReason: string | null = null;
  if (!approverMembership) {
    refusalReason =
      "Publication refused: approving user is no longer an active member of this company.";
  } else if (!isAdminRole(approverMembership.role)) {
    refusalReason = `Publication refused: approving user was demoted to "${approverMembership.role}" and no longer holds company admin authority.`;
  } else if (!starterMembership) {
    refusalReason =
      "Publication refused: the user who started this report is no longer an active member of this company.";
  }

  const tenant = buildTenantContextFromRouting(
    params.orgId,
    params.approval.approvedByUserId,
    approverMembership?.role ?? "member",
    routing,
  );

  if (refusalReason) {
    await runForTenant(
      tenant,
      async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'refused',
               current_step = 'refused',
               refusal_reason = $3,
               approved_by_user_id = NULL,
               approval_note = NULL,
               published_at = NULL,
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`,
          [params.orgId, params.runId, refusalReason],
        );
      },
      "read_write",
    );

    return {
      status: "refused",
      currentStep: "refused",
      approvedByUserId: null,
      approvalNote: null,
      refusalReason,
      publishedAt: null,
    };
  }

  const cleanNote = params.approval.note?.trim()
    ? params.approval.note.trim().slice(0, MAX_APPROVAL_NOTE_LENGTH)
    : null;

  const publishedAt = await runForTenant(
    tenant,
    async (tx) => {
      const res = await tx.query<{ published_at: string | Date }>(
        `UPDATE public.sales_reports
         SET status = 'published',
             current_step = 'published',
             approved_by_user_id = $3,
             approval_note = $4,
             refusal_reason = NULL,
             error_message = NULL,
             updated_at = NOW(),
             published_at = COALESCE(published_at, NOW())
         WHERE org_id = $1 AND run_id = $2
         RETURNING published_at`,
        [
          params.orgId,
          params.runId,
          params.approval.approvedByUserId,
          cleanNote,
        ],
      );
      const row = res.rows[0];
      return row ? toIsoString(row.published_at) : new Date().toISOString();
    },
    "read_write",
  );

  return {
    status: "published",
    currentStep: "published",
    approvedByUserId: params.approval.approvedByUserId,
    approvalNote: cleanNote,
    refusalReason: null,
    publishedAt,
  };
}

export async function executeSalesReportWorkflow(
  event: Pick<WorkflowEvent<SalesReportWorkflowParams>, "payload">,
  step: SalesReportWorkflowStep,
  workerEnv: SalesReportWorkerEnv,
  options: { pageSize?: number } = {},
): Promise<SalesReportWorkflowRunResult> {
  const params = validateWorkflowParams(event.payload);

  try {
    const initResult = await step.do(
      "verify-starter-and-init",
      STEP_RETRY_CONFIG,
      async () =>
        verifyStarterAndInitStep(
          {
            orgId: params.orgId,
            userId: params.userId,
            runId: params.runId,
            year: params.year,
          },
          workerEnv,
        ),
    );

    if (!initResult.authorized) {
      return {
        runId: params.runId,
        year: params.year,
        status: "refused",
        currentStep: "refused",
        ordersScanned: 0,
        approvedByUserId: null,
        refusalReason: initResult.refusalReason,
        publishedAt: null,
      };
    }

    const pages: SalesReportPageAggregate[] = [];
    let pageIndex = 0;
    let afterOrderDate: string | null = null;
    let afterOrderId: string | null = null;

    while (pageIndex < MAX_REPORT_PAGES) {
      const currentPageIndex = pageIndex;
      const cursorDate: string | null = afterOrderDate;
      const cursorOrderId: string | null = afterOrderId;

      const pageAggregate: SalesReportPageAggregate =
        await step.do<SalesReportPageAggregate>(
          `fetch-orders-page-${currentPageIndex}`,
          STEP_RETRY_CONFIG,
          async (): Promise<SalesReportPageAggregate> =>
            fetchOrdersPageStep(
              {
                orgId: params.orgId,
                userId: params.userId,
                year: params.year,
                pageIndex: currentPageIndex,
                afterOrderDate: cursorDate,
                afterOrderId: cursorOrderId,
                pageSize: options.pageSize,
              },
              workerEnv,
            ),
        );

      pages.push(pageAggregate);
      if (!pageAggregate.hasMore) {
        break;
      }
      afterOrderDate = pageAggregate.nextAfterOrderDate;
      afterOrderId = pageAggregate.nextAfterOrderId;
      pageIndex += 1;
    }

    const saved = await step.do(
      "compute-and-save-report",
      STEP_RETRY_CONFIG,
      async () =>
        computeAndSaveReportStep(
          {
            orgId: params.orgId,
            userId: params.userId,
            runId: params.runId,
            year: params.year,
            pages,
          },
          workerEnv,
        ),
    );

    if (params.pauseSeconds > 0) {
      await step.sleep("pre-approval-pause", `${params.pauseSeconds} seconds`);
    }

    let approvalEvent: {
      payload: ReportApprovalPayload;
      timestamp: Date;
      type: string;
    };
    try {
      approvalEvent = await step.waitForEvent<ReportApprovalPayload>(
        "wait-for-manager-approval",
        {
          type: REPORT_APPROVAL_EVENT_TYPE,
          timeout: params.approvalTimeout,
        },
      );
    } catch {
      const expired = await step.do(
        "mark-approval-timed-out",
        STEP_RETRY_CONFIG,
        async () =>
          markApprovalTimedOutStep(
            {
              orgId: params.orgId,
              userId: params.userId,
              runId: params.runId,
            },
            workerEnv,
          ),
      );
      return {
        runId: params.runId,
        year: params.year,
        status: "refused",
        currentStep: "expired",
        ordersScanned: saved.ordersScanned,
        approvedByUserId: null,
        refusalReason: expired.refusalReason,
        publishedAt: null,
      };
    }

    const publishResult = await step.do(
      "verify-authority-and-publish",
      STEP_RETRY_CONFIG,
      async () =>
        verifyAuthorityAndPublishStep(
          {
            orgId: params.orgId,
            startedByUserId: params.userId,
            runId: params.runId,
            approval: approvalEvent.payload,
          },
          workerEnv,
        ),
    );

    return {
      runId: params.runId,
      year: params.year,
      status: publishResult.status,
      currentStep: publishResult.currentStep,
      ordersScanned: saved.ordersScanned,
      approvedByUserId: publishResult.approvedByUserId,
      refusalReason: publishResult.refusalReason,
      publishedAt: publishResult.publishedAt,
    };
  } catch (error) {
    const errorMessage =
      error instanceof Error
        ? error.message
        : "Sales report workflow step failed unexpectedly.";
    try {
      await step.do("record-workflow-failure", async () =>
        recordWorkflowFailureStep(
          {
            orgId: params.orgId,
            userId: params.userId,
            runId: params.runId,
            errorMessage,
          },
          workerEnv,
        ),
      );
    } catch {
    }
    throw error;
  }
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  override async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ): Promise<SalesReportWorkflowRunResult> {
    return executeSalesReportWorkflow(
      event,
      step as unknown as SalesReportWorkflowStep,
      this.env,
    );
  }
}

export async function startSalesReport(params: {
  authDb: D1Database;
  workflow: Workflow<SalesReportWorkflowParams> | undefined;
  runForTenant: TenantTransactionRunner;
  tenant: TenantContext;
  year: number;
  pauseSeconds: number;
}): Promise<StartSalesReportResult> {
  const membership = await lookupActiveMembership(
    params.authDb,
    params.tenant.orgId,
    params.tenant.userId,
  );
  if (!membership) {
    throw new ToolValidationError(
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }

  if (!params.workflow) {
    throw new DatabaseConfigError(
      "SALES_REPORT_WORKFLOW binding is not configured on this Worker.",
    );
  }

  const runId = `RPT-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  const envelope = createTenantEnvelope(params.tenant);

  await params.runForTenant(
    params.tenant,
    async (tx) => {
      await tx.query(
        `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (org_id) DO NOTHING`,
        [
          params.tenant.orgId,
          params.tenant.tier,
          params.tenant.databaseBindingName,
        ],
      );
      await tx.query(
        `INSERT INTO public.sales_reports (
           org_id,
           run_id,
           started_by_user_id,
           report_year,
           status,
           current_step
         )
         VALUES ($1, $2, $3, $4, 'queued', 'queued')`,
        [params.tenant.orgId, runId, params.tenant.userId, params.year],
      );
    },
    "read_write",
  );

  try {
    await params.workflow.create({
      id: runId,
      params: {
        orgId: envelope.orgId,
        userId: envelope.userId,
        requestId: envelope.requestId,
        runId,
        year: params.year,
        pauseSeconds: params.pauseSeconds,
      },
    });
  } catch (error) {
    const errMsg =
      error instanceof Error
        ? error.message
        : "Failed to create Cloudflare Workflow instance.";
    try {
      await params.runForTenant(
        params.tenant,
        async (tx) => {
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'failed',
                 current_step = 'failed',
                 error_message = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`,
            [params.tenant.orgId, runId, errMsg.slice(0, 500)],
          );
        },
        "read_write",
      );
    } catch {
    }
    throw error;
  }

  return {
    runId,
    year: params.year,
    status: "queued",
    pauseSeconds: params.pauseSeconds,
    message: `Started durable sales report workflow ${runId} for year ${params.year}. Call get_report_status with runId "${runId}" to check progress until it reaches awaiting_approval, then have a company admin call approve_report.`,
  };
}

export async function getSalesReportStatus(params: {
  authDb: D1Database;
  workflow: Workflow<SalesReportWorkflowParams> | undefined;
  runForTenant: TenantTransactionRunner;
  tenant: TenantContext;
  runId: string;
}): Promise<SalesReportStatusResult> {
  const membership = await lookupActiveMembership(
    params.authDb,
    params.tenant.orgId,
    params.tenant.userId,
  );
  if (!membership) {
    throw new ToolValidationError(
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }

  const runId = validateReportRunId(params.runId);

  const row = await params.runForTenant(
    params.tenant,
    async (tx) => {
      const res = await tx.query<SalesReportDbRow>(
        `SELECT run_id,
                started_by_user_id,
                report_year,
                status,
                current_step,
                orders_scanned,
                summary_json,
                approved_by_user_id,
                approval_note,
                refusal_reason,
                error_message,
                created_at,
                updated_at,
                published_at
         FROM public.sales_reports
         WHERE org_id = $1 AND run_id = $2
         LIMIT 1`,
        [params.tenant.orgId, runId],
      );
      return res.rows[0] ?? null;
    },
    "read_only",
  );

  if (!row) {
    throw new ResourceNotFoundError(
      `Sales report run "${runId}" was not found for your company.`,
    );
  }

  let workflowStatus = "unavailable";
  if (params.workflow) {
    try {
      const instance = await params.workflow.get(runId);
      const liveStatus = await instance.status();
      workflowStatus = liveStatus.status;
    } catch {
      workflowStatus = "unavailable";
    }
  }

  const status = row.status as SalesReportStatus;
  const includeSummary =
    status === "awaiting_approval" || status === "published";

  return {
    runId: row.run_id,
    year: Math.trunc(toNumber(row.report_year)),
    status,
    currentStep: row.current_step,
    workflowStatus,
    ordersScanned: Math.trunc(toNumber(row.orders_scanned)),
    refusalReason: row.refusal_reason,
    errorMessage: row.error_message,
    approvedByUserId: row.approved_by_user_id,
    approvalNote: row.approval_note,
    publishedAt: row.published_at ? toIsoString(row.published_at) : null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    summary: includeSummary ? parseSummaryJson(row.summary_json) : null,
  };
}

export async function approveSalesReport(params: {
  authDb: D1Database;
  workflow: Workflow<SalesReportWorkflowParams> | undefined;
  runForTenant: TenantTransactionRunner;
  tenant: TenantContext;
  runId: string;
  note?: string;
}): Promise<ApproveSalesReportResult> {
  const membership = await lookupActiveMembership(
    params.authDb,
    params.tenant.orgId,
    params.tenant.userId,
  );
  if (!membership) {
    throw new ToolValidationError(
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }
  if (!isAdminRole(membership.role)) {
    throw new ToolValidationError(
      `Forbidden (403): Only company admins or owners can approve and publish sales reports. Your current role is "${membership.role}".`,
    );
  }

  if (!params.workflow) {
    throw new DatabaseConfigError(
      "SALES_REPORT_WORKFLOW binding is not configured on this Worker.",
    );
  }

  const runId = validateReportRunId(params.runId);
  const cleanNote = params.note?.trim()
    ? params.note.trim().slice(0, MAX_APPROVAL_NOTE_LENGTH)
    : undefined;

  const row = await params.runForTenant(
    params.tenant,
    async (tx) => {
      const res = await tx.query<{ status: string; current_step: string }>(
        `SELECT status, current_step
         FROM public.sales_reports
         WHERE org_id = $1 AND run_id = $2
         LIMIT 1`,
        [params.tenant.orgId, runId],
      );
      return res.rows[0] ?? null;
    },
    "read_only",
  );

  if (!row) {
    throw new ResourceNotFoundError(
      `Sales report run "${runId}" was not found for your company.`,
    );
  }

  if (row.status === "published") {
    throw new ToolValidationError(
      `Sales report "${runId}" has already been published.`,
    );
  }
  if (row.status !== "awaiting_approval") {
    throw new ToolValidationError(
      `Sales report "${runId}" is currently "${row.status}" (step: ${row.current_step}) and cannot be approved yet. Wait until status reaches "awaiting_approval".`,
    );
  }

  const instance = await params.workflow.get(runId);
  await instance.sendEvent({
    type: REPORT_APPROVAL_EVENT_TYPE,
    payload: {
      approvedByUserId: params.tenant.userId,
      approvedAt: new Date().toISOString(),
      ...(cleanNote ? { note: cleanNote } : {}),
    } satisfies ReportApprovalPayload,
  });

  return {
    runId,
    status: "approval_sent",
    approvedByUserId: params.tenant.userId,
    note: cleanNote ?? null,
    message: `Approval event "${REPORT_APPROVAL_EVENT_TYPE}" sent to sales report workflow "${runId}". The workflow will re-verify company authority in D1 and publish the report. Call get_report_status to confirm status is "published".`,
  };
}
