import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const SOURCE_ORG_ID = "org_demo_stockroom";
const ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{3,80}$/;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isProd = args.includes("--prod");
  const targetOrgId = args.find((arg) => !arg.startsWith("--"))?.trim();

  if (!targetOrgId || !ORG_ID_PATTERN.test(targetOrgId)) {
    throw new Error(
      "Usage: npm run db:neon:seed -- <target_org_id> (or npm run db:neon:seed:prod -- <target_org_id>).",
    );
  }
  if (targetOrgId === SOURCE_ORG_ID) {
    throw new Error("Target org ID must differ from org_demo_stockroom.");
  }

  const envName = isProd ? "DATABASE_PROD_ADMIN_URL" : "DATABASE_ADMIN_URL";
  const rawUrl = resolveEnvVar(envName, STEP_DIR);

  if (!rawUrl) {
    throw new Error(`Missing ${envName} in environment or .dev.vars.`);
  }

  const connectionString = normalizePostgresUrl(rawUrl, { direct: true });
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        SOURCE_ORG_ID,
      ]);

      const flatRows = await client.query<{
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
      }>(
        `SELECT row_id, order_code, order_date::text AS order_date, order_status,
                customer_name, customer_email, customer_city,
                product_sku, product_name, category_name, category_tax_rate::text AS category_tax_rate,
                quantity, unit_price, catalog_price
         FROM staging.flat_sales
         ORDER BY row_id ASC`,
      );

      const customers = await client.query<{
        customer_id: string;
        name: string;
        email: string;
        city: string;
      }>(
        "SELECT customer_id, name, email, city FROM public.customers ORDER BY customer_id ASC",
      );

      const categories = await client.query<{
        category_id: string;
        name: string;
        tax_rate: string;
      }>(
        "SELECT category_id, name, tax_rate::text AS tax_rate FROM public.categories ORDER BY category_id ASC",
      );

      const products = await client.query<{
        product_id: string;
        sku: string;
        name: string;
        category_id: string;
        catalog_price: string;
        is_active: boolean;
      }>(
        "SELECT product_id, sku, name, category_id, catalog_price::text AS catalog_price, is_active FROM public.products ORDER BY product_id ASC",
      );

      const orders = await client.query<{
        order_id: string;
        customer_id: string;
        order_date: string;
        status: string;
      }>(
        "SELECT order_id, customer_id, order_date::text AS order_date, status FROM public.orders ORDER BY order_id ASC",
      );

      const orderItems = await client.query<{
        order_id: string;
        product_id: string;
        quantity: number;
        unit_price: string;
      }>(
        "SELECT order_id, product_id, quantity, unit_price::text AS unit_price FROM public.order_items ORDER BY order_id ASC, product_id ASC",
      );

      if (orders.rows.length === 0) {
        throw new Error(
          "No demo data found for org_demo_stockroom. Run migrations first.",
        );
      }

      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        targetOrgId,
      ]);

      for (const row of flatRows.rows) {
        await client.query(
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

      for (const c of customers.rows) {
        await client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, customer_id) DO NOTHING`,
          [targetOrgId, c.customer_id, c.name, c.email, c.city],
        );
      }

      for (const cat of categories.rows) {
        await client.query(
          `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
           VALUES ($1, $2, $3, $4::numeric)
           ON CONFLICT (org_id, category_id) DO NOTHING`,
          [targetOrgId, cat.category_id, cat.name, cat.tax_rate],
        );
      }

      for (const p of products.rows) {
        await client.query(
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

      for (const o of orders.rows) {
        await client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
           VALUES ($1, $2, $3, $4::date, $5)
           ON CONFLICT (org_id, order_id) DO NOTHING`,
          [targetOrgId, o.order_id, o.customer_id, o.order_date, o.status],
        );
      }

      for (const item of orderItems.rows) {
        await client.query(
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

      await client.query("COMMIT");
      console.log(
        `Seeded org "${targetOrgId}" (${isProd ? "prod" : "dev"}) with ${customers.rows.length} customers, ${categories.rows.length} categories, ${products.rows.length} products, ${orders.rows.length} orders, ${orderItems.rows.length} order_items, and ${flatRows.rows.length} flat_sales rows.`,
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

await main();
