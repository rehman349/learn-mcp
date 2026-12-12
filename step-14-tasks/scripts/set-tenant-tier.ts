import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{3,80}$/;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isProd = args.includes("--prod");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const orgId = positional[0]?.trim();
  const tier = positional[1]?.trim();

  if (
    !orgId ||
    !ORG_ID_PATTERN.test(orgId) ||
    (tier !== "shared" && tier !== "enterprise")
  ) {
    throw new Error(
      "Usage: npm run db:tenant:set-tier -- <org_id> <shared|enterprise> (or :prod for production).",
    );
  }

  const bindingName =
    tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE_SHARED";

  const envVar = isProd
    ? "DATABASE_PROD_SHARED_ADMIN_URL"
    : "DATABASE_SHARED_ADMIN_URL";
  const rawUrl = resolveEnvVar(envVar, STEP_DIR);
  if (!rawUrl) {
    throw new Error(`Missing ${envVar} in environment or .dev.vars.`);
  }

  const connectionString = normalizePostgresUrl(rawUrl, { direct: true });
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      await client.query(
        `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (org_id)
         DO UPDATE SET tier = EXCLUDED.tier,
                       database_binding_name = EXCLUDED.database_binding_name,
                       updated_at = now()`,
        [orgId, tier, bindingName],
      );
      await client.query("COMMIT");
      console.log(
        `Assigned org "${orgId}" (${isProd ? "prod" : "dev"}) to tier="${tier}" (${bindingName}).`,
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
