import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { normalizePostgresUrl, resolveEnvVar } from "./env-loader.ts";
import {
  EMBEDDING_DIMENSIONS,
  deterministicEmbedOne,
  toPgVectorLiteral,
  validateEmbeddingVector,
} from "../src/embeddings.ts";
import { splitPolicyRules } from "../src/retrieval.ts";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const ORG_ID_PATTERN = /^[a-zA-Z0-9_-]{3,80}$/;

type CompanyProfile = "companyA" | "companyB";
type TenantTier = "shared" | "enterprise";
type EmbedMode = "real" | "test";

interface CatalogCategory {
  categoryId: string;
  name: string;
  taxRate: number;
}

interface CatalogProduct {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
  description: string;
}

interface CatalogFile {
  categories: CatalogCategory[];
  sharedProducts: CatalogProduct[];
  companyExclusiveProducts: Record<CompanyProfile, CatalogProduct[]>;
}

interface PolicyDocSpec {
  documentId: string;
  title: string;
  passages: Array<{ line: number; content: string }>;
}

export async function embedTextsForScript(
  texts: readonly string[],
  mode: EmbedMode,
  baseDir: string = STEP_DIR,
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (mode === "test") {
    return texts.map((text, index) =>
      validateEmbeddingVector(deterministicEmbedOne(text), index),
    );
  }

  const workerUrl = resolveEnvVar("WORKER_EMBED_URL", baseDir)?.replace(
    /\/+$/,
    "",
  );
  const adminToken = resolveEnvVar("EMBED_ADMIN_TOKEN", baseDir);

  if (!workerUrl || !adminToken) {
    throw new Error(
      "Real bge-m3 embedding requires WORKER_EMBED_URL and EMBED_ADMIN_TOKEN in environment or .dev.vars.",
    );
  }

  const results: number[][] = [];
  const batchSize = 32;

  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    const response = await fetch(`${workerUrl}/api/internal/embed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ texts: batch }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Worker embed endpoint returned HTTP ${response.status}: ${errorText}`,
      );
    }

    const payload = (await response.json()) as {
      dimensions?: number;
      embeddings?: unknown;
    };

    if (
      payload.dimensions !== EMBEDDING_DIMENSIONS ||
      !Array.isArray(payload.embeddings) ||
      payload.embeddings.length !== batch.length
    ) {
      throw new Error(
        "Worker embed endpoint returned an invalid embedding payload.",
      );
    }

    for (let i = 0; i < payload.embeddings.length; i += 1) {
      results.push(validateEmbeddingVector(payload.embeddings[i], start + i));
    }
  }

  return results;
}

export function loadPolicyDocsForProfile(
  profile: CompanyProfile,
  baseDir: string = STEP_DIR,
): PolicyDocSpec[] {
  const folder = profile === "companyA" ? "company-a" : "company-b";
  const dirPath = path.join(baseDir, "data", "policies", folder);
  const files = fs
    .readdirSync(dirPath)
    .filter((f) => f.endsWith(".md"))
    .sort();

  return files.map((file) => {
    const raw = fs.readFileSync(path.join(dirPath, file), "utf8");
    const firstHeading = raw
      .split(/\r?\n/)
      .find((line) => line.trim().startsWith("#"));
    const title = firstHeading
      ? firstHeading.replace(/^#+\s*/, "").trim()
      : file.replace(/\.md$/, "");
    const documentId = file.replace(/\.md$/, "").toLowerCase();
    const passages = splitPolicyRules(raw);
    return { documentId, title, passages };
  });
}

export function loadProductsForProfile(
  profile: CompanyProfile,
  baseDir: string = STEP_DIR,
): { categories: CatalogCategory[]; products: CatalogProduct[] } {
  const catalogPath = path.join(baseDir, "data", "products", "catalog.json");
  const parsed = JSON.parse(
    fs.readFileSync(catalogPath, "utf8"),
  ) as CatalogFile;
  const exclusive = parsed.companyExclusiveProducts[profile] ?? [];
  return {
    categories: parsed.categories,
    products: [...parsed.sharedProducts, ...exclusive],
  };
}

export async function embedAndLoadTenant(input: {
  orgId: string;
  tier: TenantTier;
  profile: CompanyProfile;
  isProd: boolean;
  mode: EmbedMode;
  baseDir?: string;
}): Promise<{
  orgId: string;
  tier: TenantTier;
  profile: CompanyProfile;
  documentsLoaded: number;
  passagesLoaded: number;
  productsEmbedded: number;
}> {
  const baseDir = input.baseDir ?? STEP_DIR;
  const sharedEnv = input.isProd
    ? "DATABASE_PROD_SHARED_ADMIN_URL"
    : "DATABASE_SHARED_ADMIN_URL";
  const targetEnv =
    input.tier === "enterprise"
      ? input.isProd
        ? "DATABASE_PROD_ENTERPRISE_ADMIN_URL"
        : "DATABASE_ENTERPRISE_ADMIN_URL"
      : sharedEnv;

  const rawSharedUrl = resolveEnvVar(sharedEnv, baseDir);
  const rawTargetUrl = resolveEnvVar(targetEnv, baseDir);
  if (!rawSharedUrl || !rawTargetUrl) {
    throw new Error(`Missing ${sharedEnv} or ${targetEnv} in .dev.vars.`);
  }

  const docs = loadPolicyDocsForProfile(input.profile, baseDir);
  const catalog = loadProductsForProfile(input.profile, baseDir);

  const passageTexts: string[] = [];
  for (const doc of docs) {
    for (const passage of doc.passages) {
      passageTexts.push(passage.content);
    }
  }

  const productTexts = catalog.products.map(
    (p) => `${p.name} (${p.sku}, ${p.categoryName}): ${p.description}`,
  );

  const allVectors = await embedTextsForScript(
    [...passageTexts, ...productTexts],
    input.mode,
    baseDir,
  );

  const passageVectors = allVectors.slice(0, passageTexts.length);
  const productVectors = allVectors.slice(passageTexts.length);

  const bindingName =
    input.tier === "enterprise"
      ? "HYPERDRIVE_ENTERPRISE"
      : "HYPERDRIVE_SHARED";

  const sharedClient = new Client({
    connectionString: normalizePostgresUrl(rawSharedUrl, { direct: true }),
  });
  await sharedClient.connect();
  try {
    await sharedClient.query("BEGIN");
    await sharedClient.query("SELECT set_config('app.tenant_id', $1, true)", [
      input.orgId,
    ]);
    await sharedClient.query(
      `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id)
       DO UPDATE SET tier = EXCLUDED.tier,
                     database_binding_name = EXCLUDED.database_binding_name,
                     updated_at = now()`,
      [input.orgId, input.tier, bindingName],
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
        input.orgId,
      ]);

      const existingCats = await targetClient.query<{
        category_id: string;
        name: string;
      }>("SELECT category_id, name FROM public.categories WHERE org_id = $1", [
        input.orgId,
      ]);
      const categoryByName = new Map<string, string>();
      for (const row of existingCats.rows) {
        categoryByName.set(row.name.toLowerCase(), row.category_id);
      }

      const requiredCategories: CatalogCategory[] = [
        { categoryId: "cat_grains", name: "Grains", taxRate: 5.0 },
        { categoryId: "cat_oils_dairy", name: "Oils & Dairy", taxRate: 8.0 },
        { categoryId: "cat_beverages", name: "Beverages", taxRate: 12.0 },
        { categoryId: "cat_spices", name: "Spices", taxRate: 10.0 },
        ...catalog.categories,
      ];

      for (const cat of requiredCategories) {
        if (!categoryByName.has(cat.name.toLowerCase())) {
          await targetClient.query(
            `INSERT INTO public.categories (org_id, category_id, name, tax_rate)
             VALUES ($1, $2, $3, $4::numeric)
             ON CONFLICT (org_id, name) DO NOTHING`,
            [input.orgId, cat.categoryId, cat.name, cat.taxRate.toFixed(2)],
          );
          const fetched = await targetClient.query<{ category_id: string }>(
            "SELECT category_id FROM public.categories WHERE org_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1",
            [input.orgId, cat.name],
          );
          if (fetched.rows[0]) {
            categoryByName.set(
              cat.name.toLowerCase(),
              fetched.rows[0].category_id,
            );
          }
        }
      }

      let passageOffset = 0;
      for (const doc of docs) {
        await targetClient.query(
          `INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_at)
           VALUES ($1, $2, $3, 1, now())
           ON CONFLICT (org_id, document_id)
           DO UPDATE SET title = EXCLUDED.title,
                         version = public.policy_documents.version + 1,
                         updated_at = now()`,
          [input.orgId, doc.documentId, doc.title],
        );

        await targetClient.query(
          "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
          [input.orgId, doc.documentId],
        );

        for (const passage of doc.passages) {
          const vectorLiteral = toPgVectorLiteral(
            passageVectors[passageOffset]!,
          );
          passageOffset += 1;
          await targetClient.query(
            `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
             VALUES ($1, $2, $3, $4, $5::vector)`,
            [
              input.orgId,
              doc.documentId,
              passage.line,
              passage.content,
              vectorLiteral,
            ],
          );
        }
      }

      for (let i = 0; i < catalog.products.length; i += 1) {
        const product = catalog.products[i]!;
        const vectorLiteral = toPgVectorLiteral(productVectors[i]!);
        const categoryId = categoryByName.get(
          product.categoryName.toLowerCase(),
        );
        if (!categoryId) {
          throw new Error(
            `Missing category "${product.categoryName}" for org ${input.orgId}.`,
          );
        }

        const existingBySku = await targetClient.query<{ product_id: string }>(
          "SELECT product_id FROM public.products WHERE org_id = $1 AND sku = $2 LIMIT 1",
          [input.orgId, product.sku],
        );

        if (existingBySku.rows[0]) {
          await targetClient.query(
            `UPDATE public.products
             SET description = $3,
                 description_embedding = $4::vector
             WHERE org_id = $1 AND product_id = $2`,
            [
              input.orgId,
              existingBySku.rows[0].product_id,
              product.description,
              vectorLiteral,
            ],
          );
        } else {
          await targetClient.query(
            `INSERT INTO public.products (
               org_id, product_id, sku, name, category_id, catalog_price, is_active, description, description_embedding
             ) VALUES ($1, $2, $3, $4, $5, $6::numeric, true, $7, $8::vector)
             ON CONFLICT (org_id, product_id)
             DO UPDATE SET description = EXCLUDED.description,
                           description_embedding = EXCLUDED.description_embedding`,
            [
              input.orgId,
              product.productId,
              product.sku,
              product.name,
              categoryId,
              product.catalogPrice.toFixed(2),
              product.description,
              vectorLiteral,
            ],
          );
        }
      }

      await targetClient.query("COMMIT");

      return {
        orgId: input.orgId,
        tier: input.tier,
        profile: input.profile,
        documentsLoaded: docs.length,
        passagesLoaded: passageTexts.length,
        productsEmbedded: catalog.products.length,
      };
    } catch (error) {
      await targetClient.query("ROLLBACK");
      throw error;
    }
  } finally {
    await targetClient.end();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isProd = args.includes("--prod");
  const modeFlag = args.find((a) => a.startsWith("--mode="));
  const rawMode =
    modeFlag?.slice("--mode=".length) ??
    resolveEnvVar("EMBEDDER_MODE", STEP_DIR) ??
    (isProd ? "real" : "test");
  const mode: EmbedMode =
    rawMode.toLowerCase() === "test" ? "test" : "real";

  const positional = args.filter((a) => !a.startsWith("--"));

  if (positional.length === 0) {
    if (isProd) {
      throw new Error(
        "Usage: npm run embed:prod -- <org_id> <shared|enterprise> <companyA|companyB> [--mode=real|test]",
      );
    }
    const resA = await embedAndLoadTenant({
      orgId: "org_demo_company_a",
      tier: "shared",
      profile: "companyA",
      isProd: false,
      mode,
    });
    const resB = await embedAndLoadTenant({
      orgId: "org_demo_company_b",
      tier: "enterprise",
      profile: "companyB",
      isProd: false,
      mode,
    });
    console.log(
      `Embedded (${mode}) dev tenants: ${resA.orgId} (${resA.passagesLoaded} passages, ${resA.productsEmbedded} products) and ${resB.orgId} (${resB.passagesLoaded} passages, ${resB.productsEmbedded} products).`,
    );
    return;
  }

  const [orgId, tierArg, profileArg] = positional;
  if (
    !orgId ||
    !ORG_ID_PATTERN.test(orgId) ||
    (tierArg !== "shared" && tierArg !== "enterprise") ||
    (profileArg !== "companyA" && profileArg !== "companyB")
  ) {
    throw new Error(
      "Usage: npm run embed[:prod] -- <org_id> <shared|enterprise> <companyA|companyB> [--mode=real|test]",
    );
  }

  const result = await embedAndLoadTenant({
    orgId,
    tier: tierArg,
    profile: profileArg,
    isProd,
    mode,
  });
  console.log(
    `Embedded (${mode}, ${isProd ? "prod" : "dev"}) org "${result.orgId}" (${result.tier}, ${result.profile}): ${result.documentsLoaded} docs, ${result.passagesLoaded} passages, ${result.productsEmbedded} products.`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isEntrypoint) {
  await main();
}
