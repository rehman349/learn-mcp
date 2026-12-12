import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  cosineSimilarity,
  embed,
  toPgVectorLiteral,
} from "../../src/embeddings";
import {
  MAX_POLICY_DOCUMENT_BYTES,
  MAX_POLICY_RULES,
  splitPolicyRules,
} from "../../src/retrieval";
import {
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
  validateTenantEnvelope,
  type TenantContext,
} from "../../src/tenant";

const SAMPLE_CTX: TenantContext = {
  orgId: "org_acme_01",
  userId: "usr_amina_01",
  role: "admin",
  tier: "shared",
  databaseBindingName: "HYPERDRIVE_SHARED",
};

describe("Tenant-scoped helpers (tenantKey, tenantObjectName, TenantEnvelope)", () => {
  it("builds deterministic tenantKey prefixes and rejects unsafe or empty segments", () => {
    expect(tenantKey(SAMPLE_CTX, "settings")).toBe("org:org_acme_01:settings");
    expect(tenantKey(SAMPLE_CTX, "user", "usr_amina_01", "note", "n1")).toBe(
      "org:org_acme_01:user:usr_amina_01:note:n1",
    );

    expect(() => tenantKey(SAMPLE_CTX)).toThrow();
    expect(() => tenantKey(SAMPLE_CTX, "")).toThrow();
    expect(() => tenantKey(SAMPLE_CTX, "   ")).toThrow();
    expect(() => tenantKey(SAMPLE_CTX, "bad:segment")).toThrow();
    expect(() => tenantKey(SAMPLE_CTX, "..")).toThrow();
    expect(() => tenantKey(SAMPLE_CTX, "a..b")).toThrow();
    expect(() => tenantKey(SAMPLE_CTX, "has space")).toThrow();
    expect(() => tenantKey({ orgId: "bad:org" }, "settings")).toThrow();
  });

  it("builds deterministic tenantObjectName for default per-user and company-scoped Durable Objects", () => {
    expect(tenantObjectName(SAMPLE_CTX)).toBe(
      "org:org_acme_01:user:usr_amina_01",
    );
    expect(tenantObjectName(SAMPLE_CTX, "quota", "2026-11")).toBe(
      "org:org_acme_01:quota:2026-11",
    );
    expect(() => tenantObjectName(SAMPLE_CTX, "bad:part")).toThrow();
  });

  it("creates and validates TenantEnvelope objects strictly", () => {
    const envelope = createTenantEnvelope(SAMPLE_CTX, "req_fixed_123");
    expect(envelope).toEqual({
      orgId: "org_acme_01",
      userId: "usr_amina_01",
      requestId: "req_fixed_123",
    });

    expect(validateTenantEnvelope(envelope)).toEqual(envelope);

    const autoEnvelope = createTenantEnvelope(SAMPLE_CTX);
    expect(autoEnvelope.requestId).toMatch(/^req_/);
    expect(validateTenantEnvelope(autoEnvelope)).toEqual(autoEnvelope);

    expect(() => validateTenantEnvelope(null)).toThrow();
    expect(() => validateTenantEnvelope("not-an-object")).toThrow();
    expect(() =>
      validateTenantEnvelope({ orgId: "bad:org", userId: "u1", requestId: "r1" }),
    ).toThrow();
    expect(() =>
      validateTenantEnvelope({ orgId: "org_ok", userId: "", requestId: "r1" }),
    ).toThrow();
    expect(() =>
      validateTenantEnvelope({ orgId: "org_ok", userId: "u1", requestId: "" }),
    ).toThrow();
  });
});

describe("Embeddings validation and policy passage splitting", () => {
  it("produces deterministic 1,024-dim unit vectors in test mode and ranks related text higher", async () => {
    const vectors = await embed(
      [
        "Sales reps can grant up to 5 percent discount without approval.",
        "Can a rep give a 5 percent discount without manager approval?",
        "Parental leave reimbursement for remote software engineers.",
      ],
      { EMBEDDER_MODE: "test" },
    );

    expect(vectors).toHaveLength(3);
    for (const vec of vectors) {
      expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
      expect(vec.every((n) => Number.isFinite(n))).toBe(true);
    }

    const literal = toPgVectorLiteral(vectors[0]!);
    expect(literal.startsWith("[")).toBe(true);
    expect(literal.endsWith("]")).toBe(true);

    const relatedSim = cosineSimilarity(vectors[0]!, vectors[1]!);
    const unrelatedSim = cosineSimilarity(vectors[0]!, vectors[2]!);
    expect(relatedSim).toBeGreaterThan(unrelatedSim);
  });

  it("fails loudly if Workers AI returns wrong dimensions, non-finite values, or mismatched counts", async () => {
    const fakeAiWrongDims = {
      run: async () => ({
        shape: [1, 512],
        data: [new Array<number>(512).fill(0.1)],
      }),
    } as unknown as Ai;

    await expect(
      embed(["test discount rule"], { AI: fakeAiWrongDims }),
    ).rejects.toThrow(EmbeddingError);

    const fakeAiNaN = {
      run: async () => {
        const bad = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.1);
        bad[42] = Number.NaN;
        return { shape: [1, EMBEDDING_DIMENSIONS], data: [bad] };
      },
    } as unknown as Ai;

    await expect(
      embed(["test discount rule"], { AI: fakeAiNaN }),
    ).rejects.toThrow(EmbeddingError);

    const fakeAiWrongCount = {
      run: async () => ({
        shape: [1, EMBEDDING_DIMENSIONS],
        data: [new Array<number>(EMBEDDING_DIMENSIONS).fill(0.1)],
      }),
    } as unknown as Ai;

    await expect(
      embed(["rule one", "rule two"], { AI: fakeAiWrongCount }),
    ).rejects.toThrow(EmbeddingError);

    await expect(embed(["rule one"], {})).rejects.toThrow(EmbeddingError);
  });

  it("splits numbered policy rules into sequential passages and rejects oversized documents", () => {
    const parsed = splitPolicyRules(
      "# Title\n\n1. First rule text.\n2. Second rule text.\nRule 3: Third rule text.\n",
    );
    expect(parsed).toEqual([
      { line: 1, content: "First rule text." },
      { line: 2, content: "Second rule text." },
      { line: 3, content: "Third rule text." },
    ]);

    const tooManyRules = Array.from(
      { length: MAX_POLICY_RULES + 1 },
      (_, idx) => `${idx + 1}. Standard rule number ${idx + 1}.`,
    ).join("\n");
    expect(() => splitPolicyRules(tooManyRules)).toThrow(/more than 50 rules/i);

    const tooLargeBytes = "1. " + "x".repeat(MAX_POLICY_DOCUMENT_BYTES + 100);
    expect(() => splitPolicyRules(tooLargeBytes)).toThrow(/too large/i);

    expect(() => splitPolicyRules("# Only heading\n\n")).toThrow(/at least one/i);
  });
});
