export type CompanyRole = "owner" | "admin" | "member";

export type TenantTier = "shared" | "enterprise";

export type DatabaseBindingName =
  | "HYPERDRIVE_SHARED"
  | "HYPERDRIVE_ENTERPRISE";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: CompanyRole;
  tier: TenantTier;
  databaseBindingName: DatabaseBindingName;
}

export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: CompanyRole;
  joinedAt: string;
}

export interface UserOrganizationMembership {
  orgId: string;
  organizationName: string;
  slug: string;
  role: CompanyRole;
  joinedAt: string;
}

export interface ActiveMembership {
  role: CompanyRole;
  organizationName: string;
}

export interface InviteMemberResult {
  invitationId: string;
  email: string;
  role: "member" | "admin";
  status: "pending" | "accepted";
  expiresAt: string;
  joinedImmediately: boolean;
}

export interface RemoveMemberResult {
  removedEmail: string;
  previousRole: CompanyRole;
}

interface MembershipRow {
  organizationId: string;
  role: string;
}

interface ActiveMembershipRow {
  role: string;
  organizationName: string;
}

interface MemberDetailRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
}

interface UserOrgRow {
  orgId: string;
  organizationName: string;
  slug: string;
  role: string;
  joinedAt: string | number;
}

interface PendingInvitationRow {
  id: string;
  organizationId: string;
  role: string | null;
  expiresAt: string | number;
}

const SAFE_TENANT_ID_PATTERN = /^[a-zA-Z0-9_-]{2,80}$/;
const SAFE_KEY_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;
const SAFE_ENVIRONMENT_PATTERN = /^[a-z0-9_-]{1,32}$/;

export function normalizeEnvironmentName(
  environment: string | undefined,
): string {
  const normalized = environment?.trim().toLowerCase() ?? "";
  if (!normalized) {
    return "production";
  }
  if (!SAFE_ENVIRONMENT_PATTERN.test(normalized)) {
    throw new Error(`Invalid environment name "${environment}".`);
  }
  return normalized;
}

function assertValidOrgId(orgId: string): void {
  if (!SAFE_TENANT_ID_PATTERN.test(orgId)) {
    throw new Error("Invalid orgId in tenant context.");
  }
}

function assertValidKeySegment(segment: string): void {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.includes("..") ||
    !SAFE_KEY_SEGMENT_PATTERN.test(segment)
  ) {
    throw new Error(`Invalid tenant key segment "${segment}".`);
  }
}

export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  assertValidOrgId(ctx.orgId);
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key segment.");
  }
  const normalized: string[] = [];
  for (const raw of parts) {
    const segment = raw.trim();
    assertValidKeySegment(segment);
    normalized.push(segment);
  }
  return `org:${ctx.orgId}:${normalized.join(":")}`;
}

export function tenantKvKey(
  ctx: Pick<TenantContext, "orgId">,
  environment: string | undefined,
  ...parts: string[]
): string {
  return `${normalizeEnvironmentName(environment)}:${tenantKey(ctx, ...parts)}`;
}

export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  ...parts: string[]
): string {
  assertValidOrgId(ctx.orgId);
  if (parts.length === 0) {
    assertValidKeySegment(ctx.userId);
    return `org:${ctx.orgId}:user:${ctx.userId}`;
  }
  return tenantKey(ctx, ...parts);
}

export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId?: string,
): TenantEnvelope {
  assertValidOrgId(ctx.orgId);
  if (!ctx.userId || ctx.userId.trim().length === 0) {
    throw new Error("Invalid userId in tenant context.");
  }
  const resolvedRequestId = requestId?.trim() || `req_${crypto.randomUUID()}`;
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId: resolvedRequestId,
  };
}

export function validateTenantEnvelope(value: unknown): TenantEnvelope {
  if (typeof value !== "object" || value === null) {
    throw new Error("TenantEnvelope must be a non-null object.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.orgId !== "string" ||
    !SAFE_TENANT_ID_PATTERN.test(record.orgId)
  ) {
    throw new Error("TenantEnvelope has an invalid orgId.");
  }
  if (
    typeof record.userId !== "string" ||
    record.userId.trim().length === 0 ||
    record.userId.length > 120
  ) {
    throw new Error("TenantEnvelope has an invalid userId.");
  }
  if (
    typeof record.requestId !== "string" ||
    record.requestId.trim().length === 0 ||
    record.requestId.length > 120
  ) {
    throw new Error("TenantEnvelope has an invalid requestId.");
  }
  return {
    orgId: record.orgId,
    userId: record.userId.trim(),
    requestId: record.requestId.trim(),
  };
}

export function normalizeCompanyRole(
  value: string | null | undefined,
): CompanyRole | null {
  if (value === "owner" || value === "admin" || value === "member") {
    return value;
  }
  return null;
}

export function isAdminRole(role: CompanyRole): boolean {
  return role === "owner" || role === "admin";
}

function toOrganizationSlug(label: string): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${base || "company"}-${suffix}`;
}

function toIsoTimestamp(value: string | number): string {
  if (typeof value === "number") {
    return new Date(value).toISOString();
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && value.trim().length > 0) {
    return new Date(numeric).toISOString();
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? String(value) : new Date(parsed).toISOString();
}

export async function findPrimaryOrganizationId(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      'SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
    )
    .bind(userId)
    .first<MembershipRow>();
  return row?.organizationId ?? null;
}

export async function acceptPendingInvitationsForUser(
  db: D1Database,
  user: { id: string; email: string },
): Promise<string | null> {
  const normalizedEmail = user.email.trim().toLowerCase();
  const pendingRes = await db
    .prepare(
      'SELECT "id", "organizationId", "role", "expiresAt" FROM "invitation" WHERE LOWER("email") = ? AND "status" = \'pending\' ORDER BY "createdAt" ASC',
    )
    .bind(normalizedEmail)
    .all<PendingInvitationRow>();

  const now = Date.now();
  let firstAcceptedOrg: string | null = null;

  for (const inv of pendingRes.results ?? []) {
    const expiresAtMs = Date.parse(toIsoTimestamp(inv.expiresAt));
    if (Number.isFinite(expiresAtMs) && expiresAtMs < now) {
      await db
        .prepare('UPDATE "invitation" SET "status" = \'expired\' WHERE "id" = ?')
        .bind(inv.id)
        .run();
      continue;
    }

    const existing = await db
      .prepare(
        'SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
      )
      .bind(inv.organizationId, user.id)
      .first<{ id: string }>();

    const role = normalizeCompanyRole(inv.role) ?? "member";
    const nowIso = new Date().toISOString();

    if (!existing) {
      await db
        .prepare(
          'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
        )
        .bind(
          `mem_${crypto.randomUUID().replace(/-/g, "")}`,
          inv.organizationId,
          user.id,
          role,
          nowIso,
        )
        .run();
    }

    await db
      .prepare('UPDATE "invitation" SET "status" = \'accepted\' WHERE "id" = ?')
      .bind(inv.id)
      .run();

    if (!firstAcceptedOrg) {
      firstAcceptedOrg = inv.organizationId;
    }
  }

  return firstAcceptedOrg;
}

export async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email: string },
): Promise<string> {
  const existingOrgId = await findPrimaryOrganizationId(db, user.id);
  if (existingOrgId) {
    return existingOrgId;
  }

  const displayName =
    user.name?.trim() || user.email.split("@")[0]?.trim() || "Personal";
  const orgId = `org_${crypto.randomUUID().replace(/-/g, "")}`;
  const memberId = `mem_${crypto.randomUUID().replace(/-/g, "")}`;
  const orgName = `${displayName}'s Company`;
  const orgSlug = toOrganizationSlug(displayName);
  const createdAt = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
      )
      .bind(orgId, orgName, orgSlug, createdAt),
    db
      .prepare(
        'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
      )
      .bind(memberId, orgId, user.id, "owner", createdAt),
  ]);

  return orgId;
}

export async function lookupActiveMembership(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<ActiveMembership | null> {
  const row = await db
    .prepare(
      'SELECT m."role" AS "role", o."name" AS "organizationName" FROM "member" m INNER JOIN "organization" o ON o."id" = m."organizationId" WHERE m."organizationId" = ? AND m."userId" = ? LIMIT 1',
    )
    .bind(orgId, userId)
    .first<ActiveMembershipRow>();

  if (!row) {
    return null;
  }

  const role = normalizeCompanyRole(row.role);
  if (!role) {
    return null;
  }

  return {
    role,
    organizationName: row.organizationName,
  };
}

export async function listUserOrganizations(
  db: D1Database,
  userId: string,
): Promise<UserOrganizationMembership[]> {
  const res = await db
    .prepare(
      'SELECT o."id" AS "orgId", o."name" AS "organizationName", o."slug" AS "slug", m."role" AS "role", m."createdAt" AS "joinedAt" FROM "member" m INNER JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ? ORDER BY m."createdAt" ASC',
    )
    .bind(userId)
    .all<UserOrgRow>();

  const out: UserOrganizationMembership[] = [];
  for (const row of res.results ?? []) {
    const role = normalizeCompanyRole(row.role);
    if (!role) {
      continue;
    }
    out.push({
      orgId: row.orgId,
      organizationName: row.organizationName,
      slug: row.slug,
      role,
      joinedAt: toIsoTimestamp(row.joinedAt),
    });
  }
  return out;
}

export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMember[]> {
  const result = await db
    .prepare(
      'SELECT m."userId" AS "userId", u."name" AS "name", u."email" AS "email", m."role" AS "role", m."createdAt" AS "createdAt" FROM "member" m INNER JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC',
    )
    .bind(orgId)
    .all<MemberDetailRow>();

  const members: CompanyMember[] = [];
  for (const row of result.results ?? []) {
    const role = normalizeCompanyRole(row.role);
    if (!role) {
      continue;
    }
    members.push({
      userId: row.userId,
      name: row.name,
      email: row.email,
      role,
      joinedAt: toIsoTimestamp(row.createdAt),
    });
  }

  return members;
}

export async function inviteCompanyMember(
  db: D1Database,
  ctx: TenantContext,
  input: { email: string; role: "member" | "admin" },
): Promise<InviteMemberResult> {
  const normalizedEmail = input.email.trim().toLowerCase();

  const existingMember = await db
    .prepare(
      'SELECT m."id" FROM "member" m INNER JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? AND LOWER(u."email") = ? LIMIT 1',
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{ id: string }>();

  if (existingMember) {
    throw new Error("That user is already a member of your company.");
  }

  const existingUser = await db
    .prepare('SELECT "id" FROM "user" WHERE LOWER("email") = ? LIMIT 1')
    .bind(normalizedEmail)
    .first<{ id: string }>();

  const invitationId = `inv_${crypto.randomUUID().replace(/-/g, "")}`;
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  if (existingUser) {
    const memberId = `mem_${crypto.randomUUID().replace(/-/g, "")}`;
    await db.batch([
      db
        .prepare(
          'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          invitationId,
          ctx.orgId,
          normalizedEmail,
          input.role,
          "accepted",
          expiresAt,
          createdAt,
          ctx.userId,
        ),
      db
        .prepare(
          'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
        )
        .bind(memberId, ctx.orgId, existingUser.id, input.role, createdAt),
    ]);

    return {
      invitationId,
      email: normalizedEmail,
      role: input.role,
      status: "accepted",
      expiresAt,
      joinedImmediately: true,
    };
  }

  await db
    .prepare(
      'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      invitationId,
      ctx.orgId,
      normalizedEmail,
      input.role,
      "pending",
      expiresAt,
      createdAt,
      ctx.userId,
    )
    .run();

  return {
    invitationId,
    email: normalizedEmail,
    role: input.role,
    status: "pending",
    expiresAt,
    joinedImmediately: false,
  };
}

export async function removeCompanyMember(
  db: D1Database,
  ctx: TenantContext,
  email: string,
): Promise<RemoveMemberResult | null> {
  const normalizedEmail = email.trim().toLowerCase();

  const target = await db
    .prepare(
      'SELECT m."id" AS "memberId", m."userId" AS "userId", m."role" AS "role", u."email" AS "email" FROM "member" m INNER JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? AND LOWER(u."email") = ? LIMIT 1',
    )
    .bind(ctx.orgId, normalizedEmail)
    .first<{
      memberId: string;
      userId: string;
      role: string;
      email: string;
    }>();

  if (!target) {
    return null;
  }

  const targetRole = normalizeCompanyRole(target.role) ?? "member";

  if (isAdminRole(targetRole)) {
    const adminCountRow = await db
      .prepare(
        'SELECT COUNT(*) AS "count" FROM "member" WHERE "organizationId" = ? AND "role" IN (\'owner\', \'admin\')',
      )
      .bind(ctx.orgId)
      .first<{ count: number }>();

    if ((adminCountRow?.count ?? 0) <= 1) {
      throw new Error(
        "Cannot remove the last company admin or owner. Promote another admin first.",
      );
    }
  }

  await db.batch([
    db
      .prepare('DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ?')
      .bind(target.memberId, ctx.orgId),
    db
      .prepare(
        'UPDATE "session" SET "activeOrganizationId" = NULL WHERE "userId" = ? AND "activeOrganizationId" = ?',
      )
      .bind(target.userId, ctx.orgId),
  ]);

  return {
    removedEmail: target.email,
    previousRole: targetRole,
  };
}
