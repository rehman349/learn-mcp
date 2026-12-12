import { useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";

type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

interface ReportInputRequest {
  mode: "form";
  kind: "large_report_confirmation";
  message: string;
  year: number;
  months: number;
  rangeStart: string;
  rangeEndExclusive: string;
  estimatedOrderCount: number;
}

interface ReportMonthAggregate {
  month: string;
  orderCount: number;
  completedOrders: number;
  pendingOrders: number;
  cancelledOrders: number;
  completedRevenue: number;
}

interface ReportProductAggregate {
  productId: string;
  sku: string;
  productName: string;
  unitsSold: number;
  completedRevenue: number;
}

interface ReportCustomerAggregate {
  customerId: string;
  customerName: string;
  customerCity: string;
  orderCount: number;
  completedRevenue: number;
}

interface SalesReportSummary {
  year: number;
  months?: number;
  rangeStart?: string;
  rangeEndExclusive?: string;
  totalCompletedRevenue: number;
  totalOrders: number;
  completedOrders: number;
  pendingOrders: number;
  cancelledOrders: number;
  byMonth: ReportMonthAggregate[];
  topProducts: ReportProductAggregate[];
  topCustomers: ReportCustomerAggregate[];
}

export interface TaskStatusPayload {
  taskId?: string;
  runId?: string;
  year: number;
  months?: number;
  status: string;
  reportStatus?: string;
  approvalStatus?: "awaiting_approval" | "published" | null;
  currentStep?: string;
  workflowStatus?: string;
  progress?: {
    percent: number;
    message: string;
    step: string;
    pagesFetched: number;
    ordersScanned: number;
  };
  progressPercent?: number;
  progressMessage?: string;
  pagesFetched?: number;
  ordersScanned?: number;
  inputRequest?: ReportInputRequest | null;
  cancellationReason?: string | null;
  refusalReason?: string | null;
  errorMessage?: string | null;
  approvedByUserId?: string | null;
  approvalNote?: string | null;
  publishedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  currency?: string;
  summary?: SalesReportSummary | null;
}

function normalizeTaskStatus(rawStatus: string): McpTaskStatus {
  switch (rawStatus) {
    case "working":
    case "queued":
    case "running":
      return "working";
    case "input_required":
      return "input_required";
    case "completed":
    case "awaiting_approval":
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

function statusBadgeMeta(status: McpTaskStatus): {
  label: string;
  className: string;
  barClassName: string;
} {
  switch (status) {
    case "working":
      return {
        label: "Working",
        className: "sr-badge sr-badge-working",
        barClassName: "sr-progress-fill sr-progress-fill-working",
      };
    case "input_required":
      return {
        label: "Input Required",
        className: "sr-badge sr-badge-input-required",
        barClassName: "sr-progress-fill sr-progress-fill-warn",
      };
    case "completed":
      return {
        label: "Completed",
        className: "sr-badge sr-badge-completed",
        barClassName: "sr-progress-fill sr-progress-fill-completed",
      };
    case "cancelled":
      return {
        label: "Cancelled",
        className: "sr-badge sr-badge-cancelled",
        barClassName: "sr-progress-fill sr-progress-fill-err",
      };
    case "failed":
      return {
        label: "Failed",
        className: "sr-badge sr-badge-failed",
        barClassName: "sr-progress-fill sr-progress-fill-err",
      };
  }
}

export function TaskStatus() {
  const {
    data,
    toolError,
    connectionError,
    isLoadingTool,
    isCancelled,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<TaskStatusPayload>("StockroomTaskStatus");

  const [isRefreshing, setIsRefreshing] = useState(false);

  const taskId = data?.taskId ?? data?.runId ?? "";
  const currency = data?.currency ?? "USD";
  const normalizedStatus = data
    ? normalizeTaskStatus(data.status)
    : "working";
  const badge = statusBadgeMeta(normalizedStatus);
  const months = data?.months ?? data?.summary?.months ?? 12;
  const percent = Math.min(
    100,
    Math.max(0, data?.progress?.percent ?? data?.progressPercent ?? 0),
  );
  const progressMessage =
    data?.progress?.message ??
    data?.progressMessage ??
    data?.currentStep ??
    "Waiting for workflow update";
  const stepLabel =
    data?.progress?.step ?? data?.currentStep ?? "queued";
  const ordersScanned =
    data?.progress?.ordersScanned ?? data?.ordersScanned ?? 0;
  const pagesFetched =
    data?.progress?.pagesFetched ?? data?.pagesFetched ?? 0;

  async function handleRefresh() {
    if (!taskId || isRefreshing) {
      return;
    }
    setIsRefreshing(true);
    const outcome = await invokeTool<TaskStatusPayload>("get_report_status", {
      runId: taskId,
    });
    setIsRefreshing(false);
    if (outcome.ok) {
      setToolError(null);
      setData(outcome.data);
    } else {
      setToolError(outcome.message);
    }
  }

  const shellStyle = {
    paddingTop: `${18 + safeAreaInsets.top}px`,
    paddingRight: `${20 + safeAreaInsets.right}px`,
    paddingBottom: `${18 + safeAreaInsets.bottom}px`,
    paddingLeft: `${20 + safeAreaInsets.left}px`,
  };

  const failureDetail =
    data?.cancellationReason ?? data?.refusalReason ?? data?.errorMessage ?? null;

  return (
    <div className="sr-shell" style={shellStyle}>
      <div className="sr-header">
        <div>
          <div className="sr-title-row">
            <h1 className="sr-title">Sales Report Task</h1>
            <span className="sr-micro-badge">MCP Tasks</span>
          </div>
          <p className="sr-subtitle">
            {data
              ? `Year ${data.year} · ${months} month${months === 1 ? "" : "s"}`
              : "Tracking durable Cloudflare Workflow report run"}
          </p>
        </div>

        <div className="sr-controls">
          {taskId ? (
            <span className="sr-id-pill" title={taskId}>
              {taskId}
            </span>
          ) : null}
          {data ? (
            <span className={badge.className}>
              <span className="sr-badge-dot" aria-hidden="true" />
              {badge.label}
            </span>
          ) : null}
          {taskId ? (
            <button
              type="button"
              className="sr-btn"
              onClick={handleRefresh}
              disabled={isRefreshing}
            >
              {isRefreshing ? "Refreshing..." : "Refresh Status"}
            </button>
          ) : null}
        </div>
      </div>

      {connectionError ? (
        <div className="sr-banner sr-banner-error" role="alert">
          {connectionError}
        </div>
      ) : null}

      {toolError ? (
        <div className="sr-banner sr-banner-error" role="alert">
          {toolError}
        </div>
      ) : null}

      {isCancelled ? (
        <div className="sr-banner" role="status">
          Request was cancelled by the host.
        </div>
      ) : null}

      {isLoadingTool && !data ? (
        <div className="sr-empty">Starting sales report task...</div>
      ) : null}

      {data ? (
        <>
          <div className="sr-progress-wrap">
            <div className="sr-progress-head">
              <strong>{progressMessage}</strong>
              <span className="sr-num sr-mono">{percent}%</span>
            </div>
            <div
              className="sr-progress-track"
              role="progressbar"
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Sales report task progress"
            >
              <div
                className={badge.barClassName}
                style={{ width: `${percent}%` }}
              />
            </div>
            <div className="sr-progress-meta">
              <span>
                Step: <span className="sr-mono">{stepLabel}</span>
              </span>
              <span className="sr-num">
                {ordersScanned} order{ordersScanned === 1 ? "" : "s"} scanned ·{" "}
                {pagesFetched} page{pagesFetched === 1 ? "" : "s"}
              </span>
            </div>
          </div>

          {normalizedStatus === "input_required" && data.inputRequest ? (
            <div className="sr-banner sr-banner-warn" role="status">
              <div style={{ fontWeight: 600, marginBottom: "4px" }}>
                Confirmation Required for {data.inputRequest.months}-Month Report
              </div>
              <div>{data.inputRequest.message}</div>
              <div style={{ marginTop: "6px", fontSize: "12px" }}>
                Window: <span className="sr-mono">{data.inputRequest.rangeStart}</span>{" "}
                to <span className="sr-mono">{data.inputRequest.rangeEndExclusive}</span> ·{" "}
                Estimated orders: <strong className="sr-num">{data.inputRequest.estimatedOrderCount}</strong>.
                Confirm or decline via MCP <span className="sr-mono">tasks/update</span>{" "}
                (only the starting user in this company may respond).
              </div>
            </div>
          ) : null}

          {(normalizedStatus === "cancelled" || normalizedStatus === "failed") &&
          failureDetail ? (
            <div className="sr-banner sr-banner-error" role="alert">
              <div style={{ fontWeight: 600, marginBottom: "3px" }}>
                {normalizedStatus === "cancelled"
                  ? "Task Cancelled"
                  : "Task Failed"}
              </div>
              <div>{failureDetail}</div>
            </div>
          ) : null}

          {data.approvalStatus === "awaiting_approval" ? (
            <div className="sr-banner" role="status">
              Report calculations are complete. A company admin can call{" "}
              <span className="sr-mono">approve_report</span> with{" "}
              <span className="sr-mono">{taskId}</span> to publish.
            </div>
          ) : null}

          {data.approvalStatus === "published" && data.publishedAt ? (
            <div className="sr-banner" role="status">
              Published at <span className="sr-mono">{data.publishedAt}</span>
              {data.approvedByUserId
                ? ` by ${data.approvedByUserId}`
                : ""}
              {data.approvalNote ? ` — ${data.approvalNote}` : ""}.
            </div>
          ) : null}

          {data.summary ? (
            <>
              <div className="sr-kpi-grid">
                <div className="sr-kpi">
                  <p className="sr-kpi-label">Completed Revenue</p>
                  <p className="sr-kpi-value sr-num">
                    {formatMoney(data.summary.totalCompletedRevenue, currency)}
                  </p>
                  <p className="sr-kpi-sub">
                    {data.summary.completedOrders} completed order
                    {data.summary.completedOrders === 1 ? "" : "s"}
                  </p>
                </div>
                <div className="sr-kpi">
                  <p className="sr-kpi-label">Total Orders</p>
                  <p className="sr-kpi-value sr-num">
                    {data.summary.totalOrders}
                  </p>
                  <p className="sr-kpi-sub">
                    {data.summary.pendingOrders} pending ·{" "}
                    {data.summary.cancelledOrders} cancelled
                  </p>
                </div>
                <div className="sr-kpi">
                  <p className="sr-kpi-label">Report Window</p>
                  <p className="sr-kpi-value sr-num">
                    {months} mo
                  </p>
                  <p className="sr-kpi-sub">
                    {data.summary.rangeStart
                      ? `${data.summary.rangeStart} to ${data.summary.rangeEndExclusive}`
                      : `Calendar year ${data.summary.year}`}
                  </p>
                </div>
              </div>

              {data.summary.byMonth.length > 0 ? (
                <div className="sr-section">
                  <h2 className="sr-section-title">Monthly Breakdown</h2>
                  <div className="sr-table-viewport">
                    <table className="sr-table">
                      <thead>
                        <tr>
                          <th>Month</th>
                          <th className="sr-align-right">Orders</th>
                          <th className="sr-align-right">Completed</th>
                          <th className="sr-align-right">Revenue</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.summary.byMonth.map((m) => (
                          <tr key={m.month}>
                            <td className="sr-mono">{m.month}</td>
                            <td className="sr-align-right sr-num">
                              {m.orderCount}
                            </td>
                            <td className="sr-align-right sr-num">
                              {m.completedOrders}
                            </td>
                            <td className="sr-align-right sr-num">
                              {formatMoney(m.completedRevenue, currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}

              <div className="sr-two-col">
                <div className="sr-section">
                  <h2 className="sr-section-title">Top Products</h2>
                  {data.summary.topProducts.length === 0 ? (
                    <div className="sr-subtitle">
                      No completed product sales in this window.
                    </div>
                  ) : (
                    <ul className="sr-compact-list">
                      {data.summary.topProducts.slice(0, 5).map((p) => (
                        <li key={p.productId}>
                          <span>
                            <strong>{p.productName}</strong>{" "}
                            <span className="sr-mono">({p.sku})</span>
                          </span>
                          <span className="sr-num">
                            {formatMoney(p.completedRevenue, currency)} ·{" "}
                            {p.unitsSold}u
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="sr-section">
                  <h2 className="sr-section-title">Top Customers</h2>
                  {data.summary.topCustomers.length === 0 ? (
                    <div className="sr-subtitle">
                      No customer orders in this window.
                    </div>
                  ) : (
                    <ul className="sr-compact-list">
                      {data.summary.topCustomers.slice(0, 5).map((c) => (
                        <li key={c.customerId}>
                          <span>
                            <strong>{c.customerName}</strong>{" "}
                            <span className="sr-subtitle">
                              ({c.customerCity})
                            </span>
                          </span>
                          <span className="sr-num">
                            {formatMoney(c.completedRevenue, currency)} ·{" "}
                            {c.orderCount}x
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </>
          ) : null}

          <div className="sr-footer">
            <span>
              Workflow state:{" "}
              <span className="sr-mono">
                {data.workflowStatus ?? "running"}
              </span>
            </span>
            {data.updatedAt ? (
              <span>
                Updated: <span className="sr-mono">{data.updatedAt}</span>
              </span>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
