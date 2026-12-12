export type OrgRole = "owner" | "admin" | "member";
export type InventoryRole = "manager" | "staff";

export interface TenantContext {
  orgId: string;
  userId: string;
  orgRole: OrgRole;
  role: InventoryRole;
}

export interface ActiveMembership {
  orgRole: OrgRole;
  role: InventoryRole;
  organizationName: string;
}

export interface UserOrganizationMembership {
  orgId: string;
  organizationName: string;
  slug: string;
  orgRole: OrgRole;
  role: InventoryRole;
  joinedAt: string;
}

const SAFE_TENANT_ID_PATTERN = /^[a-zA-Z0-9_-]{2,80}$/;
const SAFE_KEY_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

export function normalizeOrgRole(
  value: string | null | undefined,
): OrgRole | null {
  if (value === "owner" || value === "admin" || value === "member") {
    return value;
  }
  return null;
}

export function mapOrgRoleToInventoryRole(orgRole: OrgRole): InventoryRole {
  return orgRole === "owner" || orgRole === "admin" ? "manager" : "staff";
}

export function isManagerRole(role: InventoryRole): boolean {
  return role === "manager";
}

export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
): string {
  if (!SAFE_TENANT_ID_PATTERN.test(ctx.orgId)) {
    throw new Error("Invalid orgId in tenant context.");
  }
  if (!SAFE_KEY_SEGMENT_PATTERN.test(ctx.userId)) {
    throw new Error("Invalid userId in tenant context.");
  }
  return `org:${ctx.orgId}:user:${ctx.userId}`;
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
      'SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
    )
    .bind(userId)
    .first<{ organizationId: string }>();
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
    .all<{
      id: string;
      organizationId: string;
      role: string | null;
      expiresAt: string | number;
    }>();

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

    const role = normalizeOrgRole(inv.role) ?? "member";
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
          new Date().toISOString(),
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
    user.name?.trim() || user.email.split("@")[0]?.trim() || "Stockroom";
  const orgId = `org_${crypto.randomUUID().replace(/-/g, "")}`;
  const memberId = `mem_${crypto.randomUUID().replace(/-/g, "")}`;
  const orgName = `${displayName}'s Stockroom`;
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
    .first<{ role: string; organizationName: string }>();

  if (!row) {
    return null;
  }
  const orgRole = normalizeOrgRole(row.role);
  if (!orgRole) {
    return null;
  }
  return {
    orgRole,
    role: mapOrgRoleToInventoryRole(orgRole),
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
    .all<{
      orgId: string;
      organizationName: string;
      slug: string;
      role: string;
      joinedAt: string | number;
    }>();

  const out: UserOrganizationMembership[] = [];
  for (const row of res.results ?? []) {
    const orgRole = normalizeOrgRole(row.role);
    if (!orgRole) {
      continue;
    }
    out.push({
      orgId: row.orgId,
      organizationName: row.organizationName,
      slug: row.slug,
      orgRole,
      role: mapOrgRoleToInventoryRole(orgRole),
      joinedAt: toIsoTimestamp(row.joinedAt),
    });
  }
  return out;
}
