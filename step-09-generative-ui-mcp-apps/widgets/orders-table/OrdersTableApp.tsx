import { Fragment, useEffect, useMemo, useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";

type OrderStatus = "completed" | "pending" | "cancelled";
type StatusFilter = "all" | OrderStatus;

interface OrderSummaryItem {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  totalUnits: number;
  orderTotal: number;
}

interface ListOrdersPayload {
  orders: OrderSummaryItem[];
  returnedCount: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  currency?: string;
  appliedStatus?: StatusFilter;
  truncated?: boolean;
}

interface OrderDetailLine {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface OrderDetailPayload {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  totalUnits: number;
  orderTotal: number;
  currency?: string;
  items: OrderDetailLine[];
}

interface ListOrdersArgs {
  startDate?: string;
  endDate?: string;
  customerId?: string;
  customerName?: string;
  productId?: string;
  sku?: string;
  status?: OrderStatus;
  limit?: number;
}

const STATUS_OPTIONS: readonly StatusFilter[] = [
  "all",
  "completed",
  "pending",
  "cancelled",
];

function ChevronIcon({ open }: { open: boolean }) {
  return (
    <svg
      className={`sr-chevron${open ? " sr-chevron-open" : ""}`}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ArrowRightIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8H12.5M12.5 8L8.5 4M12.5 8L8.5 12"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function OrdersTableApp() {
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
  } = useStockroomApp<ListOrdersPayload, ListOrdersArgs>("StockroomOrdersTable");

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [isUpdating, setIsUpdating] = useState(false);
  const [pageIndex, setPageIndex] = useState(1);
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<
    Record<string, OrderDetailPayload>
  >({});
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (data?.appliedStatus) {
      setStatusFilter(data.appliedStatus);
    } else if (toolArgs?.status) {
      setStatusFilter(toolArgs.status);
    }
  }, [data?.appliedStatus, toolArgs?.status]);

  const currency = data?.currency ?? "USD";

  const pageStats = useMemo(() => {
    const orders = data?.orders ?? [];
    let volume = 0;
    let totalLines = 0;
    for (const o of orders) {
      volume += o.orderTotal;
      totalLines += o.itemCount;
    }
    return {
      count: orders.length,
      volume: Number(volume.toFixed(2)),
      totalLines,
    };
  }, [data?.orders]);

  async function fetchOrders(nextStatus: StatusFilter, cursor?: string) {
    setIsUpdating(true);
    setToolError(null);
    const baseArgs: Record<string, unknown> = {};
    if (toolArgs?.startDate) baseArgs.startDate = toolArgs.startDate;
    if (toolArgs?.endDate) baseArgs.endDate = toolArgs.endDate;
    if (toolArgs?.customerId) baseArgs.customerId = toolArgs.customerId;
    if (toolArgs?.customerName) baseArgs.customerName = toolArgs.customerName;
    if (toolArgs?.productId) baseArgs.productId = toolArgs.productId;
    if (toolArgs?.sku) baseArgs.sku = toolArgs.sku;
    if (toolArgs?.limit) baseArgs.limit = toolArgs.limit;
    if (nextStatus !== "all") baseArgs.status = nextStatus;
    if (cursor) baseArgs.cursor = cursor;

    const outcome = await invokeTool<ListOrdersPayload>("list_orders", baseArgs);
    setIsUpdating(false);
    if (!outcome.ok) {
      setToolError(outcome.message);
      return;
    }
    setData(outcome.data);
    setExpandedOrderId(null);
    if (!cursor) {
      setPageIndex(1);
    } else {
      setPageIndex((p) => p + 1);
    }
  }

  async function toggleOrderRow(orderId: string) {
    if (expandedOrderId === orderId) {
      setExpandedOrderId(null);
      return;
    }
    setExpandedOrderId(orderId);
    if (detailCache[orderId]) {
      return;
    }
    setLoadingDetailId(orderId);
    setDetailErrors((prev) => {
      const next = { ...prev };
      delete next[orderId];
      return next;
    });
    const outcome = await invokeTool<OrderDetailPayload>("get_order", {
      orderId,
    });
    setLoadingDetailId(null);
    if (!outcome.ok) {
      setDetailErrors((prev) => ({ ...prev, [orderId]: outcome.message }));
      return;
    }
    setDetailCache((prev) => ({ ...prev, [orderId]: outcome.data }));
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
            <h1 className="sr-title">Unable to connect Orders view</h1>
          </div>
          <p className="sr-subtitle">{connectionError}</p>
        </section>
      </main>
    );
  }

  return (
    <main style={shellStyle}>
      <section className="sr-shell" aria-busy={isLoadingTool || isUpdating}>
        <header className="sr-header">
          <div>
            <div className="sr-title-row">
              <span className="sr-micro-badge">Stockroom</span>
              <h1 className="sr-title">Company Orders</h1>
            </div>
            <p className="sr-subtitle">
              {data
                ? `Page ${pageIndex} · ${currency} ledger`
                : isCancelled
                  ? "Order lookup cancelled."
                  : "Loading company orders..."}
            </p>
          </div>
          <div
            className="sr-segmented"
            role="group"
            aria-label="Filter orders by status"
          >
            {STATUS_OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                className="sr-segmented-btn"
                aria-pressed={statusFilter === option}
                disabled={!isConnected || isUpdating}
                onClick={() => {
                  setStatusFilter(option);
                  void fetchOrders(option);
                }}
              >
                {option.charAt(0).toUpperCase() + option.slice(1)}
              </button>
            ))}
          </div>
        </header>

        {toolError ? (
          <div className="sr-banner sr-banner-error" role="alert">
            {toolError}
          </div>
        ) : null}

        {data?.truncated ? (
          <div className="sr-banner" role="status">
            Payload size cap reached; showing the leading orders in this page.
          </div>
        ) : null}

        {!data && (isLoadingTool || !isConnected) ? (
          <div className="sr-empty" role="status" aria-live="polite">
            Waiting for company orders from Stockroom...
          </div>
        ) : data ? (
          <>
            <div className="sr-kpi-grid" aria-label="Current page summary">
              <div className="sr-kpi">
                <p className="sr-kpi-label">Orders</p>
                <p className="sr-kpi-value sr-num">{pageStats.count}</p>
              </div>
              <div className="sr-kpi">
                <p className="sr-kpi-label">Page Volume</p>
                <p className="sr-kpi-value sr-num">
                  {formatMoney(pageStats.volume, currency)}
                </p>
              </div>
              <div className="sr-kpi">
                <p className="sr-kpi-label">Total Lines</p>
                <p className="sr-kpi-value sr-num">{pageStats.totalLines}</p>
              </div>
            </div>

            {data.orders.length === 0 ? (
              <div className="sr-empty" role="status">
                No {statusFilter === "all" ? "" : `${statusFilter} `}orders
                match the current filters.
              </div>
            ) : (
              <div className="sr-table-viewport">
                <table className="sr-table" aria-label="Company orders">
                  <thead>
                    <tr>
                      <th scope="col">Order</th>
                      <th scope="col">Date</th>
                      <th scope="col">Customer</th>
                      <th scope="col">Status</th>
                      <th scope="col" className="sr-align-right">
                        Lines
                      </th>
                      <th scope="col" className="sr-align-right">
                        Amount
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.orders.map((order) => {
                      const isExpanded = expandedOrderId === order.orderId;
                      const detail = detailCache[order.orderId];
                      const detailError = detailErrors[order.orderId];
                      const isLoadingDetail = loadingDetailId === order.orderId;
                      return (
                        <Fragment key={order.orderId}>
                          <tr
                            className={`sr-table-row${isExpanded ? " sr-table-row-open" : ""}`}
                            onClick={() => void toggleOrderRow(order.orderId)}
                          >
                            <td className="sr-col-nowrap">
                              <button
                                type="button"
                                className="sr-row-toggle"
                                aria-expanded={isExpanded}
                                aria-controls={`order-detail-${order.orderId}`}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  void toggleOrderRow(order.orderId);
                                }}
                              >
                                <ChevronIcon open={isExpanded} />
                                <span
                                  className="sr-id-pill"
                                  title={order.orderId}
                                >
                                  {order.orderId}
                                </span>
                              </button>
                            </td>
                            <td className="sr-col-date sr-num">
                              {order.orderDate}
                            </td>
                            <td>
                              <div style={{ fontWeight: 600 }}>
                                {order.customerName}
                              </div>
                              <div
                                style={{
                                  fontSize: "11.5px",
                                  color: "var(--sr-muted)",
                                }}
                              >
                                {order.customerCity}
                              </div>
                            </td>
                            <td className="sr-col-nowrap">
                              <span
                                className={`sr-badge sr-badge-${order.status}`}
                              >
                                <span
                                  className="sr-badge-dot"
                                  aria-hidden="true"
                                />
                                {order.status}
                              </span>
                            </td>
                            <td className="sr-align-right sr-col-nowrap sr-num">
                              {order.itemCount}
                            </td>
                            <td
                              className="sr-align-right sr-col-nowrap sr-num"
                              style={{ fontWeight: 650 }}
                            >
                              {formatMoney(order.orderTotal, currency)}
                            </td>
                          </tr>
                          {isExpanded ? (
                            <tr
                              id={`order-detail-${order.orderId}`}
                              className="sr-table-detail"
                            >
                              <td colSpan={6}>
                                <div className="sr-drawer">
                                  {isLoadingDetail ? (
                                    <div role="status" aria-live="polite">
                                      Loading line items for{" "}
                                      <span className="sr-mono">
                                        {order.orderId}
                                      </span>
                                      ...
                                    </div>
                                  ) : detailError ? (
                                    <div
                                      className="sr-banner sr-banner-error"
                                      style={{ marginBottom: 0 }}
                                      role="alert"
                                    >
                                      {detailError}
                                    </div>
                                  ) : detail ? (
                                    <div>
                                      <div className="sr-drawer-head">
                                        <span>
                                          <strong
                                            style={{ color: "var(--sr-ink)" }}
                                          >
                                            {detail.customerName}
                                          </strong>{" "}
                                          · {detail.customerCity}
                                        </span>
                                        <span className="sr-pill sr-num">
                                          {detail.totalUnits} unit(s)
                                        </span>
                                      </div>
                                      <div
                                        role="table"
                                        aria-label={`Line items for ${order.orderId}`}
                                      >
                                        <div
                                          role="row"
                                          className="sr-subtable-grid sr-subtable-head"
                                        >
                                          <div role="columnheader">SKU</div>
                                          <div role="columnheader">Product</div>
                                          <div
                                            role="columnheader"
                                            className="sr-align-right"
                                          >
                                            Qty
                                          </div>
                                          <div
                                            role="columnheader"
                                            className="sr-align-right"
                                          >
                                            Unit Price
                                          </div>
                                          <div
                                            role="columnheader"
                                            className="sr-align-right"
                                          >
                                            Total
                                          </div>
                                        </div>
                                        {detail.items.map((line) => (
                                          <div
                                            key={line.productId}
                                            role="row"
                                            className="sr-subtable-grid sr-subtable-row"
                                          >
                                            <div role="cell">
                                              <span
                                                className="sr-id-pill"
                                                title={line.sku}
                                              >
                                                {line.sku}
                                              </span>
                                            </div>
                                            <div role="cell">
                                              {line.productName}
                                            </div>
                                            <div
                                              role="cell"
                                              className="sr-align-right sr-num"
                                            >
                                              {line.quantity}
                                            </div>
                                            <div
                                              role="cell"
                                              className="sr-align-right sr-num"
                                            >
                                              {formatMoney(
                                                line.unitPrice,
                                                detail.currency ?? currency,
                                              )}
                                            </div>
                                            <div
                                              role="cell"
                                              className="sr-align-right sr-num"
                                              style={{ fontWeight: 600 }}
                                            >
                                              {formatMoney(
                                                line.lineTotal,
                                                detail.currency ?? currency,
                                              )}
                                            </div>
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  ) : null}
                                </div>
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <footer className="sr-footer">
              <span className="sr-num">
                Showing {pageStats.count} order{pageStats.count === 1 ? "" : "s"} · Click any row for items
              </span>
              <div className="sr-controls">
                {pageIndex > 1 ? (
                  <button
                    type="button"
                    className="sr-btn"
                    disabled={isUpdating}
                    onClick={() => void fetchOrders(statusFilter)}
                  >
                    First page
                  </button>
                ) : null}
                <button
                  type="button"
                  className="sr-btn sr-btn-primary"
                  disabled={!data.hasMore || !data.nextCursor || isUpdating}
                  onClick={() => {
                    if (data.nextCursor) {
                      void fetchOrders(statusFilter, data.nextCursor);
                    }
                  }}
                >
                  <span>{isUpdating ? "Loading..." : "Next page"}</span>
                  {!isUpdating ? <ArrowRightIcon /> : null}
                </button>
              </div>
            </footer>
          </>
        ) : null}
      </section>
    </main>
  );
}
