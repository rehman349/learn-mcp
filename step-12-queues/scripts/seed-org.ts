import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const SOURCE_ORG_ID = "org_demo_stockroom";
const ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{3,80}$/;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isProd = args.includes("--prod");
  const tierFlag = args.find((arg) => arg.startsWith("--tier="));
  const requestedTier = tierFlag ? tierFlag.slice("--tier=".length) : undefined;
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const targetOrgId = positional[0]?.trim();
  const positionalTier = positional[1]?.trim();
  const resolvedTier = requestedTier ?? positionalTier ?? "shared";

  if (
    !targetOrgId ||
    !ORG_ID_PATTERN.test(targetOrgId) ||
    (resolvedTier !== "shared" && resolvedTier !== "enterprise")
  ) {
    throw new Error(
      "Usage: npm run db:neon:seed -- <target_org_id> [shared|enterprise] (or :prod for production).",
    );
  }
  if (targetOrgId === SOURCE_ORG_ID) {
    throw new Error("Target org ID must differ from org_demo_stockroom.");
  }

  const sharedEnv = isProd
    ? "DATABASE_PROD_SHARED_ADMIN_URL"
    : "DATABASE_SHARED_ADMIN_URL";
  const targetEnv =
    resolvedTier === "enterprise"
      ? isProd
        ? "DATABASE_PROD_ENTERPRISE_ADMIN_URL"
        : "DATABASE_ENTERPRISE_ADMIN_URL"
      : sharedEnv;

  const rawSharedUrl = resolveEnvVar(sharedEnv, STEP_DIR);
  const rawTargetUrl = resolveEnvVar(targetEnv, STEP_DIR);
  if (!rawSharedUrl || !rawTargetUrl) {
    throw new Error(`Missing ${sharedEnv} or ${targetEnv} in .dev.vars.`);
  }

  const sharedClient = new Client({
    connectionString: normalizePostgresUrl(rawSharedUrl, { direct: true }),
  });
  await sharedClient.connect();

  let flatRows: Array<{
    row_id: number;
    order_code: string;
    order_date: string;
    order_status: string;
    customer_name: string;
    customer_email: string;
    customer_city: string;
    product_sku: string;
    product_name: string;
    category_name: string;
    category_tax_rate: string;
    quantity: string;
    unit_price: string;
    catalog_price: string;
  }> = [];
  let customers: Array<{
    customer_id: string;
    name: string;
    email: string;
    city: string;
  }> = [];
  let categories: Array<{
    category_id: string;
    name: string;
    tax_rate: string;
  }> = [];
  let products: Array<{
    product_id: string;
    sku: string;
    name: string;
    category_id: string;
    catalog_price: string;
    is_active: boolean;
  }> = [];
  let orders: Array<{
    order_id: string;
    customer_id: string;
    order_date: string;
    status: string;
  }> = [];
  let orderItems: Array<{
    order_id: string;
    product_id: string;
    quantity: number;
    unit_price: string;
  }> = [];

  try {
    await sharedClient.query("BEGIN");
    await sharedClient.query("SELECT set_config('app.tenant_id', $1, true)", [
      SOURCE_ORG_ID,
    ]);

    flatRows = (
      await sharedClient.query(
        `SELECT row_id, order_code, order_date::text AS order_date, order_status,
                customer_name, customer_email, customer_city,
                product_sku, product_name, category_name, category_tax_rate::text AS category_tax_rate,
                quantity, unit_price, catalog_price
         FROM staging.flat_sales
         ORDER BY row_id ASC`,
      )
    ).rows;
    customers = (
      await sharedClient.query(
        "SELECT customer_id, name, email, city FROM public.customers ORDER BY customer_id ASC",
      )
    ).rows;
    categories = (
      await sharedClient.query(
        "SELECT category_id, name, tax_rate::text AS tax_rate FROM public.categories ORDER BY category_id ASC",
      )
    ).rows;
    products = (
      await sharedClient.query(
        "SELECT product_id, sku, name, category_id, catalog_price::text AS catalog_price, is_active FROM public.products ORDER BY product_id ASC",
      )
    ).rows;
    orders = (
      await sharedClient.query(
        "SELECT order_id, customer_id, order_date::text AS order_date, status FROM public.orders ORDER BY order_id ASC",
      )
    ).rows;
    orderItems = (
      await sharedClient.query(
        "SELECT order_id, product_id, quantity, unit_price::text AS unit_price FROM public.order_items ORDER BY order_id ASC, product_id ASC",
      )
    ).rows;

    if (orders.length === 0) {
      throw new Error(
        "No demo data found for org_demo_stockroom. Run db:migrate:all first.",
      );
    }

    const bindingName =
      resolvedTier === "enterprise"
        ? "HYPERDRIVE_ENTERPRISE"
        : "HYPERDRIVE_SHARED";
    await sharedClient.query("SELECT set_config('app.tenant_id', $1, true)", [
      targetOrgId,
    ]);
    await sharedClient.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id)
       DO UPDATE SET tier = EXCLUDED.tier,
                     database_binding_name = EXCLUDED.database_binding_name,
                     updated_at = now()`,
      [targetOrgId, resolvedTier, bindingName],
    );
    await sharedClient.query("COMMIT");
  } catch (error) {
    await sharedClient.query("ROLLBACK");
    throw error;
  } finally {
    await sharedClient.end();
  }

  const targetClient = new Client({
    connectionString: normalizePostgresUrl(rawTargetUrl, { direct: true }),
  });
  await targetClient.connect();

  try {
    await targetClient.query("BEGIN");
    try {
      await targetClient.query("SELECT set_config('app.tenant_id', $1, true)", [
        targetOrgId,
      ]);

      const bindingName =
        resolvedTier === "enterprise"
          ? "HYPERDRIVE_ENTERPRISE"
          : "HYPERDRIVE_SHARED";

      if (resolvedTier === "enterprise") {
        await targetClient.query(
          `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (org_id)
           DO UPDATE SET tier = EXCLUDED.tier,
                         database_binding_name = EXCLUDED.database_binding_name,
                         updated_at = now()`,
          [targetOrgId, resolvedTier, bindingName],
        );
      }

      await targetClient.query(
        `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id) DO NOTHING`,
        [
          targetOrgId,
          resolvedTier === "enterprise" ? "USD" : "USD",
          1,
          resolvedTier === "enterprise" ? 25000.0 : 10000.0,
        ],
      );

      const defaultPlaybook =
        resolvedTier === "enterprise"
          ? {
              salesTargets:
                "Enterprise wholesale target: $45,000 monthly completed revenue, >= 85% cold-chain on-time fulfillment, and top-3 distributor retention above 92%.",
              productTerms:
                "Cold-Chain Core SKUs use Net-45 contract pricing; bulk pallets are quoted in packs of 12 with serialized lot tracking.",
              signOffSteps:
                "1) Regional Ops Lead verifies pending cold-chain orders > $5,000. 2) Finance Controller signs off on discounts above 10% before month-end close.",
            }
          : {
              salesTargets:
                "Regional distributor target: $15,000 monthly completed revenue, keep pending orders under 15% of total volume, and grow repeat orders by 10% MoM.",
              productTerms:
                "Standard Pantry and Retail SKUs follow catalog unit pricing; Net-30 terms apply to established accounts with zero overdue invoices.",
              signOffSteps:
                "1) Sales Manager reviews cancelled or high-value pending orders. 2) Store Owner approves any discount above 5% or credit extension.",
            };

      await targetClient.query(
        `INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, version)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (org_id) DO NOTHING`,
        [
          targetOrgId,
          defaultPlaybook.salesTargets,
          defaultPlaybook.productTerms,
          defaultPlaybook.signOffSteps,
        ],
      );

      for (const row of flatRows) {
        await targetClient.query(
          `INSERT INTO staging.flat_sales (
             org_id, row_id, order_code, order_date, order_status,
             customer_name, customer_email, customer_city,
             product_sku, product_name, category_name, category_tax_rate,
             quantity, unit_price, catalog_price
           ) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11, $12::numeric, $13, $14, $15)
           ON CONFLICT (org_id, row_id) DO NOTHING`,
          [
            targetOrgId,
            row.row_id,
            row.order_code,
            row.order_date,
            row.order_status,
            row.customer_name,
            row.customer_email,
            row.customer_city,
            row.product_sku,
            row.product_name,
            row.category_name,
            row.category_tax_rate,
            row.quantity,
            row.unit_price,
            row.catalog_price,
          ],
        );
      }

      for (const c of customers) {
        await targetClient.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [targetOrgId, c.customer_id, c.name, c.email, c.city],
        );
      }

      for (const cat of categories) {
        await targetClient.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES ($1, $2, $3, $4::numeric)
           ON CONFLICT (org_id, category_id) DO NOTHING`,
          [targetOrgId, cat.category_id, cat.name, cat.tax_rate],
        );
      }

      for (const p of products) {
        await targetClient.query(
          `INSERT INTO public.products (org_id, product_id, sku, name, category_id, catalog_price, is_active)
           VALUES ($1, $2, $3, $4, $5, $6::numeric, $7)
           ON CONFLICT (org_id, product_id) DO NOTHING`,
          [
            targetOrgId,
            p.product_id,
            p.sku,
            p.name,
            p.category_id,
            p.catalog_price,
            p.is_active,
          ],
        );
      }

      for (const o of orders) {
        await targetClient.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4::date, $5)
           ON CONFLICT (org_id, order_id) DO NOTHING`,
          [targetOrgId, o.order_id, o.customer_id, o.order_date, o.status],
        );
      }

      for (const item of orderItems) {
        await targetClient.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5::numeric)
           ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
          [
            targetOrgId,
            item.order_id,
            item.product_id,
            item.quantity,
            item.unit_price,
          ],
        );
      }

      await targetClient.query("COMMIT");
      console.log(
        `Seeded org "${targetOrgId}" (${isProd ? "prod" : "dev"}, tier=${resolvedTier}) with ${customers.length} customers, ${products.length} products, ${orders.length} orders, ${orderItems.length} order_items.`,
      );
    } catch (error) {
      await targetClient.query("ROLLBACK");
      throw error;
    }
  } finally {
    await targetClient.end();
  }
}

await main();
