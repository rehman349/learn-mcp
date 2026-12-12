import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const MIGRATIONS_DIR = path.join(STEP_DIR, "db", "migrations");

async function main(): Promise<void> {
  const isProd = process.argv.includes("--prod");
  const envName = isProd ? "DATABASE_PROD_ADMIN_URL" : "DATABASE_ADMIN_URL";
  const rawUrl = resolveEnvVar(envName, STEP_DIR);

  if (!rawUrl) {
    throw new Error(`Missing ${envName} in environment or .dev.vars.`);
  }

  const connectionString = normalizePostgresUrl(rawUrl, { direct: true });
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^\d{4}_.+\.sql$/.test(file))
    .sort();

  const client = new Client({ connectionString });
  await client.connect();

  try {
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
            `Checksum mismatch for already-applied migration ${file}.`,
          );
        }
        console.log(`Skipped (already applied): ${file}`);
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
        console.log(`Applied: ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    console.log(
      `Migration run (${isProd ? "prod" : "dev"}) complete. Applied ${newlyApplied} new migration(s); total ${files.length} file(s).`,
    );
  } finally {
    await client.end();
  }
}

await main();
