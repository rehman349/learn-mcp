import { useMemo, useState } from "react";
import { useStockroomApp } from "../shared/useStockroomApp";
import { WidgetShell } from "./shared/WidgetShell";
import { badgeClassForTone } from "./shared/theme";

interface StockItem {
  sku: string;
  name: string;
  category: string;
  supplierName: string;
  unit: string;
  quantityOnHand: number;
  reorderPoint: number;
  daysOfStockRunway: number;
  isLowStock: boolean;
  nearestExpiryDate: string | null;
  daysUntilNearestExpiry: number | null;
  fefoRisk: "expired" | "expiring_soon" | "safe";
}

interface SupplierItem {
  supplierId: string;
  name: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
  skuCount: number;
}

interface StockTablePayload {
  tableMode?: "stock" | "suppliers";
  currency?: string;
  items?: StockItem[];
  suppliers?: SupplierItem[];
}

function fefoPill(risk: "expired" | "expiring_soon" | "safe") {
  if (risk === "expired") {
    return { label: "Expired", tone: "danger" as const };
  }
  if (risk === "expiring_soon") {
    return { label: "Expiring Soon", tone: "warning" as const };
  }
  return { label: "Safe", tone: "success" as const };
}

export function StockTable() {
  const {
    data,
    toolError,
    connectionError,
    isLoadingTool,
    safeAreaInsets,
    setData,
    setToolError,
    invokeTool,
  } = useStockroomApp<StockTablePayload>("stockroom-inv-table");

  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "low" | "expiring">("all");
  const [busy, setBusy] = useState(false);

  const isSuppliers =
    data?.tableMode === "suppliers" || Array.isArray(data?.suppliers);

  async function applyServerFilter(next: "all" | "low" | "expiring") {
    setFilterMode(next);
    setBusy(true);
    const args: Record<string, unknown> =
      next === "low"
        ? { lowStockOnly: true }
        : next === "expiring"
          ? { expiringWithinDays: 14 }
          : {};
    const res = await invokeTool<StockTablePayload>("list_stock_levels", args);
    setBusy(false);
    if (res.ok) {
      setToolError(null);
      setData(res.data);
    } else {
      setToolError(res.message);
    }
  }

  const normalized = query.trim().toLowerCase();

  const visibleStock = useMemo(() => {
    const rows = data?.items ?? [];
    if (!normalized) {
      return rows;
    }
    return rows.filter(
      (i) =>
        i.sku.toLowerCase().includes(normalized) ||
        i.name.toLowerCase().includes(normalized) ||
        i.category.toLowerCase().includes(normalized),
    );
  }, [data?.items, normalized]);

  const visibleSuppliers = useMemo(() => {
    const rows = data?.suppliers ?? [];
    if (!normalized) {
      return rows;
    }
    return rows.filter(
      (s) =>
        s.name.toLowerCase().includes(normalized) ||
        s.supplierId.toLowerCase().includes(normalized),
    );
  }, [data?.suppliers, normalized]);

  return (
    <WidgetShell
      title={isSuppliers ? "Company Suppliers" : "Stock Levels & FEFO Expiry"}
      subtitle={
        isSuppliers
          ? "Lead times, payment terms, and supplier reference notes"
          : "Days-of-Stock Runway and nearest batch expiry risk"
      }
      badge={{
        label: `${isSuppliers ? visibleSuppliers.length : visibleStock.length} row(s)`,
        tone: "accent",
      }}
      error={connectionError ?? toolError}
      isLoading={isLoadingTool && !data}
      isEmpty={!isLoadingTool && !data}
      safeAreaInsets={safeAreaInsets}
      footer={
        <>
          <span>FEFO priority: dispatch shortest-expiry batches first</span>
          <span>All DB text escaped safely</span>
        </>
      }
    >
      <div className="sr-toolbar">
        <input
          type="search"
          className="sr-input"
          placeholder={isSuppliers ? "Filter suppliers..." : "Filter SKU or name..."}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {!isSuppliers ? (
          <div className="sr-pill-group">
            {(
              [
                ["all", "All SKUs"],
                ["low", "Low Stock"],
                ["expiring", "Expiring <=14d"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={
                  filterMode === key ? "sr-btn sr-btn-active" : "sr-btn"
                }
                disabled={busy}
                onClick={() => applyServerFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {isSuppliers ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>Supplier</th>
                <th className="sr-num">Lead Time</th>
                <th>Terms</th>
                <th className="sr-num">SKUs</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {visibleSuppliers.map((s) => (
                <tr key={s.supplierId}>
                  <td>
                    <div>{s.name}</div>
                    <div className="sr-mono sr-kpi-meta">{s.supplierId}</div>
                  </td>
                  <td className="sr-num">{s.leadTimeDays}d</td>
                  <td>{s.paymentTerms}</td>
                  <td className="sr-num">{s.skuCount}</td>
                  <td>{s.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th>SKU / Product</th>
                <th className="sr-num">On Hand</th>
                <th>Runway</th>
                <th>FEFO Expiry</th>
              </tr>
            </thead>
            <tbody>
              {visibleStock.map((item) => {
                const pill = fefoPill(item.fefoRisk);
                const runwayPct = Math.min(
                  100,
                  Math.round((item.daysOfStockRunway / 30) * 100),
                );
                return (
                  <tr key={item.sku}>
                    <td>
                      <div>{item.name}</div>
                      <div className="sr-mono sr-kpi-meta">
                        {item.sku} | {item.category}
                      </div>
                    </td>
                    <td className="sr-num">
                      <div>
                        {item.quantityOnHand} {item.unit}
                      </div>
                      <div className="sr-kpi-meta">
                        Reorder: {item.reorderPoint}
                      </div>
                    </td>
                    <td style={{ minWidth: 120 }}>
                      <div className="sr-kpi-meta" style={{ marginBottom: 4 }}>
                        {item.daysOfStockRunway}d
                        {item.isLowStock ? " (Low)" : ""}
                      </div>
                      <div className="sr-progress-track">
                        <div
                          className="sr-progress-fill"
                          style={{
                            width: `${runwayPct}%`,
                            background: item.isLowStock
                              ? "var(--sr-danger)"
                              : "var(--sr-accent)",
                          }}
                        />
                      </div>
                    </td>
                    <td>
                      <span className={badgeClassForTone(pill.tone)}>
                        {pill.label}
                      </span>
                      <div className="sr-kpi-meta" style={{ marginTop: 3 }}>
                        {item.nearestExpiryDate ?? "No batches"}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </WidgetShell>
  );
}
