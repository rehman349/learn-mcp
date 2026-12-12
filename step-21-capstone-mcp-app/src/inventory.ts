import {
  ResourceNotFoundError,
  ToolValidationError,
  type SqlExecutor,
} from "./db";
import type { TenantContext } from "./tenant";

export type FefoRiskLevel = "expired" | "expiring_soon" | "safe";

export interface InventoryKpisDbResult {
  currency: string;
  companyName: string;
  totalInventoryValueCents: number;
  totalSkuCount: number;
  lowStockSkuCount: number;
  expiringBatchesCount: number;
  expiredBatchesCount: number;
  pendingApprovalPoCount: number;
  openPoCount: number;
}

export interface StockBatchSummary {
  batchId: string;
  quantityOnHand: number;
  expiresOn: string;
  daysUntilExpiry: number;
  risk: FefoRiskLevel;
  warehouseBin: string;
}

export interface StockLevelItem {
  sku: string;
  name: string;
  category: string;
  defaultSupplierId: string;
  supplierName: string;
  unitCostCents: number;
  reorderPoint: number;
  dailyUsageRate: number;
  unit: string;
  quantityOnHand: number;
  daysOfStockRunway: number;
  isLowStock: boolean;
  nearestExpiryDate: string | null;
  daysUntilNearestExpiry: number | null;
  fefoRisk: FefoRiskLevel;
  batches: StockBatchSummary[];
}

export interface SupplierRecord {
  supplierId: string;
  name: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
  skuCount: number;
}

export interface PurchaseOrderLineDetail {
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  baselineUnitCostCents: number;
  costVariancePercent: number;
  lineTotalCents: number;
}

export interface PurchaseOrderRecord {
  poId: string;
  supplierId: string;
  supplierName: string;
  status:
    | "draft"
    | "pending_approval"
    | "approved"
    | "sent"
    | "delivered"
    | "cancelled"
    | "refused";
  totalCents: number;
  createdByUserId: string;
  approvedByUserId: string | null;
  workflowInstanceId: string | null;
  notes: string;
  expectedDeliveryDate: string | null;
  deliveredAt: string | null;
  createdAt: string;
  items: PurchaseOrderLineDetail[];
  hasCostVarianceAlert: boolean;
}

export interface ReorderPlaybookRecord {
  orgId: string;
  companyName: string;
  currency: string;
  reorderApprovalThresholdCents: number;
  playbookMarkdown: string;
}

export interface EnrichedPoDraft {
  supplierId: string | null;
  supplierName: string | null;
  notes: string;
  itemCount: number;
  totalUnits: number;
  estimatedTotalCents: number;
  items: Array<{
    sku: string;
    productName: string;
    quantity: number;
    unitCostCents: number;
    baselineUnitCostCents: number;
    lineTotalCents: number;
  }>;
  updatedAt: string;
}

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function daysBetweenTodayAndIsoDate(isoDate: string): number {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const start = Date.parse(`${todayUtc}T00:00:00Z`);
  const end = Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return 999;
  }
  return Math.round((end - start) / 86_400_000);
}

function classifyFefoRisk(daysUntilExpiry: number): FefoRiskLevel {
  if (daysUntilExpiry < 0) {
    return "expired";
  }
  if (daysUntilExpiry <= 14) {
    return "expiring_soon";
  }
  return "safe";
}

export async function getTenantConfig(
  tx: SqlExecutor,
  ctx: TenantContext,
): Promise<ReorderPlaybookRecord> {
  const res = await tx.query<{
    org_id: string;
    company_name: string;
    currency: string;
    reorder_approval_threshold_cents: number;
    playbook_markdown: string;
  }>(
    `SELECT org_id, company_name, currency, reorder_approval_threshold_cents, playbook_markdown
     FROM public.tenants
     WHERE org_id = $1
     LIMIT 1`,
    [ctx.orgId],
  );
  const row = res.rows[0];
  if (!row) {
    return {
      orgId: ctx.orgId,
      companyName: "Stockroom Company",
      currency: "USD",
      reorderApprovalThresholdCents: 100000,
      playbookMarkdown:
        "No custom company reorder playbook configured yet. Follow standard FEFO picking and reorder items below their reorder point.",
    };
  }
  return {
    orgId: row.org_id,
    companyName: row.company_name,
    currency: row.currency,
    reorderApprovalThresholdCents: Math.trunc(
      toNum(row.reorder_approval_threshold_cents),
    ),
    playbookMarkdown: row.playbook_markdown,
  };
}

export async function getInventoryKpis(
  tx: SqlExecutor,
  ctx: TenantContext,
): Promise<InventoryKpisDbResult> {
  const tenant = await getTenantConfig(tx, ctx);

  const stockRes = await tx.query<{
    total_value_cents: string | number;
    total_skus: string | number;
    low_stock_skus: string | number;
  }>(
    `WITH sku_totals AS (
       SELECT p.sku,
              p.unit_cost_cents,
              p.reorder_point,
              COALESCE(SUM(b.quantity_on_hand), 0)::int AS on_hand
       FROM public.products p
       LEFT JOIN public.stock_batches b
         ON b.org_id = p.org_id AND b.sku = p.sku
       WHERE p.org_id = $1
       GROUP BY p.sku, p.unit_cost_cents, p.reorder_point
     )
     SELECT
       COALESCE(SUM(on_hand * unit_cost_cents), 0)::bigint AS total_value_cents,
       COUNT(*)::int AS total_skus,
       COUNT(*) FILTER (WHERE on_hand <= reorder_point)::int AS low_stock_skus
     FROM sku_totals`,
    [ctx.orgId],
  );

  const batchRes = await tx.query<{
    expiring_soon: string | number;
    expired_count: string | number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE quantity_on_hand > 0 AND expires_on >= CURRENT_DATE AND expires_on <= CURRENT_DATE + INTERVAL '14 days')::int AS expiring_soon,
       COUNT(*) FILTER (WHERE quantity_on_hand > 0 AND expires_on < CURRENT_DATE)::int AS expired_count
     FROM public.stock_batches
     WHERE org_id = $1`,
    [ctx.orgId],
  );

  const poRes = await tx.query<{
    pending_approval: string | number;
    open_pos: string | number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approval,
       COUNT(*) FILTER (WHERE status IN ('pending_approval', 'approved', 'sent'))::int AS open_pos
     FROM public.purchase_orders
     WHERE org_id = $1`,
    [ctx.orgId],
  );

  return {
    currency: tenant.currency,
    companyName: tenant.companyName,
    totalInventoryValueCents: Math.trunc(
      toNum(stockRes.rows[0]?.total_value_cents),
    ),
    totalSkuCount: Math.trunc(toNum(stockRes.rows[0]?.total_skus)),
    lowStockSkuCount: Math.trunc(toNum(stockRes.rows[0]?.low_stock_skus)),
    expiringBatchesCount: Math.trunc(toNum(batchRes.rows[0]?.expiring_soon)),
    expiredBatchesCount: Math.trunc(toNum(batchRes.rows[0]?.expired_count)),
    pendingApprovalPoCount: Math.trunc(toNum(poRes.rows[0]?.pending_approval)),
    openPoCount: Math.trunc(toNum(poRes.rows[0]?.open_pos)),
  };
}

export async function listStockLevels(
  tx: SqlExecutor,
  ctx: TenantContext,
  filters: {
    lowStockOnly?: boolean;
    expiringWithinDays?: number;
    category?: string;
    search?: string;
  } = {},
): Promise<StockLevelItem[]> {
  const prodRes = await tx.query<{
    sku: string;
    name: string;
    category: string;
    default_supplier_id: string;
    supplier_name: string;
    unit_cost_cents: number;
    reorder_point: number;
    daily_usage_rate: string | number;
    unit: string;
  }>(
    `SELECT p.sku, p.name, p.category, p.default_supplier_id,
            s.name AS supplier_name, p.unit_cost_cents, p.reorder_point,
            p.daily_usage_rate, p.unit
     FROM public.products p
     INNER JOIN public.suppliers s
       ON s.org_id = p.org_id AND s.supplier_id = p.default_supplier_id
     WHERE p.org_id = $1
     ORDER BY p.sku ASC`,
    [ctx.orgId],
  );

  const batchRes = await tx.query<{
    batch_id: string;
    sku: string;
    quantity_on_hand: number;
    expires_on: string;
    warehouse_bin: string;
  }>(
    `SELECT batch_id, sku, quantity_on_hand, expires_on::text AS expires_on, warehouse_bin
     FROM public.stock_batches
     WHERE org_id = $1 AND quantity_on_hand > 0
     ORDER BY expires_on ASC, batch_id ASC`,
    [ctx.orgId],
  );

  const batchesBySku = new Map<string, StockBatchSummary[]>();
  for (const b of batchRes.rows) {
    const expiresOn = String(b.expires_on).slice(0, 10);
    const days = daysBetweenTodayAndIsoDate(expiresOn);
    const entry: StockBatchSummary = {
      batchId: b.batch_id,
      quantityOnHand: Math.trunc(toNum(b.quantity_on_hand)),
      expiresOn,
      daysUntilExpiry: days,
      risk: classifyFefoRisk(days),
      warehouseBin: b.warehouse_bin,
    };
    const arr = batchesBySku.get(b.sku) ?? [];
    arr.push(entry);
    batchesBySku.set(b.sku, arr);
  }

  const normalizedCategory = filters.category?.trim().toLowerCase();
  const normalizedSearch = filters.search?.trim().toLowerCase();

  const out: StockLevelItem[] = [];
  for (const p of prodRes.rows) {
    if (
      normalizedCategory &&
      p.category.toLowerCase() !== normalizedCategory
    ) {
      continue;
    }
    if (
      normalizedSearch &&
      !p.sku.toLowerCase().includes(normalizedSearch) &&
      !p.name.toLowerCase().includes(normalizedSearch) &&
      !p.category.toLowerCase().includes(normalizedSearch)
    ) {
      continue;
    }

    const batches = batchesBySku.get(p.sku) ?? [];
    const onHand = batches.reduce((sum, b) => sum + b.quantityOnHand, 0);
    const dailyUsage = Math.max(0, toNum(p.daily_usage_rate));
    const runway =
      dailyUsage > 0 ? Math.round((onHand / dailyUsage) * 10) / 10 : 999;
    const isLowStock = onHand <= Math.trunc(toNum(p.reorder_point));
    const nearest = batches[0] ?? null;
    const nearestRisk: FefoRiskLevel = nearest ? nearest.risk : "safe";

    if (filters.lowStockOnly && !isLowStock) {
      continue;
    }
    if (
      filters.expiringWithinDays !== undefined &&
      (nearest === null || nearest.daysUntilExpiry > filters.expiringWithinDays)
    ) {
      continue;
    }

    out.push({
      sku: p.sku,
      name: p.name,
      category: p.category,
      defaultSupplierId: p.default_supplier_id,
      supplierName: p.supplier_name,
      unitCostCents: Math.trunc(toNum(p.unit_cost_cents)),
      reorderPoint: Math.trunc(toNum(p.reorder_point)),
      dailyUsageRate: dailyUsage,
      unit: p.unit,
      quantityOnHand: onHand,
      daysOfStockRunway: runway,
      isLowStock,
      nearestExpiryDate: nearest?.expiresOn ?? null,
      daysUntilNearestExpiry: nearest?.daysUntilExpiry ?? null,
      fefoRisk: nearestRisk,
      batches,
    });
  }

  return out;
}

export async function recordStockMovement(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: {
    sku: string;
    batchId: string;
    movementType: "receipt" | "sale" | "adjustment";
    quantityDelta: number;
    note?: string;
  },
): Promise<{
  movementId: string;
  sku: string;
  batchId: string;
  newQuantityOnHand: number;
}> {
  if (input.quantityDelta === 0) {
    throw new ToolValidationError("quantityDelta must be non-zero.");
  }
  if (input.movementType === "receipt" && input.quantityDelta < 0) {
    throw new ToolValidationError("receipt movement requires positive quantityDelta.");
  }
  if (input.movementType === "sale" && input.quantityDelta > 0) {
    throw new ToolValidationError("sale movement requires negative quantityDelta.");
  }

  const batchRes = await tx.query<{
    batch_id: string;
    sku: string;
    quantity_on_hand: number;
  }>(
    `SELECT batch_id, sku, quantity_on_hand
     FROM public.stock_batches
     WHERE org_id = $1 AND batch_id = $2 AND sku = $3
     LIMIT 1`,
    [ctx.orgId, input.batchId, input.sku],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    throw new ResourceNotFoundError(
      `Batch "${input.batchId}" for SKU "${input.sku}" was not found in your company.`,
    );
  }

  const nextQty = Math.trunc(toNum(batch.quantity_on_hand)) + input.quantityDelta;
  if (nextQty < 0) {
    throw new ToolValidationError(
      `Insufficient stock in batch "${input.batchId}": on hand is ${batch.quantity_on_hand}, delta ${input.quantityDelta} would go below zero.`,
    );
  }

  const movementId = `MOV-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  await tx.query(
    `UPDATE public.stock_batches
     SET quantity_on_hand = $3
     WHERE org_id = $1 AND batch_id = $2`,
    [ctx.orgId, input.batchId, nextQty],
  );
  await tx.query(
    `INSERT INTO public.stock_movements (org_id, movement_id, sku, batch_id, movement_type, quantity_delta, actor_user_id, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      ctx.orgId,
      movementId,
      input.sku,
      input.batchId,
      input.movementType,
      input.quantityDelta,
      ctx.userId,
      input.note?.trim() ?? "",
    ],
  );

  return {
    movementId,
    sku: input.sku,
    batchId: input.batchId,
    newQuantityOnHand: nextQty,
  };
}

export async function writeOffExpiredBatch(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { batchId: string; reason: string },
): Promise<{
  movementId: string;
  batchId: string;
  sku: string;
  unitsWrittenOff: number;
}> {
  const batchRes = await tx.query<{
    batch_id: string;
    sku: string;
    quantity_on_hand: number;
    expires_on: string;
  }>(
    `SELECT batch_id, sku, quantity_on_hand, expires_on::text AS expires_on
     FROM public.stock_batches
     WHERE org_id = $1 AND batch_id = $2
     LIMIT 1`,
    [ctx.orgId, input.batchId],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    throw new ResourceNotFoundError(
      `Batch "${input.batchId}" was not found in your company.`,
    );
  }
  const qty = Math.trunc(toNum(batch.quantity_on_hand));
  if (qty <= 0) {
    throw new ToolValidationError(
      `Batch "${input.batchId}" already has 0 units on hand.`,
    );
  }

  const movementId = `MOV-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  await tx.query(
    `UPDATE public.stock_batches
     SET quantity_on_hand = 0
     WHERE org_id = $1 AND batch_id = $2`,
    [ctx.orgId, input.batchId],
  );
  await tx.query(
    `INSERT INTO public.stock_movements (org_id, movement_id, sku, batch_id, movement_type, quantity_delta, actor_user_id, note)
     VALUES ($1, $2, $3, $4, 'write_off', $5, $6, $7)`,
    [
      ctx.orgId,
      movementId,
      batch.sku,
      input.batchId,
      -qty,
      ctx.userId,
      input.reason.trim(),
    ],
  );

  return {
    movementId,
    batchId: batch.batch_id,
    sku: batch.sku,
    unitsWrittenOff: qty,
  };
}

export async function listSuppliers(
  tx: SqlExecutor,
  ctx: TenantContext,
): Promise<SupplierRecord[]> {
  const res = await tx.query<{
    supplier_id: string;
    name: string;
    lead_time_days: number;
    payment_terms: string;
    notes: string;
    sku_count: string | number;
  }>(
    `SELECT s.supplier_id, s.name, s.lead_time_days, s.payment_terms, s.notes,
            COUNT(p.sku)::int AS sku_count
     FROM public.suppliers s
     LEFT JOIN public.products p
       ON p.org_id = s.org_id AND p.default_supplier_id = s.supplier_id
     WHERE s.org_id = $1
     GROUP BY s.supplier_id, s.name, s.lead_time_days, s.payment_terms, s.notes
     ORDER BY s.name ASC`,
    [ctx.orgId],
  );
  return res.rows.map((r) => ({
    supplierId: r.supplier_id,
    name: r.name,
    leadTimeDays: Math.trunc(toNum(r.lead_time_days)),
    paymentTerms: r.payment_terms,
    notes: r.notes,
    skuCount: Math.trunc(toNum(r.sku_count)),
  }));
}

async function hydratePurchaseOrders(
  tx: SqlExecutor,
  ctx: TenantContext,
  poRows: Array<{
    po_id: string;
    supplier_id: string;
    supplier_name: string;
    status: PurchaseOrderRecord["status"];
    total_cents: number;
    created_by_user_id: string;
    approved_by_user_id: string | null;
    workflow_instance_id: string | null;
    notes: string;
    expected_delivery_date: string | null;
    delivered_at: string | null;
    created_at: string;
  }>,
): Promise<PurchaseOrderRecord[]> {
  if (poRows.length === 0) {
    return [];
  }
  const poIds = poRows.map((p) => p.po_id);
  const itemsRes = await tx.query<{
    po_id: string;
    sku: string;
    product_name: string;
    quantity: number;
    unit_cost_cents: number;
    baseline_unit_cost_cents: number;
  }>(
    `SELECT i.po_id, i.sku, p.name AS product_name, i.quantity,
            i.unit_cost_cents, p.unit_cost_cents AS baseline_unit_cost_cents
     FROM public.purchase_order_items i
     INNER JOIN public.products p
       ON p.org_id = i.org_id AND p.sku = i.sku
     WHERE i.org_id = $1 AND i.po_id = ANY($2::text[])
     ORDER BY i.sku ASC`,
    [ctx.orgId, poIds],
  );

  const byPo = new Map<string, PurchaseOrderLineDetail[]>();
  for (const row of itemsRes.rows) {
    const unitCost = Math.trunc(toNum(row.unit_cost_cents));
    const baseline = Math.trunc(toNum(row.baseline_unit_cost_cents));
    const variance =
      baseline > 0 ? Math.round(((unitCost - baseline) / baseline) * 1000) / 10 : 0;
    const qty = Math.trunc(toNum(row.quantity));
    const list = byPo.get(row.po_id) ?? [];
    list.push({
      sku: row.sku,
      productName: row.product_name,
      quantity: qty,
      unitCostCents: unitCost,
      baselineUnitCostCents: baseline,
      costVariancePercent: variance,
      lineTotalCents: qty * unitCost,
    });
    byPo.set(row.po_id, list);
  }

  return poRows.map((p) => {
    const items = byPo.get(p.po_id) ?? [];
    return {
      poId: p.po_id,
      supplierId: p.supplier_id,
      supplierName: p.supplier_name,
      status: p.status,
      totalCents: Math.trunc(toNum(p.total_cents)),
      createdByUserId: p.created_by_user_id,
      approvedByUserId: p.approved_by_user_id,
      workflowInstanceId: p.workflow_instance_id,
      notes: p.notes,
      expectedDeliveryDate: p.expected_delivery_date
        ? String(p.expected_delivery_date).slice(0, 10)
        : null,
      deliveredAt: p.delivered_at ? String(p.delivered_at) : null,
      createdAt: String(p.created_at),
      items,
      hasCostVarianceAlert: items.some((i) => Math.abs(i.costVariancePercent) > 5),
    };
  });
}

export async function listPurchaseOrders(
  tx: SqlExecutor,
  ctx: TenantContext,
  status?: PurchaseOrderRecord["status"],
): Promise<PurchaseOrderRecord[]> {
  const params: unknown[] = [ctx.orgId];
  const where = ["po.org_id = $1"];
  if (status) {
    params.push(status);
    where.push(`po.status = $${params.length}`);
  }
  const res = await tx.query<{
    po_id: string;
    supplier_id: string;
    supplier_name: string;
    status: PurchaseOrderRecord["status"];
    total_cents: number;
    created_by_user_id: string;
    approved_by_user_id: string | null;
    workflow_instance_id: string | null;
    notes: string;
    expected_delivery_date: string | null;
    delivered_at: string | null;
    created_at: string;
  }>(
    `SELECT po.po_id, po.supplier_id, s.name AS supplier_name, po.status,
            po.total_cents, po.created_by_user_id, po.approved_by_user_id,
            po.workflow_instance_id, po.notes, po.expected_delivery_date::text AS expected_delivery_date,
            po.delivered_at::text AS delivered_at, po.created_at::text AS created_at
     FROM public.purchase_orders po
     INNER JOIN public.suppliers s
       ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     WHERE ${where.join(" AND ")}
     ORDER BY po.created_at DESC
     LIMIT 30`,
    params,
  );
  return hydratePurchaseOrders(tx, ctx, res.rows);
}

export async function getPurchaseOrder(
  tx: SqlExecutor,
  ctx: TenantContext,
  poId: string,
): Promise<PurchaseOrderRecord> {
  const res = await tx.query<{
    po_id: string;
    supplier_id: string;
    supplier_name: string;
    status: PurchaseOrderRecord["status"];
    total_cents: number;
    created_by_user_id: string;
    approved_by_user_id: string | null;
    workflow_instance_id: string | null;
    notes: string;
    expected_delivery_date: string | null;
    delivered_at: string | null;
    created_at: string;
  }>(
    `SELECT po.po_id, po.supplier_id, s.name AS supplier_name, po.status,
            po.total_cents, po.created_by_user_id, po.approved_by_user_id,
            po.workflow_instance_id, po.notes, po.expected_delivery_date::text AS expected_delivery_date,
            po.delivered_at::text AS delivered_at, po.created_at::text AS created_at
     FROM public.purchase_orders po
     INNER JOIN public.suppliers s
       ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     WHERE po.org_id = $1 AND po.po_id = $2
     LIMIT 1`,
    [ctx.orgId, poId],
  );
  const hydrated = await hydratePurchaseOrders(tx, ctx, res.rows);
  if (!hydrated[0]) {
    throw new ResourceNotFoundError(
      `Purchase order "${poId}" was not found in your company.`,
    );
  }
  return hydrated[0];
}

export async function cancelPurchaseOrder(
  tx: SqlExecutor,
  ctx: TenantContext,
  poId: string,
): Promise<PurchaseOrderRecord> {
  const existing = await getPurchaseOrder(tx, ctx, poId);
  if (existing.status === "delivered" || existing.status === "cancelled") {
    throw new ToolValidationError(
      `Purchase order "${poId}" cannot be cancelled because its status is "${existing.status}".`,
    );
  }
  await tx.query(
    `UPDATE public.purchase_orders
     SET status = 'cancelled'
     WHERE org_id = $1 AND po_id = $2`,
    [ctx.orgId, poId],
  );
  return { ...existing, status: "cancelled" };
}

export async function validatePoDraftRefs(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { supplierId?: string; skus: string[] },
): Promise<void> {
  if (input.supplierId) {
    const sup = await tx.query<{ supplier_id: string }>(
      `SELECT supplier_id FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
      [ctx.orgId, input.supplierId],
    );
    if (sup.rows.length === 0) {
      throw new ResourceNotFoundError(
        `Supplier "${input.supplierId}" does not belong to your company.`,
      );
    }
  }
  if (input.skus.length > 0) {
    const prods = await tx.query<{ sku: string }>(
      `SELECT sku FROM public.products WHERE org_id = $1 AND sku = ANY($2::text[])`,
      [ctx.orgId, input.skus],
    );
    const found = new Set(prods.rows.map((r) => r.sku));
    const missing = input.skus.filter((s) => !found.has(s));
    if (missing.length > 0) {
      throw new ResourceNotFoundError(
        `SKU(s) not found in your company catalog: ${missing.join(", ")}.`,
      );
    }
  }
}

export async function enrichPoDraft(
  tx: SqlExecutor,
  ctx: TenantContext,
  draft: {
    supplierId: string | null;
    notes: string;
    items: Array<{ sku: string; quantity: number; unitCostCents?: number }>;
    updatedAt: string;
  },
): Promise<EnrichedPoDraft> {
  let supplierName: string | null = null;
  if (draft.supplierId) {
    const sup = await tx.query<{ name: string }>(
      `SELECT name FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
      [ctx.orgId, draft.supplierId],
    );
    supplierName = sup.rows[0]?.name ?? null;
  }

  const skus = draft.items.map((i) => i.sku);
  const prodMap = new Map<string, { name: string; unitCostCents: number }>();
  if (skus.length > 0) {
    const res = await tx.query<{
      sku: string;
      name: string;
      unit_cost_cents: number;
    }>(
      `SELECT sku, name, unit_cost_cents FROM public.products WHERE org_id = $1 AND sku = ANY($2::text[])`,
      [ctx.orgId, skus],
    );
    for (const r of res.rows) {
      prodMap.set(r.sku, {
        name: r.name,
        unitCostCents: Math.trunc(toNum(r.unit_cost_cents)),
      });
    }
  }

  let totalUnits = 0;
  let estimatedTotalCents = 0;
  const enrichedItems = draft.items.map((item) => {
    const prod = prodMap.get(item.sku);
    const baseline = prod?.unitCostCents ?? 0;
    const unitCost =
      item.unitCostCents !== undefined ? item.unitCostCents : baseline;
    const lineTotal = item.quantity * unitCost;
    totalUnits += item.quantity;
    estimatedTotalCents += lineTotal;
    return {
      sku: item.sku,
      productName: prod?.name ?? item.sku,
      quantity: item.quantity,
      unitCostCents: unitCost,
      baselineUnitCostCents: baseline,
      lineTotalCents: lineTotal,
    };
  });

  return {
    supplierId: draft.supplierId,
    supplierName,
    notes: draft.notes,
    itemCount: enrichedItems.length,
    totalUnits,
    estimatedTotalCents,
    items: enrichedItems,
    updatedAt: draft.updatedAt,
  };
}

export async function insertPurchaseOrderFromDraft(
  tx: SqlExecutor,
  ctx: TenantContext,
  enriched: EnrichedPoDraft,
  workflowInstanceId: string,
): Promise<PurchaseOrderRecord> {
  if (!enriched.supplierId) {
    throw new ToolValidationError(
      "Draft must specify a supplierId before submitting.",
    );
  }
  if (enriched.items.length === 0) {
    throw new ToolValidationError(
      "Draft must contain at least one SKU before submitting.",
    );
  }

  const supRes = await tx.query<{ name: string; lead_time_days: number }>(
    `SELECT name, lead_time_days FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
    [ctx.orgId, enriched.supplierId],
  );
  if (!supRes.rows[0]) {
    throw new ResourceNotFoundError(
      `Supplier "${enriched.supplierId}" does not belong to your company.`,
    );
  }
  const leadDays = Math.trunc(toNum(supRes.rows[0].lead_time_days));
  const expectedDate = new Date(Date.now() + leadDays * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const poId = `PO-${crypto.randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;

  await tx.query(
    `INSERT INTO public.purchase_orders (
       org_id, po_id, supplier_id, status, total_cents,
       created_by_user_id, workflow_instance_id, notes, expected_delivery_date
     ) VALUES ($1, $2, $3, 'pending_approval', $4, $5, $6, $7, $8::date)`,
    [
      ctx.orgId,
      poId,
      enriched.supplierId,
      enriched.estimatedTotalCents,
      ctx.userId,
      workflowInstanceId,
      enriched.notes,
      expectedDate,
    ],
  );

  for (const item of enriched.items) {
    await tx.query(
      `INSERT INTO public.purchase_order_items (org_id, po_id, sku, quantity, unit_cost_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [ctx.orgId, poId, item.sku, item.quantity, item.unitCostCents],
    );
  }

  return getPurchaseOrder(tx, ctx, poId);
}
