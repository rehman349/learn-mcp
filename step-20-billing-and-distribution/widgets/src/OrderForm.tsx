import { useEffect, useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";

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

interface DraftLine {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface DraftPayload {
  customerId: string | null;
  customerName: string | null;
  customerCity: string | null;
  notes: string | null;
  itemCount: number;
  totalUnits: number;
  estimatedTotal: number;
  items: DraftLine[];
  updatedAt: string;
  expiresAt: string;
}

interface OrderFormPayload {
  currency?: string;
  customers?: CustomerOption[];
  products?: ProductOption[];
  draft?: DraftPayload | null;
  hasDraft?: boolean;
  orderId?: string;
  status?: string;
  orderTotal?: number;
  customerName?: string;
  items?: DraftLine[];
}

export function OrderForm() {
  const {
    data,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setToolError,
    invokeTool,
  } = useStockroomApp<OrderFormPayload>("stockroom-order-form");

  const [customers, setCustomers] = useState<CustomerOption[]>([]);
  const [products, setProducts] = useState<ProductOption[]>([]);
  const [draft, setDraft] = useState<DraftPayload | null>(null);
  const [currency, setCurrency] = useState<string>("USD");
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>("");
  const [selectedProductId, setSelectedProductId] = useState<string>("");
  const [quantity, setQuantity] = useState<number>(1);
  const [notes, setNotes] = useState<string>("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  useEffect(() => {
    if (!data) {
      return;
    }
    if (data.currency) {
      setCurrency(data.currency);
    }
    if (Array.isArray(data.customers) && data.customers.length > 0) {
      setCustomers(data.customers);
      if (!selectedCustomerId) {
        setSelectedCustomerId(
          data.draft?.customerId ?? data.customers[0]!.customerId,
        );
      }
    }
    if (Array.isArray(data.products) && data.products.length > 0) {
      setProducts(data.products);
      if (!selectedProductId) {
        setSelectedProductId(data.products[0]!.productId);
      }
    }
    if (data.draft !== undefined) {
      setDraft(data.draft);
      if (data.draft?.customerId) {
        setSelectedCustomerId(data.draft.customerId);
      }
      if (data.draft?.notes) {
        setNotes(data.draft.notes);
      }
    }
    if (data.orderId) {
      setStatusMessage(
        `Order ${data.orderId} created (${data.status ?? "pending"}, ${formatMoney(data.orderTotal ?? 0, data.currency ?? "USD")}).`,
      );
    }
  }, [data]);

  async function loadCatalogAndDraft() {
    setBusy(true);
    const [formRes, draftRes] = await Promise.all([
      invokeTool<OrderFormPayload>("open_order_form", {}),
      invokeTool<{ currency: string; hasDraft: boolean; draft: DraftPayload | null }>(
        "get_draft",
        {},
      ),
    ]);
    setBusy(false);
    if (formRes.ok) {
      setCustomers(formRes.data.customers ?? []);
      setProducts(formRes.data.products ?? []);
      if (formRes.data.currency) {
        setCurrency(formRes.data.currency);
      }
      if (!selectedCustomerId && formRes.data.customers?.[0]) {
        setSelectedCustomerId(formRes.data.customers[0].customerId);
      }
      if (!selectedProductId && formRes.data.products?.[0]) {
        setSelectedProductId(formRes.data.products[0].productId);
      }
    }
    if (draftRes.ok) {
      setDraft(draftRes.data.draft);
    }
  }

  async function handleAddToDraft() {
    if (!selectedProductId) {
      setToolError("Select a product first.");
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    const res = await invokeTool<{ currency: string; draft: DraftPayload }>(
      "add_to_draft",
      {
        ...(selectedCustomerId ? { customerId: selectedCustomerId } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        items: [{ productId: selectedProductId, quantity }],
      },
    );
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setDraft(res.data.draft);
      setStatusMessage("Added item to your Durable Object draft order.");
    } else {
      setToolError(res.message);
    }
  }

  async function handleSubmitDraft() {
    setBusy(true);
    setStatusMessage(null);
    const res = await invokeTool<{
      orderId: string;
      orderTotal: number;
      status: string;
    }>("submit_draft", { status: "pending" });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setDraft(null);
      setStatusMessage(
        `Submitted draft as order ${res.data.orderId} (${formatMoney(res.data.orderTotal, currency)}).`,
      );
    } else {
      setToolError(res.message);
    }
  }

  async function handleClearDraft() {
    setBusy(true);
    const res = await invokeTool<{ cleared: boolean }>("clear_draft", {});
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setDraft(null);
      setStatusMessage("Draft cleared.");
    } else {
      setToolError(res.message);
    }
  }

  async function handleDirectCreate() {
    if (!selectedCustomerId || !selectedProductId) {
      setToolError("Select both a customer and a product to place an order.");
      return;
    }
    setBusy(true);
    setStatusMessage(null);
    const res = await invokeTool<{
      orderId: string;
      orderTotal: number;
      status: string;
    }>("create_order", {
      customerId: selectedCustomerId,
      status: "pending",
      items: [{ productId: selectedProductId, quantity }],
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setStatusMessage(
        `Created order ${res.data.orderId} directly (${formatMoney(res.data.orderTotal, currency)}).`,
      );
    } else {
      setToolError(res.message);
    }
  }

  return (
    <WidgetShell
      title="Order & Draft Builder"
      subtitle="Build a persistent per-user draft in Durable Objects or submit directly to Neon"
      badge={
        draft && draft.itemCount > 0
          ? {
              label: `Draft: ${draft.itemCount} line(s) | ${formatMoney(draft.estimatedTotal, currency)}`,
              tone: "warning",
            }
          : { label: "Ready", tone: "accent" }
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      safeAreaInsets={safeAreaInsets}
      actions={
        <button
          type="button"
          className="sr-btn"
          onClick={loadCatalogAndDraft}
          disabled={busy}
        >
          Reload Catalog & Draft
        </button>
      }
      footer={
        <>
          <span>Actions execute strictly as the signed-in user</span>
          <span>Currency: {currency}</span>
        </>
      }
    >
      {statusMessage ? (
        <div className="sr-banner sr-banner-success">{statusMessage}</div>
      ) : null}

      <div className="sr-kpi-grid" style={{ marginBottom: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">Customer</span>
          {customers.length > 0 ? (
            <select
              className="sr-select"
              value={selectedCustomerId}
              onChange={(e) => setSelectedCustomerId(e.target.value)}
            >
              {customers.map((c) => (
                <option key={c.customerId} value={c.customerId}>
                  {c.name} ({c.city})
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="sr-input"
              placeholder="Customer ID (e.g. cust_01)"
              value={selectedCustomerId}
              onChange={(e) => setSelectedCustomerId(e.target.value)}
            />
          )}
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">Product</span>
          {products.length > 0 ? (
            <select
              className="sr-select"
              value={selectedProductId}
              onChange={(e) => setSelectedProductId(e.target.value)}
            >
              {products.map((p) => (
                <option key={p.productId} value={p.productId}>
                  {p.name} ({p.sku}) - {formatMoney(p.catalogPrice, currency)}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="sr-input"
              placeholder="Product ID (e.g. prod_01)"
              value={selectedProductId}
              onChange={(e) => setSelectedProductId(e.target.value)}
            />
          )}
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">Quantity</span>
          <input
            type="number"
            min={1}
            max={500}
            className="sr-input"
            value={quantity}
            onChange={(e) =>
              setQuantity(Math.max(1, Number(e.target.value) || 1))
            }
          />
        </label>
      </div>

      <div style={{ marginBottom: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">Order Notes (optional)</span>
          <input
            type="text"
            className="sr-input"
            placeholder="Delivery instruction or internal reference"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
      </div>

      <div className="sr-toolbar">
        <div className="sr-pill-group">
          <button
            type="button"
            className="sr-btn sr-btn-primary"
            disabled={busy}
            onClick={handleAddToDraft}
          >
            Add to Draft
          </button>
          <button
            type="button"
            className="sr-btn"
            disabled={busy}
            onClick={handleDirectCreate}
          >
            Place Order Directly
          </button>
        </div>

        {draft && draft.itemCount > 0 ? (
          <div className="sr-pill-group">
            <button
              type="button"
              className="sr-btn sr-btn-primary"
              disabled={busy}
              onClick={handleSubmitDraft}
            >
              Submit Draft ({formatMoney(draft.estimatedTotal, currency)})
            </button>
            <button
              type="button"
              className="sr-btn sr-btn-danger"
              disabled={busy}
              onClick={handleClearDraft}
            >
              Clear Draft
            </button>
          </div>
        ) : null}
      </div>

      {draft && draft.items.length > 0 ? (
        <>
          <h2 className="sr-section-title">
            Current Session Draft
            {draft.customerName ? ` - ${draft.customerName}` : ""}
          </h2>
          {draft.notes ? (
            <div className="sr-banner sr-banner-info">Notes: {draft.notes}</div>
          ) : null}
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
                {draft.items.map((item) => (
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
        </>
      ) : null}
    </WidgetShell>
  );
}
