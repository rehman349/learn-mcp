import { describe, expect, it } from "vitest";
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
