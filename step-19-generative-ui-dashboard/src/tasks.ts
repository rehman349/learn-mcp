import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DatabaseConfigError,
  ToolValidationError,
  type TenantTransactionRunner,
} from "./db";
import {
  MAX_CANCELLATION_REASON_LENGTH,
  REPORT_SIZE_CONFIRMATION_EVENT_TYPE,
  mapSalesReportRowToStatus,
  validateReportRunId,
  type ReportInputRequest,
  type SalesReportDbRow,
  type SalesReportStatus,
  type SalesReportStatusResult,
  type SalesReportSummary,
  type SalesReportWorkflowParams,
} from "./reports-workflow";
import { lookupActiveMembership, type TenantContext } from "./tenant";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const TASK_STATUS_RESOURCE_URI = "ui://stockroom/report-view.html";
export const DEFAULT_TASK_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_TASK_TTL_MS = 86_400_000;
export const DEFAULT_TASKS_LIST_LIMIT = 20;
export const MAX_TASKS_LIST_LIMIT = 50;

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskProgressView {
  percent: number;
  message: string;
  step: string;
  pagesFetched: number;
  ordersScanned: number;
}

export interface TaskStatusWidgetPayload {
  taskId: string;
  runId: string;
  year: number;
  months: number;
  status: McpTaskStatus;
  reportStatus: SalesReportStatus;
  approvalStatus: "awaiting_approval" | "published" | null;
  currentStep: string;
  workflowStatus: string;
  progress: TaskProgressView;
  pollIntervalMs: number;
  inputRequest: ReportInputRequest | null;
  confirmationReceivedAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  refusalReason: string | null;
  errorMessage: string | null;
  approvedByUserId: string | null;
  approvalNote: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  currency: string;
  summary: SalesReportSummary | null;
}

export interface McpTaskSummary {
  taskId: string;
  status: McpTaskStatus;
  statusMessage: string;
  ttl: number;
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval: number;
  year: number;
  months: number;
  reportStatus: SalesReportStatus;
  approvalStatus: "awaiting_approval" | "published" | null;
  progress: TaskProgressView;
}

export interface GetTaskResponse extends McpTaskSummary {
  workflowStatus: string;
  inputRequest: ReportInputRequest | null;
  result: TaskStatusWidgetPayload | null;
  cancellationReason: string | null;
  refusalReason: string | null;
  errorMessage: string | null;
  cacheScope: "private";
}

export interface ListTasksResponse {
  tasks: McpTaskSummary[];
  nextCursor?: string;
  cacheScope: "private";
}

export interface UpdateTaskResponse extends McpTaskSummary {
  workflowStatus: string;
  confirmationSubmitted: boolean;
  workflowTerminated: boolean;
  inputRequest: ReportInputRequest | null;
  cancellationReason: string | null;
  cacheScope: "private";
}

export interface CancelTaskResponse extends McpTaskSummary {
  workflowStatus: string;
  workflowTerminated: boolean;
  cancellationReason: string;
  cacheScope: "private";
}

export interface TaskToolResultPayload {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: TaskStatusWidgetPayload;
  isError?: boolean;
  _meta: {
    "io.modelcontextprotocol/related-task": {
      taskId: string;
    };
    ui: {
      resourceUri: string;
    };
  };
}

export interface TasksExtensionDependencies {
  authDb: D1Database;
  workflow: Workflow<SalesReportWorkflowParams> | undefined;
  runForTenant: TenantTransactionRunner;
  tenant: TenantContext;
  resolveCurrency: () => Promise<string>;
}

const listTasksParamsSchema = z
  .object({
    cursor: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(MAX_TASKS_LIST_LIMIT).optional(),
  })
  .strict();

const getTaskParamsSchema = z
  .object({
    taskId: z.string().trim().min(1, "taskId is required.").max(80),
  })
  .strict();

const updateTaskParamsSchema = z
  .object({
    taskId: z.string().trim().min(1, "taskId is required.").max(80),
    input: z
      .object({
        confirm: z.boolean(),
        reason: z
          .string()
          .trim()
          .max(MAX_CANCELLATION_REASON_LENGTH)
          .optional(),
      })
      .strict(),
  })
  .strict();

const cancelTaskParamsSchema = z
  .object({
    taskId: z.string().trim().min(1, "taskId is required.").max(80),
    reason: z
      .string()
      .trim()
      .max(MAX_CANCELLATION_REASON_LENGTH)
      .optional(),
  })
  .strict();

export function mapReportStatusToTaskStatus(
  status: SalesReportStatus,
): McpTaskStatus {
  switch (status) {
    case "queued":
    case "running":
      return "working";
    case "input_required":
      return "input_required";
    case "awaiting_approval":
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "refused":
    case "failed":
      return "failed";
  }
}

export function resolveApprovalStatus(
  status: SalesReportStatus,
): "awaiting_approval" | "published" | null {
  if (status === "awaiting_approval" || status === "published") {
    return status;
  }
  return null;
}

export function buildTaskStatusWidgetPayload(
  report: SalesReportStatusResult,
  currency: string,
): TaskStatusWidgetPayload {
  const status = mapReportStatusToTaskStatus(report.status);
  return {
    taskId: report.runId,
    runId: report.runId,
    year: report.year,
    months: report.months,
    status,
    reportStatus: report.status,
    approvalStatus: resolveApprovalStatus(report.status),
    currentStep: report.currentStep,
    workflowStatus: report.workflowStatus,
    progress: {
      percent: report.progressPercent,
      message: report.progressMessage,
      step: report.currentStep,
      pagesFetched: report.pagesFetched,
      ordersScanned: report.ordersScanned,
    },
    pollIntervalMs: DEFAULT_TASK_POLL_INTERVAL_MS,
    inputRequest: report.inputRequest,
    confirmationReceivedAt: report.confirmationReceivedAt,
    cancelledAt: report.cancelledAt,
    cancellationReason: report.cancellationReason,
    refusalReason: report.refusalReason,
    errorMessage: report.errorMessage,
    approvedByUserId: report.approvedByUserId,
    approvalNote: report.approvalNote,
    publishedAt: report.publishedAt,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
    currency,
    summary: report.summary,
  };
}

export function formatTaskStatusText(
  payload: TaskStatusWidgetPayload,
): string {
  const lines = [
    `Sales Report Task ${payload.taskId} (${payload.year}, ${payload.months} month(s)): taskStatus=${payload.status}, reportStatus=${payload.reportStatus}, progress=${payload.progress.percent}% (${payload.progress.message}), step=${payload.currentStep}, ordersScanned=${payload.progress.ordersScanned}.`,
  ];
  if (payload.inputRequest) {
    lines.push(`Input required: ${payload.inputRequest.message}`);
  }
  if (payload.cancellationReason) {
    lines.push(`Cancellation reason: ${payload.cancellationReason}`);
  }
  if (payload.refusalReason) {
    lines.push(`Refusal reason: ${payload.refusalReason}`);
  }
  if (payload.errorMessage) {
    lines.push(`Error: ${payload.errorMessage}`);
  }
  if (payload.publishedAt) {
    lines.push(
      `Published at ${payload.publishedAt} by ${payload.approvedByUserId ?? "unknown"}${payload.approvalNote ? ` (note: ${payload.approvalNote})` : ""}.`,
    );
  }
  if (payload.summary) {
    const s = payload.summary;
    const c = payload.currency;
    lines.push(
      `Headline: ${c} ${s.totalCompletedRevenue.toFixed(2)} completed revenue across ${s.totalOrders} order(s) (completed=${s.completedOrders}, pending=${s.pendingOrders}, cancelled=${s.cancelledOrders}).`,
    );
    if (s.byMonth.length > 0) {
      lines.push(
        `Months: ${s.byMonth.map((m) => `${m.month}: ${c} ${m.completedRevenue.toFixed(2)} (${m.orderCount} orders)`).join("; ")}.`,
      );
    }
    if (s.topProducts.length > 0) {
      lines.push(
        `Top products: ${s.topProducts
          .slice(0, 5)
          .map(
            (p) =>
              `${p.productName} (${p.sku}): ${c} ${p.completedRevenue.toFixed(2)} (${p.unitsSold} units)`,
          )
          .join("; ")}.`,
      );
    }
    if (s.topCustomers.length > 0) {
      lines.push(
        `Top customers: ${s.topCustomers
          .slice(0, 5)
          .map(
            (cust) =>
              `${cust.customerName} (${cust.customerCity}): ${c} ${cust.completedRevenue.toFixed(2)} (${cust.orderCount} orders)`,
          )
          .join("; ")}.`,
      );
    }
  }
  return lines.join("\n");
}

function buildTaskSummary(report: SalesReportStatusResult): McpTaskSummary {
  const status = mapReportStatusToTaskStatus(report.status);
  const statusMessage =
    report.cancellationReason ??
    report.refusalReason ??
    report.errorMessage ??
    report.progressMessage;
  return {
    taskId: report.runId,
    status,
    statusMessage,
    ttl: DEFAULT_TASK_TTL_MS,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    pollInterval: DEFAULT_TASK_POLL_INTERVAL_MS,
    year: report.year,
    months: report.months,
    reportStatus: report.status,
    approvalStatus: resolveApprovalStatus(report.status),
    progress: {
      percent: report.progressPercent,
      message: report.progressMessage,
      step: report.currentStep,
      pagesFetched: report.pagesFetched,
      ordersScanned: report.ordersScanned,
    },
  };
}

function encodeTasksCursor(
  orgId: string,
  createdAt: string,
  runId: string,
): string {
  const raw = JSON.stringify({ orgId, createdAt, runId });
  return btoa(raw);
}

function decodeTasksCursor(
  cursor: string,
  expectedOrgId: string,
): { createdAt: string; runId: string } {
  try {
    const parsed = JSON.parse(atob(cursor)) as {
      orgId?: unknown;
      createdAt?: unknown;
      runId?: unknown;
    };
    if (
      parsed.orgId !== expectedOrgId ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.runId !== "string"
    ) {
      throw new Error("Cursor tenant mismatch.");
    }
    return {
      createdAt: parsed.createdAt,
      runId: parsed.runId,
    };
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Invalid or cross-tenant tasks pagination cursor.",
    );
  }
}

function normalizeTaskIdOrThrow(taskId: string): string {
  try {
    return validateReportRunId(taskId);
  } catch (error) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      error instanceof Error ? error.message : "Invalid taskId.",
    );
  }
}

async function queryWorkflowStatusSafe(
  workflow: Workflow<SalesReportWorkflowParams> | undefined,
  taskId: string,
): Promise<string> {
  if (!workflow) {
    return "unavailable";
  }
  try {
    const instance = await workflow.get(taskId);
    const liveStatus = await instance.status();
    return liveStatus.status;
  } catch {
    return "unavailable";
  }
}

async function fetchTenantReportRow(
  runForTenant: TenantTransactionRunner,
  tenant: TenantContext,
  taskId: string,
): Promise<SalesReportDbRow | null> {
  return runForTenant(
    tenant,
    async (tx) => {
      const res = await tx.query<SalesReportDbRow>(
        `SELECT run_id,
                started_by_user_id,
                report_year,
                months,
                status,
                current_step,
                progress_percent,
                progress_message,
                pages_fetched,
                orders_scanned,
                summary_json,
                input_request_json,
                confirmation_received_at,
                cancelled_at,
                cancellation_reason,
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
        [tenant.orgId, taskId],
      );
      return res.rows[0] ?? null;
    },
    "read_only",
  );
}

export async function listSalesReportTasks(
  deps: TasksExtensionDependencies,
  params: { cursor?: string; limit?: number } = {},
): Promise<ListTasksResponse> {
  const membership = await lookupActiveMembership(
    deps.authDb,
    deps.tenant.orgId,
    deps.tenant.userId,
  );
  if (!membership) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }

  const limit = Math.min(
    MAX_TASKS_LIST_LIMIT,
    Math.max(1, params.limit ?? DEFAULT_TASKS_LIST_LIMIT),
  );
  const decodedCursor = params.cursor
    ? decodeTasksCursor(params.cursor, deps.tenant.orgId)
    : null;

  const rows = await deps.runForTenant(
    deps.tenant,
    async (tx) => {
      const sql = decodedCursor
        ? `SELECT run_id,
                  started_by_user_id,
                  report_year,
                  months,
                  status,
                  current_step,
                  progress_percent,
                  progress_message,
                  pages_fetched,
                  orders_scanned,
                  summary_json,
                  input_request_json,
                  confirmation_received_at,
                  cancelled_at,
                  cancellation_reason,
                  approved_by_user_id,
                  approval_note,
                  refusal_reason,
                  error_message,
                  created_at,
                  updated_at,
                  published_at
           FROM public.sales_reports
           WHERE org_id = $1
             AND (
               created_at < $2::timestamptz
               OR (created_at = $2::timestamptz AND run_id < $3)
             )
           ORDER BY created_at DESC, run_id DESC
           LIMIT $4`
        : `SELECT run_id,
                  started_by_user_id,
                  report_year,
                  months,
                  status,
                  current_step,
                  progress_percent,
                  progress_message,
                  pages_fetched,
                  orders_scanned,
                  summary_json,
                  input_request_json,
                  confirmation_received_at,
                  cancelled_at,
                  cancellation_reason,
                  approved_by_user_id,
                  approval_note,
                  refusal_reason,
                  error_message,
                  created_at,
                  updated_at,
                  published_at
           FROM public.sales_reports
           WHERE org_id = $1
           ORDER BY created_at DESC, run_id DESC
           LIMIT $2`;

      const args = decodedCursor
        ? [
            deps.tenant.orgId,
            decodedCursor.createdAt,
            decodedCursor.runId,
            limit + 1,
          ]
        : [deps.tenant.orgId, limit + 1];

      const res = await tx.query<SalesReportDbRow>(sql, args);
      return res.rows;
    },
    "read_only",
  );

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const tasks = pageRows.map((row) =>
    buildTaskSummary(mapSalesReportRowToStatus(row, "unknown")),
  );

  const lastTask = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastTask
      ? encodeTasksCursor(
          deps.tenant.orgId,
          mapSalesReportRowToStatus(lastTask, "unknown").createdAt,
          lastTask.run_id,
        )
      : undefined;

  return {
    tasks,
    ...(nextCursor ? { nextCursor } : {}),
    cacheScope: "private",
  };
}

export async function getSalesReportTask(
  deps: TasksExtensionDependencies,
  taskId: string,
): Promise<GetTaskResponse> {
  const membership = await lookupActiveMembership(
    deps.authDb,
    deps.tenant.orgId,
    deps.tenant.userId,
  );
  if (!membership) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }

  const normalizedId = normalizeTaskIdOrThrow(taskId);
  const row = await fetchTenantReportRow(
    deps.runForTenant,
    deps.tenant,
    normalizedId,
  );

  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" was not found for your company.`,
    );
  }

  const workflowStatus = await queryWorkflowStatusSafe(
    deps.workflow,
    normalizedId,
  );
  const report = mapSalesReportRowToStatus(row, workflowStatus);
  const summary = buildTaskSummary(report);
  const result =
    summary.status === "completed"
      ? buildTaskStatusWidgetPayload(report, await deps.resolveCurrency())
      : null;

  return {
    ...summary,
    workflowStatus,
    inputRequest: report.inputRequest,
    result,
    cancellationReason: report.cancellationReason,
    refusalReason: report.refusalReason,
    errorMessage: report.errorMessage,
    cacheScope: "private",
  };
}

export async function getSalesReportTaskResult(
  deps: TasksExtensionDependencies,
  taskId: string,
): Promise<TaskToolResultPayload> {
  const membership = await lookupActiveMembership(
    deps.authDb,
    deps.tenant.orgId,
    deps.tenant.userId,
  );
  if (!membership) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }

  const normalizedId = normalizeTaskIdOrThrow(taskId);
  const row = await fetchTenantReportRow(
    deps.runForTenant,
    deps.tenant,
    normalizedId,
  );

  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" was not found for your company.`,
    );
  }

  const workflowStatus = await queryWorkflowStatusSafe(
    deps.workflow,
    normalizedId,
  );
  const report = mapSalesReportRowToStatus(row, workflowStatus);
  const taskStatus = mapReportStatusToTaskStatus(report.status);

  if (taskStatus === "working" || taskStatus === "input_required") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" has not finished yet (current status: "${taskStatus}", step: "${report.currentStep}").`,
    );
  }

  const currency = await deps.resolveCurrency();
  const payload = buildTaskStatusWidgetPayload(report, currency);
  const text = formatTaskStatusText(payload);

  return {
    content: [{ type: "text", text }],
    structuredContent: payload,
    ...(taskStatus === "failed" || taskStatus === "cancelled"
      ? { isError: true }
      : {}),
    _meta: {
      "io.modelcontextprotocol/related-task": {
        taskId: normalizedId,
      },
      ui: {
        resourceUri: TASK_STATUS_RESOURCE_URI,
      },
    },
  };
}

export async function updateSalesReportTask(
  deps: TasksExtensionDependencies,
  params: {
    taskId: string;
    input: {
      confirm: boolean;
      reason?: string;
    };
  },
): Promise<UpdateTaskResponse> {
  const normalizedId = normalizeTaskIdOrThrow(params.taskId);
  const row = await fetchTenantReportRow(
    deps.runForTenant,
    deps.tenant,
    normalizedId,
  );

  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" was not found for your company.`,
    );
  }

  if (row.started_by_user_id !== deps.tenant.userId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): Only the user who started this task can submit confirmation input.",
    );
  }

  if (row.status !== "input_required") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" is currently "${row.status}" and is not waiting for confirmation input.`,
    );
  }

  if (!deps.workflow) {
    throw new DatabaseConfigError(
      "SALES_REPORT_WORKFLOW binding is not configured on this Worker.",
    );
  }

  const membership = await lookupActiveMembership(
    deps.authDb,
    deps.tenant.orgId,
    deps.tenant.userId,
  );

  if (!membership) {
    const cancellationReason =
      "Task cancelled: user is no longer a member of this company.";
    let workflowTerminated = false;
    try {
      const instance = await deps.workflow.get(normalizedId);
      await instance.terminate();
      workflowTerminated = true;
    } catch {
      workflowTerminated = false;
    }

    const updatedRow = await deps.runForTenant(
      deps.tenant,
      async (tx) => {
        const res = await tx.query<SalesReportDbRow>(
          `UPDATE public.sales_reports
           SET status = 'cancelled',
               current_step = 'cancelled',
               progress_message = $3,
               cancellation_reason = $3,
               cancelled_at = COALESCE(cancelled_at, NOW()),
               input_request_json = NULL,
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2
           RETURNING run_id,
                     started_by_user_id,
                     report_year,
                     months,
                     status,
                     current_step,
                     progress_percent,
                     progress_message,
                     pages_fetched,
                     orders_scanned,
                     summary_json,
                     input_request_json,
                     confirmation_received_at,
                     cancelled_at,
                     cancellation_reason,
                     approved_by_user_id,
                     approval_note,
                     refusal_reason,
                     error_message,
                     created_at,
                     updated_at,
                     published_at`,
          [deps.tenant.orgId, normalizedId, cancellationReason],
        );
        return res.rows[0] ?? row;
      },
      "read_write",
    );

    const report = mapSalesReportRowToStatus(updatedRow, "terminated");
    const summary = buildTaskSummary(report);
    return {
      ...summary,
      workflowStatus: "terminated",
      confirmationSubmitted: false,
      workflowTerminated,
      inputRequest: null,
      cancellationReason,
      cacheScope: "private",
    };
  }

  const cleanReason = params.input.reason?.trim()
    ? params.input.reason.trim().slice(0, MAX_CANCELLATION_REASON_LENGTH)
    : undefined;
  const respondedAt = new Date().toISOString();

  const instance = await deps.workflow.get(normalizedId);
  await instance.sendEvent({
    type: REPORT_SIZE_CONFIRMATION_EVENT_TYPE,
    payload: {
      confirm: params.input.confirm,
      ...(cleanReason ? { reason: cleanReason } : {}),
      respondedByUserId: deps.tenant.userId,
      respondedByOrgId: deps.tenant.orgId,
      respondedAt,
    },
  });

  if (!params.input.confirm) {
    const cancellationReason =
      cleanReason || "User declined large report confirmation.";
    const updatedRow = await deps.runForTenant(
      deps.tenant,
      async (tx) => {
        const res = await tx.query<SalesReportDbRow>(
          `UPDATE public.sales_reports
           SET status = 'cancelled',
               current_step = 'cancelled',
               progress_message = $3,
               cancellation_reason = $3,
               cancelled_at = COALESCE(cancelled_at, NOW()),
               input_request_json = NULL,
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2
           RETURNING run_id,
                     started_by_user_id,
                     report_year,
                     months,
                     status,
                     current_step,
                     progress_percent,
                     progress_message,
                     pages_fetched,
                     orders_scanned,
                     summary_json,
                     input_request_json,
                     confirmation_received_at,
                     cancelled_at,
                     cancellation_reason,
                     approved_by_user_id,
                     approval_note,
                     refusal_reason,
                     error_message,
                     created_at,
                     updated_at,
                     published_at`,
          [deps.tenant.orgId, normalizedId, cancellationReason],
        );
        return res.rows[0] ?? row;
      },
      "read_write",
    );

    const workflowStatus = await queryWorkflowStatusSafe(
      deps.workflow,
      normalizedId,
    );
    const report = mapSalesReportRowToStatus(updatedRow, workflowStatus);
    const summary = buildTaskSummary(report);
    return {
      ...summary,
      workflowStatus,
      confirmationSubmitted: true,
      workflowTerminated: false,
      inputRequest: null,
      cancellationReason,
      cacheScope: "private",
    };
  }

  const updatedRow = await deps.runForTenant(
    deps.tenant,
    async (tx) => {
      const res = await tx.query<SalesReportDbRow>(
        `UPDATE public.sales_reports
         SET status = CASE WHEN status = 'input_required' THEN 'running' ELSE status END,
             current_step = CASE WHEN status = 'input_required' THEN 'fetching_orders' ELSE current_step END,
             progress_percent = CASE WHEN status = 'input_required' THEN GREATEST(progress_percent, 35) ELSE progress_percent END,
             progress_message = CASE WHEN status = 'input_required' THEN 'Large report confirmed; scanning company orders' ELSE progress_message END,
             input_request_json = NULL,
             confirmation_received_at = COALESCE(confirmation_received_at, NOW()),
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2
         RETURNING run_id,
                   started_by_user_id,
                   report_year,
                   months,
                   status,
                   current_step,
                   progress_percent,
                   progress_message,
                   pages_fetched,
                   orders_scanned,
                   summary_json,
                   input_request_json,
                   confirmation_received_at,
                   cancelled_at,
                   cancellation_reason,
                   approved_by_user_id,
                   approval_note,
                   refusal_reason,
                   error_message,
                   created_at,
                   updated_at,
                   published_at`,
        [deps.tenant.orgId, normalizedId],
      );
      return res.rows[0] ?? row;
    },
    "read_write",
  );

  const workflowStatus = await queryWorkflowStatusSafe(
    deps.workflow,
    normalizedId,
  );
  const report = mapSalesReportRowToStatus(updatedRow, workflowStatus);
  const summary = buildTaskSummary(report);
  return {
    ...summary,
    workflowStatus,
    confirmationSubmitted: true,
    workflowTerminated: false,
    inputRequest: null,
    cancellationReason: null,
    cacheScope: "private",
  };
}

export async function cancelSalesReportTask(
  deps: TasksExtensionDependencies,
  taskId: string,
  reason?: string,
): Promise<CancelTaskResponse> {
  const membership = await lookupActiveMembership(
    deps.authDb,
    deps.tenant.orgId,
    deps.tenant.userId,
  );
  if (!membership) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }

  const normalizedId = normalizeTaskIdOrThrow(taskId);
  const row = await fetchTenantReportRow(
    deps.runForTenant,
    deps.tenant,
    normalizedId,
  );

  if (!row) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" was not found for your company.`,
    );
  }

  if (
    row.status === "published" ||
    row.status === "refused" ||
    row.status === "failed"
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task "${normalizedId}" is already in terminal state "${row.status}" and cannot be cancelled.`,
    );
  }

  const cancellationReason = reason?.trim()
    ? reason.trim().slice(0, MAX_CANCELLATION_REASON_LENGTH)
    : "Cancelled by user via tasks/cancel.";

  let workflowTerminated = false;
  if (deps.workflow) {
    try {
      const instance = await deps.workflow.get(normalizedId);
      await instance.terminate();
      workflowTerminated = true;
    } catch {
      workflowTerminated = false;
    }
  }

  const updatedRow = await deps.runForTenant(
    deps.tenant,
    async (tx) => {
      const res = await tx.query<SalesReportDbRow>(
        `UPDATE public.sales_reports
         SET status = 'cancelled',
             current_step = 'cancelled',
             progress_message = $3,
             cancellation_reason = COALESCE(cancellation_reason, $3),
             cancelled_at = COALESCE(cancelled_at, NOW()),
             input_request_json = NULL,
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2
         RETURNING run_id,
                   started_by_user_id,
                   report_year,
                   months,
                   status,
                   current_step,
                   progress_percent,
                   progress_message,
                   pages_fetched,
                   orders_scanned,
                   summary_json,
                   input_request_json,
                   confirmation_received_at,
                   cancelled_at,
                   cancellation_reason,
                   approved_by_user_id,
                   approval_note,
                   refusal_reason,
                   error_message,
                   created_at,
                   updated_at,
                   published_at`,
        [deps.tenant.orgId, normalizedId, cancellationReason],
      );
      return res.rows[0] ?? row;
    },
    "read_write",
  );

  const workflowStatus = workflowTerminated
    ? "terminated"
    : await queryWorkflowStatusSafe(deps.workflow, normalizedId);
  const report = mapSalesReportRowToStatus(updatedRow, workflowStatus);
  const summary = buildTaskSummary(report);

  return {
    ...summary,
    workflowStatus,
    workflowTerminated,
    cancellationReason: report.cancellationReason ?? cancellationReason,
    cacheScope: "private",
  };
}

export function attachTasksExtension(
  mcp: McpServer,
  deps: TasksExtensionDependencies,
): void {
  const lowLevel = mcp.server;

  lowLevel.registerCapabilities({
    tasks: {
      list: {},
      cancel: {},
      requests: {
        tools: {
          call: {},
        },
      },
    },
    extensions: {
      [TASKS_EXTENSION_ID]: {
        list: true,
        get: true,
        result: true,
        update: true,
        cancel: true,
      },
    },
  });

  lowLevel.setRequestHandler(
    "tasks/list",
    { params: listTasksParamsSchema },
    async (params): Promise<Record<string, unknown>> => ({
      ...(await listSalesReportTasks(deps, params)),
    }),
  );

  lowLevel.setRequestHandler(
    "tasks/get",
    { params: getTaskParamsSchema },
    async (params): Promise<Record<string, unknown>> => ({
      ...(await getSalesReportTask(deps, params.taskId)),
    }),
  );

  lowLevel.setRequestHandler(
    "tasks/result",
    { params: getTaskParamsSchema },
    async (params): Promise<Record<string, unknown>> => ({
      ...(await getSalesReportTaskResult(deps, params.taskId)),
    }),
  );

  lowLevel.setRequestHandler(
    "tasks/update",
    { params: updateTaskParamsSchema },
    async (params): Promise<Record<string, unknown>> => {
      try {
        return { ...(await updateSalesReportTask(deps, params)) };
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error;
        }
        if (error instanceof ToolValidationError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          error instanceof Error ? error.message : "Failed to update task.",
        );
      }
    },
  );

  lowLevel.setRequestHandler(
    "tasks/cancel",
    { params: cancelTaskParamsSchema },
    async (params): Promise<Record<string, unknown>> => {
      try {
        return {
          ...(await cancelSalesReportTask(deps, params.taskId, params.reason)),
        };
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw error;
        }
        if (error instanceof ToolValidationError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          error instanceof Error ? error.message : "Failed to cancel task.",
        );
      }
    },
  );
}
