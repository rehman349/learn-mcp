import { useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import { badgeClassForTone, statusTone } from "./shared/theme";

interface PoLine {
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  baselineUnitCostCents: number;
  costVariancePercent: number;
  lineTotalCents: number;
}

interface PurchaseOrder {
  poId: string;
  supplierName: string;
  status: string;
  totalCents: number;
  notes: string;
  expectedDeliveryDate: string | null;
  hasCostVarianceAlert: boolean;
  items: PoLine[];
}

interface PoCardPayload {
  currency?: string;
  userRole?: "manager" | "staff";
  purchaseOrder?: PurchaseOrder | null;
  purchaseOrders?: PurchaseOrder[];
}

const WORKFLOW_STEPS = ["pending_approval", "sent", "delivered"] as const;

export function PurchaseOrderCard() {
  const {
    data,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<PoCardPayload>("stockroom-inv-po-card");

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const po = data?.purchaseOrder ?? data?.purchaseOrders?.[0] ?? null;
  const currency = data?.currency ?? "USD";

  async function handleApprove() {
    if (!po) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    const res = await invokeTool<PoCardPayload>("approve_purchase_order", {
      poId: po.poId,
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
      setFeedback(`Approved ${po.poId} — Workflow advanced to Sent.`);
    } else {
      setToolError(res.message);
    }
  }

  async function handleConfirmDelivery() {
    if (!po) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    const res = await invokeTool<PoCardPayload>("confirm_po_delivery", {
      poId: po.poId,
      warehouseBin: "RECV-01",
      expiresInDays: 180,
    });
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
      setFeedback(`Delivery confirmed for ${po.poId} — FEFO batches received.`);
    } else {
      setToolError(res.message);
    }
  }

  const currentStepIdx = po
    ? WORKFLOW_STEPS.indexOf(po.status as (typeof WORKFLOW_STEPS)[number])
    : -1;

  return (
    <WidgetShell
      title={po ? `Purchase Order ${po.poId}` : "Purchase Orders"}
      subtitle={
        po
          ? `${po.supplierName} | Expected delivery: ${po.expectedDeliveryDate ?? "TBD"}`
          : "Durable PO approval and delivery workflow"
      }
      badge={
        po
          ? { label: po.status, tone: statusTone(po.status) }
          : undefined
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !po}
      emptyState="No purchase orders found for your company."
      safeAreaInsets={safeAreaInsets}
      actions={
        po ? (
          <div className="sr-pill-group">
            {po.status === "pending_approval" ? (
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={busy}
                onClick={handleApprove}
              >
                Approve PO (Manager)
              </button>
            ) : null}
            {po.status === "sent" ? (
              <button
                type="button"
                className="sr-btn sr-btn-primary"
                disabled={busy}
                onClick={handleConfirmDelivery}
              >
                Confirm Delivery
              </button>
            ) : null}
          </div>
        ) : null
      }
      footer={
        po ? (
          <>
            <span>
              Total: {formatMoney(po.totalCents / 100, currency)}
            </span>
            <span>Manager role re-verified live inside PoApprovalWorkflow</span>
          </>
        ) : null
      }
    >
      {feedback ? (
        <div className="sr-banner sr-banner-success">{feedback}</div>
      ) : null}

      {po ? (
        <>
          <div className="sr-pill-group" style={{ marginBottom: 12 }}>
            {WORKFLOW_STEPS.map((st, idx) => (
              <span
                key={st}
                className={badgeClassForTone(
                  idx <= currentStepIdx ? "success" : "neutral",
                )}
              >
                {idx + 1}. {st.replace("_", " ")}
              </span>
            ))}
            {po.hasCostVarianceAlert ? (
              <span className={badgeClassForTone("warning")}>
                Unit cost variance &gt;5%
              </span>
            ) : null}
          </div>

          {po.notes ? (
            <div className="sr-banner sr-banner-info">Notes: {po.notes}</div>
          ) : null}

          <div className="sr-table-wrap">
            <table className="sr-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product</th>
                  <th className="sr-num">Qty</th>
                  <th className="sr-num">Unit Cost</th>
                  <th className="sr-num">Baseline Delta</th>
                  <th className="sr-num">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {po.items.map((item) => (
                  <tr key={item.sku}>
                    <td className="sr-mono">{item.sku}</td>
                    <td>{item.productName}</td>
                    <td className="sr-num">{item.quantity}</td>
                    <td className="sr-num">
                      {formatMoney(item.unitCostCents / 100, currency)}
                    </td>
                    <td className="sr-num">
                      <span
                        className={badgeClassForTone(
                          Math.abs(item.costVariancePercent) > 5
                            ? "warning"
                            : "neutral",
                        )}
                      >
                        {item.costVariancePercent >= 0 ? "+" : ""}
                        {item.costVariancePercent}%
                      </span>
                    </td>
                    <td className="sr-num">
                      {formatMoney(item.lineTotalCents / 100, currency)}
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
