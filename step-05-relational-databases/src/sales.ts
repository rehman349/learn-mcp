import type { SqlExecutor } from "./db";
import type { VerifiedCaller } from "./tenant";

export const SCHEMA_FILTERS = ["all", "public", "staging"] as const;
export type SchemaFilter = (typeof SCHEMA_FILTERS)[number];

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

const INSPECTED_TABLES: ReadonlyArray<{ schema: string; table: string }> = [
  { schema: "public", table: "customers" },
  { schema: "public", table: "categories" },
  { schema: "public", table: "products" },
  { schema: "public", table: "orders" },
  { schema: "public", table: "order_items" },
  { schema: "staging", table: "flat_sales" },
];

const TABLE_COUNT_SQL: Record<string, string> = {
  "public.customers": "SELECT COUNT(*)::int AS row_count FROM public.customers WHERE org_id = $1",
  "public.categories": "SELECT COUNT(*)::int AS row_count FROM public.categories WHERE org_id = $1",
  "public.products": "SELECT COUNT(*)::int AS row_count FROM public.products WHERE org_id = $1",
  "public.orders": "SELECT COUNT(*)::int AS row_count FROM public.orders WHERE org_id = $1",
  "public.order_items": "SELECT COUNT(*)::int AS row_count FROM public.order_items WHERE org_id = $1",
  "staging.flat_sales": "SELECT COUNT(*)::int AS row_count FROM staging.flat_sales WHERE org_id = $1",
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

export async function describeSchema(
  tx: SqlExecutor,
  caller: VerifiedCaller,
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
         (n.nspname = 'public' AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items'))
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
         (table_schema = 'public' AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items'))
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
         (n.nspname = 'public' AND c.relname IN ('customers', 'categories', 'products', 'orders', 'order_items'))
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
      const countRes = await tx.query<CountRow>(countSql, [caller.orgId]);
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
    orgId: caller.orgId,
    tables,
    normalizationNotes: [
      "1NF: staging.flat_sales comma-separated multi-product cells were split into atomic rows.",
      "2NF: Order attributes, product attributes, and order line quantities were separated from composite keys.",
      "3NF: Customers and categories were extracted so customer cities and category tax rates each live in one place.",
      "Copy on purpose: public.order_items.unit_price preserves the historical sale price independently of public.products.catalog_price.",
      "Tenant isolation: org_id leads every primary key, unique key, and foreign key, backed by ENABLE and FORCE ROW LEVEL SECURITY on app.tenant_id.",
    ],
  };
}

export async function answerBusinessQuestion(
  tx: SqlExecutor,
  caller: VerifiedCaller,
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
        [caller.orgId],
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
        `SELECT p.sku,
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
         GROUP BY p.sku, p.name, c.name
         ORDER BY revenue DESC, units_sold DESC
         LIMIT $2`,
        [caller.orgId, limit],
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
        [caller.orgId, limit],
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
        [caller.orgId],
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
        [caller.orgId, limit],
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
        [caller.orgId],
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
        [caller.orgId],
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
        [caller.orgId],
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
        [caller.orgId, limit],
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
        [caller.orgId],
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
  caller: VerifiedCaller,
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
        [caller.orgId],
      );

      const flatCityCount = await tx.query<Record<string, unknown>>(
        `SELECT COUNT(DISTINCT customer_city)::int AS distinct_cities,
                COUNT(*)::int AS total_rows
         FROM staging.flat_sales
         WHERE org_id = $1`,
        [caller.orgId],
      );

      const normCustomers = await tx.query<Record<string, unknown>>(
        `SELECT email, name, city
         FROM public.customers
         WHERE org_id = $1
         ORDER BY name ASC`,
        [caller.orgId],
      );

      const normConflicts = await tx.query<Record<string, unknown>>(
        `SELECT email, COUNT(DISTINCT city)::int AS distinct_cities
         FROM public.customers
         WHERE org_id = $1
         GROUP BY email
         HAVING COUNT(DISTINCT city) > 1`,
        [caller.orgId],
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
            ? `staging.flat_sales repeats customer_city on every order line, so ${conflicts.length} customer(s) ended up with multiple conflicting cities after a partial update. In 3NF, public.customers stores one canonical city per (org_id, customer_id), making multi-city contradictions impossible.`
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
        [caller.orgId],
      );

      const multiCellExamples = await tx.query<Record<string, unknown>>(
        `SELECT order_code, product_sku, product_name, quantity, unit_price
         FROM staging.flat_sales
         WHERE org_id = $1
           AND product_sku LIKE '%,%'
         ORDER BY order_code ASC`,
        [caller.orgId],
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
        [caller.orgId],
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
      const revenueGap = Number((normRev - flatRev).toFixed(2));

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
            ? `staging.flat_sales has ${multiRows} row(s) packing multiple comma-separated SKUs and quantities in one cell (breaking 1NF). Any standard numeric aggregation skips or crashes on those cells, undercounting completed revenue by ${revenueGap.toFixed(2)}. Normalizing to 1NF and 3NF produces atomic order_items rows with exact revenue ${normRev.toFixed(2)}.`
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
        [caller.orgId],
      );

      const normCategories = await tx.query<Record<string, unknown>>(
        `SELECT name AS category_name, tax_rate::float8 AS tax_rate
         FROM public.categories
         WHERE org_id = $1
         ORDER BY name ASC`,
        [caller.orgId],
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
            ? `In staging.flat_sales, category_tax_rate depends on category_name rather than the order line key, leaving ${conflicts.length} category(ies) with conflicting tax rates across rows. Extracting public.categories in 3NF stores one authoritative tax_rate per category.`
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
        [caller.orgId],
      );

      const normalizedDrift = normalizeRows(driftRows.rows);
      const totalOverstatement = normalizedDrift.reduce((sum, row) => {
        return (
          sum +
          (toNumber(row.overwritten_catalog_revenue) -
            toNumber(row.actual_billed_revenue))
        );
      }, 0);

      return {
        comparison,
        title: "Intentional Copy on Purpose: order_items.unit_price",
        flatSummary: {
          riskIfCatalogOverwritesHistory:
            "Replacing sale prices with current catalog_price retroactively alters past invoices.",
          revenueDistortionIfNotCopied: Number(totalOverstatement.toFixed(2)),
        },
        normalizedSummary: {
          productsWithHistoricalPricePreserved: normalizedDrift.length,
          products: normalizedDrift,
        },
        anomaliesDetected: normalizedDrift.length,
        explanation:
          normalizedDrift.length > 0
            ? `${normalizedDrift.length} product(s) increased in catalog_price mid-year. Keeping unit_price on public.order_items is an intentional exception to strict 3NF so past invoices stay exact instead of overstating completed revenue by ${totalOverstatement.toFixed(2)}.`
            : "No price differences between historical unit_price and current catalog_price were found for this company.",
      };
    }
  }
}
