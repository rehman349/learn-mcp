import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt, organization, type Jwk } from "better-auth/plugins";
import {
  acceptPendingInvitationsForUser,
  ensurePersonalOrganization,
  findPrimaryOrganizationId,
  lookupActiveMembership,
} from "./tenant";

export interface AuthWorkerEnv {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
}

const CIMD_TIMEOUT_MS = 10_000;
const MAX_CIMD_BODY_BYTES = 131_072;
const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
];

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const octets = parts.map((p) => Number(p));
  if (
    octets.some(
      (o, i) => !Number.isInteger(o) || o < 0 || o > 255 || String(o) !== parts[i],
    )
  ) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) {
    return false;
  }
  return (
    host === "::" ||
    host === "::1" ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("fe8") ||
    host.startsWith("fe9") ||
    host.startsWith("fea") ||
    host.startsWith("feb") ||
    host.startsWith("ff") ||
    host.startsWith("::ffff:")
  );
}

export function isPublicRoutableHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost") {
    return false;
  }
  if (RESERVED_HOST_SUFFIXES.some((s) => normalized.endsWith(s))) {
    return false;
  }
  if (isPrivateIpv4(normalized) || isPrivateIpv6(normalized)) {
    return false;
  }
  if (/^\d+$/.test(normalized) || /^0x[0-9a-f]+$/i.test(normalized)) {
    return false;
  }
  return normalized.includes(".");
}

export const workerFetchClientMetadataResource: ClientMetadataResourceFetch =
  async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol !== "https:") {
      throw new TypeError("CIMD transport requires an HTTPS URL.");
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new TypeError("CIMD transport supports only GET and HEAD.");
    }
    if (url.username || url.password) {
      throw new TypeError("CIMD transport rejects URLs with credentials.");
    }
    if (!isPublicRoutableHostname(url.hostname)) {
      throw new TypeError("CIMD transport requires a public routable host.");
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(new Error("CIMD metadata fetch timed out.")),
      CIMD_TIMEOUT_MS,
    );
    try {
      const response = await fetch(url.toString(), {
        method: request.method,
        headers: request.headers,
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new TypeError("CIMD transport refuses HTTP redirects.");
      }
      const len = response.headers.get("content-length");
      if (len && Number(len) > MAX_CIMD_BODY_BYTES) {
        throw new TypeError("CIMD metadata response exceeds maximum size.");
      }
      return response;
    } finally {
      clearTimeout(timeoutId);
    }
  };

function parseStoredDate(value: string | number): Date {
  if (typeof value === "number") {
    return new Date(value);
  }
  if (/^\d+$/.test(value.trim())) {
    return new Date(Number(value.trim()));
  }
  return new Date(value);
}

async function computeJwksKeyPrefix(
  origin: string,
  secret: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`step21-jwks:${origin}:${secret}`),
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 6))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `k21_${hex}_`;
}

async function ensureStep21JwksTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS "jwks_step21" ("id" text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" date not null, "expiresAt" date, "alg" text, "crv" text)',
    )
    .run();
}

function createStep21JwksAdapter(
  db: D1Database,
  origin: string,
  secret: string,
) {
  let tableReady: Promise<void> | null = null;
  let prefixPromise: Promise<string> | null = null;

  const ensureReady = () => {
    if (!tableReady) {
      tableReady = ensureStep21JwksTable(db).catch((err) => {
        tableReady = null;
        throw err;
      });
    }
    return tableReady;
  };

  const getPrefix = () => {
    if (!prefixPromise) {
      prefixPromise = computeJwksKeyPrefix(origin, secret);
    }
    return prefixPromise;
  };

  return {
    getJwks: async (): Promise<Jwk[]> => {
      await ensureReady();
      const prefix = await getPrefix();
      const res = await db
        .prepare(
          'SELECT "id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv" FROM "jwks_step21" WHERE "id" LIKE ? ORDER BY "createdAt" DESC',
        )
        .bind(`${prefix}%`)
        .all<{
          id: string;
          publicKey: string;
          privateKey: string;
          createdAt: string | number;
          expiresAt: string | number | null;
          alg: string | null;
          crv: string | null;
        }>();
      return (res.results ?? []).map((row) => ({
        id: row.id,
        publicKey: row.publicKey,
        privateKey: row.privateKey,
        createdAt: parseStoredDate(row.createdAt),
        expiresAt:
          row.expiresAt != null ? parseStoredDate(row.expiresAt) : undefined,
        alg: (row.alg ?? undefined) as Jwk["alg"],
        crv: (row.crv ?? undefined) as Jwk["crv"],
      }));
    },
    createJwk: async (data: Omit<Jwk, "id">): Promise<Jwk> => {
      await ensureReady();
      const prefix = await getPrefix();
      const id = `${prefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const createdAt =
        data.createdAt instanceof Date ? data.createdAt : new Date();
      const expiresAt =
        data.expiresAt instanceof Date ? data.expiresAt : undefined;
      await db
        .prepare(
          'INSERT INTO "jwks_step21" ("id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv") VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          id,
          data.publicKey,
          data.privateKey,
          createdAt.toISOString(),
          expiresAt ? expiresAt.toISOString() : null,
          data.alg ?? null,
          data.crv ?? null,
        )
        .run();
      return {
        id,
        publicKey: data.publicKey,
        privateKey: data.privateKey,
        createdAt,
        expiresAt,
        alg: data.alg,
        crv: data.crv,
      };
    },
  };
}

export function resolveOrigin(request: Request, configuredUrl?: string): string {
  if (configuredUrl && configuredUrl.trim().length > 0) {
    return new URL(configuredUrl.trim()).origin;
  }
  return new URL(request.url).origin;
}

export function createAuth(env: AuthWorkerEnv, origin: string) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET must be configured and at least 32 characters long.",
    );
  }

  const resourceUrl = `${origin}/mcp`;

  return betterAuth({
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: origin,
    trustedOrigins: [origin],
    emailAndPassword: {
      enabled: true,
    },
    advanced: {
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            const acceptedOrg = await acceptPendingInvitationsForUser(
              env.AUTH_DB,
              { id: user.id, email: user.email },
            );
            if (!acceptedOrg) {
              await ensurePersonalOrganization(env.AUTH_DB, {
                id: user.id,
                name: user.name,
                email: user.email,
              });
            }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            let orgId = await findPrimaryOrganizationId(
              env.AUTH_DB,
              session.userId,
            );
            if (!orgId) {
              const userRow = await env.AUTH_DB.prepare(
                'SELECT "id", "name", "email" FROM "user" WHERE "id" = ? LIMIT 1',
              )
                .bind(session.userId)
                .first<{ id: string; name: string | null; email: string }>();
              if (userRow) {
                orgId = await ensurePersonalOrganization(env.AUTH_DB, userRow);
              }
            }
            return {
              data: {
                ...session,
                activeOrganizationId: orgId ?? null,
              },
            };
          },
        },
      },
    },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: origin,
        },
        adapter: createStep21JwksAdapter(
          env.AUTH_DB,
          origin,
          env.BETTER_AUTH_SECRET,
        ),
      }),
      organization({
        allowUserToCreateOrganization: true,
      }),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: resourceUrl,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "inventory:read",
          "inventory:write",
          "po:read",
          "po:write",
          "po:approve",
          "po:cancel",
        ],
        postLogin: {
          page: "/login",
          consentReferenceId: async ({ user, session }) => {
            const candidate =
              typeof session.activeOrganizationId === "string" &&
              session.activeOrganizationId.length > 0
                ? session.activeOrganizationId
                : null;
            if (candidate) {
              const membership = await lookupActiveMembership(
                env.AUTH_DB,
                candidate,
                user.id,
              );
              if (membership) {
                return candidate;
              }
            }
            return ensurePersonalOrganization(env.AUTH_DB, {
              id: user.id,
              name: user.name,
              email: user.email,
            });
          },
          shouldRedirect: async () => false,
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user?.id) {
            return {};
          }
          if (typeof referenceId === "string" && referenceId.length > 0) {
            const membership = await lookupActiveMembership(
              env.AUTH_DB,
              referenceId,
              user.id,
            );
            if (membership) {
              return { org_id: referenceId };
            }
          }
          const orgId = await ensurePersonalOrganization(env.AUTH_DB, {
            id: user.id,
            name: user.name,
            email: user.email,
          });
          return { org_id: orgId };
        },
      }),
      cimd({
        fetchClientMetadataResource: workerFetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}
