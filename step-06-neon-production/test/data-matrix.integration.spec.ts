import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizePostgresUrl, resolveEnvVar } from "../scripts/env-loader";
import {
  ResourceNotFoundError,
  ToolValidationError,
  forTenant,
  type SqlExecutor,
  type SqlQueryResult,
} from "../src/db";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  getSalesSummary,
  listOrders,
} from "../src/sales";
import type { VerifiedCaller } from "../src/tenant";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const RAW_ADMIN_URL = resolveEnvVar("DATABASE_ADMIN_URL", STEP_DIR);
const RAW_APP_URL = resolveEnvVar("DATABASE_URL", STEP_DIR);
const HAS_LIVE_NEON = Boolean(RAW_ADMIN_URL && RAW_APP_URL);
const ADMIN_URL = RAW_ADMIN_URL
  ? normalizePostgresUrl(RAW_ADMIN_URL, { direct: true })
  : undefined;
const APP_URL = RAW_APP_URL
  ? normalizePostgresUrl(RAW_APP_URL, { direct: true })
  : undefined;

const ORG_ALPHA = "org_matrix_alpha";
const ORG_BETA = "org_matrix_beta";

const CALLER_ALPHA: VerifiedCaller = {
  orgId: ORG_ALPHA,
  userId: "usr_matrix_alpha",
  role: "owner",
};

const CALLER_BETA: VerifiedCaller = {
  orgId: ORG_BETA,
  userId: "usr_matrix_beta",
  role: "owner",
};

const PUBLIC_BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
] as const;

const ALL_PROTECTED_TABLES = [
  ...PUBLIC_BUSINESS_TABLES,
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
] as const;

const describeLive = HAS_LIVE_NEON ? describe : describe.skip;

function wrapWithOrgIdSqlAudit(
  tx: SqlExecutor,
  expectedOrgId: string,
): SqlExecutor {
  return {
    async query<T extends Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<T>> {
      const touchesTenantTable =
        /\b(?:FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+(?:public|staging)\.(?:customers|categories|products|orders|order_items|flat_sales)\b/i.test(
          sql,
        );
      if (touchesTenantTable) {
        const hasOrgPredicate =
          /\borg_id\s*=\s*\$\d+/i.test(sql) ||
          /INSERT\s+INTO\s+(?:public|staging)\.\w+\s*\(\s*org_id\b/i.test(sql);
        expect(
          hasOrgPredicate,
          `Missing explicit org_id predicate in SQL:\n${sql}`,
        ).toBe(true);
        expect(
          params?.[0],
          `Expected parameter $1 to equal verified orgId (${expectedOrgId}) in SQL:\n${sql}`,
        ).toBe(expectedOrgId);
      }
      return tx.query<T>(sql, params);
    },
  };
}

async function cleanupMatrixOrgs(adminUrl: string): Promise<void> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    for (const orgId of [ORG_ALPHA, ORG_BETA]) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      await client.query("DELETE FROM public.order_items WHERE org_id = $1", [
        orgId,
      ]);
      await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.products WHERE org_id = $1", [
        orgId,
      ]);
      await client.query("DELETE FROM public.categories WHERE org_id = $1", [
        orgId,
      ]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", [
        orgId,
      ]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [
        orgId,
      ]);
      await client.query("COMMIT");
    }
  } finally {
    await client.end();
  }
}

async function seedMatrixOrgs(adminUrl: string): Promise<void> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      ORG_ALPHA,
    ]);
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES
       ($1, 'cust_a1', 'Alpha Mart', 'alpha1@alpha.example', 'Karachi'),
       ($1, 'cust_a2', 'Alpha Grocer', 'alpha2@alpha.example', 'Islamabad')`,
      [ORG_ALPHA],
    );
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES
       ($1, 'cat_a1', 'Grains', 5.00),
       ($1, 'cat_a2', 'Beverages', 15.00)`,
      [ORG_ALPHA],
    );
    await client.query(
      `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, is_active) VALUES
       ($1, 'prod_a1', 'SKU-A1', 'Alpha Basmati Rice', 'cat_a1', 50.00, true),
       ($1, 'prod_a2', 'SKU-A2', 'Alpha Green Tea', 'cat_a2', 24.50, true),
       ($1, 'prod_a3', 'SKU-A3', 'Alpha Discontinued', 'cat_a2', 99.00, false)`,
      [ORG_ALPHA],
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES
       ($1, 'ORD-A01', 'cust_a1', '2025-01-10', 'completed'),
       ($1, 'ORD-A02', 'cust_a1', '2025-02-12', 'completed'),
       ($1, 'ORD-A03', 'cust_a2', '2025-03-14', 'completed'),
       ($1, 'ORD-A04', 'cust_a1', '2025-04-16', 'pending'),
       ($1, 'ORD-A05', 'cust_a2', '2025-05-18', 'completed'),
       ($1, 'ORD-A06', 'cust_a1', '2025-06-20', 'cancelled'),
       ($1, 'ORD-A07', 'cust_a2', '2025-07-22', 'completed'),
       ($1, 'ORD-A08', 'cust_a1', '2025-08-24', 'completed'),
       ($1, 'ORD-A09', 'cust_a2', '2025-09-26', 'completed'),
       ($1, 'ORD-A10', 'cust_a1', '2025-10-28', 'completed'),
       ($1, 'ORD-A11', 'cust_a2', '2025-11-15', 'pending'),
       ($1, 'ORD-A12', 'cust_a1', '2025-11-15', 'completed')`,
      [ORG_ALPHA],
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES
       ($1, 'ORD-A01', 'prod_a1', 5, 45.00),
       ($1, 'ORD-A02', 'prod_a2', 4, 24.50),
       ($1, 'ORD-A03', 'prod_a1', 3, 45.00),
       ($1, 'ORD-A04', 'prod_a2', 2, 24.50),
       ($1, 'ORD-A05', 'prod_a1', 6, 50.00),
       ($1, 'ORD-A06', 'prod_a2', 1, 24.50),
       ($1, 'ORD-A07', 'prod_a1', 8, 50.00),
       ($1, 'ORD-A08', 'prod_a2', 7, 24.50),
       ($1, 'ORD-A09', 'prod_a1', 2, 50.00),
       ($1, 'ORD-A10', 'prod_a2', 5, 24.50),
       ($1, 'ORD-A11', 'prod_a1', 4, 50.00),
       ($1, 'ORD-A12', 'prod_a2', 3, 24.50)`,
      [ORG_ALPHA],
    );

    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, row_id, order_code, order_date, order_status,
         customer_name, customer_email, customer_city,
         product_sku, product_name, category_name, category_tax_rate,
         quantity, unit_price, catalog_price
       ) VALUES
       ($1, 1, 'ORD-A01', '2025-01-10', 'completed', 'Alpha Mart', 'alpha1@alpha.example', 'Hyderabad', 'SKU-A1', 'Alpha Basmati Rice', 'Grains', 5.00, '5', '45.00', '50.00'),
       ($1, 2, 'ORD-A02', '2025-02-12', 'completed', 'Alpha Mart', 'alpha1@alpha.example', 'Karachi', 'SKU-A1, SKU-A2', 'Alpha Basmati Rice, Alpha Green Tea', 'Grains', 5.00, '2, 4', '45.00, 24.50', '50.00, 24.50')`,
      [ORG_ALPHA],
    );
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      ORG_BETA,
    ]);
    await client.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_b1', 'Beta Wholesale', 'beta@beta.example', 'Lahore')",
      [ORG_BETA],
    );
    await client.query(
      "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'cat_b1', 'Spices', 10.00)",
      [ORG_BETA],
    );
    await client.query(
      "INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, is_active) VALUES ($1, 'prod_b1', 'SKU-B1', 'Beta Saffron', 'cat_b1', 120.00, true)",
      [ORG_BETA],
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES
       ($1, 'ORD-B01', 'cust_b1', '2025-04-15', 'completed'),
       ($1, 'ORD-B02', 'cust_b1', '2025-08-19', 'pending')`,
      [ORG_BETA],
    );
    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES
       ($1, 'ORD-B01', 'prod_b1', 4, 120.00),
       ($1, 'ORD-B02', 'prod_b1', 1, 120.00)`,
      [ORG_BETA],
    );
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, row_id, order_code, order_date, order_status,
         customer_name, customer_email, customer_city,
         product_sku, product_name, category_name, category_tax_rate,
         quantity, unit_price, catalog_price
       ) VALUES
       ($1, 1, 'ORD-B01', '2025-04-15', 'completed', 'Beta Wholesale', 'beta@beta.example', 'Lahore', 'SKU-B1', 'Beta Saffron', 'Spices', 10.00, '4', '120.00', '120.00')`,
      [ORG_BETA],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

describeLive("Lesson 19.12 Data Matrix and Lesson 19.10 Hardening on Neon step-06-dev", () => {
  beforeAll(async () => {
    await cleanupMatrixOrgs(ADMIN_URL!);
    await seedMatrixOrgs(ADMIN_URL!);
  });

  afterAll(async () => {
    await cleanupMatrixOrgs(ADMIN_URL!);
  });

  it("verifies roles, forced RLS, USING + WITH CHECK policies, revoked TRUNCATE on both roles, and zero reachable SECURITY DEFINER functions or unsafe views", async () => {
    const appClient = new Client({ connectionString: APP_URL! });
    await appClient.connect();
    try {
      const roleRes = await appClient.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT current_user, r.rolsuper, r.rolbypassrls
         FROM pg_roles r
         WHERE r.rolname = current_user`,
      );
      expect(roleRes.rows[0]?.current_user).toBe("stockroom_app");
      expect(roleRes.rows[0]?.rolsuper).toBe(false);
      expect(roleRes.rows[0]?.rolbypassrls).toBe(false);

      await expect(
        appClient.query("CREATE TABLE public.should_not_exist (id int)"),
      ).rejects.toThrow();

      const rlsRes = await appClient.query<{
        fqn: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT n.nspname || '.' || c.relname AS fqn,
                c.relrowsecurity,
                c.relforcerowsecurity
         FROM pg_class c
         INNER JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname || '.' || c.relname = ANY($1::text[])`,
        [ALL_PROTECTED_TABLES],
      );
      expect(rlsRes.rows).toHaveLength(ALL_PROTECTED_TABLES.length);
      for (const row of rlsRes.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    } finally {
      await appClient.end();
    }

    const adminClient = new Client({ connectionString: ADMIN_URL! });
    await adminClient.connect();
    try {
      const policiesRes = await adminClient.query<{
        fqn: string;
        policyname: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT schemaname || '.' || tablename AS fqn,
                policyname,
                qual,
                with_check
         FROM pg_policies
         WHERE schemaname || '.' || tablename = ANY($1::text[])`,
        [ALL_PROTECTED_TABLES],
      );
      expect(policiesRes.rows).toHaveLength(ALL_PROTECTED_TABLES.length);
      for (const policy of policiesRes.rows) {
        expect(policy.policyname).toBe("tenant_isolation");
        expect(policy.qual ?? "").toContain("app.tenant_id");
        expect(policy.with_check ?? "").toContain("app.tenant_id");
      }

      const truncRes = await adminClient.query<{
        tbl: string;
        app_trunc: boolean;
        owner_trunc: boolean;
      }>(
        `SELECT t AS tbl,
                has_table_privilege('stockroom_app', t, 'TRUNCATE') AS app_trunc,
                has_table_privilege('neondb_owner', t, 'TRUNCATE') AS owner_trunc
         FROM unnest($1::text[]) AS t`,
        [PUBLIC_BUSINESS_TABLES],
      );
      expect(truncRes.rows).toHaveLength(PUBLIC_BUSINESS_TABLES.length);
      for (const row of truncRes.rows) {
        expect(row.app_trunc).toBe(false);
        expect(row.owner_trunc).toBe(false);
      }

      await expect(
        adminClient.query("TRUNCATE TABLE public.orders"),
      ).rejects.toThrow();

      const secDefRes = await adminClient.query<{ fn: string }>(
        `SELECT n.nspname || '.' || p.proname AS fn
         FROM pg_proc p
         INNER JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef = true
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      );
      expect(secDefRes.rows).toHaveLength(0);

      const viewsRes = await adminClient.query<{
        obj: string;
        relkind: string;
        reloptions: string[] | null;
      }>(
        `SELECT n.nspname || '.' || c.relname AS obj,
                c.relkind::text AS relkind,
                c.reloptions
         FROM pg_class c
         INNER JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('v', 'm')
           AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`,
      );
      for (const view of viewsRes.rows) {
        expect(view.relkind).not.toBe("m");
        const opts = view.reloptions ?? [];
        expect(opts).toContain("security_invoker=true");
      }
    } finally {
      await adminClient.end();
    }
  });

  it("enforces fail-closed reads when app.tenant_id is unset and blocks cross-tenant SELECT, INSERT, UPDATE, DELETE, and TRUNCATE across every table", async () => {
    const appClient = new Client({ connectionString: APP_URL! });
    await appClient.connect();
    try {
      for (const table of [...PUBLIC_BUSINESS_TABLES, "staging.flat_sales"]) {
        const unsetRes = await appClient.query(`SELECT org_id FROM ${table}`);
        expect(unsetRes.rows).toHaveLength(0);
      }

      await appClient.query("BEGIN");
      await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        ORG_BETA,
      ]);
      for (const table of [...PUBLIC_BUSINESS_TABLES, "staging.flat_sales"]) {
        const betaRes = await appClient.query<{ org_id: string }>(
          `SELECT org_id FROM ${table}`,
        );
        expect(betaRes.rows.length).toBeGreaterThan(0);
        for (const row of betaRes.rows) {
          expect(row.org_id).toBe(ORG_BETA);
        }
      }
      await appClient.query("COMMIT");

      const crossInserts: Array<[string, unknown[]]> = [
        [
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_evil', 'Evil', 'evil@x.example', 'None')",
          [ORG_ALPHA],
        ],
        [
          "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'cat_evil', 'EvilCat', 5.00)",
          [ORG_ALPHA],
        ],
        [
          "INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price) VALUES ($1, 'prod_evil', 'SKU-EVIL', 'Evil', 'cat_a1', 10.00)",
          [ORG_ALPHA],
        ],
        [
          "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-EVIL', 'cust_a1', '2025-11-01', 'pending')",
          [ORG_ALPHA],
        ],
        [
          "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'ORD-A01', 'prod_a2', 1, 10.00)",
          [ORG_ALPHA],
        ],
      ];

      for (const [sql, params] of crossInserts) {
        await appClient.query("BEGIN");
        await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
          ORG_BETA,
        ]);
        await expect(appClient.query(sql, params)).rejects.toThrow();
        await appClient.query("ROLLBACK");
      }

      const crossMutations: Array<[string, unknown[]]> = [
        [
          "UPDATE public.customers SET city = 'Hacked' WHERE customer_id = $1",
          ["cust_a1"],
        ],
        [
          "UPDATE public.categories SET tax_rate = 99.00 WHERE category_id = $1",
          ["cat_a1"],
        ],
        [
          "UPDATE public.products SET catalog_price = 1.00 WHERE product_id = $1",
          ["prod_a1"],
        ],
        [
          "UPDATE public.orders SET status = 'cancelled' WHERE order_id = $1",
          ["ORD-A01"],
        ],
        [
          "UPDATE public.order_items SET quantity = 999 WHERE order_id = $1",
          ["ORD-A01"],
        ],
        ["DELETE FROM public.order_items WHERE order_id = $1", ["ORD-A01"]],
        ["DELETE FROM public.orders WHERE order_id = $1", ["ORD-A01"]],
        ["DELETE FROM public.products WHERE product_id = $1", ["prod_a1"]],
        ["DELETE FROM public.categories WHERE category_id = $1", ["cat_a1"]],
        ["DELETE FROM public.customers WHERE customer_id = $1", ["cust_a1"]],
      ];

      for (const [sql, params] of crossMutations) {
        await appClient.query("BEGIN");
        await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
          ORG_BETA,
        ]);
        const result = await appClient.query(sql, params);
        expect(result.rowCount).toBe(0);
        await appClient.query("COMMIT");
      }

      for (const table of PUBLIC_BUSINESS_TABLES) {
        await appClient.query("BEGIN");
        await expect(
          appClient.query(`TRUNCATE TABLE ${table}`),
        ).rejects.toThrow();
        await appClient.query("ROLLBACK");
      }
    } finally {
      await appClient.end();
    }
  });

  it("proves every production and Step 05 tool runs through forTenant with explicit org_id predicates, cursor isolation, atomic writes, and identical not-found errors", async () => {
    const collectedOrderIds: string[] = [];
    let cursor: string | undefined;
    let firstPageCursor: string | null = null;
    let pageCount = 0;

    while (pageCount < 10) {
      const page = await forTenant(
        { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
        (tx) =>
          listOrders(
            wrapWithOrgIdSqlAudit(tx, CALLER_ALPHA.orgId),
            CALLER_ALPHA,
            { limit: 5, cursor },
          ),
      );
      pageCount += 1;
      if (pageCount === 1) {
        firstPageCursor = page.nextCursor;
      }
      for (const order of page.orders) {
        expect(order.orderId.startsWith("ORD-A")).toBe(true);
        collectedOrderIds.push(order.orderId);
      }
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).toBeTruthy();
      cursor = page.nextCursor!;
    }

    expect(pageCount).toBe(3);
    expect(collectedOrderIds).toHaveLength(12);
    expect(new Set(collectedOrderIds).size).toBe(12);
    expect(collectedOrderIds[0]).toBe("ORD-A12");
    expect(collectedOrderIds[1]).toBe("ORD-A11");
    expect(collectedOrderIds[11]).toBe("ORD-A01");

    const filteredAlpha = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
      (tx) =>
        listOrders(
          wrapWithOrgIdSqlAudit(tx, CALLER_ALPHA.orgId),
          CALLER_ALPHA,
          {
            startDate: "2025-05-01",
            endDate: "2025-09-30",
            customerName: "alpha",
            sku: "sku-a1",
            status: "completed",
            limit: 10,
          },
        ),
    );
    expect(filteredAlpha.orders.map((o) => o.orderId)).toEqual([
      "ORD-A09",
      "ORD-A07",
      "ORD-A05",
    ]);

    await expect(
      forTenant(
        { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_only" },
        (tx) =>
          listOrders(
            wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
            CALLER_BETA,
            { cursor: firstPageCursor! },
          ),
      ),
    ).rejects.toThrow(ToolValidationError);

    const betaProbeAlphaFilters = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_only" },
      (tx) =>
        listOrders(
          wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
          CALLER_BETA,
          { customerId: "cust_a1" },
        ),
    );
    expect(betaProbeAlphaFilters.orders).toHaveLength(0);

    for (const groupBy of ["month", "product", "customer"] as const) {
      const alphaSummary = await forTenant(
        { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
        (tx) =>
          getSalesSummary(
            wrapWithOrgIdSqlAudit(tx, CALLER_ALPHA.orgId),
            CALLER_ALPHA,
            { groupBy },
          ),
      );
      expect(alphaSummary.totals.orderCount).toBe(9);
      expect(JSON.stringify(alphaSummary.groups)).not.toContain("Beta");

      const betaSummary = await forTenant(
        { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_only" },
        (tx) =>
          getSalesSummary(
            wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
            CALLER_BETA,
            { groupBy },
          ),
      );
      expect(betaSummary.totals.orderCount).toBe(1);
      expect(betaSummary.totals.revenue).toBe(480);
      expect(JSON.stringify(betaSummary.groups)).not.toContain("Alpha");
    }

    let errMissingCustomer = "";
    try {
      await forTenant(
        { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_write" },
        (tx) =>
          createOrder(
            wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
            CALLER_BETA,
            {
              customerId: "cust_missing_999",
              items: [{ productId: "prod_b1", quantity: 1 }],
            },
          ),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ResourceNotFoundError);
      errMissingCustomer = (error as Error).message;
    }

    let errCrossTenantCustomer = "";
    try {
      await forTenant(
        { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_write" },
        (tx) =>
          createOrder(
            wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
            CALLER_BETA,
            {
              customerId: "cust_a1",
              items: [{ productId: "prod_b1", quantity: 1 }],
            },
          ),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ResourceNotFoundError);
      errCrossTenantCustomer = (error as Error).message;
    }
    expect(errMissingCustomer).toBe("Customer not found.");
    expect(errCrossTenantCustomer).toBe(errMissingCustomer);

    let errMissingProduct = "";
    try {
      await forTenant(
        { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_write" },
        (tx) =>
          createOrder(
            wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
            CALLER_BETA,
            {
              customerId: "cust_b1",
              items: [{ productId: "prod_missing_999", quantity: 1 }],
            },
          ),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ResourceNotFoundError);
      errMissingProduct = (error as Error).message;
    }

    let errCrossTenantProduct = "";
    try {
      await forTenant(
        { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_write" },
        (tx) =>
          createOrder(
            wrapWithOrgIdSqlAudit(tx, CALLER_BETA.orgId),
            CALLER_BETA,
            {
              customerId: "cust_b1",
              items: [{ productId: "prod_a1", quantity: 1 }],
            },
          ),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ResourceNotFoundError);
      errCrossTenantProduct = (error as Error).message;
    }
    expect(errMissingProduct).toBe("Product not found.");
    expect(errCrossTenantProduct).toBe(errMissingProduct);

    const beforeCount = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
      (tx) => listOrders(tx, CALLER_ALPHA, { limit: 50 }),
    );
    expect(beforeCount.returnedCount).toBe(12);

    await expect(
      forTenant(
        { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_write" },
        (tx) =>
          createOrder(
            wrapWithOrgIdSqlAudit(tx, CALLER_ALPHA.orgId),
            CALLER_ALPHA,
            {
              customerId: "cust_a1",
              items: [
                { productId: "prod_a1", quantity: 2 },
                { productId: "prod_a3", quantity: 1 },
              ],
            },
          ),
      ),
    ).rejects.toThrow(ToolValidationError);

    const afterRollbackCount = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
      (tx) => listOrders(tx, CALLER_ALPHA, { limit: 50 }),
    );
    expect(afterRollbackCount.returnedCount).toBe(12);

    const createdOrder = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_write" },
      (tx) =>
        createOrder(
          wrapWithOrgIdSqlAudit(tx, CALLER_ALPHA.orgId),
          CALLER_ALPHA,
          {
            customerId: "cust_a1",
            orderDate: "2025-12-01",
            status: "completed",
            items: [
              { productId: "prod_a1", quantity: 2 },
              { productId: "prod_a2", quantity: 3 },
            ],
          },
        ),
    );
    expect(createdOrder.orderId).toMatch(/^ORD-/);
    expect(createdOrder.itemCount).toBe(2);
    expect(createdOrder.totalUnits).toBe(5);
    expect(createdOrder.items[0]?.unitPrice).toBe(50);
    expect(createdOrder.items[1]?.unitPrice).toBe(24.5);
    expect(createdOrder.orderTotal).toBe(173.5);

    const alphaAfterCreate = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
      (tx) => listOrders(tx, CALLER_ALPHA, { limit: 50 }),
    );
    expect(alphaAfterCreate.returnedCount).toBe(13);
    expect(alphaAfterCreate.orders[0]?.orderId).toBe(createdOrder.orderId);

    const betaAfterCreate = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_BETA, mode: "read_only" },
      (tx) => listOrders(tx, CALLER_BETA, { limit: 50 }),
    );
    expect(betaAfterCreate.returnedCount).toBe(2);
    expect(
      betaAfterCreate.orders.some((o) => o.orderId === createdOrder.orderId),
    ).toBe(false);

    const step05Checks = await forTenant(
      { connectionString: APP_URL!, caller: CALLER_ALPHA, mode: "read_only" },
      async (tx) => {
        const auditedTx = wrapWithOrgIdSqlAudit(tx, CALLER_ALPHA.orgId);
        const schema = await describeSchema(auditedTx, CALLER_ALPHA, "all");
        const questions = [];
        for (const q of BUSINESS_QUESTIONS) {
          questions.push(await answerBusinessQuestion(auditedTx, CALLER_ALPHA, q, 10));
        }
        const comparisons = [];
        for (const c of DESIGN_COMPARISONS) {
          comparisons.push(await compareDesigns(auditedTx, CALLER_ALPHA, c));
        }
        return { schema, questions, comparisons };
      },
    );
    expect(step05Checks.schema.tables).toHaveLength(6);
    expect(step05Checks.questions).toHaveLength(10);
    expect(step05Checks.comparisons).toHaveLength(4);
    expect(JSON.stringify(step05Checks)).not.toContain("Beta Wholesale");
  });
});
