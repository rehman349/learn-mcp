import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const MIGRATIONS_DIR = path.join(STEP_DIR, "db", "migrations");
const VALID_ROLE_PATTERN = /^[a-z_][a-z0-9_]{1,62}$/;

function escapeSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function parseAppRole(appUrl: string): { role: string; password: string } {
  const parsed = new URL(appUrl);
  const role = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!VALID_ROLE_PATTERN.test(role)) {
    throw new Error(`Invalid app role name "${role}".`);
  }
  if (!password || password.length < 12) {
    throw new Error("App database URL must include a strong password (>= 12 chars).");
  }
  return { role, password };
}

async function main(): Promise<void> {
  const isProd = process.argv.includes("--prod");
  const envLabel = isProd ? "prod" : "staging";
  const adminVar = isProd ? "DATABASE_PROD_ADMIN_URL" : "DATABASE_STAGING_ADMIN_URL";
  const appVar = isProd ? "DATABASE_PROD_URL" : "DATABASE_URL";

  const adminRaw = resolveEnvVar(adminVar, STEP_DIR);
  const appRaw = resolveEnvVar(appVar, STEP_DIR);
  if (!adminRaw || !appRaw) {
    throw new Error(`Missing ${adminVar} or ${appVar} in environment or .dev.vars.`);
  }

  const adminUrl = normalizePostgresUrl(adminRaw, { direct: true });
  const adminRole = decodeURIComponent(new URL(adminUrl).username);
  const dbName = new URL(adminUrl).pathname.replace(/^\//, "");
  const { role, password } = parseAppRole(appRaw);
  if (role === adminRole) {
    throw new Error("Application role must differ from admin role.");
  }

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();

  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.inventory_schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const existing = await client.query<{ version: string; checksum: string }>(
      "SELECT version, checksum FROM public.inventory_schema_migrations",
    );
    const applied = new Map(existing.rows.map((r) => [r.version, r.checksum]));

    for (const file of files) {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      const checksum = crypto.createHash("sha256").update(sql).digest("hex");
      const prev = applied.get(file);
      if (prev) {
        if (prev !== checksum) {
          throw new Error(`Checksum mismatch for ${file} in ${envLabel}.`);
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.inventory_schema_migrations (version, checksum) VALUES ($1, $2)",
          [file, checksum],
        );
        await client.query("COMMIT");
        console.log(`[${envLabel}] Applied migration ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    await client.query("BEGIN");
    try {
      const roleCheck = await client.query<{
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1", [
        role,
      ]);
      if (roleCheck.rows.length > 0) {
        if (roleCheck.rows[0]!.rolsuper || roleCheck.rows[0]!.rolbypassrls) {
          throw new Error(`Role "${role}" must not have SUPERUSER or BYPASSRLS.`);
        }
        await client.query(
          `ALTER ROLE "${role}" WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${escapeSqlLiteral(password)}`,
        );
      } else {
        await client.query(
          `CREATE ROLE "${role}" WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${escapeSqlLiteral(password)}`,
        );
      }

      await client.query(`GRANT CONNECT ON DATABASE "${dbName}" TO "${role}"`);
      await client.query(`REVOKE ALL ON SCHEMA public FROM "${role}"`);
      await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);

      await client.query(`
        REVOKE ALL ON TABLE
          public.tenants,
          public.suppliers,
          public.products,
          public.stock_batches,
          public.stock_movements,
          public.purchase_orders,
          public.purchase_order_items,
          public.tool_audit_logs
        FROM "${role}"
      `);
      await client.query(`
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
          public.tenants,
          public.suppliers,
          public.products,
          public.stock_batches,
          public.stock_movements,
          public.purchase_orders,
          public.purchase_order_items
        TO "${role}"
      `);
      await client.query(`
        GRANT SELECT, INSERT ON TABLE public.tool_audit_logs TO "${role}"
      `);
      await client.query(`
        REVOKE TRUNCATE ON TABLE
          public.tenants,
          public.suppliers,
          public.products,
          public.stock_batches,
          public.stock_movements,
          public.purchase_orders,
          public.purchase_order_items,
          public.tool_audit_logs
        FROM PUBLIC, "${role}", "${adminRole}"
      `);
      await client.query("COMMIT");
      console.log(
        `[${envLabel}] Configured NOBYPASSRLS role "${role}" and revoked TRUNCATE on all inventory tables.`,
      );
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    await client.end();
  }
}

await main();
