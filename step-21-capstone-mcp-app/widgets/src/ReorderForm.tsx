import { useEffect, useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";

interface DraftItem {
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
}

interface DraftData {
  supplierId: string | null;
  supplierName: string | null;
  notes: string;
  itemCount: number;
  totalUnits: number;
  estimatedTotalCents: number;
  items: DraftItem[];
}

interface ReorderFormPayload {
  currency?: string;
  hasDraft?: boolean;
  draft?: DraftData | null;
  suppliers?: Array<{ supplierId: string; name: string; leadTimeDays: number }>;
  catalog?: Array<{
    sku: string;
    name: string;
    defaultSupplierId: string;
    unitCostCents: number;
  }>;
}

export function ReorderForm() {
  const {
    data,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setToolError,
    invokeTool,
  } = useStockroomApp<ReorderFormPayload>("stockroom-inv-reorder-form");

  const [draft, setDraft] = useState<DraftData | null>(null);
  const [supplierId, setSupplierId] = useState("");
  const [sku, setSku] = useState("");
  const [quantity, setQuantity] = useState(25);
  const [notes, setNotes] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const currency = data?.currency ?? "USD";

  useEffect(() => {
    if (!data) {
      return;
    }
    if (data.draft !== undefined) {
      setDraft(data.draft);
      if (data.draft?.supplierId) {
        setSupplierId(data.draft.supplierId);
      }
      if (data.draft?.notes) {
        setNotes(data.draft.notes);
      }
    }
    if (!supplierId && data.suppliers?.[0]) {
      setSupplierId(data.suppliers[0].supplierId);
    }
    if (!sku && data.catalog?.[0]) {
      setSku(data.catalog[0].sku);
    }
  }, [data]);

  async function handleAdd() {
    if (!sku.trim()) {
      setToolError("Enter or select a SKU first.");
      return;
    }
    setBusy(true);
    setFeedback(null);
    const res = await invokeTool<{ draft: DraftData }>("add_to_po_draft", {
      ...(supplierId.trim() ? { supplierId: supplierId.trim() } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      items: [{ sku: sku.trim(), quantity }],
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setDraft(res.data.draft);
      setFeedback(`Added ${quantity} units of ${sku.trim()} to your PO draft.`);
    } else {
      setToolError(res.message);
    }
  }

  async function handleRemove(targetSku: string) {
    setBusy(true);
    const res = await invokeTool<{ draft: DraftData | null }>(
      "remove_from_po_draft",
      { sku: targetSku },
    );
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setDraft(res.data.draft);
    } else {
      setToolError(res.message);
    }
  }

  async function handleSubmit() {
    setBusy(true);
    setFeedback(null);
    const res = await invokeTool<{ purchaseOrder: { poId: string } }>(
      "submit_po_draft",
      {},
    );
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setDraft(null);
      setFeedback(
        `Submitted PO ${res.data.purchaseOrder.poId} into PoApprovalWorkflow (pending manager approval).`,
      );
    } else {
      setToolError(res.message);
    }
  }

  return (
    <WidgetShell
      title="Purchase Order Draft Builder"
      subtitle="Persistent per-user PurchaseOrderDraft Durable Object"
      badge={
        draft && draft.itemCount > 0
          ? {
              label: `Est. ${formatMoney(draft.estimatedTotalCents / 100, currency)}`,
              tone: "warning",
            }
          : { label: "Empty Draft", tone: "neutral" }
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      safeAreaInsets={safeAreaInsets}
      footer={
        <>
          <span>Submitting starts the durable manager-approval Workflow</span>
          <span>Currency: {currency}</span>
        </>
      }
    >
      {feedback ? (
        <div className="sr-banner sr-banner-success">{feedback}</div>
      ) : null}

      <div className="sr-kpi-grid" style={{ marginBottom: 12 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">Supplier</span>
          {data?.suppliers && data.suppliers.length > 0 ? (
            <select
              className="sr-select"
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
            >
              {data.suppliers.map((s) => (
                <option key={s.supplierId} value={s.supplierId}>
                  {s.name} ({s.leadTimeDays}d lead)
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="sr-input"
              placeholder="Supplier ID"
              value={supplierId}
              onChange={(e) => setSupplierId(e.target.value)}
            />
          )}
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">SKU</span>
          {data?.catalog && data.catalog.length > 0 ? (
            <select
              className="sr-select"
              value={sku}
              onChange={(e) => setSku(e.target.value)}
            >
              {data.catalog.map((p) => (
                <option key={p.sku} value={p.sku}>
                  {p.sku} — {p.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              className="sr-input"
              placeholder="SKU (e.g. MED-AMOX-500)"
              value={sku}
              onChange={(e) => setSku(e.target.value)}
            />
          )}
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span className="sr-kpi-label">Quantity</span>
          <input
            type="number"
            min={1}
            max={10000}
            className="sr-input"
            value={quantity}
            onChange={(e) =>
              setQuantity(Math.max(1, Number(e.target.value) || 1))
            }
          />
        </label>
      </div>

      <div className="sr-toolbar">
        <input
          type="text"
          className="sr-input"
          placeholder="Optional PO note for manager review"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          style={{ flex: 1, minWidth: 200 }}
        />
        <button
          type="button"
          className="sr-btn sr-btn-primary"
          disabled={busy}
          onClick={handleAdd}
        >
          Add to Draft
        </button>
        {draft && draft.itemCount > 0 ? (
          <button
            type="button"
            className="sr-btn sr-btn-primary"
            disabled={busy}
            onClick={handleSubmit}
          >
            Submit PO for Approval
          </button>
        ) : null}
      </div>

      {draft && draft.items.length > 0 ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>SKU</th>
                <th>Product</th>
                <th className="sr-num">Qty</th>
                <th className="sr-num">Unit Cost</th>
                <th className="sr-num">Line Total</th>
                <th className="sr-num">Action</th>
              </tr>
            </thead>
            <tbody>
              {draft.items.map((item) => (
                <tr key={item.sku}>
                  <td className="sr-mono">{item.sku}</td>
                  <td>{item.productName}</td>
                  <td className="sr-num">{item.quantity}</td>
                  <td className="sr-num">
                    {formatMoney(item.unitCostCents / 100, currency)}
                  </td>
                  <td className="sr-num">
                    {formatMoney(item.lineTotalCents / 100, currency)}
                  </td>
                  <td className="sr-num">
                    <button
                      type="button"
                      className="sr-btn"
                      disabled={busy}
                      onClick={() => handleRemove(item.sku)}
                    >
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </WidgetShell>
  );
}
