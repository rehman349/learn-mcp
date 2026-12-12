import { useState } from "react";
import { formatMoney } from "../shared/format";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";

interface InventoryKpisPayload {
  currency: string;
  companyName: string;
  totalInventoryValueCents: number;
  totalSkuCount: number;
  lowStockSkuCount: number;
  expiringBatchesCount: number;
  expiredBatchesCount: number;
  pendingApprovalPoCount: number;
  openPoCount: number;
  activeDraftItemCount: number;
  userRole: "manager" | "staff";
}

export function InventoryKpiCard() {
  const {
    data,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<InventoryKpisPayload>("stockroom-inv-kpi");

  const [busy, setBusy] = useState(false);

  async function refresh() {
    setBusy(true);
    const res = await invokeTool<InventoryKpisPayload>("get_inventory_kpis", {});
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  return (
    <WidgetShell
      title={data ? `${data.companyName} — Inventory` : "Stockroom Inventory KPIs"}
      subtitle="Live FEFO stock valuation, replenishment alerts, and purchasing snapshot"
      badge={
        data
          ? {
              label:
                data.activeDraftItemCount > 0
                  ? `Draft: ${data.activeDraftItemCount} SKU(s)`
                  : `Role: ${data.userRole}`,
              tone: data.activeDraftItemCount > 0 ? "warning" : "accent",
            }
          : undefined
      }
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !data}
      safeAreaInsets={safeAreaInsets}
      actions={
        <button
          type="button"
          className="sr-btn"
          onClick={refresh}
          disabled={busy}
        >
          {busy ? "Refreshing..." : "Refresh"}
        </button>
      }
      footer={
        <>
          <span>Scoped strictly to your signed-in company</span>
          <span>Live Neon + PurchaseOrderDraft DO</span>
        </>
      }
    >
      {data ? (
        <div className="sr-kpi-grid">
          <div className="sr-kpi-tile">
            <span className="sr-kpi-label">Total Stock Value</span>
            <span className="sr-kpi-value">
              {formatMoney(data.totalInventoryValueCents / 100, data.currency)}
            </span>
            <span className="sr-kpi-meta">{data.totalSkuCount} active SKU(s)</span>
          </div>

          <div className="sr-kpi-tile">
            <span className="sr-kpi-label">Low Stock SKUs</span>
            <span className="sr-kpi-value">{data.lowStockSkuCount}</span>
            <span className="sr-kpi-meta">At or below reorder point</span>
          </div>

          <div className="sr-kpi-tile">
            <span className="sr-kpi-label">Expiring &lt;14d (FEFO)</span>
            <span className="sr-kpi-value">{data.expiringBatchesCount}</span>
            <span className="sr-kpi-meta">
              {data.expiredBatchesCount} expired batch(es)
            </span>
          </div>

          <div className="sr-kpi-tile">
            <span className="sr-kpi-label">Pending Approval POs</span>
            <span className="sr-kpi-value">{data.pendingApprovalPoCount}</span>
            <span className="sr-kpi-meta">{data.openPoCount} total open PO(s)</span>
          </div>
        </div>
      ) : null}
    </WidgetShell>
  );
}
