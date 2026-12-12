import { ToolValidationError, type SqlExecutor } from "./db.ts";
import {
  embed,
  toPgVectorLiteral,
  type EmbeddingEnv,
} from "./embeddings.ts";
import type { TenantContext } from "./tenant.ts";

export const DEFAULT_POLICY_SIMILARITY_THRESHOLD = 0.56;
export const TEST_POLICY_SIMILARITY_THRESHOLD = 0.25;
export const DEFAULT_POLICY_LIMIT = 3;
export const MAX_POLICY_LIMIT = 3;
export const DEFAULT_PRODUCT_LIMIT = 5;
export const MAX_PRODUCT_LIMIT = 10;
export const MAX_POLICY_DOCUMENT_BYTES = 32_768;
export const MAX_POLICY_RULES = 50;
export const MAX_PASSAGE_CHARS = 1_500;
export const POLICY_DOCUMENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export type ProductSearchMode = "vector" | "hybrid";

export interface ParsedPolicyPassage {
  line: number;
  content: string;
}

export interface PolicyPassageMatch {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface SearchSalesPolicyInput {
  query: string;
  limit?: number;
  threshold?: number;
}

export interface SearchSalesPolicyResult {
  query: string;
  threshold: number;
  topSimilarity: number | null;
  abstained: boolean;
  passages: PolicyPassageMatch[];
  guidance: string;
}

export interface FindProductsInput {
  query: string;
  limit?: number;
  mode?: ProductSearchMode;
}

export interface ProductSearchMatch {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  catalogPrice: number;
  isActive: boolean;
  description: string;
  similarity: number;
  matchType: "semantic" | "hybrid" | "sku_exact";
}

export interface FindProductsResult {
  query: string;
  mode: ProductSearchMode;
  returnedCount: number;
  products: ProductSearchMatch[];
}

export interface AddPolicyDocumentInput {
  documentId: string;
  title: string;
  content: string;
}

export interface PreparedPolicyDocument {
  documentId: string;
  title: string;
  passages: Array<{
    line: number;
    content: string;
    vectorLiteral: string;
  }>;
}

export interface AddPolicyDocumentResult {
  documentId: string;
  title: string;
  version: number;
  passageCount: number;
  replacedPrevious: boolean;
  updatedAt: string;
}

interface PolicySearchRow extends Record<string, unknown> {
  document_id: string;
  document_title: string;
  line: number | string;
  content: string;
  similarity: number | string;
}

interface ProductSearchRow extends Record<string, unknown> {
  product_id: string;
  sku: string;
  name: string;
  category_name: string;
  catalog_price: number | string;
  is_active: boolean;
  description: string;
  similarity: number | string;
  sku_matched?: boolean;
}

interface UpsertedDocumentRow extends Record<string, unknown> {
  version: number | string;
  updated_at: string;
}

function toFiniteNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : 0;
}

function roundScore(value: number): number {
  return Number(value.toFixed(4));
}

export function resolvePolicySimilarityThreshold(
  embeddingEnv: EmbeddingEnv,
  override?: number,
): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return override;
  }
  if (embeddingEnv.EMBEDDER_MODE?.trim().toLowerCase() === "test") {
    return TEST_POLICY_SIMILARITY_THRESHOLD;
  }
  return DEFAULT_POLICY_SIMILARITY_THRESHOLD;
}

export function splitPolicyRules(rawContent: string): ParsedPolicyPassage[] {
  const byteLength = new TextEncoder().encode(rawContent).byteLength;
  if (byteLength > MAX_POLICY_DOCUMENT_BYTES) {
    throw new ToolValidationError(
      `Policy document is too large (${byteLength} bytes). Maximum allowed size is ${MAX_POLICY_DOCUMENT_BYTES} bytes.`,
    );
  }

  const lines = rawContent.split(/\r?\n/);
  const passages: ParsedPolicyPassage[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const stripped = trimmed
      .replace(/^(?:rule\s+)?\d+\s*[.):-]\s*/i, "")
      .replace(/^[-*]\s+/, "")
      .trim();

    if (!stripped) {
      continue;
    }

    if (stripped.length > MAX_PASSAGE_CHARS) {
      throw new ToolValidationError(
        `Policy rule ${passages.length + 1} exceeds the maximum length of ${MAX_PASSAGE_CHARS} characters. Split long rules into separate numbered lines.`,
      );
    }

    passages.push({
      line: passages.length + 1,
      content: stripped,
    });

    if (passages.length > MAX_POLICY_RULES) {
      throw new ToolValidationError(
        `Policy document contains more than ${MAX_POLICY_RULES} rules. Split it into smaller policy documents.`,
      );
    }
  }

  if (passages.length === 0) {
    throw new ToolValidationError(
      "Policy document must contain at least one non-empty rule line.",
    );
  }

  return passages;
}

export async function preparePolicyDocument(
  input: AddPolicyDocumentInput,
  embeddingEnv: EmbeddingEnv,
): Promise<PreparedPolicyDocument> {
  const documentId = input.documentId.trim().toLowerCase();
  if (!POLICY_DOCUMENT_ID_PATTERN.test(documentId)) {
    throw new ToolValidationError(
      "documentId must be 2 to 64 characters using lowercase letters, digits, dots, underscores, or hyphens.",
    );
  }

  const title = input.title.trim();
  if (!title || title.length > 160) {
    throw new ToolValidationError(
      "title is required and must be at most 160 characters.",
    );
  }

  const parsedPassages = splitPolicyRules(input.content);
  const vectors = await embed(
    parsedPassages.map((p) => p.content),
    embeddingEnv,
  );

  return {
    documentId,
    title,
    passages: parsedPassages.map((passage, index) => ({
      line: passage.line,
      content: passage.content,
      vectorLiteral: toPgVectorLiteral(vectors[index]!),
    })),
  };
}

export async function savePolicyDocument(
  tx: SqlExecutor,
  ctx: TenantContext,
  prepared: PreparedPolicyDocument,
): Promise<AddPolicyDocumentResult> {
  const upsertRes = await tx.query<UpsertedDocumentRow>(
    `INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_at)
     VALUES ($1, $2, $3, 1, now())
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title,
                   version = public.policy_documents.version + 1,
                   updated_at = now()
     RETURNING version, updated_at::text AS updated_at`,
    [ctx.orgId, prepared.documentId, prepared.title],
  );

  const upserted = upsertRes.rows[0];
  if (!upserted) {
    throw new Error("Failed to save policy document metadata.");
  }

  await tx.query(
    "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
    [ctx.orgId, prepared.documentId],
  );

  for (const passage of prepared.passages) {
    await tx.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [
        ctx.orgId,
        prepared.documentId,
        passage.line,
        passage.content,
        passage.vectorLiteral,
      ],
    );
  }

  const version = toFiniteNumber(upserted.version);

  return {
    documentId: prepared.documentId,
    title: prepared.title,
    version,
    passageCount: prepared.passages.length,
    replacedPrevious: version > 1,
    updatedAt: upserted.updated_at,
  };
}

export async function querySalesPolicyByVector(
  tx: SqlExecutor,
  ctx: TenantContext,
  query: string,
  vectorLiteral: string,
  options: { limit: number; threshold: number },
): Promise<SearchSalesPolicyResult> {
  const safeLimit = Math.min(Math.max(options.limit, 1), MAX_POLICY_LIMIT);

  const res = await tx.query<PolicySearchRow>(
    `SELECT pp.document_id,
            pd.title AS document_title,
            pp.line,
            pp.content,
            (1 - (pp.embedding <=> $2::vector))::float8 AS similarity
     FROM public.policy_passages pp
     INNER JOIN public.policy_documents pd
       ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
     WHERE pp.org_id = $1
     ORDER BY pp.embedding <=> $2::vector ASC, pp.document_id ASC, pp.line ASC
     LIMIT $3`,
    [ctx.orgId, vectorLiteral, safeLimit],
  );

  const candidates = res.rows.map((row) => ({
    document: row.document_id,
    title: row.document_title,
    line: toFiniteNumber(row.line),
    content: row.content,
    similarity: roundScore(toFiniteNumber(row.similarity)),
  }));

  const topSimilarity = candidates[0]?.similarity ?? null;
  const qualifying = candidates.filter(
    (item) => item.similarity >= options.threshold,
  );

  if (qualifying.length === 0) {
    return {
      query,
      threshold: options.threshold,
      topSimilarity,
      abstained: true,
      passages: [],
      guidance:
        "No company policy passage met the similarity threshold. State plainly that your company's sales policies do not cover this question and advise checking with a manager or company admin.",
    };
  }

  return {
    query,
    threshold: options.threshold,
    topSimilarity,
    abstained: false,
    passages: qualifying,
    guidance:
      "Answer strictly from these passages and cite every rule you rely on using [document:line].",
  };
}

export async function searchSalesPolicy(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: SearchSalesPolicyInput,
  embeddingEnv: EmbeddingEnv,
): Promise<SearchSalesPolicyResult> {
  const cleanQuery = input.query.trim();
  if (!cleanQuery) {
    throw new ToolValidationError("query must not be empty.");
  }

  const [queryVector] = await embed([cleanQuery], embeddingEnv);
  const vectorLiteral = toPgVectorLiteral(queryVector!);
  const threshold = resolvePolicySimilarityThreshold(
    embeddingEnv,
    input.threshold,
  );

  return querySalesPolicyByVector(tx, ctx, cleanQuery, vectorLiteral, {
    limit: input.limit ?? DEFAULT_POLICY_LIMIT,
    threshold,
  });
}

export async function queryProductsByVector(
  tx: SqlExecutor,
  ctx: TenantContext,
  query: string,
  vectorLiteral: string,
  options: { limit: number; mode: ProductSearchMode },
): Promise<FindProductsResult> {
  const safeLimit = Math.min(Math.max(options.limit, 1), MAX_PRODUCT_LIMIT);

  if (options.mode === "hybrid") {
    const res = await tx.query<ProductSearchRow>(
      `WITH scored AS (
         SELECT p.product_id,
                p.sku,
                p.name,
                c.name AS category_name,
                p.catalog_price::float8 AS catalog_price,
                p.is_active,
                COALESCE(p.description, '') AS description,
                (1 - (p.description_embedding <=> $2::vector))::float8 AS vector_score,
                CASE
                  WHEN LOWER(p.sku) = LOWER($3) THEN 1.0
                  WHEN POSITION(LOWER(p.sku) IN LOWER($3)) > 0 THEN 0.85
                  WHEN LOWER(p.sku) LIKE LOWER($3) || '%' THEN 0.75
                  ELSE 0.0
                END::float8 AS sku_boost,
                LEAST(
                  ts_rank_cd(
                    to_tsvector('simple', p.sku || ' ' || p.name || ' ' || COALESCE(p.description, '')),
                    websearch_to_tsquery('simple', $3)
                  ),
                  1.0
                )::float8 AS fts_score
         FROM public.products p
         INNER JOIN public.categories c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE p.org_id = $1
           AND p.description_embedding IS NOT NULL
       )
       SELECT product_id,
              sku,
              name,
              category_name,
              catalog_price,
              is_active,
              description,
              CASE
                WHEN sku_boost > 0 THEN LEAST(1.0, GREATEST(vector_score, 0.45 * vector_score + 0.55 * sku_boost + 0.15 * fts_score))
                ELSE LEAST(1.0, vector_score + 0.20 * fts_score)
              END::float8 AS similarity,
              (sku_boost > 0) AS sku_matched
       FROM scored
       ORDER BY similarity DESC, product_id ASC
       LIMIT $4`,
      [ctx.orgId, vectorLiteral, query, safeLimit],
    );

    const products: ProductSearchMatch[] = res.rows.map((row) => ({
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      categoryName: row.category_name,
      catalogPrice: Number(toFiniteNumber(row.catalog_price).toFixed(2)),
      isActive: Boolean(row.is_active),
      description: row.description,
      similarity: roundScore(toFiniteNumber(row.similarity)),
      matchType: row.sku_matched ? "sku_exact" : "hybrid",
    }));

    return {
      query,
      mode: "hybrid",
      returnedCount: products.length,
      products,
    };
  }

  const res = await tx.query<ProductSearchRow>(
    `SELECT p.product_id,
            p.sku,
            p.name,
            c.name AS category_name,
            p.catalog_price::float8 AS catalog_price,
            p.is_active,
            COALESCE(p.description, '') AS description,
            (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
     FROM public.products p
     INNER JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector ASC, p.product_id ASC
     LIMIT $3`,
    [ctx.orgId, vectorLiteral, safeLimit],
  );

  const products: ProductSearchMatch[] = res.rows.map((row) => ({
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    categoryName: row.category_name,
    catalogPrice: Number(toFiniteNumber(row.catalog_price).toFixed(2)),
    isActive: Boolean(row.is_active),
    description: row.description,
    similarity: roundScore(toFiniteNumber(row.similarity)),
    matchType: "semantic",
  }));

  return {
    query,
    mode: "vector",
    returnedCount: products.length,
    products,
  };
}

export async function findProducts(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: FindProductsInput,
  embeddingEnv: EmbeddingEnv,
): Promise<FindProductsResult> {
  const cleanQuery = input.query.trim();
  if (!cleanQuery) {
    throw new ToolValidationError("query must not be empty.");
  }

  const [queryVector] = await embed([cleanQuery], embeddingEnv);
  const vectorLiteral = toPgVectorLiteral(queryVector!);

  return queryProductsByVector(tx, ctx, cleanQuery, vectorLiteral, {
    limit: input.limit ?? DEFAULT_PRODUCT_LIMIT,
    mode: input.mode ?? "hybrid",
  });
}
