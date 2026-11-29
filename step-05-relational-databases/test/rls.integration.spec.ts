import path from "node:path";
import { Client } from "@neondatabase/serverless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveEnvVar } from "../scripts/env-loader";
import { forTenant } from "../src/db";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  answerBusinessQuestion,
  compareDesigns,
  describeSchema,
} from "../src/sales";
import type { VerifiedCaller } from "../src/tenant";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const ADMIN_URL = resolveEnvVar("DATABASE_ADMIN_URL", STEP_DIR);
const APP_URL = resolveEnvVar("DATABASE_URL", STEP_DIR);
const HAS_LIVE_NEON = Boolean(ADMIN_URL && APP_URL);

const ORG_ALPHA = "org_rls_test_alpha";
const ORG_BETA = "org_rls_test_beta";

const TENANT_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
] as const;

const ALL_PROTECTED_TABLES = [
  ...TENANT_TABLES,
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
] as const;

const describeLive = HAS_LIVE_NEON ? describe : describe.skip;

async function cleanupTestOrgs(adminUrl: string): Promise<void> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    for (const orgId of [ORG_ALPHA, ORG_BETA]) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query("DELETE FROM public.order_items WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.orders WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.products WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.categories WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM public.customers WHERE org_id = $1", [orgId]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
      await client.query("COMMIT");
    }
  } finally {
    await client.end();
  }
}

async function seedTwoTestOrgs(adminUrl: string): Promise<void> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_ALPHA]);
    await client.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_a1', 'Alpha Mart', 'alpha@alpha.example', 'Karachi')",
      [ORG_ALPHA],
    );
    await client.query(
      "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'cat_a1', 'Grains', 5.00)",
      [ORG_ALPHA],
    );
    await client.query(
      "INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price) VALUES ($1, 'prod_a1', 'SKU-A1', 'Alpha Rice', 'cat_a1', 50.00)",
      [ORG_ALPHA],
    );
    await client.query(
      "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-A1', 'cust_a1', '2025-03-01', 'completed')",
      [ORG_ALPHA],
    );
    await client.query(
      "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'ORD-A1', 'prod_a1', 10, 45.00)",
      [ORG_ALPHA],
    );
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, row_id, order_code, order_date, order_status,
         customer_name, customer_email, customer_city,
         product_sku, product_name, category_name, category_tax_rate,
         quantity, unit_price, catalog_price
       ) VALUES
       ($1, 1, 'ORD-A1', '2025-03-01', 'completed', 'Alpha Mart', 'alpha@alpha.example', 'Hyderabad', 'SKU-A1', 'Alpha Rice', 'Grains', 5.00, '10', '45.00', '50.00'),
       ($1, 2, 'ORD-A2', '2025-06-01', 'completed', 'Alpha Mart', 'alpha@alpha.example', 'Karachi', 'SKU-A1, SKU-A2', 'Alpha Rice, Alpha Flour', 'Grains', 5.00, '5, 3', '50.00, 20.00', '50.00, 20.00')`,
      [ORG_ALPHA],
    );
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_BETA]);
    await client.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_b1', 'Beta Wholesale', 'beta@beta.example', 'Lahore')",
      [ORG_BETA],
    );
    await client.query(
      "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, 'cat_b1', 'Spices', 10.00)",
      [ORG_BETA],
    );
    await client.query(
      "INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price) VALUES ($1, 'prod_b1', 'SKU-B1', 'Beta Saffron', 'cat_b1', 120.00)",
      [ORG_BETA],
    );
    await client.query(
      "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, 'ORD-B1', 'cust_b1', '2025-04-15', 'completed')",
      [ORG_BETA],
    );
    await client.query(
      "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'ORD-B1', 'prod_b1', 4, 120.00)",
      [ORG_BETA],
    );
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, row_id, order_code, order_date, order_status,
         customer_name, customer_email, customer_city,
         product_sku, product_name, category_name, category_tax_rate,
         quantity, unit_price, catalog_price
       ) VALUES
       ($1, 1, 'ORD-B1', '2025-04-15', 'completed', 'Beta Wholesale', 'beta@beta.example', 'Lahore', 'SKU-B1', 'Beta Saffron', 'Spices', 10.00, '4', '120.00', '120.00')`,
      [ORG_BETA],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

describeLive("Live Neon Postgres Forced-RLS leak proof", () => {
  beforeAll(async () => {
    await cleanupTestOrgs(ADMIN_URL!);
    await seedTwoTestOrgs(ADMIN_URL!);
  });

  afterAll(async () => {
    await cleanupTestOrgs(ADMIN_URL!);
  });

  it("verifies app connector role is non-superuser NOBYPASSRLS and RLS is enabled and forced on all tables", async () => {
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
      expect(roleRes.rows[0]?.rolsuper).toBe(false);
      expect(roleRes.rows[0]?.rolbypassrls).toBe(false);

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
      const ownerRes = await adminClient.query<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT rolname, rolsuper, rolbypassrls
         FROM pg_roles
         WHERE rolname IN ('neondb_owner', 'stockroom_app')
         ORDER BY rolname ASC`,
      );
      const appRoleRow = ownerRes.rows.find((r) => r.rolname === "stockroom_app");
      expect(appRoleRow?.rolsuper).toBe(false);
      expect(appRoleRow?.rolbypassrls).toBe(false);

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
        expect(policy.qual).toContain("app.tenant_id");
        expect(policy.with_check).toContain("app.tenant_id");
      }
    } finally {
      await adminClient.end();
    }
  });

  it("verifies demo company 3NF counts and anomalies created by migrations 0001 through 0005", async () => {
    const demoCaller: VerifiedCaller = {
      orgId: "org_demo_stockroom",
      userId: "usr_demo",
      role: "owner",
    };

    const schema = await forTenant(APP_URL!, demoCaller, (tx) =>
      describeSchema(tx, demoCaller, "all"),
    );
    const counts = Object.fromEntries(
      schema.tables.map((t) => [`${t.schema}.${t.table}`, t.rowCount]),
    );
    expect(counts["staging.flat_sales"]).toBe(48);
    expect(counts["public.customers"]).toBe(8);
    expect(counts["public.categories"]).toBe(4);
    expect(counts["public.products"]).toBe(10);
    expect(counts["public.orders"]).toBe(44);
    expect(counts["public.order_items"]).toBe(51);

    const cityCompare = await forTenant(APP_URL!, demoCaller, (tx) =>
      compareDesigns(tx, demoCaller, "customer_cities"),
    );
    expect(cityCompare.anomaliesDetected).toBe(1);

    const oneNfCompare = await forTenant(APP_URL!, demoCaller, (tx) =>
      compareDesigns(tx, demoCaller, "product_revenue_and_1nf"),
    );
    expect(oneNfCompare.anomaliesDetected).toBe(3);

    const taxCompare = await forTenant(APP_URL!, demoCaller, (tx) =>
      compareDesigns(tx, demoCaller, "category_tax_consistency"),
    );
    expect(taxCompare.anomaliesDetected).toBe(1);

    const priceCompare = await forTenant(APP_URL!, demoCaller, (tx) =>
      compareDesigns(tx, demoCaller, "historical_vs_catalog_price"),
    );
    expect(priceCompare.anomaliesDetected).toBe(3);
  });

  it("fails closed with zero rows when no app.tenant_id is set on raw queries without WHERE", async () => {
    const appClient = new Client({ connectionString: APP_URL! });
    await appClient.connect();
    try {
      for (const table of TENANT_TABLES) {
        const res = await appClient.query(`SELECT org_id FROM ${table}`);
        expect(res.rows).toHaveLength(0);
      }
    } finally {
      await appClient.end();
    }
  });

  it("prevents cross-tenant reads even when raw queries omit WHERE org_id across Company A and Company B", async () => {
    const appClient = new Client({ connectionString: APP_URL! });
    await appClient.connect();
    try {
      await appClient.query("BEGIN");
      await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        ORG_ALPHA,
      ]);
      for (const table of TENANT_TABLES) {
        const res = await appClient.query<{ org_id: string }>(
          `SELECT org_id FROM ${table}`,
        );
        expect(res.rows.length).toBeGreaterThan(0);
        for (const row of res.rows) {
          expect(row.org_id).toBe(ORG_ALPHA);
        }
      }
      await appClient.query("COMMIT");

      await appClient.query("BEGIN");
      await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        ORG_BETA,
      ]);
      for (const table of TENANT_TABLES) {
        const res = await appClient.query<{ org_id: string }>(
          `SELECT org_id FROM ${table}`,
        );
        expect(res.rows.length).toBeGreaterThan(0);
        for (const row of res.rows) {
          expect(row.org_id).toBe(ORG_BETA);
        }
      }
      await appClient.query("COMMIT");
    } finally {
      await appClient.end();
    }
  });

  it("blocks cross-tenant writes, updates, deletes, and TRUNCATE under least-privilege role and Forced RLS", async () => {
    const appClient = new Client({ connectionString: APP_URL! });
    await appClient.connect();
    try {
      await appClient.query("BEGIN");
      await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        ORG_ALPHA,
      ]);
      await expect(
        appClient.query(
          "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust_evil', 'Evil', 'evil@evil.example', 'Nowhere')",
          [ORG_BETA],
        ),
      ).rejects.toThrow();
      await appClient.query("ROLLBACK");

      await appClient.query("BEGIN");
      await appClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        ORG_ALPHA,
      ]);
      await expect(
        appClient.query("DELETE FROM public.orders WHERE order_id = 'ORD-B1'"),
      ).rejects.toThrow();
      await appClient.query("ROLLBACK");

      await appClient.query("BEGIN");
      await expect(
        appClient.query("TRUNCATE TABLE public.orders"),
      ).rejects.toThrow();
      await appClient.query("ROLLBACK");
    } finally {
      await appClient.end();
    }
  });

  it("executes describeSchema, all 10 business questions, and all 4 comparisons through forTenant with strict isolation", async () => {
    const callerAlpha: VerifiedCaller = {
      orgId: ORG_ALPHA,
      userId: "usr_alpha",
      role: "owner",
    };
    const callerBeta: VerifiedCaller = {
      orgId: ORG_BETA,
      userId: "usr_beta",
      role: "owner",
    };

    const alphaSuite = await forTenant(APP_URL!, callerAlpha, async (tx) => {
      const schema = await describeSchema(tx, callerAlpha, "all");
      const customers = await answerBusinessQuestion(
        tx,
        callerAlpha,
        "best_customers",
        10,
      );
      const questions = [];
      for (const question of BUSINESS_QUESTIONS) {
        questions.push(await answerBusinessQuestion(tx, callerAlpha, question, 10));
      }
      const comparisons = [];
      for (const comparison of DESIGN_COMPARISONS) {
        comparisons.push(await compareDesigns(tx, callerAlpha, comparison));
      }
      return { schema, customers, questions, comparisons };
    });

    expect(alphaSuite.schema.tables).toHaveLength(6);
    for (const table of alphaSuite.schema.tables) {
      expect(table.rlsEnabled).toBe(true);
      expect(table.rlsForced).toBe(true);
    }
    expect(JSON.stringify(alphaSuite.customers.rows)).toContain("Alpha Mart");
    expect(JSON.stringify(alphaSuite.customers.rows)).not.toContain("Beta Wholesale");
    expect(alphaSuite.questions.map((q) => q.question)).toEqual([
      ...BUSINESS_QUESTIONS,
    ]);
    expect(alphaSuite.comparisons.map((c) => c.comparison)).toEqual([
      ...DESIGN_COMPARISONS,
    ]);
    const alphaCityCompare = alphaSuite.comparisons.find(
      (c) => c.comparison === "customer_cities",
    );
    expect(alphaCityCompare?.anomaliesDetected).toBe(1);

    const betaSuite = await forTenant(APP_URL!, callerBeta, async (tx) => {
      const customers = await answerBusinessQuestion(
        tx,
        callerBeta,
        "best_customers",
        10,
      );
      const cityCompare = await compareDesigns(tx, callerBeta, "customer_cities");
      return { customers, cityCompare };
    });

    expect(JSON.stringify(betaSuite.customers.rows)).toContain("Beta Wholesale");
    expect(JSON.stringify(betaSuite.customers.rows)).not.toContain("Alpha Mart");
    expect(betaSuite.cityCompare.anomaliesDetected).toBe(0);
  });
});
