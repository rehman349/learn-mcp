import {
  ResourceNotFoundError,
  ToolValidationError,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "./db";
import { withTraceSpan } from "./observability";
import {
  tenantKvKey,
  type DatabaseBindingName,
  type TenantContext,
  type TenantTier,
} from "./tenant";

export const SCHEMA_FILTERS = ["all", "public", "staging"] as const;
export type SchemaFilter = (typeof SCHEMA_FILTERS)[number];

export const ORDER_STATUSES = ["completed", "pending", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const NEW_ORDER_STATUSES = ["pending", "completed"] as const;
export type NewOrderStatus = (typeof NEW_ORDER_STATUSES)[number];

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value_by_month",
  "price_drift_check",
  "repeat_customers",
  "top_product_per_category",
] as const;
export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "product_revenue_and_1nf",
  "category_tax_consistency",
  "historical_vs_catalog_price",
] as const;
export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

export interface ColumnMetadata {
  name: string;
  dataType: string;
  nullable: boolean;
}

export interface ConstraintMetadata {
  name: string;
  type: "PRIMARY KEY" | "FOREIGN KEY" | "UNIQUE" | "CHECK";
  definition: string;
}

export interface TableSchemaSummary {
  schema: string;
  table: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  rowCount: number;
  columns: ColumnMetadata[];
  constraints: ConstraintMetadata[];
}

export interface DescribeSchemaResult {
  schemaFilter: SchemaFilter;
  orgId: string;
  databaseTier: TenantTier;
  routingTarget: DatabaseBindingName;
  tables: TableSchemaSummary[];
  normalizationNotes: string[];
}

export interface BusinessQuestionResult {
  question: BusinessQuestion;
  title: string;
  description: string;
  rowCount: number;
  rows: Array<Record<string, string | number | boolean | null>>;
}

export interface CompareDesignsResult {
  comparison: DesignComparison;
  title: string;
  flatSummary: Record<string, unknown>;
  normalizedSummary: Record<string, unknown>;
  anomaliesDetected: number;
  explanation: string;
}

export interface ListOrdersInput {
  startDate?: string;
  endDate?: string;
  customerId?: string;
  customerName?: string;
  productId?: string;
  sku?: string;
  status?: OrderStatus;
  limit?: number;
  cursor?: string;
}

export interface OrderSummaryItem {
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

export interface ListOrdersResult {
  orders: OrderSummaryItem[];
  returnedCount: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface OrderDetailLine {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderDetailResult {
  orderId: string;
  orderDate: string;
  status: OrderStatus;
  customerId: string;
  customerName: string;
  customerCity: string;
  itemCount: number;
  totalUnits: number;
  orderTotal: number;
  items: OrderDetailLine[];
}

export interface GetSalesSummaryInput {
  groupBy: SummaryGroupBy;
  startDate?: string;
  endDate?: string;
  status?: OrderStatus;
  limit?: number;
}

export interface SalesSummaryTotals {
  orderCount: number;
  unitsSold: number;
  revenue: number;
}

export interface GetSalesSummaryResult {
  groupBy: SummaryGroupBy;
  status: OrderStatus;
  startDate: string | null;
  endDate: string | null;
  totals: SalesSummaryTotals;
  groupCount: number;
  groups: Array<Record<string, string | number | boolean | null>>;
}

export interface CreateOrderLineInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  status?: NewOrderStatus;
  items: CreateOrderLineInput[];
}

export interface CreatedOrderLine {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface CreateOrderResult {
  orderId: string;
  orderDate: string;
  status: NewOrderStatus;
  customerId: string;
  customerName: string;
  itemCount: number;
  totalUnits: number;
  orderTotal: number;
  monthlyCompletedRevenue: number | null;
  items: CreatedOrderLine[];
}

export interface CancelOrderResult {
  orderId: string;
  previousStatus: OrderStatus;
  status: "cancelled";
  orderDate: string;
  customerId: string;
  customerName: string;
  itemCount: number;
  totalUnits: number;
  orderTotal: number;
}

export interface OrderFormCustomer {
  customerId: string;
  name: string;
  city: string;
}

export interface OrderFormProduct {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
}

export interface OpenOrderFormResult {
  currency: string;
  defaultOrderDate: string;
  selectedCustomerId: string | null;
  customers: OrderFormCustomer[];
  products: OrderFormProduct[];
  truncated: boolean;
}

export async function getOrderFormData(
  tx: SqlExecutor,
  ctx: TenantContext,
  currency: string,
  customerId?: string,
): Promise<OpenOrderFormResult> {
  let selectedCustomerId: string | null = null;
  if (customerId !== undefined) {
    const cleanId = customerId.trim();
    const matchRes = await tx.query<{ customer_id: string }>(
      `SELECT customer_id
       FROM public.customers
       WHERE org_id = $1 AND customer_id = $2`,
      [ctx.orgId, cleanId],
    );
    if (!matchRes.rows[0]) {
      throw new ResourceNotFoundError("Customer not found.");
    }
    selectedCustomerId = matchRes.rows[0].customer_id;
  }

  const customersRes = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
     ORDER BY name ASC
     LIMIT 100`,
    [ctx.orgId],
  );

  const productsRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    catalog_price: number | string;
  }>(
    `SELECT p.product_id,
            p.sku,
            p.name,
            c.name AS category_name,
            p.catalog_price::float8 AS catalog_price
     FROM public.products p
     INNER JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.is_active = true
     ORDER BY p.name ASC
     LIMIT 200`,
    [ctx.orgId],
  );

  return {
    currency,
    defaultOrderDate: new Date().toISOString().slice(0, 10),
    selectedCustomerId,
    customers: customersRes.rows.map((row) => ({
      customerId: row.customer_id,
      name: row.name,
      city: row.city,
    })),
    products: productsRes.rows.map((row) => ({
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      categoryName: row.category_name,
      catalogPrice: roundMoney(toNumber(row.catalog_price)),
    })),
    truncated: false,
  };
}

export interface CompanySettings {
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
}

export interface CompanySettingsResult extends CompanySettings {
  cacheKey: string;
  source: "kv_cache" | "database";
}

export interface UpdateCompanySettingsInput {
  currency?: string;
  fiscalYearStartMonth?: number;
  salesThreshold?: number;
}

interface CatalogTableRow extends Record<string, unknown> {
  schema_name: string;
  table_name: string;
  rls_enabled: boolean;
  rls_forced: boolean;
}

interface CatalogColumnRow extends Record<string, unknown> {
  schema_name: string;
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
}

interface CatalogConstraintRow extends Record<string, unknown> {
  schema_name: string;
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  definition: string;
}

interface CountRow extends Record<string, unknown> {
  row_count: number | string;
}

interface OrderListRow extends Record<string, unknown> {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  customer_city: string;
  item_count: number | string;
  total_units: number | string;
  order_total: number | string;
}

interface OrderHeaderRow extends Record<string, unknown> {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  customer_city: string;
}

interface OrderItemDetailRow extends Record<string, unknown> {
  product_id: string;
  sku: string;
  product_name: string;
  quantity: number | string;
  unit_price: number | string;
}

interface SummaryTotalsRow extends Record<string, unknown> {
  order_count: number | string;
  units_sold: number | string;
  revenue: number | string;
}

interface CustomerLookupRow extends Record<string, unknown> {
  customer_id: string;
  name: string;
}

interface ProductLookupRow extends Record<string, unknown> {
  product_id: string;
  sku: string;
  name: string;
  catalog_price: string | number;
  is_active: boolean;
}

interface CompanySettingsRow extends Record<string, unknown> {
  currency: string;
  fiscal_year_start_month: number | string;
  sales_threshold: number | string;
}

interface CachedCompanySettingsPayload {
  orgId: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
}

interface CursorPayload {
  t: string;
  d: string;
  id: string;
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MAX_PAGE_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 10;
const DEFAULT_SUMMARY_LIMIT = 12;
const SETTINGS_CACHE_TTL_SECONDS = 300;

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 10000,
};

const INSPECTED_TABLES: ReadonlyArray<{ schema: string; table: string }> = [
  { schema: "public", table: "customers" },
  { schema: "public", table: "categories" },
  { schema: "public", table: "products" },
  { schema: "public", table: "orders" },
  { schema: "public", table: "order_items" },
  { schema: "public", table: "tenants" },
  { schema: "public", table: "company_settings" },
  { schema: "public", table: "policy_documents" },
  { schema: "public", table: "policy_passages" },
  { schema: "public", table: "company_playbooks" },
  { schema: "public", table: "order_imports" },
  { schema: "public", table: "order_import_rows" },
  { schema: "public", table: "domain_events" },
  { schema: "public", table: "tool_audit_logs" },
  { schema: "staging", table: "flat_sales" },
];

const TABLE_COUNT_SQL: Record<string, string> = {
  "public.customers":
    "SELECT COUNT(*)::int AS row_count FROM public.customers WHERE org_id = $1",
  "public.categories":
    "SELECT COUNT(*)::int AS row_count FROM public.categories WHERE org_id = $1",
  "public.products":
    "SELECT COUNT(*)::int AS row_count FROM public.products WHERE org_id = $1",
  "public.orders":
    "SELECT COUNT(*)::int AS row_count FROM public.orders WHERE org_id = $1",
  "public.order_items":
    "SELECT COUNT(*)::int AS row_count FROM public.order_items WHERE org_id = $1",
  "public.tenants":
    "SELECT COUNT(*)::int AS row_count FROM public.tenants WHERE org_id = $1",
  "public.company_settings":
    "SELECT COUNT(*)::int AS row_count FROM public.company_settings WHERE org_id = $1",
  "public.policy_documents":
    "SELECT COUNT(*)::int AS row_count FROM public.policy_documents WHERE org_id = $1",
  "public.policy_passages":
    "SELECT COUNT(*)::int AS row_count FROM public.policy_passages WHERE org_id = $1",
  "public.company_playbooks":
    "SELECT COUNT(*)::int AS row_count FROM public.company_playbooks WHERE org_id = $1",
  "public.order_imports":
    "SELECT COUNT(*)::int AS row_count FROM public.order_imports WHERE org_id = $1",
  "public.order_import_rows":
    "SELECT COUNT(*)::int AS row_count FROM public.order_import_rows WHERE org_id = $1",
  "public.domain_events":
    "SELECT COUNT(*)::int AS row_count FROM public.domain_events WHERE org_id = $1",
  "public.tool_audit_logs":
    "SELECT COUNT(*)::int AS row_count FROM public.tool_audit_logs WHERE org_id = $1",
  "staging.flat_sales":
    "SELECT COUNT(*)::int AS row_count FROM staging.flat_sales WHERE org_id = $1",
};

function mapConstraintType(
  code: string,
): "PRIMARY KEY" | "FOREIGN KEY" | "UNIQUE" | "CHECK" | null {
  if (code === "p") {
    return "PRIMARY KEY";
  }
  if (code === "f") {
    return "FOREIGN KEY";
  }
  if (code === "u") {
    return "UNIQUE";
  }
  if (code === "c") {
    return "CHECK";
  }
  return null;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value: number): number {
  return Number(value.toFixed(2));
}

function normalizeRows(
  rows: Array<Record<string, unknown>>,
): Array<Record<string, string | number | boolean | null>> {
  return rows.map((row) => {
    const out: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(row)) {
      if (
        value === null ||
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        out[key] = value;
      } else {
        out[key] = String(value);
      }
    }
    return out;
  });
}

function assertValidIsoDate(value: string, fieldName: string): void {
  if (!ISO_DATE_PATTERN.test(value)) {
    throw new ToolValidationError(`${fieldName} must use YYYY-MM-DD format.`);
  }
  const parts = value.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== day
  ) {
    throw new ToolValidationError(`${fieldName} is not a valid calendar date.`);
  }
}

function assertValidDateRange(startDate?: string, endDate?: string): void {
  if (startDate !== undefined) {
    assertValidIsoDate(startDate, "startDate");
  }
  if (endDate !== undefined) {
    assertValidIsoDate(endDate, "endDate");
  }
  if (startDate && endDate && startDate > endDate) {
    throw new ToolValidationError(
      "startDate must be earlier than or equal to endDate.",
    );
  }
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeBase64Url(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padding = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padding);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new TextDecoder().decode(bytes);
}

async function computeTenantCursorScope(orgId: string): Promise<string> {
  const payload = new TextEncoder().encode(`stockroom-cursor-v1:${orgId}`);
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest).slice(0, 8))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function encodeOrderCursor(
  orgId: string,
  orderDate: string,
  orderId: string,
): Promise<string> {
  const scope = await computeTenantCursorScope(orgId);
  const payload: CursorPayload = { t: scope, d: orderDate, id: orderId };
  return encodeBase64Url(JSON.stringify(payload));
}

export async function decodeOrderCursor(
  orgId: string,
  cursor: string,
): Promise<{ orderDate: string; orderId: string }> {
  const invalidMessage =
    "Invalid pagination cursor. Omit cursor to start from the first page.";
  try {
    const raw = decodeBase64Url(cursor);
    const parsed = JSON.parse(raw) as Partial<CursorPayload>;
    const expectedScope = await computeTenantCursorScope(orgId);
    if (
      typeof parsed.t !== "string" ||
      parsed.t !== expectedScope ||
      typeof parsed.d !== "string" ||
      typeof parsed.id !== "string" ||
      parsed.id.length === 0 ||
      parsed.id.length > 120
    ) {
      throw new ToolValidationError(invalidMessage);
    }
    assertValidIsoDate(parsed.d, "cursor");
    return { orderDate: parsed.d, orderId: parsed.id };
  } catch (error) {
    if (
      error instanceof ToolValidationError &&
      error.message === invalidMessage
    ) {
      throw error;
    }
    throw new ToolValidationError(invalidMessage);
  }
}

export async function describeSchema(
  tx: SqlExecutor,
  ctx: TenantContext,
  schemaFilter: SchemaFilter,
): Promise<DescribeSchemaResult> {
  const targetSchemas =
    schemaFilter === "all" ? ["public", "staging"] : [schemaFilter];

  const tablesRes = await tx.query<CatalogTableRow>(
    `SELECT n.nspname AS schema_name,
            c.relname AS table_name,
            c.relrowsecurity AS rls_enabled,
            c.relforcerowsecurity AS rls_forced
     FROM pg_class c
     INNER JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r'
       AND n.nspname = ANY($1::text[])
       AND (
         (n.nspname = 'public' AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items', 'tenants', 'company_settings', 'policy_documents', 'policy_passages', 'company_playbooks', 'order_imports', 'order_import_rows', 'domain_events', 'tool_audit_logs'))
         OR (n.nspname = 'staging' AND c.relname = 'flat_sales')
       )
     ORDER BY n.nspname ASC, c.relname ASC`,
    [targetSchemas],
  );

  const columnsRes = await tx.query<CatalogColumnRow>(
    `SELECT table_schema AS schema_name,
            table_name,
            column_name,
            data_type,
            is_nullable
     FROM information_schema.columns
     WHERE table_schema = ANY($1::text[])
       AND (
         (table_schema = 'public' AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items', 'tenants', 'company_settings', 'policy_documents', 'policy_passages', 'company_playbooks', 'order_imports', 'order_import_rows', 'domain_events', 'tool_audit_logs'))
         OR (table_schema = 'staging' AND table_name = 'flat_sales')
       )
     ORDER BY table_schema ASC, table_name ASC, ordinal_position ASC`,
    [targetSchemas],
  );

  const constraintsRes = await tx.query<CatalogConstraintRow>(
    `SELECT n.nspname AS schema_name,
            c.relname AS table_name,
            con.conname AS constraint_name,
            con.contype::text AS constraint_type,
            pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con
     INNER JOIN pg_class c ON c.oid = con.conrelid
     INNER JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1::text[])
       AND con.contype IN ('p', 'f', 'u', 'c')
       AND (
         (n.nspname = 'public' AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items', 'tenants', 'company_settings', 'policy_documents', 'policy_passages', 'company_playbooks', 'order_imports', 'order_import_rows', 'domain_events', 'tool_audit_logs'))
         OR (n.nspname = 'staging' AND c.relname = 'flat_sales')
       )
     ORDER BY n.nspname ASC, c.relname ASC, con.contype ASC, con.conname ASC`,
    [targetSchemas],
  );

  const selectedTargets = INSPECTED_TABLES.filter((entry) =>
    targetSchemas.includes(entry.schema),
  );

  const tableMap = new Map<string, CatalogTableRow>();
  for (const row of tablesRes.rows) {
    tableMap.set(`${row.schema_name}.${row.table_name}`, row);
  }

  const columnsByTable = new Map<string, ColumnMetadata[]>();
  for (const row of columnsRes.rows) {
    const key = `${row.schema_name}.${row.table_name}`;
    const list = columnsByTable.get(key) ?? [];
    list.push({
      name: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable === "YES",
    });
    columnsByTable.set(key, list);
  }

  const constraintsByTable = new Map<string, ConstraintMetadata[]>();
  for (const row of constraintsRes.rows) {
    const mappedType = mapConstraintType(row.constraint_type);
    if (!mappedType) {
      continue;
    }
    const key = `${row.schema_name}.${row.table_name}`;
    const list = constraintsByTable.get(key) ?? [];
    list.push({
      name: row.constraint_name,
      type: mappedType,
      definition: row.definition,
    });
    constraintsByTable.set(key, list);
  }

  const tables: TableSchemaSummary[] = [];
  for (const target of selectedTargets) {
    const key = `${target.schema}.${target.table}`;
    const meta = tableMap.get(key);
    const countSql = TABLE_COUNT_SQL[key];
    let rowCount = 0;
    if (meta && countSql) {
      const countRes = await tx.query<CountRow>(countSql, [ctx.orgId]);
      rowCount = toNumber(countRes.rows[0]?.row_count ?? 0);
    }
    tables.push({
      schema: target.schema,
      table: target.table,
      rlsEnabled: Boolean(meta?.rls_enabled),
      rlsForced: Boolean(meta?.rls_forced),
      rowCount,
      columns: columnsByTable.get(key) ?? [],
      constraints: constraintsByTable.get(key) ?? [],
    });
  }

  return {
    schemaFilter,
    orgId: ctx.orgId,
    databaseTier: ctx.tier,
    routingTarget: ctx.databaseBindingName,
    tables,
    normalizationNotes: [
      "Hybrid isolation: shared-tier companies route through HYPERDRIVE_SHARED (neondb) with Forced RLS; enterprise-tier companies route through HYPERDRIVE_ENTERPRISE (stockroom_enterprise) with identical migrations and Forced RLS.",
      "Tenant isolation: org_id leads every primary key, unique key, and foreign key, backed by ENABLE and FORCE ROW LEVEL SECURITY on app.tenant_id.",
      "Copy on purpose: public.order_items.unit_price preserves the historical sale price independently of public.products.catalog_price.",
    ],
  };
}

export async function getOrder(
  tx: SqlExecutor,
  ctx: TenantContext,
  orderId: string,
): Promise<OrderDetailResult> {
  const cleanOrderId = orderId.trim();
  const headerRes = await tx.query<OrderHeaderRow>(
    `SELECT o.order_id,
            o.order_date::text AS order_date,
            o.status,
            cu.customer_id,
            cu.name AS customer_name,
            cu.city AS customer_city
     FROM public.orders o
     INNER JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2`,
    [ctx.orgId, cleanOrderId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    throw new ResourceNotFoundError("Order not found.");
  }

  const itemsRes = await tx.query<OrderItemDetailRow>(
    `SELECT oi.product_id,
            p.sku,
            p.name AS product_name,
            oi.quantity,
            oi.unit_price::float8 AS unit_price
     FROM public.order_items oi
     INNER JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY p.sku ASC`,
    [ctx.orgId, cleanOrderId],
  );

  const items: OrderDetailLine[] = [];
  let totalUnits = 0;
  let orderTotal = 0;

  for (const row of itemsRes.rows) {
    const quantity = toNumber(row.quantity);
    const unitPrice = roundMoney(toNumber(row.unit_price));
    const lineTotal = roundMoney(quantity * unitPrice);
    totalUnits += quantity;
    orderTotal = roundMoney(orderTotal + lineTotal);
    items.push({
      productId: row.product_id,
      sku: row.sku,
      productName: row.product_name,
      quantity,
      unitPrice,
      lineTotal,
    });
  }

  return {
    orderId: header.order_id,
    orderDate: header.order_date,
    status: header.status as OrderStatus,
    customerId: header.customer_id,
    customerName: header.customer_name,
    customerCity: header.customer_city,
    itemCount: items.length,
    totalUnits,
    orderTotal,
    items,
  };
}

export async function listOrders(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: ListOrdersInput,
): Promise<ListOrdersResult> {
  assertValidDateRange(input.startDate, input.endDate);

  const safeLimit = Math.min(
    Math.max(input.limit ?? DEFAULT_LIST_LIMIT, 1),
    MAX_PAGE_LIMIT,
  );

  const conditions: string[] = ["o.org_id = $1"];
  const params: unknown[] = [ctx.orgId];

  if (input.startDate) {
    params.push(input.startDate);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }

  if (input.endDate) {
    params.push(input.endDate);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }

  if (input.customerId) {
    params.push(input.customerId.trim());
    conditions.push(`o.customer_id = $${params.length}`);
  }

  if (input.customerName) {
    params.push(`%${escapeLikePattern(input.customerName.trim())}%`);
    conditions.push(`cu.name ILIKE $${params.length} ESCAPE '\\'`);
  }

  if (input.status) {
    params.push(input.status);
    conditions.push(`o.status = $${params.length}`);
  }

  if (input.productId) {
    params.push(input.productId.trim());
    const idx = params.length;
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items oi_filter WHERE oi_filter.org_id = o.org_id AND oi_filter.order_id = o.order_id AND oi_filter.product_id = $${idx})`,
    );
  }

  if (input.sku) {
    params.push(input.sku.trim());
    const idx = params.length;
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items oi_sku INNER JOIN public.products p_sku ON p_sku.org_id = oi_sku.org_id AND p_sku.product_id = oi_sku.product_id WHERE oi_sku.org_id = o.org_id AND oi_sku.order_id = o.order_id AND LOWER(p_sku.sku) = LOWER($${idx}))`,
    );
  }

  if (input.cursor) {
    const decoded = await decodeOrderCursor(ctx.orgId, input.cursor);
    params.push(decoded.orderDate);
    const dateParam = params.length;
    params.push(decoded.orderId);
    const idParam = params.length;
    conditions.push(
      `(o.order_date < $${dateParam}::date OR (o.order_date = $${dateParam}::date AND o.order_id < $${idParam}))`,
    );
  }

  params.push(safeLimit + 1);
  const limitParam = params.length;

  const res = await tx.query<OrderListRow>(
    `SELECT o.order_id,
            o.order_date::text AS order_date,
            o.status,
            cu.customer_id,
            cu.name AS customer_name,
            cu.city AS customer_city,
            COUNT(oi.product_id)::int AS item_count,
            COALESCE(SUM(oi.quantity), 0)::int AS total_units,
            COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float8 AS order_total
     FROM public.orders o
     INNER JOIN public.customers cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $${limitParam}`,
    params,
  );

  const hasMore = res.rows.length > safeLimit;
  const pageRows = hasMore ? res.rows.slice(0, safeLimit) : res.rows;

  const orders: OrderSummaryItem[] = pageRows.map((row) => ({
    orderId: row.order_id,
    orderDate: row.order_date,
    status: row.status as OrderStatus,
    customerId: row.customer_id,
    customerName: row.customer_name,
    customerCity: row.customer_city,
    itemCount: toNumber(row.item_count),
    totalUnits: toNumber(row.total_units),
    orderTotal: roundMoney(toNumber(row.order_total)),
  }));

  let nextCursor: string | null = null;
  if (hasMore && orders.length > 0) {
    const last = orders[orders.length - 1]!;
    nextCursor = await encodeOrderCursor(
      ctx.orgId,
      last.orderDate,
      last.orderId,
    );
  }

  return {
    orders,
    returnedCount: orders.length,
    limit: safeLimit,
    hasMore,
    nextCursor,
  };
}

export async function getSalesSummary(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: GetSalesSummaryInput,
): Promise<GetSalesSummaryResult> {
  assertValidDateRange(input.startDate, input.endDate);

  const status: OrderStatus = input.status ?? "completed";
  const safeLimit = Math.min(
    Math.max(input.limit ?? DEFAULT_SUMMARY_LIMIT, 1),
    MAX_PAGE_LIMIT,
  );

  const baseConditions: string[] = ["o.org_id = $1", "o.status = $2"];
  const baseParams: unknown[] = [ctx.orgId, status];

  if (input.startDate) {
    baseParams.push(input.startDate);
    baseConditions.push(`o.order_date >= $${baseParams.length}::date`);
  }
  if (input.endDate) {
    baseParams.push(input.endDate);
    baseConditions.push(`o.order_date <= $${baseParams.length}::date`);
  }

  const whereClause = baseConditions.join(" AND ");

  const totalsRes = await tx.query<SummaryTotalsRow>(
    `SELECT COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClause}`,
    baseParams,
  );

  const totalsRow = totalsRes.rows[0];
  const totals: SalesSummaryTotals = {
    orderCount: toNumber(totalsRow?.order_count ?? 0),
    unitsSold: toNumber(totalsRow?.units_sold ?? 0),
    revenue: roundMoney(toNumber(totalsRow?.revenue ?? 0)),
  };

  const groupParams = [...baseParams, safeLimit];
  const limitParam = groupParams.length;

  let groups: Array<Record<string, string | number | boolean | null>> = [];

  if (input.groupBy === "month") {
    const res = await tx.query<Record<string, unknown>>(
      `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
              COUNT(DISTINCT o.order_id)::int AS order_count,
              SUM(oi.quantity)::int AS units_sold,
              ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE ${whereClause}
       GROUP BY date_trunc('month', o.order_date)
       ORDER BY month ASC
       LIMIT $${limitParam}`,
      groupParams,
    );
    groups = normalizeRows(res.rows);
  } else if (input.groupBy === "product") {
    const res = await tx.query<Record<string, unknown>>(
      `SELECT p.product_id,
              p.sku,
              p.name AS product_name,
              c.name AS category_name,
              p.catalog_price::float8 AS catalog_price,
              COUNT(DISTINCT o.order_id)::int AS order_count,
              SUM(oi.quantity)::int AS units_sold,
              ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
       FROM public.order_items oi
       INNER JOIN public.orders o
         ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       INNER JOIN public.products p
         ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       INNER JOIN public.categories c
         ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE ${whereClause}
       GROUP BY p.product_id, p.sku, p.name, c.name, p.catalog_price
       ORDER BY revenue DESC, units_sold DESC, p.sku ASC
       LIMIT $${limitParam}`,
      groupParams,
    );
    groups = normalizeRows(res.rows);
  } else {
    const res = await tx.query<Record<string, unknown>>(
      `SELECT cu.customer_id,
              cu.name AS customer_name,
              cu.city,
              COUNT(DISTINCT o.order_id)::int AS order_count,
              SUM(oi.quantity)::int AS units_sold,
              ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
       FROM public.customers cu
       INNER JOIN public.orders o
         ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE ${whereClause}
       GROUP BY cu.customer_id, cu.name, cu.city
       ORDER BY revenue DESC, order_count DESC, cu.customer_id ASC
       LIMIT $${limitParam}`,
      groupParams,
    );
    groups = normalizeRows(res.rows);
  }

  return {
    groupBy: input.groupBy,
    status,
    startDate: input.startDate ?? null,
    endDate: input.endDate ?? null,
    totals,
    groupCount: groups.length,
    groups,
  };
}

export async function createOrder(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: CreateOrderInput,
): Promise<CreateOrderResult> {
  const customerId = input.customerId.trim();
  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const status: NewOrderStatus = input.status ?? "pending";

  assertValidIsoDate(orderDate, "orderDate");

  if (!input.items || input.items.length === 0) {
    throw new ToolValidationError(
      "At least one line item is required to create an order.",
    );
  }

  const seenProductIds = new Set<string>();
  const normalizedItems: CreateOrderLineInput[] = [];
  for (const item of input.items) {
    const productId = item.productId.trim();
    if (seenProductIds.has(productId)) {
      throw new ToolValidationError(
        "Duplicate productId in items list. Combine quantities for the same product into a single line.",
      );
    }
    seenProductIds.add(productId);
    normalizedItems.push({ productId, quantity: item.quantity });
  }

  const customerRes = await tx.query<CustomerLookupRow>(
    `SELECT customer_id, name
     FROM public.customers
     WHERE org_id = $1 AND customer_id = $2`,
    [ctx.orgId, customerId],
  );

  const customer = customerRes.rows[0];
  if (!customer) {
    throw new ResourceNotFoundError("Customer not found.");
  }

  const requestedProductIds = normalizedItems.map((item) => item.productId);
  const productsRes = await tx.query<ProductLookupRow>(
    `SELECT product_id, sku, name, catalog_price::text AS catalog_price, is_active
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [ctx.orgId, requestedProductIds],
  );

  const productsById = new Map<string, ProductLookupRow>();
  for (const row of productsRes.rows) {
    productsById.set(row.product_id, row);
  }

  for (const item of normalizedItems) {
    const product = productsById.get(item.productId);
    if (!product) {
      throw new ResourceNotFoundError("Product not found.");
    }
    if (!product.is_active) {
      throw new ToolValidationError(
        "One or more requested products are inactive and cannot be ordered.",
      );
    }
  }

  const orderId = `ORD-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;

  await tx.query(
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4::date, $5)`,
    [ctx.orgId, orderId, customer.customer_id, orderDate, status],
  );

  const createdItems: CreatedOrderLine[] = [];
  let totalUnits = 0;
  let orderTotal = 0;

  for (const item of normalizedItems) {
    const product = productsById.get(item.productId)!;
    const unitPrice = roundMoney(toNumber(product.catalog_price));

    await tx.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5::numeric)`,
      [
        ctx.orgId,
        orderId,
        product.product_id,
        item.quantity,
        product.catalog_price,
      ],
    );

    const lineTotal = roundMoney(item.quantity * unitPrice);
    totalUnits += item.quantity;
    orderTotal = roundMoney(orderTotal + lineTotal);

    createdItems.push({
      productId: product.product_id,
      sku: product.sku,
      productName: product.name,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
    });
  }

  let monthlyCompletedRevenue: number | null = null;
  if (status === "completed") {
    const monthStart = `${orderDate.slice(0, 7)}-01`;
    const monthRevRes = await tx.query<{ monthly_revenue: number | string }>(
      `SELECT COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float8 AS monthly_revenue
       FROM public.orders o
       INNER JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND o.status = 'completed'
         AND o.order_date >= $2::date
         AND o.order_date < ($2::date + INTERVAL '1 month')`,
      [ctx.orgId, monthStart],
    );
    const rawMonthly = monthRevRes.rows[0]?.monthly_revenue;
    monthlyCompletedRevenue =
      rawMonthly !== undefined
        ? roundMoney(toNumber(rawMonthly))
        : orderTotal;
  }

  return {
    orderId,
    orderDate,
    status,
    customerId: customer.customer_id,
    customerName: customer.name,
    itemCount: createdItems.length,
    totalUnits,
    orderTotal,
    monthlyCompletedRevenue,
    items: createdItems,
  };
}

export async function cancelOrder(
  tx: SqlExecutor,
  ctx: TenantContext,
  orderId: string,
): Promise<CancelOrderResult> {
  const existing = await getOrder(tx, ctx, orderId);
  if (existing.status === "cancelled") {
    throw new ToolValidationError(`Order ${existing.orderId} is already cancelled.`);
  }
  const updateRes = await tx.query<{ order_id: string }>(
    `UPDATE public.orders
     SET status = 'cancelled'
     WHERE org_id = $1 AND order_id = $2
     RETURNING order_id`,
    [ctx.orgId, existing.orderId],
  );
  if (!updateRes.rows[0]) {
    throw new ResourceNotFoundError("Order not found.");
  }
  return {
    orderId: existing.orderId,
    previousStatus: existing.status,
    status: "cancelled",
    orderDate: existing.orderDate,
    customerId: existing.customerId,
    customerName: existing.customerName,
    itemCount: existing.itemCount,
    totalUnits: existing.totalUnits,
    orderTotal: existing.orderTotal,
  };
}

export async function getCompanySettingsFromDb(
  tx: SqlExecutor,
  ctx: TenantContext,
): Promise<CompanySettings> {
  const res = await tx.query<CompanySettingsRow>(
    `SELECT currency,
            fiscal_year_start_month,
            sales_threshold::float8 AS sales_threshold
     FROM public.company_settings
     WHERE org_id = $1`,
    [ctx.orgId],
  );

  const row = res.rows[0];
  if (!row) {
    return { ...DEFAULT_COMPANY_SETTINGS };
  }

  return {
    currency: row.currency,
    fiscalYearStartMonth: toNumber(row.fiscal_year_start_month),
    salesThreshold: roundMoney(toNumber(row.sales_threshold)),
  };
}

export async function upsertCompanySettingsInDb(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: UpdateCompanySettingsInput,
): Promise<CompanySettings> {
  const current = await getCompanySettingsFromDb(tx, ctx);

  const currency =
    input.currency !== undefined
      ? input.currency.trim().toUpperCase()
      : current.currency;
  const fiscalYearStartMonth =
    input.fiscalYearStartMonth ?? current.fiscalYearStartMonth;
  const salesThreshold =
    input.salesThreshold !== undefined
      ? roundMoney(input.salesThreshold)
      : current.salesThreshold;

  if (!CURRENCY_PATTERN.test(currency)) {
    throw new ToolValidationError(
      "currency must be a 3-letter uppercase ISO code (for example USD, EUR, PKR).",
    );
  }
  if (
    !Number.isInteger(fiscalYearStartMonth) ||
    fiscalYearStartMonth < 1 ||
    fiscalYearStartMonth > 12
  ) {
    throw new ToolValidationError(
      "fiscalYearStartMonth must be an integer between 1 and 12.",
    );
  }
  if (!Number.isFinite(salesThreshold) || salesThreshold < 0) {
    throw new ToolValidationError(
      "salesThreshold must be a non-negative number.",
    );
  }

  await tx.query(
    `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
     VALUES ($1, $2, $3, $4::numeric, now())
     ON CONFLICT (org_id)
     DO UPDATE SET currency = EXCLUDED.currency,
                   fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
                   sales_threshold = EXCLUDED.sales_threshold,
                   updated_at = now()`,
    [ctx.orgId, currency, fiscalYearStartMonth, salesThreshold],
  );

  return {
    currency,
    fiscalYearStartMonth,
    salesThreshold,
  };
}

export async function getCompanySettings(
  kv: KVNamespace,
  runForTenant: TenantTransactionRunner,
  ctx: TenantContext,
  environment?: string,
): Promise<CompanySettingsResult> {
  const cacheKey = tenantKvKey(ctx, environment, "settings");
  const cachedRaw = await withTraceSpan(
    { orgId: ctx.orgId, userId: ctx.userId },
    "kv.settings.get",
    { scope: "tenant_settings" },
    () => kv.get(cacheKey),
  );
  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw) as Partial<CachedCompanySettingsPayload>;
      if (
        parsed.orgId === ctx.orgId &&
        typeof parsed.currency === "string" &&
        typeof parsed.fiscalYearStartMonth === "number" &&
        typeof parsed.salesThreshold === "number"
      ) {
        return {
          currency: parsed.currency,
          fiscalYearStartMonth: parsed.fiscalYearStartMonth,
          salesThreshold: parsed.salesThreshold,
          cacheKey,
          source: "kv_cache",
        };
      }
    } catch {
    }
  }

  const settings = await runForTenant(
    ctx,
    (tx) => getCompanySettingsFromDb(tx, ctx),
    "read_only",
  );

  const cachePayload: CachedCompanySettingsPayload = {
    orgId: ctx.orgId,
    currency: settings.currency,
    fiscalYearStartMonth: settings.fiscalYearStartMonth,
    salesThreshold: settings.salesThreshold,
  };
  await kv.put(cacheKey, JSON.stringify(cachePayload), {
    expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
  });

  return {
    ...settings,
    cacheKey,
    source: "database",
  };
}

export async function updateCompanySettings(
  kv: KVNamespace,
  runForTenant: TenantTransactionRunner,
  ctx: TenantContext,
  input: UpdateCompanySettingsInput,
  environment?: string,
): Promise<CompanySettingsResult> {
  if (
    input.currency === undefined &&
    input.fiscalYearStartMonth === undefined &&
    input.salesThreshold === undefined
  ) {
    throw new ToolValidationError(
      "Provide at least one field to update: currency, fiscalYearStartMonth, or salesThreshold.",
    );
  }

  const updated = await runForTenant(
    ctx,
    (tx) => upsertCompanySettingsInDb(tx, ctx, input),
    "read_write",
  );

  const cacheKey = tenantKvKey(ctx, environment, "settings");
  await kv.delete(cacheKey);

  return {
    ...updated,
    cacheKey,
    source: "database",
  };
}

export async function answerBusinessQuestion(
  tx: SqlExecutor,
  ctx: TenantContext,
  question: BusinessQuestion,
  limit: number,
): Promise<BusinessQuestionResult> {
  switch (question) {
    case "monthly_revenue": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND o.status = 'completed'
         GROUP BY date_trunc('month', o.order_date)
         ORDER BY month ASC`,
        [ctx.orgId],
      );
      return {
        question,
        title: "Monthly Completed Revenue",
        description:
          "Completed order count, units sold, and revenue grouped by calendar month.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "top_products": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT p.product_id,
                p.sku,
                p.name AS product_name,
                c.name AS category_name,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.order_items oi
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         INNER JOIN public.categories c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE o.org_id = $1
           AND o.status = 'completed'
         GROUP BY p.product_id, p.sku, p.name, c.name
         ORDER BY revenue DESC, units_sold DESC
         LIMIT $2`,
        [ctx.orgId, limit],
      );
      return {
        question,
        title: "Top Products by Revenue",
        description:
          "Completed sales revenue and units sold ranked by highest revenue.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "best_customers": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT cu.customer_id,
                cu.name AS customer_name,
                cu.city,
                COUNT(DISTINCT o.order_id)::int AS completed_orders,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
         FROM public.customers cu
         INNER JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.status = 'completed'
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY total_spend DESC, completed_orders DESC
         LIMIT $2`,
        [ctx.orgId, limit],
      );
      return {
        question,
        title: "Best Customers by Total Spend",
        description:
          "Customers ranked by completed order spend and order frequency.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "revenue_by_category": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT c.name AS category_name,
                c.tax_rate::float8 AS tax_rate,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.categories c
         INNER JOIN public.products p
           ON p.org_id = c.org_id AND p.category_id = c.category_id
         INNER JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE c.org_id = $1
           AND o.status = 'completed'
         GROUP BY c.name, c.tax_rate
         ORDER BY revenue DESC`,
        [ctx.orgId],
      );
      return {
        question,
        title: "Revenue by Category",
        description:
          "Completed revenue, units sold, and canonical tax rate grouped by category.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "revenue_by_city": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT cu.city,
                COUNT(DISTINCT cu.customer_id)::int AS customer_count,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue
         FROM public.customers cu
         INNER JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.status = 'completed'
         GROUP BY cu.city
         ORDER BY revenue DESC, cu.city ASC
         LIMIT $2`,
        [ctx.orgId, limit],
      );
      return {
        question,
        title: "Revenue by Customer City",
        description:
          "Completed revenue aggregated using each customer's single canonical 3NF city.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "order_status_breakdown": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT o.status,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS total_units,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS gross_value
         FROM public.orders o
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.status
         ORDER BY order_count DESC, o.status ASC`,
        [ctx.orgId],
      );
      return {
        question,
        title: "Order Status Breakdown",
        description:
          "Order counts, unit volumes, and gross value grouped by order status.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "average_order_value_by_month": {
      const res = await tx.query<Record<string, unknown>>(
        `WITH order_totals AS (
           SELECT o.order_id,
                  date_trunc('month', o.order_date) AS order_month,
                  SUM(oi.quantity * oi.unit_price) AS order_total
           FROM public.orders o
           INNER JOIN public.order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1
             AND o.status = 'completed'
           GROUP BY o.order_id, date_trunc('month', o.order_date)
         )
         SELECT to_char(order_month, 'YYYY-MM') AS month,
                COUNT(*)::int AS order_count,
                ROUND(AVG(order_total), 2)::float8 AS average_order_value
         FROM order_totals
         GROUP BY order_month
         ORDER BY month ASC`,
        [ctx.orgId],
      );
      return {
        question,
        title: "Average Order Value by Month",
        description:
          "Average completed order value computed from order totals per calendar month.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "price_drift_check": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT p.sku,
                p.name AS product_name,
                p.catalog_price::float8 AS current_catalog_price,
                MIN(oi.unit_price)::float8 AS min_sold_price,
                MAX(oi.unit_price)::float8 AS max_sold_price,
                COUNT(*)::int AS lines_with_historical_price,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS billed_revenue,
                ROUND(SUM(oi.quantity * p.catalog_price), 2)::float8 AS revenue_if_repriced
         FROM public.order_items oi
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND o.status = 'completed'
           AND oi.unit_price <> p.catalog_price
         GROUP BY p.sku, p.name, p.catalog_price
         ORDER BY (SUM(oi.quantity * p.catalog_price) - SUM(oi.quantity * oi.unit_price)) DESC`,
        [ctx.orgId],
      );
      return {
        question,
        title: "Historical Sale Price vs Current Catalog Price",
        description:
          "Products whose order_items.unit_price preserves older sale prices different from products.catalog_price.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "repeat_customers": {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT cu.name AS customer_name,
                cu.city,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                MIN(o.order_date)::text AS first_order_date,
                MAX(o.order_date)::text AS latest_order_date,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS total_spend
         FROM public.customers cu
         INNER JOIN public.orders o
           ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         INNER JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
           AND o.status = 'completed'
         GROUP BY cu.name, cu.city
         HAVING COUNT(DISTINCT o.order_id) >= 2
         ORDER BY order_count DESC, total_spend DESC
         LIMIT $2`,
        [ctx.orgId, limit],
      );
      return {
        question,
        title: "Repeat Customers",
        description:
          "Customers with two or more completed orders, showing tenure and cumulative spend.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }

    case "top_product_per_category": {
      const res = await tx.query<Record<string, unknown>>(
        `WITH ranked AS (
           SELECT c.name AS category_name,
                  p.sku,
                  p.name AS product_name,
                  SUM(oi.quantity)::int AS units_sold,
                  ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS revenue,
                  ROW_NUMBER() OVER (
                    PARTITION BY c.category_id
                    ORDER BY SUM(oi.quantity * oi.unit_price) DESC, SUM(oi.quantity) DESC
                  ) AS category_rank
           FROM public.categories c
           INNER JOIN public.products p
             ON p.org_id = c.org_id AND p.category_id = c.category_id
           INNER JOIN public.order_items oi
             ON oi.org_id = p.org_id AND oi.product_id = p.product_id
           INNER JOIN public.orders o
             ON o.org_id = oi.org_id AND o.order_id = oi.order_id
           WHERE c.org_id = $1
             AND o.status = 'completed'
           GROUP BY c.category_id, c.name, p.sku, p.name
         )
         SELECT category_name, sku, product_name, units_sold, revenue
         FROM ranked
         WHERE category_rank = 1
         ORDER BY revenue DESC`,
        [ctx.orgId],
      );
      return {
        question,
        title: "Top Product per Category",
        description:
          "Highest-revenue completed product inside each product category.",
        rowCount: res.rows.length,
        rows: normalizeRows(res.rows),
      };
    }
  }
}

export async function compareDesigns(
  tx: SqlExecutor,
  ctx: TenantContext,
  comparison: DesignComparison,
): Promise<CompareDesignsResult> {
  switch (comparison) {
    case "customer_cities": {
      const flatConflicts = await tx.query<Record<string, unknown>>(
        `SELECT customer_email,
                MIN(customer_name) AS customer_name,
                COUNT(DISTINCT customer_city)::int AS distinct_cities,
                string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities_found
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_email
         HAVING COUNT(DISTINCT customer_city) > 1
         ORDER BY customer_email ASC`,
        [ctx.orgId],
      );

      const flatCityCount = await tx.query<Record<string, unknown>>(
        `SELECT COUNT(DISTINCT customer_city)::int AS distinct_cities,
                COUNT(*)::int AS total_rows
         FROM staging.flat_sales
         WHERE org_id = $1`,
        [ctx.orgId],
      );

      const normCustomers = await tx.query<Record<string, unknown>>(
        `SELECT email, name, city
         FROM public.customers
         WHERE org_id = $1
         ORDER BY name ASC`,
        [ctx.orgId],
      );

      const normConflicts = await tx.query<Record<string, unknown>>(
        `SELECT email, COUNT(DISTINCT city)::int AS distinct_cities
         FROM public.customers
         WHERE org_id = $1
         GROUP BY email
         HAVING COUNT(DISTINCT city) > 1`,
        [ctx.orgId],
      );

      const conflicts = normalizeRows(flatConflicts.rows);
      return {
        comparison,
        title: "Customer City Consistency (3NF Update Anomaly)",
        flatSummary: {
          distinctCities: toNumber(flatCityCount.rows[0]?.distinct_cities ?? 0),
          totalFlatRows: toNumber(flatCityCount.rows[0]?.total_rows ?? 0),
          conflictingCustomers: conflicts,
        },
        normalizedSummary: {
          customerCount: normCustomers.rows.length,
          conflictingCustomers: normConflicts.rows.length,
          canonicalCustomers: normalizeRows(normCustomers.rows),
        },
        anomaliesDetected: conflicts.length,
        explanation:
          conflicts.length > 0
            ? `staging.flat_sales repeats customer_city on every order line, so ${conflicts.length} customer(s) ended up with multiple conflicting cities after a partial update.`
            : "No multi-city conflicts found in staging.flat_sales for this company.",
      };
    }

    case "product_revenue_and_1nf": {
      const flatStats = await tx.query<Record<string, unknown>>(
        `SELECT COUNT(*)::int AS total_flat_rows,
                COUNT(*) FILTER (WHERE product_sku LIKE '%,%')::int AS multi_product_cell_rows,
                ROUND(
                  SUM(
                    CASE
                      WHEN order_status = 'completed' AND product_sku NOT LIKE '%,%'
                      THEN quantity::int * unit_price::numeric
                      ELSE 0
                    END
                  ),
                  2
                )::float8 AS naive_single_cell_revenue
         FROM staging.flat_sales
         WHERE org_id = $1`,
        [ctx.orgId],
      );

      const multiCellExamples = await tx.query<Record<string, unknown>>(
        `SELECT order_code, product_sku, product_name, quantity, unit_price
         FROM staging.flat_sales
         WHERE org_id = $1
           AND product_sku LIKE '%,%'
         ORDER BY order_code ASC`,
        [ctx.orgId],
      );

      const normStats = await tx.query<Record<string, unknown>>(
        `SELECT COUNT(*)::int AS total_order_items,
                ROUND(
                  SUM(CASE WHEN o.status = 'completed' THEN oi.quantity * oi.unit_price ELSE 0 END),
                  2
                )::float8 AS exact_completed_revenue
         FROM public.order_items oi
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         WHERE oi.org_id = $1`,
        [ctx.orgId],
      );

      const multiRows = toNumber(
        flatStats.rows[0]?.multi_product_cell_rows ?? 0,
      );
      const flatRev = toNumber(
        flatStats.rows[0]?.naive_single_cell_revenue ?? 0,
      );
      const normRev = toNumber(
        normStats.rows[0]?.exact_completed_revenue ?? 0,
      );
      const revenueGap = roundMoney(normRev - flatRev);

      return {
        comparison,
        title: "Repeating Groups and Revenue Accuracy (1NF Violation)",
        flatSummary: {
          totalFlatRows: toNumber(flatStats.rows[0]?.total_flat_rows ?? 0),
          multiProductCellRows: multiRows,
          naiveSingleCellRevenue: flatRev,
          violatingRows: normalizeRows(multiCellExamples.rows),
        },
        normalizedSummary: {
          totalAtomicOrderItems: toNumber(
            normStats.rows[0]?.total_order_items ?? 0,
          ),
          exactCompletedRevenue: normRev,
          revenueMissingFromNaiveFlatQuery: revenueGap,
        },
        anomaliesDetected: multiRows,
        explanation:
          multiRows > 0
            ? `staging.flat_sales has ${multiRows} row(s) packing multiple comma-separated SKUs and quantities in one cell (breaking 1NF).`
            : "No multi-product cells found in staging.flat_sales for this company.",
      };
    }

    case "category_tax_consistency": {
      const flatTaxConflicts = await tx.query<Record<string, unknown>>(
        `SELECT category_name,
                COUNT(DISTINCT category_tax_rate)::int AS distinct_tax_rates,
                string_agg(DISTINCT category_tax_rate::text, ', ' ORDER BY category_tax_rate::text) AS tax_rates_found
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY category_name
         HAVING COUNT(DISTINCT category_tax_rate) > 1
         ORDER BY category_name ASC`,
        [ctx.orgId],
      );

      const normCategories = await tx.query<Record<string, unknown>>(
        `SELECT name AS category_name, tax_rate::float8 AS tax_rate
         FROM public.categories
         WHERE org_id = $1
         ORDER BY name ASC`,
        [ctx.orgId],
      );

      const conflicts = normalizeRows(flatTaxConflicts.rows);
      return {
        comparison,
        title: "Category Tax Rate Drift (3NF Transitive Dependency)",
        flatSummary: {
          conflictingCategories: conflicts,
        },
        normalizedSummary: {
          categoryCount: normCategories.rows.length,
          canonicalCategories: normalizeRows(normCategories.rows),
        },
        anomaliesDetected: conflicts.length,
        explanation:
          conflicts.length > 0
            ? `In staging.flat_sales, category_tax_rate depends on category_name, leaving ${conflicts.length} category(ies) with conflicting tax rates.`
            : "No conflicting category tax rates found in staging.flat_sales for this company.",
      };
    }

    case "historical_vs_catalog_price": {
      const driftRows = await tx.query<Record<string, unknown>>(
        `SELECT p.sku,
                p.name AS product_name,
                p.catalog_price::float8 AS catalog_price,
                MIN(oi.unit_price)::float8 AS historical_unit_price,
                COUNT(*)::int AS affected_lines,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float8 AS actual_billed_revenue,
                ROUND(SUM(oi.quantity * p.catalog_price), 2)::float8 AS overwritten_catalog_revenue
         FROM public.order_items oi
         INNER JOIN public.orders o
           ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         INNER JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND o.status = 'completed'
           AND oi.unit_price <> p.catalog_price
         GROUP BY p.sku, p.name, p.catalog_price
         ORDER BY p.sku ASC`,
        [ctx.orgId],
      );

      const rows = normalizeRows(driftRows.rows);
      return {
        comparison,
        title: "Intentional Copy on Purpose: Historical vs Catalog Price",
        flatSummary: {
          riskIfNotCopied:
            "Updating a product's catalog_price without copying unit_price into order_items retroactively rewrites past invoices.",
        },
        normalizedSummary: {
          productsWithHistoricalPricePreserved: rows.length,
          products: rows,
        },
        anomaliesDetected: rows.length,
        explanation:
          rows.length > 0
            ? `${rows.length} product(s) had catalog price changes preserved in order_items.unit_price.`
            : "All completed order lines currently match current catalog prices for this company.",
      };
    }
  }
}

export interface EnrichedDraftItem {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface EnrichedDraftOrder {
  customerId: string | null;
  customerName: string | null;
  customerCity: string | null;
  notes: string | null;
  itemCount: number;
  totalUnits: number;
  estimatedTotal: number;
  items: EnrichedDraftItem[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

interface DraftCustomerDetailRow extends Record<string, unknown> {
  customer_id: string;
  name: string;
  city: string;
}

export async function validateDraftReferences(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { customerId?: string; productIds: string[] },
): Promise<void> {
  if (input.customerId !== undefined) {
    const cleanCustomerId = input.customerId.trim();
    const customerRes = await tx.query<CustomerLookupRow>(
      `SELECT customer_id, name
       FROM public.customers
       WHERE org_id = $1 AND customer_id = $2`,
      [ctx.orgId, cleanCustomerId],
    );
    if (!customerRes.rows[0]) {
      throw new ResourceNotFoundError("Customer not found.");
    }
  }

  const uniqueProductIds = Array.from(
    new Set(input.productIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  if (uniqueProductIds.length === 0) {
    return;
  }

  const productsRes = await tx.query<ProductLookupRow>(
    `SELECT product_id, sku, name, catalog_price::text AS catalog_price, is_active
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [ctx.orgId, uniqueProductIds],
  );

  const productsById = new Map<string, ProductLookupRow>();
  for (const row of productsRes.rows) {
    productsById.set(row.product_id, row);
  }

  for (const productId of uniqueProductIds) {
    const product = productsById.get(productId);
    if (!product) {
      throw new ResourceNotFoundError("Product not found.");
    }
    if (!product.is_active) {
      throw new ToolValidationError(
        "One or more requested products are inactive and cannot be added to a draft.",
      );
    }
  }
}

export async function enrichDraftWithCatalog(
  tx: SqlExecutor,
  ctx: TenantContext,
  draft: {
    customerId?: string;
    notes?: string;
    items: Array<{ productId: string; quantity: number }>;
    createdAt: string;
    updatedAt: string;
    expiresAt: string;
  },
): Promise<EnrichedDraftOrder> {
  let customerId: string | null = draft.customerId ?? null;
  let customerName: string | null = null;
  let customerCity: string | null = null;

  if (draft.customerId) {
    const customerRes = await tx.query<DraftCustomerDetailRow>(
      `SELECT customer_id, name, city
       FROM public.customers
       WHERE org_id = $1 AND customer_id = $2`,
      [ctx.orgId, draft.customerId],
    );
    const customer = customerRes.rows[0];
    if (customer) {
      customerId = customer.customer_id;
      customerName = customer.name;
      customerCity = customer.city;
    }
  }

  const productIds = draft.items.map((item) => item.productId);
  const productsById = new Map<string, ProductLookupRow>();

  if (productIds.length > 0) {
    const productsRes = await tx.query<ProductLookupRow>(
      `SELECT product_id, sku, name, catalog_price::text AS catalog_price, is_active
       FROM public.products
       WHERE org_id = $1 AND product_id = ANY($2::text[])`,
      [ctx.orgId, productIds],
    );
    for (const row of productsRes.rows) {
      productsById.set(row.product_id, row);
    }
  }

  const enrichedItems: EnrichedDraftItem[] = [];
  let totalUnits = 0;
  let estimatedTotal = 0;

  for (const item of draft.items) {
    const product = productsById.get(item.productId);
    const unitPrice = product ? roundMoney(toNumber(product.catalog_price)) : 0;
    const lineTotal = roundMoney(item.quantity * unitPrice);
    totalUnits += item.quantity;
    estimatedTotal = roundMoney(estimatedTotal + lineTotal);
    enrichedItems.push({
      productId: item.productId,
      sku: product?.sku ?? "UNKNOWN",
      productName: product?.name ?? item.productId,
      quantity: item.quantity,
      unitPrice,
      lineTotal,
    });
  }

  return {
    customerId,
    customerName,
    customerCity,
    notes: draft.notes ?? null,
    itemCount: enrichedItems.length,
    totalUnits,
    estimatedTotal,
    items: enrichedItems,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    expiresAt: draft.expiresAt,
  };
}

export interface SalesKpisInput {
  startDate?: string;
  endDate?: string;
}

export interface SalesKpisDbResult {
  periodLabel: string;
  startDate: string | null;
  endDate: string | null;
  totalRevenue: number;
  completedOrderCount: number;
  pendingOrderCount: number;
  cancelledOrderCount: number;
  totalUnitsSold: number;
  averageOrderValue: number;
  previousPeriodRevenue: number | null;
  revenueDeltaPercent: number | null;
  operations: {
    activeImportsCount: number;
    latestImportStatus: string | null;
    activeReportsCount: number;
    awaitingApprovalReportsCount: number;
    latestReportStatus: string | null;
  };
}

export interface SalesForecastPoint {
  month: string;
  revenue: number;
  orderCount: number | null;
  projected: boolean;
}

export interface SalesForecastResult {
  chartMode: "forecast";
  horizonMonths: number;
  historical: SalesForecastPoint[];
  projected: SalesForecastPoint[];
  historicalTotalRevenue: number;
  projectedNextQuarterTotal: number;
  monthlySlope: number;
}

export interface CustomerSummaryRow {
  customerId: string;
  customerName: string;
  city: string;
  orderCount: number;
  completedRevenue: number;
  lastOrderDate: string | null;
}

export interface TopProductRow {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  unitsSold: number;
  orderCount: number;
  totalRevenue: number;
}

function assertIsoDate(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new ToolValidationError(`${fieldName} must use YYYY-MM-DD format.`);
  }
  return trimmed;
}

function addMonthsToYearMonth(ym: string, offset: number): string {
  const parts = ym.split("-");
  const year = Number(parts[0] ?? 2025);
  const month = Number(parts[1] ?? 1);
  const total = year * 12 + (month - 1) + offset;
  const nextYear = Math.floor(total / 12);
  const nextMonth = (total % 12) + 1;
  return `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}`;
}

function currentYearMonthUtc(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function getSalesKpis(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: SalesKpisInput = {},
): Promise<SalesKpisDbResult> {
  const startDate = input.startDate ? assertIsoDate(input.startDate, "startDate") : null;
  const endDate = input.endDate ? assertIsoDate(input.endDate, "endDate") : null;
  if (startDate && endDate && startDate > endDate) {
    throw new ToolValidationError("startDate must be on or before endDate.");
  }

  const params: unknown[] = [ctx.orgId];
  const whereClauses: string[] = ["o.org_id = $1"];
  if (startDate) {
    params.push(startDate);
    whereClauses.push(`o.order_date >= $${params.length}::date`);
  }
  if (endDate) {
    params.push(endDate);
    whereClauses.push(`o.order_date <= $${params.length}::date`);
  }

  const aggRes = await tx.query<{
    completed_revenue: string | number;
    completed_orders: string | number;
    pending_orders: string | number;
    cancelled_orders: string | number;
    units_sold: string | number;
  }>(
    `SELECT
       COALESCE(ROUND(SUM(CASE WHEN o.status = 'completed' THEN oi.quantity * oi.unit_price ELSE 0 END), 2), 0)::float8 AS completed_revenue,
       COUNT(DISTINCT CASE WHEN o.status = 'completed' THEN o.order_id END)::int AS completed_orders,
       COUNT(DISTINCT CASE WHEN o.status = 'pending' THEN o.order_id END)::int AS pending_orders,
       COUNT(DISTINCT CASE WHEN o.status = 'cancelled' THEN o.order_id END)::int AS cancelled_orders,
       COALESCE(SUM(CASE WHEN o.status = 'completed' THEN oi.quantity ELSE 0 END), 0)::int AS units_sold
     FROM public.orders o
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClauses.join(" AND ")}`,
    params,
  );

  const agg = aggRes.rows[0];
  const totalRevenue = roundMoney(toNumber(agg?.completed_revenue ?? 0));
  const completedOrderCount = Math.trunc(toNumber(agg?.completed_orders ?? 0));
  const pendingOrderCount = Math.trunc(toNumber(agg?.pending_orders ?? 0));
  const cancelledOrderCount = Math.trunc(toNumber(agg?.cancelled_orders ?? 0));
  const totalUnitsSold = Math.trunc(toNumber(agg?.units_sold ?? 0));
  const averageOrderValue =
    completedOrderCount > 0 ? roundMoney(totalRevenue / completedOrderCount) : 0;

  let previousPeriodRevenue: number | null = null;
  let revenueDeltaPercent: number | null = null;

  const monthlyRes = await tx.query<{ month: string; revenue: string | number }>(
    `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
            COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.status = 'completed'
     GROUP BY date_trunc('month', o.order_date)
     ORDER BY month DESC
     LIMIT 2`,
    [ctx.orgId],
  );

  if (monthlyRes.rows.length >= 2) {
    const latestMonthRev = roundMoney(toNumber(monthlyRes.rows[0]!.revenue));
    const priorMonthRev = roundMoney(toNumber(monthlyRes.rows[1]!.revenue));
    previousPeriodRevenue = priorMonthRev;
    if (priorMonthRev > 0) {
      revenueDeltaPercent = roundMoney(
        ((latestMonthRev - priorMonthRev) / priorMonthRev) * 100,
      );
    }
  }

  let activeImportsCount = 0;
  let latestImportStatus: string | null = null;
  try {
    const importRes = await tx.query<{
      active_count: string | number;
      latest_status: string | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('queued', 'processing'))::int AS active_count,
         (SELECT status FROM public.order_imports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1) AS latest_status
       FROM public.order_imports
       WHERE org_id = $1`,
      [ctx.orgId],
    );
    activeImportsCount = Math.trunc(
      toNumber(importRes.rows[0]?.active_count ?? 0),
    );
    latestImportStatus = importRes.rows[0]?.latest_status ?? null;
  } catch {
  }

  let activeReportsCount = 0;
  let awaitingApprovalReportsCount = 0;
  let latestReportStatus: string | null = null;
  try {
    const reportRes = await tx.query<{
      active_count: string | number;
      awaiting_count: string | number;
      latest_status: string | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('queued', 'running', 'input_required'))::int AS active_count,
         COUNT(*) FILTER (WHERE status = 'awaiting_approval')::int AS awaiting_count,
         (SELECT status FROM public.sales_report_runs WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1) AS latest_status
       FROM public.sales_report_runs
       WHERE org_id = $1`,
      [ctx.orgId],
    );
    activeReportsCount = Math.trunc(
      toNumber(reportRes.rows[0]?.active_count ?? 0),
    );
    awaitingApprovalReportsCount = Math.trunc(
      toNumber(reportRes.rows[0]?.awaiting_count ?? 0),
    );
    latestReportStatus = reportRes.rows[0]?.latest_status ?? null;
  } catch {
  }

  const periodLabel =
    startDate && endDate
      ? `${startDate} to ${endDate}`
      : startDate
        ? `Since ${startDate}`
        : endDate
          ? `Through ${endDate}`
          : "All Time";

  return {
    periodLabel,
    startDate,
    endDate,
    totalRevenue,
    completedOrderCount,
    pendingOrderCount,
    cancelledOrderCount,
    totalUnitsSold,
    averageOrderValue,
    previousPeriodRevenue,
    revenueDeltaPercent,
    operations: {
      activeImportsCount,
      latestImportStatus,
      activeReportsCount,
      awaitingApprovalReportsCount,
      latestReportStatus,
    },
  };
}

export async function getSalesForecast(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { horizonMonths?: number; lookbackMonths?: number } = {},
): Promise<SalesForecastResult> {
  const horizonMonths = Math.min(12, Math.max(1, input.horizonMonths ?? 3));
  const lookbackMonths = Math.min(24, Math.max(2, input.lookbackMonths ?? 12));

  const res = await tx.query<{
    month: string;
    order_count: string | number;
    revenue: string | number;
  }>(
    `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.status = 'completed'
     GROUP BY date_trunc('month', o.order_date)
     ORDER BY month ASC`,
    [ctx.orgId],
  );

  const sliced = res.rows.slice(-lookbackMonths);
  const historical: SalesForecastPoint[] = sliced.map((r) => ({
    month: r.month,
    revenue: roundMoney(toNumber(r.revenue)),
    orderCount: Math.trunc(toNumber(r.order_count)),
    projected: false,
  }));

  const n = historical.length;
  let slope = 0;
  let intercept = 0;
  if (n === 1) {
    intercept = historical[0]!.revenue;
  } else if (n > 1) {
    let sumX = 0;
    let sumY = 0;
    let sumXY = 0;
    let sumXX = 0;
    for (let i = 0; i < n; i += 1) {
      const y = historical[i]!.revenue;
      sumX += i;
      sumY += y;
      sumXY += i * y;
      sumXX += i * i;
    }
    const denom = n * sumXX - sumX * sumX;
    slope = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
    intercept = (sumY - slope * sumX) / n;
  }

  const lastMonth =
    historical[historical.length - 1]?.month ?? currentYearMonthUtc();
  const projected: SalesForecastPoint[] = [];
  for (let step = 1; step <= horizonMonths; step += 1) {
    const x = n - 1 + step;
    const rawProjected = n === 0 ? 0 : intercept + slope * x;
    projected.push({
      month: addMonthsToYearMonth(lastMonth, step),
      revenue: roundMoney(Math.max(0, rawProjected)),
      orderCount: null,
      projected: true,
    });
  }

  const historicalTotalRevenue = roundMoney(
    historical.reduce((sum, p) => sum + p.revenue, 0),
  );
  const projectedNextQuarterTotal = roundMoney(
    projected.reduce((sum, p) => sum + p.revenue, 0),
  );

  return {
    chartMode: "forecast",
    horizonMonths,
    historical,
    projected,
    historicalTotalRevenue,
    projectedNextQuarterTotal,
    monthlySlope: roundMoney(slope),
  };
}

export async function listCustomers(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { search?: string; limit?: number } = {},
): Promise<CustomerSummaryRow[]> {
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const params: unknown[] = [ctx.orgId];
  const whereClauses: string[] = ["c.org_id = $1"];
  if (input.search?.trim()) {
    params.push(`%${input.search.trim()}%`);
    whereClauses.push(
      `(c.name ILIKE $${params.length} OR c.city ILIKE $${params.length})`,
    );
  }
  params.push(limit);

  const res = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
    order_count: string | number;
    completed_revenue: string | number;
    last_order_date: string | null;
  }>(
    `SELECT c.customer_id,
            c.name,
            c.city,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(ROUND(SUM(CASE WHEN o.status = 'completed' THEN oi.quantity * oi.unit_price ELSE 0 END), 2), 0)::float8 AS completed_revenue,
            MAX(o.order_date)::text AS last_order_date
     FROM public.customers c
     LEFT JOIN public.orders o
       ON o.org_id = c.org_id AND o.customer_id = c.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${whereClauses.join(" AND ")}
     GROUP BY c.customer_id, c.name, c.city
     ORDER BY completed_revenue DESC, c.name ASC
     LIMIT $${params.length}`,
    params,
  );

  return res.rows.map((r) => ({
    customerId: r.customer_id,
    customerName: r.name,
    city: r.city,
    orderCount: Math.trunc(toNumber(r.order_count)),
    completedRevenue: roundMoney(toNumber(r.completed_revenue)),
    lastOrderDate: r.last_order_date ? String(r.last_order_date).slice(0, 10) : null,
  }));
}

export async function getTopProducts(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { startDate?: string; endDate?: string; limit?: number } = {},
): Promise<TopProductRow[]> {
  const startDate = input.startDate ? assertIsoDate(input.startDate, "startDate") : null;
  const endDate = input.endDate ? assertIsoDate(input.endDate, "endDate") : null;
  if (startDate && endDate && startDate > endDate) {
    throw new ToolValidationError("startDate must be on or before endDate.");
  }
  const limit = Math.min(50, Math.max(1, input.limit ?? 10));

  const params: unknown[] = [ctx.orgId];
  const whereClauses: string[] = ["o.org_id = $1", "o.status = 'completed'"];
  if (startDate) {
    params.push(startDate);
    whereClauses.push(`o.order_date >= $${params.length}::date`);
  }
  if (endDate) {
    params.push(endDate);
    whereClauses.push(`o.order_date <= $${params.length}::date`);
  }
  params.push(limit);

  const res = await tx.query<{
    product_id: string;
    sku: string;
    product_name: string;
    category_name: string;
    units_sold: string | number;
    order_count: string | number;
    total_revenue: string | number;
  }>(
    `SELECT p.product_id,
            p.sku,
            p.name AS product_name,
            COALESCE(cat.name, 'Uncategorized') AS category_name,
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float8 AS total_revenue
     FROM public.orders o
     INNER JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     INNER JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     LEFT JOIN public.categories cat
       ON cat.org_id = p.org_id AND cat.category_id = p.category_id
     WHERE ${whereClauses.join(" AND ")}
     GROUP BY p.product_id, p.sku, p.name, cat.name
     ORDER BY total_revenue DESC, units_sold DESC
     LIMIT $${params.length}`,
    params,
  );

  return res.rows.map((r) => ({
    productId: r.product_id,
    sku: r.sku,
    productName: r.product_name,
    categoryName: r.category_name,
    unitsSold: Math.trunc(toNumber(r.units_sold)),
    orderCount: Math.trunc(toNumber(r.order_count)),
    totalRevenue: roundMoney(toNumber(r.total_revenue)),
  }));
}
