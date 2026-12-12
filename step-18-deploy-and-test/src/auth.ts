import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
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
  const octets = parts.map((part) => Number(part));
  if (
    octets.some(
      (octet, index) =>
        !Number.isInteger(octet) ||
        octet < 0 ||
        octet > 255 ||
        String(octet) !== parts[index],
    )
  ) {
    return false;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  if (a >= 224) {
    return true;
  }
  return false;
}

function isPrivateIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) {
    return false;
  }
  if (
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
  ) {
    return true;
  }
  return false;
}

export function isPublicRoutableHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost") {
    return false;
  }
  if (RESERVED_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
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
    const upstreamSignal = init?.signal ?? request.signal;
    const onUpstreamAbort = () => controller.abort(upstreamSignal.reason);
    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        controller.abort(upstreamSignal.reason);
      } else {
        upstreamSignal.addEventListener("abort", onUpstreamAbort, {
          once: true,
        });
      }
    }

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

      const contentLength = response.headers.get("content-length");
      if (contentLength && Number(contentLength) > MAX_CIMD_BODY_BYTES) {
        throw new TypeError("CIMD metadata response exceeds maximum size.");
      }

      if (request.method === "HEAD" || !response.body) {
        return response;
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_CIMD_BODY_BYTES) {
            await reader.cancel();
            throw new TypeError("CIMD metadata response exceeds maximum size.");
          }
          chunks.push(value);
        }
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return new Response(combined, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } finally {
      clearTimeout(timeoutId);
      if (upstreamSignal) {
        upstreamSignal.removeEventListener("abort", onUpstreamAbort);
      }
    }
  };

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
              {
                id: user.id,
                email: user.email,
              },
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
        jwt: {
          issuer: origin,
        },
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
          "sales:read",
          "sales:write",
          "orders:read",
          "orders:write",
          "orders:cancel",
          "reports:read",
          "reports:write",
          "reports:approve",
          "policies:read",
          "policies:write",
          "events:read",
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
