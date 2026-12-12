import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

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
      "Application database URL must include a strong password (at least 12 characters).",
    );
  }
  return { role, password };
}

function escapeSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function main(): Promise<void> {
  const isProd = process.argv.includes("--prod");
  const adminVar = isProd ? "DATABASE_PROD_ADMIN_URL" : "DATABASE_ADMIN_URL";
  const appVar = isProd ? "DATABASE_PROD_URL" : "DATABASE_URL";

  const rawAdminUrl = resolveEnvVar(adminVar, STEP_DIR);
  const rawAppUrl = resolveEnvVar(appVar, STEP_DIR);

  if (!rawAdminUrl) {
    throw new Error(`Missing ${adminVar} in environment or .dev.vars.`);
  }
  if (!rawAppUrl) {
    throw new Error(`Missing ${appVar} in environment or .dev.vars.`);
  }

  const adminUrl = normalizePostgresUrl(rawAdminUrl, { direct: true });
  const { role, password } = parseAppRoleFromUrl(rawAppUrl);
  const adminRole = decodeURIComponent(new URL(adminUrl).username);
  if (role === adminRole) {
    throw new Error(
      `${appVar} must use a dedicated non-superuser application role, not ${adminRole}.`,
    );
  }

  const client = new Client({ connectionString: adminUrl });
  await client.connect();

  try {
    await client.query("BEGIN");
    try {
      const roleCheck = await client.query<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1",
        [role],
      );

      if (roleCheck.rows.length > 0) {
        const existing = roleCheck.rows[0]!;
        if (existing.rolsuper || existing.rolbypassrls) {
          throw new Error(
            `Existing role "${role}" must have rolsuper=false and rolbypassrls=false.`,
          );
        }
        await client.query(
          `ALTER ROLE "${role}" WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${escapeSqlLiteral(password)}`,
        );
      } else {
        await client.query(
          `CREATE ROLE "${role}" WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${escapeSqlLiteral(password)}`,
        );
      }

      const verifiedRole = await client.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1",
        [role],
      );
      if (
        !verifiedRole.rows[0] ||
        verifiedRole.rows[0].rolsuper ||
        verifiedRole.rows[0].rolbypassrls
      ) {
        throw new Error(
          `Role "${role}" verification failed: expected NOSUPERUSER and NOBYPASSRLS.`,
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
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
          public.customers,
          public.categories,
          public.products,
          public.orders,
          public.order_items
        TO "${role}"`,
      );

      await client.query(
        `GRANT SELECT ON TABLE
          staging.flat_sales,
          staging.sales_1nf,
          staging.orders_2nf,
          staging.products_2nf,
          staging.order_lines_2nf
        TO "${role}"`,
      );

      await client.query(
        `REVOKE TRUNCATE ON TABLE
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
        FROM PUBLIC, "${role}", "${adminRole}"`,
      );

      const secDefFuncs = await client.query<{
        schema_name: string;
        func_name: string;
        arg_list: string;
      }>(
        `SELECT n.nspname AS schema_name,
                p.proname AS func_name,
                pg_get_function_identity_arguments(p.oid) AS arg_list
         FROM pg_proc p
         INNER JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef = true`,
      );

      for (const fn of secDefFuncs.rows) {
        await client.query(
          `REVOKE ALL ON FUNCTION "${fn.schema_name}"."${fn.func_name}"(${fn.arg_list}) FROM PUBLIC, "${role}"`,
        );
      }

      await client.query("COMMIT");
      console.log(
        `Configured least-privilege NOBYPASSRLS role "${role}" (${isProd ? "prod" : "dev"}) with DML on public business tables, SELECT on staging, and TRUNCATE revoked from both "${role}" and "${adminRole}".`,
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
