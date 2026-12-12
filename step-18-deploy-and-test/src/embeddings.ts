export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export interface EmbeddingEnv {
  AI?: Ai;
  EMBEDDER_MODE?: string;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

interface WorkersAiEmbeddingResponse {
  data?: unknown;
  shape?: unknown;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "for",
  "from",
  "have",
  "how",
  "i",
  "if",
  "in",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "that",
  "the",
  "their",
  "this",
  "to",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "will",
  "with",
  "you",
  "your",
]);

const CONCEPT_GROUPS: ReadonlyArray<readonly string[]> = [
  ["discount", "discounts", "discounted", "markdown", "rebate", "rebates", "off", "reduction", "promo", "promotional", "deal"],
  ["return", "returns", "returned", "returnable", "refund", "refunds", "rma", "send", "back", "exchange"],
  ["opened", "open", "unsealed", "partially", "used", "broken"],
  ["unopened", "sealed", "intact", "original"],
  ["restock", "restocking", "fee", "charge", "penalty", "deducted", "inspection"],
  ["credit", "net", "payment", "payments", "invoice", "invoices", "terms", "pay", "billing", "days", "settle"],
  ["overdue", "late", "past", "due", "hold", "delinquent", "unpaid"],
  ["new", "first", "onboarding", "introductory", "initial", "prospect"],
  ["approve", "approval", "approved", "manager", "director", "vp", "vice", "president", "escalation", "escalate", "sign", "authorize", "authorized", "permission"],
  ["cold", "chilled", "refrigerated", "refrigeration", "cooler", "coolers", "freezer", "temperature", "thermal", "insulated", "celsius", "subzero", "frozen", "gel", "ice"],
  ["vaccine", "vaccines", "insulin", "clinical", "medical", "biological", "pharma", "vials", "hospital", "clinic"],
  ["logger", "sensor", "monitor", "monitoring", "excursion", "quarantine", "manifest", "deviation", "audit"],
  ["grain", "grains", "rice", "basmati", "flour", "wheat", "lentil", "lentils", "staple", "dry"],
  ["oil", "ghee", "dairy", "milk", "uht", "cooking", "butter"],
  ["tea", "coffee", "beverage", "beverages", "roasted", "beans", "catering"],
  ["spice", "spices", "masala", "saffron", "kashmiri", "seasoning"],
  ["volume", "bulk", "wholesale", "large", "contract", "multiyear"],
  ["defect", "defective", "damage", "damaged", "transit", "quality"],
  ["limit", "limits", "cap", "capped", "maximum", "max", "ceiling"],
];

const SYNONYM_TO_CONCEPT = new Map<string, string>();
for (let index = 0; index < CONCEPT_GROUPS.length; index += 1) {
  const group = CONCEPT_GROUPS[index]!;
  const conceptTag = `concept_${index}`;
  for (const term of group) {
    SYNONYM_TO_CONCEPT.set(term, conceptTag);
  }
}

function fnv1aHash(text: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function stemWord(word: string): string {
  if (word.length <= 4) {
    return word;
  }
  if (word.endsWith("ies") && word.length > 5) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith("ing") && word.length > 6) {
    return word.slice(0, -3);
  }
  if (word.endsWith("ed") && word.length > 5) {
    return word.slice(0, -2);
  }
  if (word.endsWith("es") && word.length > 5) {
    return word.slice(0, -2);
  }
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 4) {
    return word.slice(0, -1);
  }
  return word;
}

function addHashedFeature(
  vector: Float64Array,
  feature: string,
  weight: number,
): void {
  const bucket = fnv1aHash(feature, 2166136261) % EMBEDDING_DIMENSIONS;
  const signBit = fnv1aHash(feature, 2166136261 ^ 0x9e3779b9) & 1;
  const sign = signBit === 0 ? 1 : -1;
  vector[bucket] = (vector[bucket] ?? 0) + sign * weight;
}

export function deterministicEmbedOne(text: string): number[] {
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);
  const normalized = text.toLowerCase().trim();
  const rawTokens = normalized.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  const filtered: string[] = [];

  for (const raw of rawTokens) {
    if (raw.includes("-")) {
      addHashedFeature(vector, `code:${raw}`, 2.5);
      for (const part of raw.split("-")) {
        if (part.length > 0 && !STOP_WORDS.has(part)) {
          filtered.push(part);
        }
      }
      continue;
    }
    if (STOP_WORDS.has(raw)) {
      continue;
    }
    filtered.push(raw);
  }

  for (let i = 0; i < filtered.length; i += 1) {
    const token = filtered[i]!;
    const stemmed = stemWord(token);
    addHashedFeature(vector, `tok:${token}`, 1.2);
    if (stemmed !== token) {
      addHashedFeature(vector, `stem:${stemmed}`, 1.0);
    }

    const concept =
      SYNONYM_TO_CONCEPT.get(token) ?? SYNONYM_TO_CONCEPT.get(stemmed);
    if (concept) {
      addHashedFeature(vector, `con:${concept}`, 2.6);
    }

    if (token.length >= 4 && !/^\d+$/.test(token)) {
      for (let c = 0; c <= token.length - 3; c += 1) {
        addHashedFeature(vector, `tri:${token.slice(c, c + 3)}`, 0.25);
      }
    }

    if (i + 1 < filtered.length) {
      const next = filtered[i + 1]!;
      addHashedFeature(vector, `bi:${stemmed}_${stemWord(next)}`, 1.4);
      const nextConcept =
        SYNONYM_TO_CONCEPT.get(next) ?? SYNONYM_TO_CONCEPT.get(stemWord(next));
      if (concept && nextConcept && concept !== nextConcept) {
        addHashedFeature(vector, `cb:${concept}_${nextConcept}`, 1.8);
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = vector[i] ?? 0;
    normSq += val * val;
  }

  if (normSq === 0) {
    vector[0] = 1;
    normSq = 1;
  }

  const norm = Math.sqrt(normSq);
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    out[i] = Number(((vector[i] ?? 0) / norm).toFixed(6));
  }
  return out;
}

export function validateEmbeddingVector(
  candidate: unknown,
  index: number,
): number[] {
  if (!Array.isArray(candidate)) {
    throw new EmbeddingError(
      `Embedding at index ${index} is not an array.`,
    );
  }
  if (candidate.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `Embedding at index ${index} has ${candidate.length} dimensions; expected exactly ${EMBEDDING_DIMENSIONS}.`,
    );
  }
  const verified = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const value = candidate[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new EmbeddingError(
        `Embedding at index ${index} contains a non-finite value at position ${i}.`,
      );
    }
    verified[i] = value;
  }
  return verified;
}

export function toPgVectorLiteral(vector: readonly number[]): string {
  const verified = validateEmbeddingVector(vector, 0);
  return `[${verified.join(",")}]`;
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  const va = validateEmbeddingVector(a, 0);
  const vb = validateEmbeddingVector(b, 1);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const x = va[i]!;
    const y = vb[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function embed(
  texts: readonly string[],
  workerEnv: EmbeddingEnv,
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  for (let i = 0; i < texts.length; i += 1) {
    if (typeof texts[i] !== "string" || texts[i]!.trim().length === 0) {
      throw new EmbeddingError(
        `Input text at index ${i} must be a non-empty string.`,
      );
    }
  }

  const mode = workerEnv.EMBEDDER_MODE?.trim().toLowerCase();
  if (mode === "test") {
    return texts.map((text, index) =>
      validateEmbeddingVector(deterministicEmbedOne(text), index),
    );
  }

  if (!workerEnv.AI) {
    throw new EmbeddingError(
      "Workers AI binding (AI) is not configured. Bind AI in wrangler.jsonc or set EMBEDDER_MODE=test for offline tests.",
    );
  }

  const rawResponse = (await workerEnv.AI.run(EMBEDDING_MODEL, {
    text: [...texts],
  })) as WorkersAiEmbeddingResponse;

  if (!rawResponse || !Array.isArray(rawResponse.data)) {
    throw new EmbeddingError(
      `Workers AI ${EMBEDDING_MODEL} returned an unexpected response payload without a data array.`,
    );
  }

  if (rawResponse.data.length !== texts.length) {
    throw new EmbeddingError(
      `Workers AI ${EMBEDDING_MODEL} returned ${rawResponse.data.length} embeddings for ${texts.length} input text(s).`,
    );
  }

  return rawResponse.data.map((vector, index) =>
    validateEmbeddingVector(vector, index),
  );
}
