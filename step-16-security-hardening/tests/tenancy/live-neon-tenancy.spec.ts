import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizePostgresUrl, resolveEnvVar } from "../../scripts/env-loader";
import {
  ResourceNotFoundError,
  forTenant,
  lookupTenantRouting,
  type TenantRouterConnections,
} from "../../src/db";
import {
  createOrder,
  describeSchema,
  getCompanySettingsFromDb,
  getOrder,
  getSalesSummary,
  listOrders,
  upsertCompanySettingsInDb,
} from "../../src/sales";
import {
  findProducts,
  preparePolicyDocument,
  savePolicyDocument,
  searchSalesPolicy,
} from "../../src/retrieval";
import { deterministicEmbedOne, toPgVectorLiteral } from "../../src/embeddings";
import {
  getCompanyPlaybookFromDb,
  upsertCompanyPlaybookInDb,
} from "../../src/skills";
import type { TenantContext } from "../../src/tenant";

const STEP_DIR = path.resolve(import.meta.dirname, "..", "..");
const RAW_SHARED_ADMIN = resolveEnvVar("DATABASE_SHARED_ADMIN_URL", STEP_DIR);
const RAW_SHARED_APP = resolveEnvVar("DATABASE_SHARED_URL", STEP_DIR);
const RAW_ENT_ADMIN = resolveEnvVar("DATABASE_ENTERPRISE_ADMIN_URL", STEP_DIR);
const RAW_ENT_APP = resolveEnvVar("DATABASE_ENTERPRISE_URL", STEP_DIR);

const HAS_LIVE_DBS = Boolean(
  RAW_SHARED_ADMIN && RAW_SHARED_APP && RAW_ENT_ADMIN && RAW_ENT_APP,
);

const SHARED_ADMIN_URL = RAW_SHARED_ADMIN
  ? normalizePostgresUrl(RAW_SHARED_ADMIN, { direct: false })
  : undefined;
const SHARED_APP_URL = RAW_SHARED_APP
  ? normalizePostgresUrl(RAW_SHARED_APP, { direct: false })
  : undefined;
const ENT_ADMIN_URL = RAW_ENT_ADMIN
  ? normalizePostgresUrl(RAW_ENT_ADMIN, { direct: false })
  : undefined;
const ENT_APP_URL = RAW_ENT_APP
  ? normalizePostgresUrl(RAW_ENT_APP, { direct: false })
  : undefined;

const ORG_SHARED_A = "org_t8_shared_a";
const ORG_SHARED_A2 = "org_t8_shared_a2";
const ORG_ENT_B = "org_t8_enterprise_b";

const PUBLIC_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.tenants",
  "public.company_settings",
  "public.policy_documents",
  "public.policy_passages",
  "public.company_playbooks",
  "public.order_imports",
  "public.order_import_rows",
  "public.sales_reports",
] as const;

const describeLive = HAS_LIVE_DBS ? describe : describe.skip;

async function cleanupOrgInDb(adminUrl: string, orgId: string): Promise<void> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query("DELETE FROM public.policy_passages WHERE org_id = $1", [
      orgId,
    ]);
    await client.query("DELETE FROM public.policy_documents WHERE org_id = $1", [
      orgId,
    ]);
    await client.query("DELETE FROM public.sales_reports WHERE org_id = $1", [
      orgId,
    ]);
    await client.query("DELETE FROM public.order_import_rows WHERE org_id = $1", [
      orgId,
    ]);
    await client.query("DELETE FROM public.order_imports WHERE org_id = $1", [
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
    await client.query("DELETE FROM public.company_playbooks WHERE org_id = $1", [
      orgId,
    ]);
    await client.query("DELETE FROM public.company_settings WHERE org_id = $1", [
      orgId,
    ]);
    await client.query("DELETE FROM public.tenants WHERE org_id = $1", [orgId]);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

async function seedTenantSalesData(
  adminUrl: string,
  orgId: string,
  prefix: string,
  city: string,
  currency: string,
): Promise<void> {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      "INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
      [
        orgId,
        `cust_${prefix}`,
        `${prefix} Customer`,
        `${prefix}@example.test`,
        city,
      ],
    );
    await client.query(
      "INSERT INTO public.categories (org_id, category_id, name, tax_rate) VALUES ($1, $2, $3, 8.00)",
      [orgId, `cat_${prefix}`, `${prefix} Goods`],
    );
    const productDescription = `Insulated vaccine cold-chain cooler exclusive to ${prefix} warehouse in ${city}.`;
    const productVector = toPgVectorLiteral(
      deterministicEmbedOne(
        `${prefix} Item (SKU-${prefix.toUpperCase()}): ${productDescription}`,
      ),
    );
    await client.query(
      "INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, is_active, description, description_embedding) VALUES ($1, $2, $3, $4, $5, 75.00, true, $6, $7::vector)",
      [
        orgId,
        `prod_${prefix}`,
        `SKU-${prefix.toUpperCase()}`,
        `${prefix} Item`,
        `cat_${prefix}`,
        productDescription,
        productVector,
      ],
    );
    const ruleText = `${prefix} sales reps may grant up to ${prefix === "entb" ? "15%" : prefix === "sha2" ? "9%" : "5%"} discount on standard wholesale orders without approval.`;
    const ruleVector = toPgVectorLiteral(deterministicEmbedOne(ruleText));
    await client.query(
      "INSERT INTO public.policy_documents (org_id, document_id, title, version) VALUES ($1, 'discounts', $2, 1)",
      [orgId, `${prefix} Discount Policy`],
    );
    await client.query(
      "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, 'discounts', 1, $2, $3::vector)",
      [orgId, ruleText, ruleVector],
    );
    await client.query(
      "INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, '2025-11-20', 'completed')",
      [orgId, `ORD-${prefix.toUpperCase()}-1`, `cust_${prefix}`],
    );
    await client.query(
      "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 4, 75.00)",
      [orgId, `ORD-${prefix.toUpperCase()}-1`, `prod_${prefix}`],
    );
    await client.query(
      "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold) VALUES ($1, $2, 1, 15000.00)",
      [orgId, currency],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

async function registerTenantTier(
  sharedAdminUrl: string,
  orgId: string,
  tier: "shared" | "enterprise",
): Promise<void> {
  const binding =
    tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE_SHARED";
  const client = new Client({ connectionString: sharedAdminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id)
       DO UPDATE SET tier = EXCLUDED.tier,
                     database_binding_name = EXCLUDED.database_binding_name,
                     updated_at = now()`,
      [orgId, tier, binding],
    );
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

describeLive(
  "Live Dual-Database Multi-Tenancy Suite (step-14-dev shared neondb vs dedicated stockroom_enterprise)",
  () => {
    beforeAll(async () => {
      await cleanupOrgInDb(SHARED_ADMIN_URL!, ORG_SHARED_A);
      await cleanupOrgInDb(SHARED_ADMIN_URL!, ORG_SHARED_A2);
      await cleanupOrgInDb(SHARED_ADMIN_URL!, ORG_ENT_B);
      await cleanupOrgInDb(ENT_ADMIN_URL!, ORG_ENT_B);

      await registerTenantTier(SHARED_ADMIN_URL!, ORG_SHARED_A, "shared");
      await registerTenantTier(SHARED_ADMIN_URL!, ORG_SHARED_A2, "shared");
      await registerTenantTier(SHARED_ADMIN_URL!, ORG_ENT_B, "enterprise");

      await seedTenantSalesData(
        SHARED_ADMIN_URL!,
        ORG_SHARED_A,
        "sha",
        "Karachi",
        "USD",
      );
      await seedTenantSalesData(
        SHARED_ADMIN_URL!,
        ORG_SHARED_A2,
        "sha2",
        "Islamabad",
        "PKR",
      );
      await seedTenantSalesData(
        ENT_ADMIN_URL!,
        ORG_ENT_B,
        "entb",
        "Lahore",
        "EUR",
      );
    });

    afterAll(async () => {
      await cleanupOrgInDb(SHARED_ADMIN_URL!, ORG_SHARED_A);
      await cleanupOrgInDb(SHARED_ADMIN_URL!, ORG_SHARED_A2);
      await cleanupOrgInDb(SHARED_ADMIN_URL!, ORG_ENT_B);
      await cleanupOrgInDb(ENT_ADMIN_URL!, ORG_ENT_B);
    });

    it("verifies Forced RLS, USING + WITH CHECK, revoked TRUNCATE on both roles, and NOBYPASSRLS across BOTH neondb and stockroom_enterprise", async () => {
      for (const [label, adminUrl, appUrl] of [
        ["neondb", SHARED_ADMIN_URL!, SHARED_APP_URL!],
        ["stockroom_enterprise", ENT_ADMIN_URL!, ENT_APP_URL!],
      ] as const) {
        const appClient = new Client({ connectionString: appUrl });
        await appClient.connect();
        try {
          const roleRes = await appClient.query<{
            current_user: string;
            rolsuper: boolean;
            rolbypassrls: boolean;
          }>(
            "SELECT current_user, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user",
          );
          expect(roleRes.rows[0]?.current_user, label).toBe("stockroom_app");
          expect(roleRes.rows[0]?.rolsuper, label).toBe(false);
          expect(roleRes.rows[0]?.rolbypassrls, label).toBe(false);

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
            [PUBLIC_TABLES],
          );
          expect(rlsRes.rows, label).toHaveLength(PUBLIC_TABLES.length);
          for (const row of rlsRes.rows) {
            expect(row.relrowsecurity, `${label}:${row.fqn}`).toBe(true);
            expect(row.relforcerowsecurity, `${label}:${row.fqn}`).toBe(true);
          }
        } finally {
          await appClient.end();
        }

        const adminClient = new Client({ connectionString: adminUrl });
        await adminClient.connect();
        try {
          const truncRes = await adminClient.query<{
            tbl: string;
            app_trunc: boolean;
            owner_trunc: boolean;
          }>(
            `SELECT t AS tbl,
                    has_table_privilege('stockroom_app', t, 'TRUNCATE') AS app_trunc,
                    has_table_privilege('neondb_owner', t, 'TRUNCATE') AS owner_trunc
             FROM unnest($1::text[]) AS t`,
            [PUBLIC_TABLES],
          );
          for (const row of truncRes.rows) {
            expect(row.app_trunc, `${label}:${row.tbl}:app`).toBe(false);
            expect(row.owner_trunc, `${label}:${row.tbl}:owner`).toBe(false);
          }
        } finally {
          await adminClient.end();
        }
      }
    });

    it("routes shared company to neondb and enterprise company to stockroom_enterprise transparently and blocks raw queries without WHERE org_id", async () => {
      const connections: TenantRouterConnections = {
        shared: {
          connectionString: SHARED_APP_URL!,
          transport: "local_dev_direct",
        },
        enterprise: {
          connectionString: ENT_APP_URL!,
          transport: "local_dev_direct",
        },
      };

      const routingA = await lookupTenantRouting(
        connections,
        ORG_SHARED_A,
        "usr_a",
      );
      const routingB = await lookupTenantRouting(
        connections,
        ORG_ENT_B,
        "usr_b",
      );
      expect(routingA).toEqual({
        tier: "shared",
        databaseBindingName: "HYPERDRIVE_SHARED",
      });
      expect(routingB).toEqual({
        tier: "enterprise",
        databaseBindingName: "HYPERDRIVE_ENTERPRISE",
      });

      const ctxA: TenantContext = {
        orgId: ORG_SHARED_A,
        userId: "usr_a",
        role: "owner",
        ...routingA,
      };
      const ctxB: TenantContext = {
        orgId: ORG_ENT_B,
        userId: "usr_b",
        role: "owner",
        ...routingB,
      };

      const dbNameA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        async (tx) => {
          const res = await tx.query<{ db: string }>(
            "SELECT current_database() AS db",
          );
          return res.rows[0]?.db;
        },
      );
      const dbNameB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        async (tx) => {
          const res = await tx.query<{ db: string }>(
            "SELECT current_database() AS db",
          );
          return res.rows[0]?.db;
        },
      );
      expect(dbNameA).toBe("neondb");
      expect(dbNameB).toBe("stockroom_enterprise");

      const rawNoWhereA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        async (tx) => {
          const orders = await tx.query<{ org_id: string }>(
            "SELECT org_id FROM public.orders",
          );
          const settings = await tx.query<{ org_id: string }>(
            "SELECT org_id FROM public.company_settings",
          );
          return { orders: orders.rows, settings: settings.rows };
        },
      );
      expect(rawNoWhereA.orders.length).toBeGreaterThan(0);
      expect(
        rawNoWhereA.orders.every((row) => row.org_id === ORG_SHARED_A),
      ).toBe(true);
      expect(
        rawNoWhereA.settings.every((row) => row.org_id === ORG_SHARED_A),
      ).toBe(true);

      const ordersA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) => listOrders(tx, ctxA, { limit: 20 }),
      );
      expect(ordersA.orders.map((o) => o.orderId)).toEqual(["ORD-SHA-1"]);

      const ordersB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) => listOrders(tx, ctxB, { limit: 20 }),
      );
      expect(ordersB.orders.map((o) => o.orderId)).toEqual(["ORD-ENTB-1"]);

      await expect(
        forTenant({ tenant: ctxA, connections, mode: "read_only" }, (tx) =>
          getOrder(tx, ctxA, "ORD-ENTB-1"),
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        forTenant({ tenant: ctxA, connections, mode: "read_only" }, (tx) =>
          getOrder(tx, ctxA, "ORD-SHA2-1"),
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      await expect(
        forTenant({ tenant: ctxB, connections, mode: "read_only" }, (tx) =>
          getOrder(tx, ctxB, "ORD-SHA-1"),
        ),
      ).rejects.toThrow(ResourceNotFoundError);

      const settingsA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) => getCompanySettingsFromDb(tx, ctxA),
      );
      const settingsB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) => getCompanySettingsFromDb(tx, ctxB),
      );
      expect(settingsA.currency).toBe("USD");
      expect(settingsB.currency).toBe("EUR");

      const updatedB = await forTenant(
        { tenant: ctxB, connections, mode: "read_write" },
        (tx) =>
          upsertCompanySettingsInDb(tx, ctxB, {
            currency: "GBP",
            fiscalYearStartMonth: 7,
            salesThreshold: 80000,
          }),
      );
      expect(updatedB.currency).toBe("GBP");

      const createdB = await forTenant(
        { tenant: ctxB, connections, mode: "read_write" },
        (tx) =>
          createOrder(tx, ctxB, {
            customerId: "cust_entb",
            orderDate: "2025-11-28",
            status: "completed",
            items: [{ productId: "prod_entb", quantity: 2 }],
          }),
      );
      expect(createdB.orderTotal).toBe(150);

      const summaryB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) => getSalesSummary(tx, ctxB, { groupBy: "customer" }),
      );
      expect(summaryB.totals.orderCount).toBe(2);
      expect(summaryB.totals.revenue).toBe(450);

      const schemaB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) => describeSchema(tx, ctxB, "public"),
      );
      expect(schemaB.databaseTier).toBe("enterprise");
      expect(schemaB.routingTarget).toBe("HYPERDRIVE_ENTERPRISE");

      const ordersAAfter = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) => listOrders(tx, ctxA, { limit: 20 }),
      );
      expect(ordersAAfter.orders.map((o) => o.orderId)).toEqual(["ORD-SHA-1"]);

      const rawPolicyA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        async (tx) => {
          const docs = await tx.query<{ org_id: string }>(
            "SELECT org_id FROM public.policy_documents",
          );
          const passages = await tx.query<{ org_id: string }>(
            "SELECT org_id FROM public.policy_passages",
          );
          return { docs: docs.rows, passages: passages.rows };
        },
      );
      expect(rawPolicyA.docs.length).toBeGreaterThan(0);
      expect(rawPolicyA.passages.length).toBeGreaterThan(0);
      expect(rawPolicyA.docs.every((r) => r.org_id === ORG_SHARED_A)).toBe(true);
      expect(rawPolicyA.passages.every((r) => r.org_id === ORG_SHARED_A)).toBe(
        true,
      );

      const testEmbedEnv = { EMBEDDER_MODE: "test" };

      const searchA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) =>
          searchSalesPolicy(
            tx,
            ctxA,
            { query: "What discount can a sales rep grant without approval?" },
            testEmbedEnv,
          ),
      );
      expect(searchA.abstained).toBe(false);
      expect(searchA.passages[0]?.content).toContain("5%");
      expect(searchA.passages.every((p) => !p.content.includes("15%"))).toBe(
        true,
      );
      expect(searchA.passages.every((p) => !p.content.includes("9%"))).toBe(
        true,
      );

      const searchB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) =>
          searchSalesPolicy(
            tx,
            ctxB,
            { query: "What discount can a sales rep grant without approval?" },
            testEmbedEnv,
          ),
      );
      expect(searchB.abstained).toBe(false);
      expect(searchB.passages[0]?.content).toContain("up to 15%");
      expect(searchB.passages.every((p) => !p.content.includes("up to 5%"))).toBe(
        true,
      );

      const abstainA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) =>
          searchSalesPolicy(
            tx,
            ctxA,
            {
              query:
                "What is the parental leave reimbursement policy for newborn childcare?",
            },
            testEmbedEnv,
          ),
      );
      expect(abstainA.abstained).toBe(true);
      expect(abstainA.passages).toEqual([]);

      const prodSearchA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) =>
          findProducts(
            tx,
            ctxA,
            { query: "vaccine cold-chain cooler" },
            testEmbedEnv,
          ),
      );
      expect(prodSearchA.products.map((p) => p.sku)).toEqual(["SKU-SHA"]);

      const prodSearchB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) =>
          findProducts(
            tx,
            ctxB,
            { query: "vaccine cold-chain cooler" },
            testEmbedEnv,
          ),
      );
      expect(prodSearchB.products.map((p) => p.sku)).toEqual(["SKU-ENTB"]);

      const preparedReplacement = await preparePolicyDocument(
        {
          documentId: "discounts",
          title: "sha Discount Policy v2",
          content:
            "1. sha sales reps may grant up to 6% discount on standard wholesale orders without approval.\n2. sha discounts over 6% require regional manager sign-off.",
        },
        testEmbedEnv,
      );
      const savedV2 = await forTenant(
        { tenant: ctxA, connections, mode: "read_write" },
        (tx) => savePolicyDocument(tx, ctxA, preparedReplacement),
      );
      expect(savedV2.version).toBe(2);
      expect(savedV2.replacedPrevious).toBe(true);
      expect(savedV2.passageCount).toBe(2);

      const searchAAfterReplace = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) =>
          searchSalesPolicy(
            tx,
            ctxA,
            { query: "What discount can a sales rep grant without approval?" },
            testEmbedEnv,
          ),
      );
      expect(searchAAfterReplace.passages[0]?.content).toContain("6%");
      expect(
        searchAAfterReplace.passages.every((p) => !p.content.includes("5%")),
      ).toBe(true);

      const savedPlaybookA = await forTenant(
        { tenant: ctxA, connections, mode: "read_write" },
        (tx) =>
          upsertCompanyPlaybookInDb(tx, ctxA, {
            salesTargets: "Alpha shared target: $18,000 monthly completed revenue.",
            productTerms: "Alpha SKU packs ship in 6-unit trays, Net-30.",
            signOffSteps: "Alpha Manager signs off on discounts over 5%.",
          }),
      );
      expect(savedPlaybookA.version).toBe(1);

      const savedPlaybookB = await forTenant(
        { tenant: ctxB, connections, mode: "read_write" },
        (tx) =>
          upsertCompanyPlaybookInDb(tx, ctxB, {
            salesTargets: "Enterprise B target: $95,000 monthly cold-chain revenue.",
            productTerms: "Enterprise B pallet pricing uses Net-60 contract terms.",
            signOffSteps: "Enterprise B CFO approves all credit memos.",
          }),
      );
      expect(savedPlaybookB.version).toBe(1);

      const readPlaybookA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        (tx) => getCompanyPlaybookFromDb(tx, ctxA),
      );
      const readPlaybookB = await forTenant(
        { tenant: ctxB, connections, mode: "read_only" },
        (tx) => getCompanyPlaybookFromDb(tx, ctxB),
      );
      expect(readPlaybookA.salesTargets).toContain("Alpha shared target");
      expect(readPlaybookA.salesTargets).not.toContain("Enterprise B");
      expect(readPlaybookB.salesTargets).toContain("Enterprise B target");
      expect(readPlaybookB.salesTargets).not.toContain("Alpha shared");

      const updatedPlaybookA = await forTenant(
        { tenant: ctxA, connections, mode: "read_write" },
        (tx) =>
          upsertCompanyPlaybookInDb(tx, ctxA, {
            salesTargets: "Alpha revised Q4 target: $24,000 monthly revenue.",
            productTerms: "Alpha SKU packs ship in 6-unit trays, Net-30.",
            signOffSteps: "Alpha Director signs off on discounts over 6%.",
          }),
      );
      expect(updatedPlaybookA.version).toBe(2);

      const testImportId = "IMP-RLSCHECK01";
      await forTenant(
        { tenant: ctxA, connections, mode: "read_write" },
        async (tx) => {
          await tx.query(
            `INSERT INTO public.order_imports (org_id, import_id, started_by_user_id, status, total_rows, total_batches, processed_rows, succeeded_rows)
             VALUES ($1, $2, $3, 'completed', 1, 1, 1, 1)`,
            [ORG_SHARED_A, testImportId, ctxA.userId],
          );
          await tx.query(
            `INSERT INTO public.order_import_rows (org_id, import_id, row_number, status, order_id, raw_summary)
             VALUES ($1, $2, 1, 'succeeded', 'ORD-RLSCHECK01-R0001', 'customer_id=cust_sha')`,
            [ORG_SHARED_A, testImportId],
          );
          const firstInsert = await tx.query<{ order_id: string }>(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, import_id, import_row_number)
             VALUES ($1, 'ORD-RLSCHECK01-R0001', 'cust_sha', '2025-12-01', 'completed', $2, 1)
             ON CONFLICT (org_id, import_id, import_row_number)
               WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL
             DO NOTHING
             RETURNING order_id`,
            [ORG_SHARED_A, testImportId],
          );
          expect(firstInsert.rows).toHaveLength(1);

          const retryInsert = await tx.query<{ order_id: string }>(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, import_id, import_row_number)
             VALUES ($1, 'ORD-RLSCHECK01-R0001-DUP', 'cust_sha', '2025-12-01', 'completed', $2, 1)
             ON CONFLICT (org_id, import_id, import_row_number)
               WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL
             DO NOTHING
             RETURNING order_id`,
            [ORG_SHARED_A, testImportId],
          );
          expect(retryInsert.rows).toHaveLength(0);
        },
      );

      const crossTenantReadA2 = await forTenant(
        {
          tenant: {
            orgId: ORG_SHARED_A2,
            userId: "user_sha2",
            role: "owner",
            tier: "shared",
            databaseBindingName: "HYPERDRIVE_SHARED",
          },
          connections,
          mode: "read_only",
        },
        async (tx) => {
          const importsRes = await tx.query<{ import_id: string }>(
            "SELECT import_id FROM public.order_imports WHERE import_id = $1",
            [testImportId],
          );
          const rowsRes = await tx.query<{ row_number: number }>(
            "SELECT row_number FROM public.order_import_rows WHERE import_id = $1",
            [testImportId],
          );
          return {
            imports: importsRes.rows.length,
            rows: rowsRes.rows.length,
          };
        },
      );
      expect(crossTenantReadA2.imports).toBe(0);
      expect(crossTenantReadA2.rows).toBe(0);

      const testReportRunId = "RPT-RLSCHECK01";
      await forTenant(
        { tenant: ctxA, connections, mode: "read_write" },
        async (tx) => {
          await tx.query(
            `INSERT INTO public.sales_reports (
               org_id, run_id, started_by_user_id, report_year, status, current_step, orders_scanned, summary_json
             )
             VALUES ($1, $2, $3, 2025, 'awaiting_approval', 'awaiting_approval', 1, '{"year":2025,"totalCompletedRevenue":300}'::jsonb)
             ON CONFLICT (org_id, run_id)
             DO UPDATE SET orders_scanned = EXCLUDED.orders_scanned,
                           summary_json = EXCLUDED.summary_json,
                           updated_at = NOW()`,
            [ORG_SHARED_A, testReportRunId, ctxA.userId],
          );

          const publishedFirst = await tx.query<{ published_at: Date }>(
            `UPDATE public.sales_reports
             SET status = 'published',
                 current_step = 'published',
                 approved_by_user_id = $3,
                 published_at = COALESCE(published_at, NOW())
             WHERE org_id = $1 AND run_id = $2
             RETURNING published_at`,
            [ORG_SHARED_A, testReportRunId, ctxA.userId],
          );
          expect(publishedFirst.rows).toHaveLength(1);

          const publishedSecond = await tx.query<{ published_at: Date }>(
            `UPDATE public.sales_reports
             SET status = 'published',
                 current_step = 'published',
                 approved_by_user_id = $3,
                 published_at = COALESCE(published_at, NOW())
             WHERE org_id = $1 AND run_id = $2
             RETURNING published_at`,
            [ORG_SHARED_A, testReportRunId, ctxA.userId],
          );
          expect(publishedSecond.rows[0]?.published_at.toISOString()).toBe(
            publishedFirst.rows[0]?.published_at.toISOString(),
          );
        },
      );

      const entReportRunId = "RPT-ENTCHECK01";
      await forTenant(
        { tenant: ctxB, connections, mode: "read_write" },
        async (tx) => {
          await tx.query(
            `INSERT INTO public.sales_reports (
               org_id, run_id, started_by_user_id, report_year, status, current_step, orders_scanned
             )
             VALUES ($1, $2, $3, 2025, 'awaiting_approval', 'awaiting_approval', 1)`,
            [ORG_ENT_B, entReportRunId, ctxB.userId],
          );
        },
      );

      const ctxA2: TenantContext = {
        orgId: ORG_SHARED_A2,
        userId: "user_sha2",
        role: "owner",
        tier: "shared",
        databaseBindingName: "HYPERDRIVE_SHARED",
      };

      const crossTenantReportReadA2 = await forTenant(
        { tenant: ctxA2, connections, mode: "read_only" },
        async (tx) => {
          const res = await tx.query<{ run_id: string }>(
            "SELECT run_id FROM public.sales_reports WHERE run_id = $1",
            [testReportRunId],
          );
          return res.rows.length;
        },
      );
      expect(crossTenantReportReadA2).toBe(0);

      await expect(
        forTenant(
          { tenant: ctxA2, connections, mode: "read_write" },
          async (tx) => {
            await tx.query(
              `INSERT INTO public.sales_reports (
                 org_id, run_id, started_by_user_id, report_year, status, current_step
               )
               VALUES ($1, 'RPT-FORGED01', 'user_sha2', 2025, 'queued', 'queued')`,
              [ORG_SHARED_A],
            );
          },
        ),
      ).rejects.toThrow(/row-level security/i);

      const crossDbReportReadA = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        async (tx) => {
          const res = await tx.query<{ run_id: string }>(
            "SELECT run_id FROM public.sales_reports WHERE run_id = $1",
            [entReportRunId],
          );
          return res.rows.length;
        },
      );
      expect(crossDbReportReadA).toBe(0);
    });

    it("enforces Step 14 extended sales_reports columns, input_required/cancelled states, and Forced RLS across both neondb and stockroom_enterprise", async () => {
      const connections: TenantRouterConnections = {
        shared: {
          connectionString: SHARED_APP_URL!,
          transport: "local_dev_direct",
        },
        enterprise: {
          connectionString: ENT_APP_URL!,
          transport: "local_dev_direct",
        },
      };

      const ctxA: TenantContext = {
        orgId: ORG_SHARED_A,
        userId: "user_sha_task",
        role: "owner",
        tier: "shared",
        databaseBindingName: "HYPERDRIVE_SHARED",
      };
      const ctxA2: TenantContext = {
        orgId: ORG_SHARED_A2,
        userId: "user_sha2_task",
        role: "owner",
        tier: "shared",
        databaseBindingName: "HYPERDRIVE_SHARED",
      };
      const ctxB: TenantContext = {
        orgId: ORG_ENT_B,
        userId: "user_entb_task",
        role: "owner",
        tier: "enterprise",
        databaseBindingName: "HYPERDRIVE_ENTERPRISE",
      };

      const sharedTaskId = "TSK-LIVE14A01";
      const entTaskId = "TSK-LIVE14B01";

      await forTenant(
        { tenant: ctxA, connections, mode: "read_write" },
        async (tx) => {
          await tx.query(
            `INSERT INTO public.sales_reports (
               org_id,
               run_id,
               started_by_user_id,
               report_year,
               months,
               status,
               current_step,
               progress_percent,
               progress_message,
               pages_fetched,
               input_request_json
             )
             VALUES ($1, $2, $3, 2025, 18, 'input_required', 'awaiting_size_confirmation', 25, 'Waiting for confirmation', 0, $4::jsonb)`,
            [
              ORG_SHARED_A,
              sharedTaskId,
              ctxA.userId,
              JSON.stringify({ mode: "form", months: 18, estimatedOrderCount: 5 }),
            ],
          );

          const updated = await tx.query<{
            months: number;
            progress_percent: number;
            status: string;
            cancellation_reason: string | null;
          }>(
            `UPDATE public.sales_reports
             SET status = 'cancelled',
                 current_step = 'cancelled',
                 cancelled_at = NOW(),
                 cancellation_reason = 'Cancelled in live RLS test',
                 input_request_json = NULL
             WHERE org_id = $1 AND run_id = $2
             RETURNING months, progress_percent, status, cancellation_reason`,
            [ORG_SHARED_A, sharedTaskId],
          );
          expect(updated.rows[0]).toEqual({
            months: 18,
            progress_percent: 25,
            status: "cancelled",
            cancellation_reason: "Cancelled in live RLS test",
          });
        },
      );

      await forTenant(
        { tenant: ctxB, connections, mode: "read_write" },
        async (tx) => {
          await tx.query(
            `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
             VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE', NOW())
             ON CONFLICT (org_id) DO NOTHING`,
            [ORG_ENT_B],
          );
          await tx.query(
            `INSERT INTO public.sales_reports (
               org_id,
               run_id,
               started_by_user_id,
               report_year,
               months,
               status,
               current_step,
               progress_percent,
               progress_message,
               pages_fetched,
               confirmation_received_at
             )
             VALUES ($1, $2, $3, 2025, 24, 'running', 'fetching_orders', 50, 'Scanning page 1', 1, NOW())`,
            [ORG_ENT_B, entTaskId, ctxB.userId],
          );
        },
      );

      const leakA2 = await forTenant(
        { tenant: ctxA2, connections, mode: "read_only" },
        async (tx) => {
          const res = await tx.query<{ run_id: string }>(
            "SELECT run_id FROM public.sales_reports WHERE run_id = $1",
            [sharedTaskId],
          );
          return res.rows.length;
        },
      );
      expect(leakA2).toBe(0);

      const leakAFromEnt = await forTenant(
        { tenant: ctxA, connections, mode: "read_only" },
        async (tx) => {
          const res = await tx.query<{ run_id: string }>(
            "SELECT run_id FROM public.sales_reports WHERE run_id = $1",
            [entTaskId],
          );
          return res.rows.length;
        },
      );
      expect(leakAFromEnt).toBe(0);
    });
  },
);
