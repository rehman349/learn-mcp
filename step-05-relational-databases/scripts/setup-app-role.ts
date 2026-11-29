import path from "node:path";
import { Client } from "@neondatabase/serverless";
import { resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const VALID_ROLE_PATTERN = /^[a-z_][a-z0-9_]{1,62}$/;

function parseAppRoleFromUrl(appUrl: string): {
  role: string;
  password: string;
} {
  const parsed = new URL(appUrl);
  const role = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!VALID_ROLE_PATTERN.test(role)) {
    throw new Error(
      `Invalid application role name "${role}". Use lowercase letters, digits, and underscores only.`,
    );
  }
  if (!password || password.length < 12) {
    throw new Error(
      "DATABASE_URL must include a strong password (at least 12 characters) for the application role.",
    );
  }
  return { role, password };
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function main(): Promise<void> {
  const adminUrl = resolveEnvVar("DATABASE_ADMIN_URL", STEP_DIR);
  const appUrl = resolveEnvVar("DATABASE_URL", STEP_DIR);

  if (!adminUrl) {
    throw new Error("Missing DATABASE_ADMIN_URL in environment or .dev.vars.");
  }
  if (!appUrl) {
    throw new Error("Missing DATABASE_URL in environment or .dev.vars.");
  }

  const { role, password } = parseAppRoleFromUrl(appUrl);
  const adminRole = decodeURIComponent(new URL(adminUrl).username);
  if (role === adminRole) {
    throw new Error(
      "DATABASE_URL must use a dedicated non-superuser application role, not the same owner role as DATABASE_ADMIN_URL.",
    );
  }

  const client = new Client({ connectionString: adminUrl });
  await client.connect();

  try {
    await client.query("BEGIN");
    try {
      const roleCheck = await client.query<{ exists: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $1) AS exists",
        [role],
      );

      if (roleCheck.rows[0]?.exists) {
        await client.query(
          `ALTER ROLE "${role}" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD ${escapeSqlLiteral(password)}`,
        );
      } else {
        await client.query(
          `CREATE ROLE "${role}" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD ${escapeSqlLiteral(password)}`,
        );
      }

      await client.query(`REVOKE ALL ON SCHEMA public FROM "${role}"`);
      await client.query(`REVOKE ALL ON SCHEMA staging FROM "${role}"`);
      await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await client.query(`GRANT USAGE ON SCHEMA staging TO "${role}"`);

      await client.query(
        `REVOKE ALL ON TABLE
          public.customers,
          public.categories,
          public.products,
          public.orders,
          public.order_items,
          staging.flat_sales,
          staging.sales_1nf,
          staging.orders_2nf,
          staging.products_2nf,
          staging.order_lines_2nf
        FROM "${role}"`,
      );

      await client.query(
        `GRANT SELECT ON TABLE
          public.customers,
          public.categories,
          public.products,
          public.orders,
          public.order_items,
          staging.flat_sales,
          staging.sales_1nf,
          staging.orders_2nf,
          staging.products_2nf,
          staging.order_lines_2nf
        TO "${role}"`,
      );

      await client.query("COMMIT");
      console.log(
        `Configured least-privilege NOBYPASSRLS role "${role}" with read-only SELECT grants.`,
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
