import { useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import type { BadgeTone } from "./shared/theme";

interface SalesKpisPayload {
  currency: string;
  periodLabel: string;
  startDate: string | null;
  endDate: string | null;
  totalRevenue: number;
  completedOrderCount: number;
  pendingOrderCount: number;
  cancelledOrderCount: number;
  totalUnitsSold: number;
  averageOrderValue: number;
  previousPeriodRevenue: number | null;
  revenueDeltaPercent: number | null;
  salesThreshold: number;
  thresholdMet: boolean;
  activeDraft: {
    hasDraft: boolean;
    itemCount: number;
    totalUnits: number;
    estimatedTotal: number;
    customerName: string | null;
  };
  operations: {
    activeImportsCount: number;
    latestImportStatus: string | null;
    activeReportsCount: number;
    awaitingApprovalReportsCount: number;
    latestReportStatus: string | null;
  };
}

export function KpiCard() {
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
  } = useStockroomApp<SalesKpisPayload>("stockroom-kpi-card");

  const [refreshing, setRefreshing] = useState(false);

  async function handleRefresh() {
    setRefreshing(true);
    const res = await invokeTool<SalesKpisPayload>("get_sales_kpis", {
      ...(toolArgs ?? {}),
    });
    setRefreshing(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  const deltaTone: BadgeTone =
    data?.revenueDeltaPercent === null || data?.revenueDeltaPercent === undefined
      ? "neutral"
      : data.revenueDeltaPercent >= 0
        ? "success"
        : "danger";

  const deltaLabel =
    data?.revenueDeltaPercent === null || data?.revenueDeltaPercent === undefined
      ? data?.periodLabel ?? "Overview"
      : `${data.revenueDeltaPercent >= 0 ? "+" : ""}${data.revenueDeltaPercent.toFixed(1)}% vs prior period`;

  return (
    <WidgetShell
      title="Sales & Operations KPIs"
      subtitle={
        data
          ? `${data.periodLabel} | Target threshold: ${formatMoney(data.salesThreshold, data.currency)}`
          : "Live business metrics from Neon, Durable Objects, Queues, and Workflows"
      }
      badge={data ? { label: deltaLabel, tone: deltaTone } : undefined}
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !data}
      emptyState="Ask for company sales KPIs to load live metrics."
      safeAreaInsets={safeAreaInsets}
      actions={
        <button
          type="button"
          className="sr-btn"
          onClick={handleRefresh}
          disabled={refreshing}
        >
          {refreshing ? "Refreshing..." : "Refresh"}
        </button>
      }
      footer={
        data ? (
          <>
            <span>
              Threshold status:{" "}
              {data.thresholdMet ? "Above company target" : "Below company target"}
            </span>
            <span>Company-scoped live snapshot</span>
          </>
        ) : null
      }
    >
      {data ? (
        <>
          <div className="sr-kpi-grid">
            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Completed Revenue</span>
              <span className="sr-kpi-value">
                {formatMoney(data.totalRevenue, data.currency)}
              </span>
              <span className="sr-kpi-meta">
                {data.previousPeriodRevenue !== null
                  ? `Prior period: ${formatMoney(data.previousPeriodRevenue, data.currency)}`
                  : `${data.totalUnitsSold} units sold`}
              </span>
            </div>

            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Completed Orders</span>
              <span className="sr-kpi-value">{data.completedOrderCount}</span>
              <span className="sr-kpi-meta">
                {data.pendingOrderCount} pending | {data.cancelledOrderCount} cancelled
              </span>
            </div>

            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Average Order Value</span>
              <span className="sr-kpi-value">
                {formatMoney(data.averageOrderValue, data.currency)}
              </span>
              <span className="sr-kpi-meta">{data.totalUnitsSold} total units</span>
            </div>
          </div>

          <h2 className="sr-section-title">Operational Queue & Draft Status</h2>
          <div className="sr-kpi-grid">
            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Active Draft (Your Session)</span>
              <span className="sr-kpi-value">
                {data.activeDraft.hasDraft
                  ? `${data.activeDraft.itemCount} line(s)`
                  : "None"}
              </span>
              <span className="sr-kpi-meta">
                {data.activeDraft.hasDraft
                  ? `${data.activeDraft.totalUnits} units | Est. ${formatMoney(data.activeDraft.estimatedTotal, data.currency)}`
                  : "No pending draft items"}
              </span>
            </div>

            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Bulk Imports (Queue)</span>
              <span className="sr-kpi-value">
                {data.operations.activeImportsCount} active
              </span>
              <span className="sr-kpi-meta">
                Latest status: {data.operations.latestImportStatus ?? "none"}
              </span>
            </div>

            <div className="sr-kpi-tile">
              <span className="sr-kpi-label">Sales Reports (Workflow)</span>
              <span className="sr-kpi-value">
                {data.operations.awaitingApprovalReportsCount} awaiting approval
              </span>
              <span className="sr-kpi-meta">
                {data.operations.activeReportsCount} running | Latest:{" "}
                {data.operations.latestReportStatus ?? "none"}
              </span>
            </div>
          </div>
        </>
      ) : null}
    </WidgetShell>
  );
}
