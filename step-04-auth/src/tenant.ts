export type CompanyRole = "owner" | "admin" | "member";

export interface VerifiedCaller {
  userId: string;
  orgId: string;
  role: CompanyRole;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: CompanyRole;
  joinedAt: string;
}

export interface ActiveMembership {
  role: CompanyRole;
  organizationName: string;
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

export function tenantNotePrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

export function tenantNoteKey(
  orgId: string,
  userId: string,
  noteId: string,
): string {
  return `${tenantNotePrefix(orgId, userId)}${noteId}`;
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
