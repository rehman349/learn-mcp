import { useMemo, useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";

type GroupBy = "month" | "product" | "customer";
type OrderStatus = "completed" | "pending" | "cancelled";

type GroupRow = Record<string, string | number | boolean | null>;

interface SalesSummaryPayload {
  groupBy: GroupBy;
  status: OrderStatus;
  startDate: string | null;
  endDate: string | null;
  totals: {
    orderCount: number;
    unitsSold: number;
    revenue: number;
  };
  groupCount: number;
  groups: GroupRow[];
  currency?: string;
}

interface SalesSummaryArgs {
  groupBy?: GroupBy;
  status?: OrderStatus;
  startDate?: string;
  endDate?: string;
  limit?: number;
}

interface ChartPoint {
  key: string;
  label: string;
  axisLabel: string;
  sublabel: string;
  revenue: number;
  orderCount: number;
  unitsSold: number;
}

const GROUP_OPTIONS: readonly GroupBy[] = ["month", "product", "customer"];
const STATUS_OPTIONS: readonly OrderStatus[] = [
  "completed",
  "pending",
  "cancelled",
];

function compactAxisLabel(raw: string, maxLen: number): string {
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
}

function formatCompactMoney(amount: number, currency: string): string {
  if (amount >= 1_000_000) {
    return `${currency} ${(amount / 1_000_000).toFixed(1)}M`;
  }
  if (amount >= 1_000) {
    return `${currency} ${(amount / 1_000).toFixed(1)}k`;
  }
  return `${currency} ${Math.round(amount)}`;
}

function extractPoint(
  row: GroupRow,
  groupBy: GroupBy,
  index: number,
): ChartPoint {
  const revenue = Number(row.revenue ?? 0);
  const orderCount = Number(row.order_count ?? 0);
  const unitsSold = Number(row.units_sold ?? 0);

  if (groupBy === "month") {
    const month = String(row.month ?? `Period ${index + 1}`);
    return {
      key: month,
      label: month,
      axisLabel: month,
      sublabel: `${orderCount} order(s) · ${unitsSold} unit(s)`,
      revenue,
      orderCount,
      unitsSold,
    };
  }
  if (groupBy === "product") {
    const name = String(row.product_name ?? row.sku ?? `Product ${index + 1}`);
    const sku = String(row.sku ?? "");
    const category = String(row.category_name ?? "");
    return {
      key: String(row.product_id ?? `${sku}-${index}`),
      label: name,
      axisLabel: compactAxisLabel(sku || name, 11),
      sublabel: [sku, category, `${unitsSold} unit(s)`].filter(Boolean).join(" · "),
      revenue,
      orderCount,
      unitsSold,
    };
  }
  const customerName = String(row.customer_name ?? `Customer ${index + 1}`);
  const city = String(row.city ?? "");
  return {
    key: String(row.customer_id ?? `${customerName}-${index}`),
    label: customerName,
    axisLabel: compactAxisLabel(customerName, 11),
    sublabel: [city, `${orderCount} order(s)`, `${unitsSold} unit(s)`]
      .filter(Boolean)
      .join(" · "),
    revenue,
    orderCount,
    unitsSold,
  };
}

function roundedTopBarPath(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): string {
  const r = Math.min(radius, width / 2, height);
  if (height <= 0) {
    return `M ${x} ${y} H ${x + width} V ${y} H ${x} Z`;
  }
  return [
    `M ${x} ${y + height}`,
    `V ${y + r}`,
    `Q ${x} ${y} ${x + r} ${y}`,
    `H ${x + width - r}`,
    `Q ${x + width} ${y} ${x + width} ${y + r}`,
    `V ${y + height}`,
    "Z",
  ].join(" ");
}

export function SalesChartApp() {
  const {
    isConnected,
    connectionError,
    data,
    toolArgs,
    toolError,
    isLoadingTool,
    isCancelled,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<SalesSummaryPayload, SalesSummaryArgs>(
    "StockroomSalesChart",
  );

  const [isUpdating, setIsUpdating] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const currency = data?.currency ?? "USD";
  const activeGroupBy = data?.groupBy ?? toolArgs?.groupBy ?? "month";
  const activeStatus = data?.status ?? toolArgs?.status ?? "completed";

  const points = useMemo(() => {
    if (!data) return [];
    return data.groups.map((row, idx) => extractPoint(row, data.groupBy, idx));
  }, [data]);

  const maxRevenue = useMemo(() => {
    if (points.length === 0) return 1;
    const peak = Math.max(...points.map((p) => p.revenue));
    return peak > 0 ? peak : 1;
  }, [points]);

  const topPerformer = useMemo(() => {
    if (points.length === 0) return null;
    return points.reduce((best, current) =>
      current.revenue > best.revenue ? current : best,
    );
  }, [points]);

  const focusedPoint = useMemo(() => {
    if (!activeKey) return topPerformer;
    return points.find((p) => p.key === activeKey) ?? topPerformer;
  }, [activeKey, points, topPerformer]);

  async function refreshSummary(nextGroupBy: GroupBy, nextStatus: OrderStatus) {
    setIsUpdating(true);
    setToolError(null);
    const args: Record<string, unknown> = {
      groupBy: nextGroupBy,
      status: nextStatus,
    };
    const startDate = data?.startDate ?? toolArgs?.startDate;
    const endDate = data?.endDate ?? toolArgs?.endDate;
    if (startDate) args.startDate = startDate;
    if (endDate) args.endDate = endDate;
    if (toolArgs?.limit) args.limit = toolArgs.limit;

    const outcome = await invokeTool<SalesSummaryPayload>(
      "get_sales_summary",
      args,
    );
    setIsUpdating(false);
    if (!outcome.ok) {
      setToolError(outcome.message);
      return;
    }
    setActiveKey(null);
    setData(outcome.data);
  }

  const shellStyle = {
    paddingTop: `${safeAreaInsets.top}px`,
    paddingRight: `${safeAreaInsets.right}px`,
    paddingBottom: `${safeAreaInsets.bottom}px`,
    paddingLeft: `${safeAreaInsets.left}px`,
  };

  if (connectionError) {
    return (
      <main style={shellStyle}>
        <section className="sr-shell" role="alert">
          <div className="sr-title-row">
            <span className="sr-micro-badge">Stockroom</span>
            <h1 className="sr-title">Unable to connect Sales Chart</h1>
          </div>
          <p className="sr-subtitle">{connectionError}</p>
        </section>
      </main>
    );
  }

  const dateWindow =
    data?.startDate || data?.endDate
      ? `${data.startDate ?? "start"} to ${data.endDate ?? "present"}`
      : "All recorded dates";

  const svgWidth = 660;
  const svgHeight = 232;
  const padLeft = 76;
  const padRight = 14;
  const padTop = 12;
  const padBottom = 34;
  const plotWidth = svgWidth - padLeft - padRight;
  const plotHeight = svgHeight - padTop - padBottom;
  const gridTicks = [0, 0.25, 0.5, 0.75, 1];
  const slotWidth = points.length > 0 ? plotWidth / points.length : plotWidth;
  const barWidth = Math.max(14, Math.min(44, slotWidth * 0.56));

  return (
    <main style={shellStyle}>
      <section className="sr-shell" aria-busy={isLoadingTool || isUpdating}>
        <header className="sr-header">
          <div>
            <div className="sr-title-row">
              <span className="sr-micro-badge">Stockroom</span>
              <h1 className="sr-title">Sales Summary</h1>
            </div>
            <p className="sr-subtitle">
              {isCancelled
                ? "Sales summary cancelled."
                : `${dateWindow} · Grouped by ${activeGroupBy}`}
            </p>
          </div>

          <div className="sr-controls">
            <div
              className="sr-segmented"
              role="group"
              aria-label="Group revenue by dimension"
            >
              {GROUP_OPTIONS.map((dim) => (
                <button
                  key={dim}
                  type="button"
                  className="sr-segmented-btn"
                  aria-pressed={activeGroupBy === dim}
                  disabled={!isConnected || isUpdating}
                  onClick={() => void refreshSummary(dim, activeStatus)}
                >
                  {dim.charAt(0).toUpperCase() + dim.slice(1)}
                </button>
              ))}
            </div>

            <label htmlFor="sales-status-filter" className="sr-sr-only">
              Order status filter
            </label>
            <select
              id="sales-status-filter"
              className="sr-select"
              value={activeStatus}
              disabled={!isConnected || isUpdating}
              onChange={(ev) =>
                void refreshSummary(
                  activeGroupBy,
                  ev.target.value as OrderStatus,
                )
              }
            >
              {STATUS_OPTIONS.map((statusOption) => (
                <option key={statusOption} value={statusOption}>
                  {statusOption.charAt(0).toUpperCase() + statusOption.slice(1)}
                </option>
              ))}
            </select>
          </div>
        </header>

        {toolError ? (
          <div className="sr-banner sr-banner-error" role="alert">
            {toolError}
          </div>
        ) : null}

        {!data && (isLoadingTool || !isConnected) ? (
          <div className="sr-empty" role="status" aria-live="polite">
            Loading sales summary from Stockroom...
          </div>
        ) : data ? (
          <>
            <div className="sr-kpi-grid" aria-label="Sales KPI totals">
              <div className="sr-kpi">
                <p className="sr-kpi-label">Total Revenue</p>
                <p className="sr-kpi-value sr-num">
                  {formatMoney(data.totals.revenue, currency)}
                </p>
                <p className="sr-kpi-sub">{activeStatus} orders</p>
              </div>
              <div className="sr-kpi">
                <p className="sr-kpi-label">Orders</p>
                <p className="sr-kpi-value sr-num">{data.totals.orderCount}</p>
                <p className="sr-kpi-sub sr-num">
                  {data.totals.unitsSold} units sold
                </p>
              </div>
              <div className="sr-kpi">
                <p className="sr-kpi-label">Top Performer</p>
                <p
                  className="sr-kpi-value"
                  style={{ fontSize: "15px", lineHeight: 1.35 }}
                >
                  {topPerformer ? topPerformer.label : "No data"}
                </p>
                <p className="sr-kpi-sub sr-num">
                  {topPerformer
                    ? `${formatMoney(topPerformer.revenue, currency)} · ${topPerformer.unitsSold} units`
                    : `${data.totals.unitsSold} units`}
                </p>
              </div>
            </div>

            {points.length === 0 ? (
              <div className="sr-empty" role="status">
                No {activeStatus} sales recorded for the selected filters.
              </div>
            ) : (
              <div className="sr-chart-panel">
                <div className="sr-chart-readout" aria-live="polite">
                  {focusedPoint ? (
                    <>
                      <span>
                        <span
                          className="sr-pill sr-pill-strong"
                          style={{ marginRight: "8px" }}
                        >
                          {activeKey ? "Selected" : "Leading"}
                        </span>
                        <strong style={{ color: "var(--sr-ink)" }}>
                          {focusedPoint.label}
                        </strong>
                        <span
                          style={{
                            color: "var(--sr-muted)",
                            marginLeft: "8px",
                          }}
                        >
                          {focusedPoint.sublabel}
                        </span>
                      </span>
                      <span className="sr-num" style={{ fontWeight: 650 }}>
                        {formatMoney(focusedPoint.revenue, currency)}
                      </span>
                    </>
                  ) : null}
                </div>

                <svg
                  role="img"
                  aria-label={`Bar chart showing ${activeStatus} sales revenue grouped by ${activeGroupBy}`}
                  viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                  style={{
                    width: "100%",
                    height: "auto",
                    display: "block",
                    fontFamily: "var(--sr-font)",
                  }}
                >
                  <defs>
                    <linearGradient
                      id="sr-bar-grad"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="0%"
                        stopColor="var(--sr-chart-top)"
                        stopOpacity="0.96"
                      />
                      <stop
                        offset="100%"
                        stopColor="var(--sr-chart-bottom)"
                        stopOpacity="0.72"
                      />
                    </linearGradient>
                  </defs>

                  {gridTicks.map((ratio) => {
                    const y = padTop + plotHeight * (1 - ratio);
                    const tickValue = maxRevenue * ratio;
                    return (
                      <g key={ratio}>
                        <line
                          x1={padLeft}
                          y1={y}
                          x2={svgWidth - padRight}
                          y2={y}
                          stroke="var(--sr-chart-grid)"
                          strokeWidth="1"
                          strokeDasharray={ratio === 0 ? undefined : "3 3"}
                        />
                        <text
                          x={padLeft - 8}
                          y={y + 3.5}
                          textAnchor="end"
                          fill="var(--sr-subtle)"
                          fontSize="10.5"
                          style={{ fontVariantNumeric: "tabular-nums" }}
                        >
                          {formatCompactMoney(tickValue, currency)}
                        </text>
                      </g>
                    );
                  })}

                  {points.map((point, index) => {
                    const barHeight = Math.max(
                      4,
                      (point.revenue / maxRevenue) * plotHeight,
                    );
                    const centerX = padLeft + slotWidth * (index + 0.5);
                    const x = centerX - barWidth / 2;
                    const y = padTop + plotHeight - barHeight;
                    const isActive = activeKey === point.key;
                    const isDimmed = activeKey !== null && !isActive;

                    return (
                      <g
                        key={point.key}
                        style={{
                          cursor: "pointer",
                          transition: "opacity 140ms ease",
                        }}
                        opacity={isDimmed ? 0.42 : 1}
                        tabIndex={0}
                        role="button"
                        aria-pressed={isActive}
                        aria-label={`${point.label}: ${formatMoney(point.revenue, currency)}, ${point.sublabel}`}
                        onMouseEnter={() => setActiveKey(point.key)}
                        onMouseLeave={() => setActiveKey(null)}
                        onFocus={() => setActiveKey(point.key)}
                        onClick={() =>
                          setActiveKey((prev) =>
                            prev === point.key ? null : point.key,
                          )
                        }
                        onKeyDown={(ev) => {
                          if (ev.key === "Enter" || ev.key === " ") {
                            ev.preventDefault();
                            setActiveKey((prev) =>
                              prev === point.key ? null : point.key,
                            );
                          }
                        }}
                      >
                        <title>
                          {`${point.label} — ${formatMoney(point.revenue, currency)} (${point.sublabel})`}
                        </title>
                        <rect
                          x={padLeft + slotWidth * index}
                          y={padTop}
                          width={slotWidth}
                          height={plotHeight}
                          fill="transparent"
                        />
                        <path
                          d={roundedTopBarPath(x, y, barWidth, barHeight, 6)}
                          fill="url(#sr-bar-grad)"
                          stroke={isActive ? "var(--sr-ink)" : "none"}
                          strokeWidth={isActive ? 1.25 : 0}
                        />
                        <text
                          x={centerX}
                          y={svgHeight - 12}
                          textAnchor="middle"
                          fill={isActive ? "var(--sr-ink)" : "var(--sr-muted)"}
                          fontSize="10.5"
                          fontWeight={isActive ? 650 : 500}
                        >
                          {point.axisLabel}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}

            <footer className="sr-footer">
              <span>
                Showing {data.groupCount} group(s) · Hover or focus a bar to
                inspect revenue
              </span>
              <span className="sr-pill sr-num">{currency}</span>
            </footer>
          </>
        ) : null}
      </section>
    </main>
  );
}
