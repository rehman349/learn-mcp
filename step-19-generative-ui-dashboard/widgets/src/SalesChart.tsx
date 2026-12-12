import { useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import { getDesignTokens } from "./shared/theme";

interface SummaryBucket {
  key: string;
  label: string;
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

interface ForecastPoint {
  month: string;
  revenue: number;
  orderCount: number | null;
  projected: boolean;
}

interface SalesChartPayload {
  chartMode?: "summary" | "forecast";
  currency: string;
  groupBy?: "month" | "product" | "customer";
  status?: string;
  totalRevenue?: number;
  totalOrders?: number;
  totalUnits?: number;
  buckets?: SummaryBucket[];
  historical?: ForecastPoint[];
  projected?: ForecastPoint[];
  monthlySlope?: number;
  projectedNextQuarterTotal?: number;
  horizonMonths?: number;
  historicalTotalRevenue?: number;
}

export function SalesChart() {
  const {
    data,
    theme,
    toolArgs,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<SalesChartPayload>("stockroom-sales-chart");

  const [busy, setBusy] = useState(false);
  const tokens = getDesignTokens(theme);

  const isForecast =
    data?.chartMode === "forecast" || Array.isArray(data?.projected);

  const series: Array<{
    label: string;
    value: number;
    projected: boolean;
    meta: string;
  }> = isForecast
    ? [
        ...(data?.historical ?? []).map((p) => ({
          label: p.month,
          value: p.revenue,
          projected: false,
          meta: p.orderCount !== null ? `${p.orderCount} orders` : "Historical",
        })),
        ...(data?.projected ?? []).map((p) => ({
          label: p.month,
          value: p.revenue,
          projected: true,
          meta: "Projected",
        })),
      ]
    : (data?.buckets ?? []).slice(0, 14).map((b) => ({
        label: b.label,
        value: b.revenue,
        projected: false,
        meta: `${b.orderCount} orders | ${b.unitsSold} units`,
      }));

  const maxValue = Math.max(1, ...series.map((s) => s.value));
  const currency = data?.currency ?? "USD";

  async function switchGroupBy(groupBy: "month" | "product" | "customer") {
    setBusy(true);
    const res = await invokeTool<SalesChartPayload>("get_sales_summary", {
      ...(toolArgs ?? {}),
      groupBy,
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  async function switchForecastHorizon(horizonMonths: number) {
    setBusy(true);
    const res = await invokeTool<SalesChartPayload>("get_sales_forecast", {
      horizonMonths,
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  const svgWidth = 680;
  const svgHeight = 250;
  const padLeft = 58;
  const padRight = 18;
  const padTop = 20;
  const padBottom = 46;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;
  const slotW = series.length > 0 ? plotW / series.length : plotW;
  const barW = Math.max(14, Math.min(44, slotW * 0.62));

  const linePoints = series
    .map((item, idx) => {
      const cx = padLeft + idx * slotW + slotW / 2;
      const cy = padTop + plotH - (item.value / maxValue) * plotH;
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    })
    .join(" ");

  return (
    <WidgetShell
      title={isForecast ? "Sales Forecast" : "Revenue Breakdown"}
      subtitle={
        isForecast
          ? `Historical completed revenue + ${data?.horizonMonths ?? 3}-month linear projection`
          : `Grouped by ${data?.groupBy ?? "month"} (${data?.status ?? "completed"})`
      }
      badge={
        isForecast
          ? {
              label: `Next ${data?.horizonMonths ?? 3} mo: ${formatMoney(data?.projectedNextQuarterTotal ?? 0, currency)}`,
              tone: "success",
            }
          : data
            ? {
                label: formatMoney(data.totalRevenue ?? 0, currency),
                tone: "accent",
              }
            : undefined
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && series.length === 0}
      emptyState="Not enough completed sales data to plot this chart."
      safeAreaInsets={safeAreaInsets}
      actions={
        isForecast ? (
          <div className="sr-pill-group">
            {[3, 6].map((months) => (
              <button
                key={months}
                type="button"
                className={
                  (data?.horizonMonths ?? 3) === months
                    ? "sr-btn sr-btn-active"
                    : "sr-btn"
                }
                disabled={busy}
                onClick={() => switchForecastHorizon(months)}
              >
                {months}m forecast
              </button>
            ))}
          </div>
        ) : (
          <div className="sr-pill-group">
            {(["month", "product", "customer"] as const).map((g) => (
              <button
                key={g}
                type="button"
                className={
                  (data?.groupBy ?? "month") === g
                    ? "sr-btn sr-btn-active"
                    : "sr-btn"
                }
                disabled={busy}
                onClick={() => switchGroupBy(g)}
              >
                By {g}
              </button>
            ))}
          </div>
        )
      }
      footer={
        isForecast ? (
          <>
            <span>
              Monthly trend slope:{" "}
              {(data?.monthlySlope ?? 0) >= 0 ? "+" : ""}
              {formatMoney(data?.monthlySlope ?? 0, currency)}/mo
            </span>
            <span>Solid = historical | Dashed = projected</span>
          </>
        ) : (
          <>
            <span>
              Total orders: {data?.totalOrders ?? 0} | Units:{" "}
              {data?.totalUnits ?? 0}
            </span>
            <span>Live Neon revenue aggregation</span>
          </>
        )
      }
    >
      <div style={{ width: "100%", overflowX: "auto" }}>
        <svg
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          style={{ width: "100%", height: "auto", display: "block" }}
          role="img"
          aria-label={isForecast ? "Sales forecast chart" : "Sales revenue chart"}
        >
          {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
            const y = padTop + plotH - ratio * plotH;
            const val = maxValue * ratio;
            return (
              <g key={ratio}>
                <line
                  x1={padLeft}
                  y1={y}
                  x2={svgWidth - padRight}
                  y2={y}
                  stroke={tokens.grid}
                  strokeWidth={1}
                />
                <text
                  x={padLeft - 8}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="10"
                  fill={tokens.label}
                >
                  {val >= 1000 ? `${(val / 1000).toFixed(1)}k` : val.toFixed(0)}
                </text>
              </g>
            );
          })}

          {series.map((item, idx) => {
            const x = padLeft + idx * slotW + (slotW - barW) / 2;
            const barH = Math.max(2, (item.value / maxValue) * plotH);
            const y = padTop + plotH - barH;
            const shortLabel =
              item.label.length > 10 ? `${item.label.slice(0, 9)}..` : item.label;
            return (
              <g key={`${item.label}-${idx}`}>
                <rect
                  x={x}
                  y={y}
                  width={barW}
                  height={barH}
                  rx={4}
                  fill={item.projected ? tokens.forecast : tokens.accent}
                  fillOpacity={item.projected ? 0.45 : 0.9}
                  stroke={item.projected ? tokens.forecast : "none"}
                  strokeWidth={item.projected ? 1.5 : 0}
                  strokeDasharray={item.projected ? "4 2" : undefined}
                >
                  <title>
                    {`${item.label}: ${formatMoney(item.value, currency)} (${item.meta})`}
                  </title>
                </rect>
                <text
                  x={x + barW / 2}
                  y={svgHeight - 18}
                  textAnchor="middle"
                  fontSize="10"
                  fill={tokens.label}
                >
                  {shortLabel}
                </text>
              </g>
            );
          })}

          {series.length > 1 ? (
            <polyline
              fill="none"
              stroke={isForecast ? tokens.forecast : tokens.accent}
              strokeWidth={1.75}
              strokeOpacity={0.65}
              points={linePoints}
            />
          ) : null}
        </svg>
      </div>
    </WidgetShell>
  );
}
