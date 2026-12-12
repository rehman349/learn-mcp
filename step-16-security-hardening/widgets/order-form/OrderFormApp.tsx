import { type FormEvent, useEffect, useMemo, useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";

type NewOrderStatus = "pending" | "completed";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
}

interface OrderFormInitPayload {
  currency: string;
  defaultOrderDate: string;
  selectedCustomerId: string | null;
  customers: CustomerOption[];
  products: ProductOption[];
  truncated?: boolean;
}

interface CreatedOrderReceipt {
  orderId: string;
  orderDate: string;
  status: NewOrderStatus;
  customerId: string;
  customerName: string;
  itemCount: number;
  totalUnits: number;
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

interface DraftLine {
  key: string;
  productId: string;
  quantity: string;
}

function PlusIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 3.5V12.5M3.5 8H12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CheckBadgeIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="10" cy="10" r="8.5" fill="var(--sr-ok-bg)" />
      <path
        d="M6.5 10.2L8.9 12.6L13.7 7.6"
        stroke="var(--sr-ok-ink)"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function OrderFormApp() {
  const {
    app,
    isConnected,
    connectionError,
    data,
    toolError,
    isLoadingTool,
    isCancelled,
    safeAreaInsets,
    setToolError,
    invokeTool,
  } = useStockroomApp<OrderFormInitPayload>("StockroomOrderForm");

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [status, setStatus] = useState<NewOrderStatus>("pending");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<CreatedOrderReceipt | null>(null);

  useEffect(() => {
    if (!data) return;
    setCustomerId(
      data.selectedCustomerId ?? data.customers[0]?.customerId ?? "",
    );
    setOrderDate(data.defaultOrderDate);
    setLines(
      data.products[0]
        ? [
            {
              key: "line-1",
              productId: data.products[0].productId,
              quantity: "1",
            },
          ]
        : [],
    );
    setReceipt(null);
    setValidationError(null);
  }, [data]);

  const productsById = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const p of data?.products ?? []) {
      map.set(p.productId, p);
    }
    return map;
  }, [data?.products]);

  const currency = receipt?.currency ?? data?.currency ?? "USD";

  const previewSubtotal = useMemo(() => {
    let total = 0;
    for (const line of lines) {
      const product = productsById.get(line.productId);
      const qty = Number(line.quantity);
      if (product && Number.isInteger(qty) && qty > 0) {
        total += product.catalogPrice * qty;
      }
    }
    return Number(total.toFixed(2));
  }, [lines, productsById]);

  function addLine() {
    if (!data || lines.length >= 25) return;
    const usedIds = new Set(lines.map((l) => l.productId));
    const nextProduct =
      data.products.find((p) => !usedIds.has(p.productId)) ?? data.products[0];
    if (!nextProduct) return;
    setLines((prev) => [
      ...prev,
      {
        key: `line-${Date.now()}-${prev.length + 1}`,
        productId: nextProduct.productId,
        quantity: "1",
      },
    ]);
    setValidationError(null);
  }

  function removeLine(key: string) {
    setLines((prev) => prev.filter((line) => line.key !== key));
    setValidationError(null);
  }

  function updateLine(key: string, patch: Partial<DraftLine>) {
    setLines((prev) =>
      prev.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
    setValidationError(null);
  }

  function resetForAnotherOrder() {
    if (!data) return;
    setReceipt(null);
    setValidationError(null);
    setToolError(null);
    setStatus("pending");
    setOrderDate(data.defaultOrderDate);
    setLines(
      data.products[0]
        ? [
            {
              key: `line-${Date.now()}`,
              productId: data.products[0].productId,
              quantity: "1",
            },
          ]
        : [],
    );
  }

  async function handleSubmit(ev: FormEvent) {
    ev.preventDefault();
    setValidationError(null);
    setToolError(null);

    if (!customerId) {
      setValidationError("Select a customer for this order.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) {
      setValidationError("Order date must use YYYY-MM-DD format.");
      return;
    }
    if (lines.length === 0) {
      setValidationError("Add at least one product line item.");
      return;
    }

    const seen = new Set<string>();
    const normalizedItems: Array<{ productId: string; quantity: number }> = [];
    for (const line of lines) {
      if (!line.productId || !productsById.has(line.productId)) {
        setValidationError("Choose a valid active product on every line.");
        return;
      }
      if (seen.has(line.productId)) {
        setValidationError(
          "Each product can appear only once. Combine duplicate lines.",
        );
        return;
      }
      seen.add(line.productId);
      const qty = Number(line.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10000) {
        setValidationError(
          "Quantity must be a whole number between 1 and 10,000.",
        );
        return;
      }
      normalizedItems.push({ productId: line.productId, quantity: qty });
    }

    setIsSubmitting(true);
    const outcome = await invokeTool<CreatedOrderReceipt>("create_order", {
      customerId,
      orderDate,
      status,
      items: normalizedItems,
    });
    setIsSubmitting(false);

    if (!outcome.ok) {
      setToolError(outcome.message);
      return;
    }

    setReceipt(outcome.data);
    if (app) {
      void app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `OrderForm submitted and created ${outcome.data.orderId} (${outcome.data.status}) for ${outcome.data.customerName}, total ${formatMoney(outcome.data.orderTotal, outcome.data.currency ?? currency)}.`,
            },
          ],
        })
        .catch(() => {});
    }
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
            <h1 className="sr-title">Unable to connect Order Form</h1>
          </div>
          <p className="sr-subtitle">{connectionError}</p>
        </section>
      </main>
    );
  }

  return (
    <main style={shellStyle}>
      <section className="sr-shell" aria-busy={isLoadingTool || isSubmitting}>
        <header className="sr-header">
          <div>
            <div className="sr-title-row">
              <span className="sr-micro-badge">Stockroom</span>
              <h1 className="sr-title">
                {receipt ? "Order Confirmed" : "New Sales Order"}
              </h1>
            </div>
            <p className="sr-subtitle">
              {receipt
                ? "Recorded atomically in Postgres with server-enforced catalog pricing."
                : isCancelled
                  ? "Order form cancelled."
                  : "Unit prices are verified and locked server-side on submission."}
            </p>
          </div>
          {receipt ? (
            <div className="sr-controls">
              <span className="sr-id-pill" title={receipt.orderId}>
                {receipt.orderId}
              </span>
              <span className={`sr-badge sr-badge-${receipt.status}`}>
                <span className="sr-badge-dot" aria-hidden="true" />
                {receipt.status}
              </span>
            </div>
          ) : null}
        </header>

        {validationError ? (
          <div className="sr-banner sr-banner-error" role="alert">
            {validationError}
          </div>
        ) : null}

        {toolError ? (
          <div className="sr-banner sr-banner-error" role="alert">
            {toolError}
          </div>
        ) : null}

        {!data && (isLoadingTool || !isConnected) ? (
          <div className="sr-empty" role="status" aria-live="polite">
            Loading your company's customers and active catalog...
          </div>
        ) : receipt ? (
          <div>
            <div className="sr-section">
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  marginBottom: "14px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <CheckBadgeIcon />
                  <div>
                    <div style={{ fontWeight: 600 }}>
                      {receipt.customerName}
                    </div>
                    <div
                      className="sr-num"
                      style={{ fontSize: "12px", color: "var(--sr-muted)" }}
                    >
                      {receipt.orderDate} · {receipt.totalUnits} total unit(s)
                    </div>
                  </div>
                </div>
                <div className="sr-align-right">
                  <div className="sr-kpi-label" style={{ marginBottom: "2px" }}>
                    Order Total
                  </div>
                  <div className="sr-kpi-value sr-num">
                    {formatMoney(receipt.orderTotal, currency)}
                  </div>
                </div>
              </div>

              <div role="table" aria-label="Created order receipt">
                <div
                  role="row"
                  className="sr-subtable-grid sr-subtable-head"
                >
                  <div role="columnheader">SKU</div>
                  <div role="columnheader">Product</div>
                  <div role="columnheader" className="sr-align-right">
                    Qty
                  </div>
                  <div role="columnheader" className="sr-align-right">
                    Catalog
                  </div>
                  <div role="columnheader" className="sr-align-right">
                    Total
                  </div>
                </div>
                {receipt.items.map((item) => (
                  <div
                    key={item.productId}
                    role="row"
                    className="sr-subtable-grid sr-subtable-row"
                  >
                    <div role="cell">
                      <span className="sr-id-pill" title={item.sku}>
                        {item.sku}
                      </span>
                    </div>
                    <div role="cell">{item.productName}</div>
                    <div role="cell" className="sr-align-right sr-num">
                      {item.quantity}
                    </div>
                    <div role="cell" className="sr-align-right sr-num">
                      {formatMoney(item.unitPrice, currency)}
                    </div>
                    <div
                      role="cell"
                      className="sr-align-right sr-num"
                      style={{ fontWeight: 600 }}
                    >
                      {formatMoney(item.lineTotal, currency)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <footer className="sr-footer">
              <span>Catalog prices locked in order_items.unit_price.</span>
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                onClick={resetForAnotherOrder}
              >
                New order
              </button>
            </footer>
          </div>
        ) : data &&
          (data.customers.length === 0 || data.products.length === 0) ? (
          <div className="sr-empty" role="status">
            {data.customers.length === 0
              ? "No customers are seeded for your company yet."
              : "No active products are available in your company catalog."}
          </div>
        ) : data ? (
          <form onSubmit={(ev) => void handleSubmit(ev)} noValidate>
            <div className="sr-section">
              <p className="sr-section-title">Customer</p>
              <div className="sr-form-grid">
                <div className="sr-field">
                  <label className="sr-label" htmlFor="order-customer">
                    Customer Account
                  </label>
                  <select
                    id="order-customer"
                    className="sr-select"
                    value={customerId}
                    disabled={isSubmitting}
                    onChange={(ev) => {
                      setCustomerId(ev.target.value);
                      setValidationError(null);
                    }}
                  >
                    {data.customers.map((c) => (
                      <option key={c.customerId} value={c.customerId}>
                        {c.name} ({c.city})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sr-field">
                  <label className="sr-label" htmlFor="order-date">
                    Order Date
                  </label>
                  <input
                    id="order-date"
                    type="date"
                    className="sr-input sr-num"
                    value={orderDate}
                    disabled={isSubmitting}
                    onChange={(ev) => {
                      setOrderDate(ev.target.value);
                      setValidationError(null);
                    }}
                  />
                </div>

                <div className="sr-field">
                  <label className="sr-label" htmlFor="order-status">
                    Initial Status
                  </label>
                  <select
                    id="order-status"
                    className="sr-select"
                    value={status}
                    disabled={isSubmitting}
                    onChange={(ev) =>
                      setStatus(ev.target.value as NewOrderStatus)
                    }
                  >
                    <option value="pending">Pending</option>
                    <option value="completed">Completed</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="sr-section">
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "8px",
                }}
              >
                <p className="sr-section-title" style={{ margin: 0 }}>
                  Line Items ({lines.length}/25)
                </p>
                <button
                  type="button"
                  className="sr-btn sr-btn-ghost"
                  disabled={isSubmitting || lines.length >= 25}
                  onClick={addLine}
                >
                  <PlusIcon />
                  <span>Add product</span>
                </button>
              </div>

              {lines.map((line, index) => {
                const product = productsById.get(line.productId);
                const qtyNum = Number(line.quantity);
                const lineSubtotal =
                  product && Number.isInteger(qtyNum) && qtyNum > 0
                    ? product.catalogPrice * qtyNum
                    : 0;
                return (
                  <div key={line.key} className="sr-line-row">
                    <div>
                      <label
                        htmlFor={`line-product-${line.key}`}
                        className="sr-sr-only"
                      >
                        Product for line {index + 1}
                      </label>
                      <select
                        id={`line-product-${line.key}`}
                        className="sr-select"
                        style={{ width: "100%" }}
                        value={line.productId}
                        disabled={isSubmitting}
                        onChange={(ev) =>
                          updateLine(line.key, { productId: ev.target.value })
                        }
                      >
                        {data.products.map((p) => (
                          <option key={p.productId} value={p.productId}>
                            {p.name} ({p.sku})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor={`line-qty-${line.key}`}
                        className="sr-sr-only"
                      >
                        Quantity for line {index + 1}
                      </label>
                      <input
                        id={`line-qty-${line.key}`}
                        type="number"
                        min={1}
                        max={10000}
                        step={1}
                        className="sr-input sr-num"
                        style={{ width: "100%" }}
                        value={line.quantity}
                        disabled={isSubmitting}
                        onChange={(ev) =>
                          updateLine(line.key, { quantity: ev.target.value })
                        }
                      />
                    </div>

                    <span className="sr-pill sr-num">
                      {product
                        ? formatMoney(product.catalogPrice, currency)
                        : formatMoney(0, currency)}
                    </span>

                    <span className="sr-pill sr-pill-strong sr-num">
                      {formatMoney(lineSubtotal, currency)}
                    </span>

                    <button
                      type="button"
                      className="sr-icon-btn"
                      disabled={isSubmitting || lines.length <= 1}
                      aria-label={`Remove line ${index + 1}`}
                      onClick={() => removeLine(line.key)}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="sr-checkout-bar">
              <div>
                <div className="sr-kpi-label" style={{ marginBottom: "2px" }}>
                  Catalog Subtotal
                </div>
                <div className="sr-kpi-value sr-num">
                  {formatMoney(previewSubtotal, currency)}
                </div>
              </div>
              <button
                type="submit"
                className="sr-btn sr-btn-primary"
                disabled={!isConnected || isSubmitting}
              >
                {isSubmitting ? "Creating Order..." : "Create Order"}
              </button>
            </div>
          </form>
        ) : null}
      </section>
    </main>
  );
}
