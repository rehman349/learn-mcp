import { useMemo, useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import { badgeClassForTone, statusTone } from "./shared/theme";

interface OrderSummary {
  orderId: string;
  orderDate: string;
  status: "completed" | "pending" | "cancelled";
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  totalUnits: number;
  orderTotal: number;
}

interface OrderDetailPayload {
  orderId: string;
  orderDate: string;
  status: string;
  customerName: string;
  customerCity: string;
  orderTotal: number;
  currency?: string;
  items: Array<{
    productId: string;
    sku: string;
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
}

interface CustomerRow {
  customerId: string;
  customerName: string;
  city: string;
  orderCount: number;
  completedRevenue: number;
  lastOrderDate: string | null;
}

interface ProductRankRow {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  unitsSold: number;
  orderCount: number;
  totalRevenue: number;
}

interface FailedImportRow {
  rowNumber: number;
  reason: string;
  rawSummary: string;
}

interface DataTablePayload {
  tableType?: "orders" | "customers" | "products" | "import_errors";
  currency?: string;
  orders?: OrderSummary[];
  customers?: CustomerRow[];
  products?: ProductRankRow[];
  failedRowSamples?: FailedImportRow[];
  hasMore?: boolean;
  nextCursor?: string | null;
  appliedStatus?: string;
  returnedCount?: number;
}

type SortDirection = "asc" | "desc";

export function DataTable() {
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
  } = useStockroomApp<DataTablePayload>("stockroom-data-table");

  const [searchQuery, setSearchQuery] = useState("");
  const [sortColumn, setSortColumn] = useState<string>("primary");
  const [sortDir, setSortDir] = useState<SortDirection>("desc");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [busyAction, setBusyAction] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetailPayload | null>(
    null,
  );

  const currency = data?.currency ?? "USD";

  const mode: "orders" | "customers" | "products" | "import_errors" =
    data?.tableType ??
    (Array.isArray(data?.customers)
      ? "customers"
      : Array.isArray(data?.products)
        ? "products"
        : Array.isArray(data?.failedRowSamples)
          ? "import_errors"
          : "orders");

  function toggleSort(col: string) {
    if (sortColumn === col) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortColumn(col);
      setSortDir("desc");
    }
  }

  async function applyServerOrderFilter(nextStatus: string) {
    setStatusFilter(nextStatus);
    setSelectedOrder(null);
    setBusyAction(true);
    const nextArgs: Record<string, unknown> = { ...(toolArgs ?? {}) };
    delete nextArgs.cursor;
    if (nextStatus === "all") {
      delete nextArgs.status;
    } else {
      nextArgs.status = nextStatus;
    }
    const res = await invokeTool<DataTablePayload>("list_orders", nextArgs);
    setBusyAction(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  async function loadNextOrdersPage() {
    if (!data?.nextCursor) {
      return;
    }
    setBusyAction(true);
    const res = await invokeTool<DataTablePayload>("list_orders", {
      ...(toolArgs ?? {}),
      cursor: data.nextCursor,
    });
    setBusyAction(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  async function inspectOrder(orderId: string) {
    setBusyAction(true);
    const res = await invokeTool<OrderDetailPayload>("get_order", { orderId });
    setBusyAction(false);
    if (res.ok) {
      setToolError(null);
      setSelectedOrder(res.data);
    } else {
      setToolError(res.message);
    }
  }

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredOrders = useMemo(() => {
    const list = data?.orders ?? [];
    const filtered = normalizedQuery
      ? list.filter(
          (o) =>
            o.orderId.toLowerCase().includes(normalizedQuery) ||
            o.customerName.toLowerCase().includes(normalizedQuery) ||
            o.customerCity.toLowerCase().includes(normalizedQuery) ||
            o.status.toLowerCase().includes(normalizedQuery),
        )
      : [...list];

    filtered.sort((a, b) => {
      let cmp = 0;
      if (sortColumn === "customer") {
        cmp = a.customerName.localeCompare(b.customerName);
      } else if (sortColumn === "total") {
        cmp = a.orderTotal - b.orderTotal;
      } else if (sortColumn === "status") {
        cmp = a.status.localeCompare(b.status);
      } else {
        cmp = a.orderDate.localeCompare(b.orderDate);
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return filtered;
  }, [data?.orders, normalizedQuery, sortColumn, sortDir]);

  const filteredCustomers = useMemo(() => {
    const list = data?.customers ?? [];
    const filtered = normalizedQuery
      ? list.filter(
          (c) =>
            c.customerName.toLowerCase().includes(normalizedQuery) ||
            c.city.toLowerCase().includes(normalizedQuery) ||
            c.customerId.toLowerCase().includes(normalizedQuery),
        )
      : [...list];
    filtered.sort((a, b) => {
      let cmp = 0;
      if (sortColumn === "name") {
        cmp = a.customerName.localeCompare(b.customerName);
      } else if (sortColumn === "orders") {
        cmp = a.orderCount - b.orderCount;
      } else {
        cmp = a.completedRevenue - b.completedRevenue;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return filtered;
  }, [data?.customers, normalizedQuery, sortColumn, sortDir]);

  const filteredProducts = useMemo(() => {
    const list = data?.products ?? [];
    const filtered = normalizedQuery
      ? list.filter(
          (p) =>
            p.productName.toLowerCase().includes(normalizedQuery) ||
            p.sku.toLowerCase().includes(normalizedQuery) ||
            p.categoryName.toLowerCase().includes(normalizedQuery),
        )
      : [...list];
    filtered.sort((a, b) => {
      let cmp = 0;
      if (sortColumn === "name") {
        cmp = a.productName.localeCompare(b.productName);
      } else if (sortColumn === "units") {
        cmp = a.unitsSold - b.unitsSold;
      } else {
        cmp = a.totalRevenue - b.totalRevenue;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return filtered;
  }, [data?.products, normalizedQuery, sortColumn, sortDir]);

  const failedRows = data?.failedRowSamples ?? [];

  const titleByMode = {
    orders: "Company Orders",
    customers: "Company Customers",
    products: "Top Products",
    import_errors: "Bulk Import Failed Rows",
  } as const;

  const rowCount =
    mode === "orders"
      ? filteredOrders.length
      : mode === "customers"
        ? filteredCustomers.length
        : mode === "products"
          ? filteredProducts.length
          : failedRows.length;

  return (
    <WidgetShell
      title={titleByMode[mode]}
      subtitle="Sortable, filterable company view from Neon"
      badge={{ label: `${rowCount} row(s)`, tone: "accent" }}
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !data}
      emptyState="No tabular records returned for this request."
      safeAreaInsets={safeAreaInsets}
      footer={
        mode === "orders" && data?.hasMore ? (
          <>
            <span>More orders available for this company</span>
            <button
              type="button"
              className="sr-btn"
              onClick={loadNextOrdersPage}
              disabled={busyAction}
            >
              Next Page
            </button>
          </>
        ) : (
          <>
            <span>All values rendered as escaped plain text</span>
            <span>Currency: {currency}</span>
          </>
        )
      }
    >
      <div className="sr-toolbar">
        <input
          type="search"
          className="sr-input"
          placeholder="Filter visible rows..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          aria-label="Filter visible rows"
        />

        {mode === "orders" ? (
          <div className="sr-pill-group">
            {(["all", "completed", "pending", "cancelled"] as const).map(
              (st) => {
                const active =
                  (data?.appliedStatus ?? statusFilter) === st;
                return (
                  <button
                    key={st}
                    type="button"
                    className={active ? "sr-btn sr-btn-active" : "sr-btn"}
                    disabled={busyAction}
                    onClick={() => applyServerOrderFilter(st)}
                  >
                    {st}
                  </button>
                );
              },
            )}
          </div>
        ) : null}
      </div>

      {mode === "orders" ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>Order ID</th>
                <th
                  className="sr-sortable"
                  onClick={() => toggleSort("primary")}
                >
                  Date
                </th>
                <th
                  className="sr-sortable"
                  onClick={() => toggleSort("customer")}
                >
                  Customer
                </th>
                <th
                  className="sr-sortable"
                  onClick={() => toggleSort("status")}
                >
                  Status
                </th>
                <th className="sr-num">Units</th>
                <th
                  className="sr-num sr-sortable"
                  onClick={() => toggleSort("total")}
                >
                  Total
                </th>
                <th className="sr-num">Inspect</th>
              </tr>
            </thead>
            <tbody>
              {filteredOrders.length === 0 ? (
                <tr>
                  <td colSpan={7} className="sr-empty">
                    No orders match the current filter.
                  </td>
                </tr>
              ) : (
                filteredOrders.map((o) => (
                  <tr key={o.orderId}>
                    <td className="sr-mono">{o.orderId}</td>
                    <td>{o.orderDate}</td>
                    <td>
                      <div>{o.customerName}</div>
                      <div className="sr-kpi-meta">{o.customerCity}</div>
                    </td>
                    <td>
                      <span className={badgeClassForTone(statusTone(o.status))}>
                        {o.status}
                      </span>
                    </td>
                    <td className="sr-num">{o.totalUnits}</td>
                    <td className="sr-num">
                      {formatMoney(o.orderTotal, currency)}
                    </td>
                    <td className="sr-num">
                      <button
                        type="button"
                        className="sr-btn"
                        disabled={busyAction}
                        onClick={() => inspectOrder(o.orderId)}
                      >
                        Details
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : null}

      {mode === "customers" ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>Customer ID</th>
                <th className="sr-sortable" onClick={() => toggleSort("name")}>
                  Customer Name
                </th>
                <th>City</th>
                <th
                  className="sr-num sr-sortable"
                  onClick={() => toggleSort("orders")}
                >
                  Orders
                </th>
                <th
                  className="sr-num sr-sortable"
                  onClick={() => toggleSort("primary")}
                >
                  Completed Spend
                </th>
                <th>Last Order</th>
              </tr>
            </thead>
            <tbody>
              {filteredCustomers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="sr-empty">
                    No customers match the current filter.
                  </td>
                </tr>
              ) : (
                filteredCustomers.map((c) => (
                  <tr key={c.customerId}>
                    <td className="sr-mono">{c.customerId}</td>
                    <td>{c.customerName}</td>
                    <td>{c.city}</td>
                    <td className="sr-num">{c.orderCount}</td>
                    <td className="sr-num">
                      {formatMoney(c.completedRevenue, currency)}
                    </td>
                    <td>{c.lastOrderDate ?? "None"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : null}

      {mode === "products" ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>SKU</th>
                <th className="sr-sortable" onClick={() => toggleSort("name")}>
                  Product
                </th>
                <th>Category</th>
                <th
                  className="sr-num sr-sortable"
                  onClick={() => toggleSort("units")}
                >
                  Units Sold
                </th>
                <th className="sr-num">Orders</th>
                <th
                  className="sr-num sr-sortable"
                  onClick={() => toggleSort("primary")}
                >
                  Revenue
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredProducts.length === 0 ? (
                <tr>
                  <td colSpan={6} className="sr-empty">
                    No products match the current filter.
                  </td>
                </tr>
              ) : (
                filteredProducts.map((p) => (
                  <tr key={p.productId}>
                    <td className="sr-mono">{p.sku}</td>
                    <td>{p.productName}</td>
                    <td>{p.categoryName}</td>
                    <td className="sr-num">{p.unitsSold}</td>
                    <td className="sr-num">{p.orderCount}</td>
                    <td className="sr-num">
                      {formatMoney(p.totalRevenue, currency)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : null}

      {mode === "import_errors" ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>Row</th>
                <th>Reason</th>
                <th>Raw Input</th>
              </tr>
            </thead>
            <tbody>
              {failedRows.map((r) => (
                <tr key={r.rowNumber}>
                  <td className="sr-mono">{r.rowNumber}</td>
                  <td>{r.reason}</td>
                  <td className="sr-mono">{r.rawSummary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {selectedOrder ? (
        <div style={{ marginTop: 14 }}>
          <div className="sr-toolbar">
            <h2 className="sr-section-title" style={{ margin: 0 }}>
              Order Detail: {selectedOrder.orderId} ({selectedOrder.customerName})
            </h2>
            <button
              type="button"
              className="sr-btn"
              onClick={() => setSelectedOrder(null)}
            >
              Close
            </button>
          </div>
          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product</th>
                  <th className="sr-num">Qty</th>
                  <th className="sr-num">Unit Price</th>
                  <th className="sr-num">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {selectedOrder.items.map((item) => (
                  <tr key={item.productId}>
                    <td className="sr-mono">{item.sku}</td>
                    <td>{item.productName}</td>
                    <td className="sr-num">{item.quantity}</td>
                    <td className="sr-num">
                      {formatMoney(item.unitPrice, currency)}
                    </td>
                    <td className="sr-num">
                      {formatMoney(item.lineTotal, currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </WidgetShell>
  );
}
