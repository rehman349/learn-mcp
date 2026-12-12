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

async function configureDatabaseGrants(
  label: string,
  adminUrl: string,
  role: string,
  password: string,
  ensureRole: boolean,
): Promise<void> {
  const adminRole = decodeURIComponent(new URL(adminUrl).username);
  if (role === adminRole) {
    throw new Error(
      `Application role must differ from admin role "${adminRole}".`,
    );
  }

  const client = new Client({ connectionString: adminUrl });
  await client.connect();

  try {
    await client.query("BEGIN");
    try {
      if (ensureRole) {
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
      }

      const dbName = new URL(adminUrl).pathname.replace(/^\//, "");
      await client.query(`GRANT CONNECT ON DATABASE "${dbName}" TO "${role}"`);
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
          public.tenants,
          public.company_settings,
          public.policy_documents,
          public.policy_passages,
          public.company_playbooks,
          public.order_imports,
          public.order_import_rows,
          public.sales_reports,
          public.domain_events,
          public.tool_audit_logs,
          public.billing_plans,
          public.company_subscriptions,
          public.stripe_checkout_sessions,
          public.stripe_webhook_events,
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
          public.order_items,
          public.tenants,
          public.company_settings,
          public.policy_documents,
          public.policy_passages,
          public.company_playbooks,
          public.order_imports,
          public.order_import_rows,
          public.sales_reports,
          public.domain_events,
          public.company_subscriptions,
          public.stripe_checkout_sessions
        TO "${role}"`,
      );

      await client.query(
        `GRANT SELECT ON TABLE
          public.billing_plans
        TO "${role}"`,
      );

      await client.query(
        `GRANT SELECT, INSERT ON TABLE
          public.tool_audit_logs,
          public.stripe_webhook_events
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
          public.tenants,
          public.company_settings,
          public.policy_documents,
          public.policy_passages,
          public.company_playbooks,
          public.order_imports,
          public.order_import_rows,
          public.sales_reports,
          public.domain_events,
          public.tool_audit_logs,
          public.billing_plans,
          public.company_subscriptions,
          public.stripe_checkout_sessions,
          public.stripe_webhook_events,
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

      await client.query(
        `GRANT EXECUTE ON FUNCTION public.resolve_billing_org_by_session(TEXT) TO "${role}"`,
      );
      await client.query(
        `GRANT EXECUTE ON FUNCTION public.resolve_billing_org_by_subscription(TEXT) TO "${role}"`,
      );

      await client.query("COMMIT");
      console.log(
        `[${label}] Configured least-privilege NOBYPASSRLS role "${role}" and revoked TRUNCATE from both "${role}" and "${adminRole}".`,
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const isProd = process.argv.includes("--prod");
  const envLabel = isProd ? "prod" : "dev";

  const sharedAdminRaw = resolveEnvVar(
    isProd ? "DATABASE_PROD_SHARED_ADMIN_URL" : "DATABASE_SHARED_ADMIN_URL",
    STEP_DIR,
  );
  const enterpriseAdminRaw = resolveEnvVar(
    isProd
      ? "DATABASE_PROD_ENTERPRISE_ADMIN_URL"
      : "DATABASE_ENTERPRISE_ADMIN_URL",
    STEP_DIR,
  );
  const sharedAppRaw = resolveEnvVar(
    isProd ? "DATABASE_PROD_SHARED_URL" : "DATABASE_SHARED_URL",
    STEP_DIR,
  );

  if (!sharedAdminRaw || !enterpriseAdminRaw || !sharedAppRaw) {
    throw new Error(
      "Missing shared/enterprise admin or application URLs in environment or .dev.vars.",
    );
  }

  const sharedAdminUrl = normalizePostgresUrl(sharedAdminRaw, { direct: true });
  const enterpriseAdminUrl = normalizePostgresUrl(enterpriseAdminRaw, {
    direct: true,
  });
  const { role, password } = parseAppRoleFromUrl(sharedAppRaw);

  await configureDatabaseGrants(
    `${envLabel}:neondb`,
    sharedAdminUrl,
    role,
    password,
    true,
  );
  await configureDatabaseGrants(
    `${envLabel}:stockroom_enterprise`,
    enterpriseAdminUrl,
    role,
    password,
    false,
  );
}

await main();
