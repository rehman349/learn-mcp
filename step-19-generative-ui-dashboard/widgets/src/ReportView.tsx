import { useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import { badgeClassForTone, statusTone } from "./shared/theme";

interface ReportSummary {
  totalRevenue: number;
  totalOrders: number;
  totalUnits: number;
  topProducts?: Array<{
    sku: string;
    productName: string;
    revenue: number;
    unitsSold: number;
  }>;
  topCustomers?: Array<{
    customerName: string;
    city: string;
    revenue: number;
    orderCount: number;
  }>;
}

interface FailedImportRow {
  rowNumber: number;
  errorReason?: string;
  reason?: string;
  rawSummary: string;
}

interface DomainEventRow {
  eventId: string;
  eventType: string;
  occurredAt: string;
  deliveryStatus?: string;
  summary?: string;
  payload?: Record<string, unknown>;
}

interface ReportViewPayload {
  viewType?: "report" | "import" | "events";
  currency?: string;
  runId?: string;
  taskId?: string;
  status?: string;
  reportStatus?: string;
  currentStep?: string;
  progressPercent?: number;
  progressMessage?: string;
  ordersScanned?: number;
  pagesFetched?: number;
  reportYear?: number;
  months?: number;
  refusalReason?: string | null;
  errorMessage?: string | null;
  summary?: ReportSummary | null;
  importId?: string;
  totalRows?: number;
  processedRows?: number;
  succeededRows?: number;
  failedRows?: number;
  failedRowSamples?: FailedImportRow[];
  events?: DomainEventRow[];
}

export function ReportView() {
  const {
    data,
    toolArgs,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<ReportViewPayload>("stockroom-report-view");

  const [busy, setBusy] = useState(false);
  const [approvalNote, setApprovalNote] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);

  const currency = data?.currency ?? "USD";
  const mode: "report" | "import" | "events" =
    data?.viewType ??
    (data?.importId
      ? "import"
      : Array.isArray(data?.events)
        ? "events"
        : "report");

  const activeRunId = data?.runId ?? data?.taskId ?? null;
  const effectiveStatus = data?.reportStatus ?? data?.status ?? "unknown";

  async function handleRefresh() {
    setBusy(true);
    setFeedback(null);
    if (mode === "import" && data?.importId) {
      const res = await invokeTool<ReportViewPayload>("get_import_status", {
        importId: data.importId,
      });
      setBusy(false);
      if (res.ok) {
        setToolError(null);
        setData(res.data);
      } else {
        setToolError(res.message);
      }
      return;
    }

    if (mode === "events") {
      const res = await invokeTool<ReportViewPayload>("list_recent_events", {
        ...(toolArgs ?? {}),
      });
      setBusy(false);
      if (res.ok) {
        setToolError(null);
        setData(res.data);
      } else {
        setToolError(res.message);
      }
      return;
    }

    if (activeRunId) {
      const res = await invokeTool<ReportViewPayload>("get_report_status", {
        runId: activeRunId,
      });
      setBusy(false);
      if (res.ok) {
        setToolError(null);
        setData(res.data);
      } else {
        setToolError(res.message);
      }
      return;
    }
    setBusy(false);
  }

  async function handleApproveReport() {
    if (!activeRunId) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    const res = await invokeTool<ReportViewPayload>("approve_report", {
      runId: activeRunId,
      ...(approvalNote.trim() ? { note: approvalNote.trim() } : {}),
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
      setFeedback(`Report ${activeRunId} approved and published.`);
    } else {
      setToolError(res.message);
    }
  }

  const title =
    mode === "import"
      ? `Bulk Import Status${data?.importId ? ` (${data.importId})` : ""}`
      : mode === "events"
        ? "Recent Company Events"
        : `Sales Report${activeRunId ? ` (${activeRunId})` : ""}`;

  const subtitle =
    mode === "import"
      ? "Cloudflare Queue bulk import progress and row-level outcomes"
      : mode === "events"
        ? "Live domain events scoped strictly to your company"
        : data?.progressMessage ??
          "Cloudflare Workflow durable report progress and summary";

  return (
    <WidgetShell
      title={title}
      subtitle={subtitle}
      badge={
        mode === "events"
          ? { label: `${data?.events?.length ?? 0} event(s)`, tone: "accent" }
          : data
            ? { label: effectiveStatus, tone: statusTone(effectiveStatus) }
            : undefined
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !data}
      emptyState="No report, import, or event data available."
      safeAreaInsets={safeAreaInsets}
      actions={
        <button
          type="button"
          className="sr-btn"
          onClick={handleRefresh}
          disabled={busy}
        >
          {busy ? "Refreshing..." : "Refresh"}
        </button>
      }
      footer={
        <>
          <span>Actions re-verify role and company membership on the server</span>
          <span>Source: {mode === "import" ? "Queue" : mode === "events" ? "Events" : "Workflow"}</span>
        </>
      }
    >
      {feedback ? (
        <div className="sr-banner sr-banner-success">{feedback}</div>
      ) : null}

      {mode === "report" && data ? (
        <>
          <div style={{ marginBottom: 12 }}>
            <div className="sr-toolbar" style={{ marginBottom: 6 }}>
              <span className="sr-kpi-meta">
                Step: {data.currentStep ?? "pending"} | Scanned:{" "}
                {data.ordersScanned ?? 0} orders ({data.pagesFetched ?? 0} pages)
              </span>
              <span className="sr-mono">{data.progressPercent ?? 0}%</span>
            </div>
            <div className="sr-progress-track">
              <div
                className="sr-progress-fill"
                style={{
                  width: `${Math.min(100, Math.max(0, data.progressPercent ?? 0))}%`,
                }}
              />
            </div>
          </div>

          {data.refusalReason ? (
            <div className="sr-banner sr-banner-error">
              Refused: {data.refusalReason}
            </div>
          ) : null}

          {data.errorMessage ? (
            <div className="sr-banner sr-banner-error">
              Error: {data.errorMessage}
            </div>
          ) : null}

          {effectiveStatus === "awaiting_approval" && activeRunId ? (
            <div className="sr-toolbar" style={{ marginTop: 12 }}>
              <input
                type="text"
                className="sr-input"
                placeholder="Optional admin approval note"
                value={approvalNote}
                onChange={(e) => setApprovalNote(e.target.value)}
                style={{ flex: 1, minWidth: 200 }}
              />
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={busy}
                onClick={handleApproveReport}
              >
                Approve & Publish Report (Admin)
              </button>
            </div>
          ) : null}

          {data.summary ? (
            <>
              <div className="sr-kpi-grid" style={{ marginTop: 12 }}>
                <div className="sr-kpi-tile">
                  <span className="sr-kpi-label">Report Revenue</span>
                  <span className="sr-kpi-value">
                    {formatMoney(data.summary.totalRevenue, currency)}
                  </span>
                </div>
                <div className="sr-kpi-tile">
                  <span className="sr-kpi-label">Orders Included</span>
                  <span className="sr-kpi-value">
                    {data.summary.totalOrders}
                  </span>
                </div>
                <div className="sr-kpi-tile">
                  <span className="sr-kpi-label">Units Included</span>
                  <span className="sr-kpi-value">
                    {data.summary.totalUnits}
                  </span>
                </div>
              </div>

              {data.summary.topProducts && data.summary.topProducts.length > 0 ? (
                <>
                  <h2 className="sr-section-title">Top Products in Report</h2>
                  <div className="sr-table-wrap">
                    <table className="sr-table">
                      <thead>
                        <tr>
                          <th>SKU</th>
                          <th>Product</th>
                          <th className="sr-num">Units</th>
                          <th className="sr-num">Revenue</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.summary.topProducts.slice(0, 5).map((p) => (
                          <tr key={p.sku}>
                            <td className="sr-mono">{p.sku}</td>
                            <td>{p.productName}</td>
                            <td className="sr-num">{p.unitsSold}</td>
                            <td className="sr-num">
                              {formatMoney(p.revenue, currency)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {mode === "import" && data ? (
        <>
          <div className="sr-kpi-grid" style={{ marginBottom: 12 }}>
            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Total Rows</span>
              <span className="sr-kpi-value">{data.totalRows ?? 0}</span>
            </div>
            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Succeeded</span>
              <span className="sr-kpi-value">{data.succeededRows ?? 0}</span>
            </div>
            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Failed</span>
              <span className="sr-kpi-value">{data.failedRows ?? 0}</span>
            </div>
          </div>

          {data.failedRowSamples && data.failedRowSamples.length > 0 ? (
            <>
              <h2 className="sr-section-title">Failed Row Samples</h2>
              <div className="sr-table-wrap">
                <table className="sr-table">
                  <thead>
                    <tr>
                      <th>Row #</th>
                      <th>Error Reason</th>
                      <th>Row Summary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.failedRowSamples.map((r) => (
                      <tr key={r.rowNumber}>
                        <td className="sr-mono">{r.rowNumber}</td>
                        <td>{r.errorReason ?? r.reason ?? "Validation error"}</td>
                        <td className="sr-mono">{r.rawSummary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </>
      ) : null}

      {mode === "events" && data ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>Event ID</th>
                <th>Type</th>
                <th>Occurred At</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {(data.events ?? []).length === 0 ? (
                <tr>
                  <td colSpan={4} className="sr-empty">
                    No recent domain events for your company.
                  </td>
                </tr>
              ) : (
                (data.events ?? []).map((ev) => (
                  <tr key={ev.eventId}>
                    <td className="sr-mono">{ev.eventId}</td>
                    <td>
                      <span className={badgeClassForTone("accent")}>
                        {ev.eventType}
                      </span>
                    </td>
                    <td>{ev.occurredAt}</td>
                    <td>{ev.deliveryStatus ?? "recorded"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : null}
    </WidgetShell>
  );
}
