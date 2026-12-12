import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const MIGRATIONS_DIR = path.join(STEP_DIR, "db", "migrations");
const ENTERPRISE_DB_NAME = "stockroom_enterprise";

async function ensureEnterpriseDatabaseExists(
  sharedAdminUrl: string,
): Promise<void> {
  const client = new Client({ connectionString: sharedAdminUrl });
  await client.connect();
  try {
    const existsRes = await client.query<{ exists: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists",
      [ENTERPRISE_DB_NAME],
    );
    if (!existsRes.rows[0]?.exists) {
      await client.query(`CREATE DATABASE "${ENTERPRISE_DB_NAME}"`);
      console.log(`Created dedicated tenant database "${ENTERPRISE_DB_NAME}".`);
    } else {
      console.log(
        `Verified dedicated tenant database "${ENTERPRISE_DB_NAME}" exists.`,
      );
    }
  } finally {
    await client.end();
  }
}

async function applyMigrationsToDatabase(
  label: string,
  connectionString: string,
  files: string[],
): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("CREATE EXTENSION IF NOT EXISTS vector");
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existingResult = await client.query<{
      version: string;
      checksum: string;
    }>("SELECT version, checksum FROM public.schema_migrations ORDER BY version");

    const applied = new Map<string, string>();
    for (const row of existingResult.rows) {
      applied.set(row.version, row.checksum);
    }

    let newlyApplied = 0;

    for (const file of files) {
      const fullPath = path.join(MIGRATIONS_DIR, file);
      const sql = fs.readFileSync(fullPath, "utf8");
      const checksum = crypto.createHash("sha256").update(sql).digest("hex");

      const existingChecksum = applied.get(file);
      if (existingChecksum) {
        if (existingChecksum !== checksum) {
          throw new Error(
            `Checksum mismatch for already-applied migration ${file} in ${label}.`,
          );
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)",
          [file, checksum],
        );
        await client.query("COMMIT");
        newlyApplied += 1;
        console.log(`[${label}] Applied: ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    console.log(
      `[${label}] Migration run complete. Applied ${newlyApplied} new migration(s); total ${files.length} file(s).`,
    );
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const isProd = process.argv.includes("--prod");
  const sharedVar = isProd
    ? "DATABASE_PROD_SHARED_ADMIN_URL"
    : "DATABASE_SHARED_ADMIN_URL";
  const enterpriseVar = isProd
    ? "DATABASE_PROD_ENTERPRISE_ADMIN_URL"
    : "DATABASE_ENTERPRISE_ADMIN_URL";

  const rawSharedUrl = resolveEnvVar(sharedVar, STEP_DIR);
  const rawEnterpriseUrl = resolveEnvVar(enterpriseVar, STEP_DIR);

  if (!rawSharedUrl) {
    throw new Error(`Missing ${sharedVar} in environment or .dev.vars.`);
  }
  if (!rawEnterpriseUrl) {
    throw new Error(`Missing ${enterpriseVar} in environment or .dev.vars.`);
  }

  const sharedAdminUrl = normalizePostgresUrl(rawSharedUrl, { direct: true });
  const enterpriseAdminUrl = normalizePostgresUrl(rawEnterpriseUrl, {
    direct: true,
  });

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort();

  const envLabel = isProd ? "prod" : "dev";
  await ensureEnterpriseDatabaseExists(sharedAdminUrl);
  await applyMigrationsToDatabase(
    `${envLabel}:neondb`,
    sharedAdminUrl,
    files,
  );
  await applyMigrationsToDatabase(
    `${envLabel}:${ENTERPRISE_DB_NAME}`,
    enterpriseAdminUrl,
    files,
  );
}

await main();
