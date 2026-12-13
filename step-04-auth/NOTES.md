https://learn-mcp-step-04.ikhansahab23.workers.dev/mcp
Project Defence Video: https://drive.google.com/file/d/1MMpKMv1vlhlH_a5k4rNIt_RsuM8SrasQ/view?usp=sharing

**Done when:** Every `/mcp` call requires a verified Better Auth OAuth access token bound to a company (`org_id`) and user (`sub`), notes in Workers KV are strictly isolated under `org:<orgId>:user:<userId>:note:<noteId>`, `list_company_members` enforces live D1 admin/owner role checks, and `typecheck`, Workers runtime tests, and Claude/ChatGPT flows pass.

## Architecture: Better Auth, D1, and Organization Plugin

- **Runtime and Hosting:** Cloudflare Worker (`learn-mcp-step-04`) serving Streamable HTTP MCP at `/mcp` via `createMcpHandler` (`agents/mcp/server`, created once at module level) with MCP SDK v2 (`@modelcontextprotocol/server`).
- **Auth Database (D1):** `learn-mcp-step-04-auth` (`AUTH_DB`) stores Better Auth users, sessions, accounts, JWKS keys, organizations, members, OAuth clients, resources, consents, and tokens via Better Auth 1.7.28's built-in D1 dialect.
- **Plugins Enabled:**
  - `jwt()` with `issuer` pinned to the Worker origin for asymmetric JWT access token signing and `GET /api/auth/jwks`.
  - `organization()` so every user belongs to a company (tenant) with role `owner`, `admin`, or `member`. Database hooks (`user.create.after` and `session.create.before`) plus `ensurePersonalOrganization` automatically create a personal company with role `owner` on first sign-in and attach `activeOrganizationId` to the session.
  - `@better-auth/mcp` (`mcp()`) exposing RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`), RFC 8414 authorization-server metadata (`/.well-known/oauth-authorization-server`), OIDC discovery (`/.well-known/openid-configuration`), RFC 8707 resource-bound tokens (`aud = <origin>/mcp`), and `postLogin.consentReferenceId` + `customAccessTokenClaims` to bind `org_id` into every issued access token.
  - `@better-auth/cimd` (`cimd()`) with `metadataProfile: "mcp-2026-07-28"` advertising `client_id_metadata_document_supported: true`.
- **Client Registration (CIMD vs DCR):**
  - Per MCP 2026-07-28, Client ID Metadata Documents (CIMD) is the primary registration mechanism (`client_id_metadata_document_supported: true`). Claude supports both `oauth_cimd` and `oauth_dcr`, preferring CIMD when advertised by the authorization server.
  - Dynamic Client Registration (`POST /api/auth/oauth2/register` with `clientRegistrationDefaultApplicationType: "infer"`) is enabled strictly as the spec-allowed fallback for clients that have not yet migrated to CIMD (such as older Claude Desktop builds, MCP Inspector, and ChatGPT custom MCP connectors).

## Tenant and User Isolation

- **KV Key Scoping (`src/tenant.ts`, `src/notes.ts`):** Notes are stored in a dedicated Workers KV namespace (`NOTES_STEP_04` bound as `NOTES`) so Step 03's graded data remains untouched. Every note key uses the strict prefix `org:<orgId>:user:<userId>:note:<noteId>`. All reads, writes, deletes, `list_notes`, and `note://{id}` resource listings/reads/completions operate exclusively within that prefix.
- **No Identity in Tool Inputs:** No tool, resource, or prompt accepts `orgId` or `userId` as an argument. Identity comes solely from the verified JWT access token (`sub` and `org_id`).
- **Per-Request D1 Role Verification (`src/index.ts`, `src/tenant.ts`):** On every `/mcp` request, after `requireMcpAuth` validates the Bearer JWT signature, `iss`, `aud`, `exp`, and `azp` against local JWKS in D1, the Worker calls `lookupActiveMembership(AUTH_DB, orgId, userId)` directly against D1.
  - If the user has been removed from the company, `/mcp` returns HTTP 403 immediately even if the JWT has not expired.
  - If an admin has been demoted to `member`, calling `list_company_members` immediately returns a clear 403-style tool error (`isError: true`) on the very next request.

## Security Review Findings and Fixes

1. **Token Validation:** `requireMcpAuth` verifies JWT signatures against in-process JWKS from D1 and enforces exact `issuer`, `audience` (`https://learn-mcp-step-04.ikhansahab23.workers.dev/mcp`), `exp`, and `azp` claims. Unauthenticated or invalid requests return HTTP 401 with an RFC 9728 `WWW-Authenticate: Bearer resource_metadata="..."` header.
2. **Host-Header Spoofing Prevention:** `BETTER_AUTH_URL` is pinned as a Cloudflare Worker secret in production so `resolveOrigin` never relies on untrusted `Host` headers when constructing issuer, resource, or redirect URLs.
3. **CIMD SSRF and Memory Exhaustion Hardening:** `workerFetchClientMetadataResource` enforces HTTPS-only `GET`/`HEAD`, rejects credentials in URLs, blocks loopback/private/link-local/metadata IP ranges and reserved host suffixes, sets `redirect: "manual"` and refuses 3xx redirects, applies a 10-second abort timeout, and caps streamed response bodies at 128 KB even when `Content-Length` is omitted.
4. **Redirect URI and Consent Integrity:** `@better-auth/oauth-provider` enforces exact registered redirect URI matching, rejects plain HTTP non-loopback redirects, and signs OAuth query parameters with HMAC (`BETTER_AUTH_SECRET`). `handleConsentPage` verifies the signed `oauth_query` via `verifyOAuthQueryParams` before rendering.
5. **CORS and Browser Hardening:** Cookie-authenticated auth endpoints and HTML pages (`/login`, `/consent`, `/api/auth/sign-in/email`, `/api/auth/sign-up/email`, `/api/auth/oauth2/consent`) remain strictly same-origin with `trustedOrigins: [origin]`, `X-Frame-Options: DENY`, `Content-Security-Policy` (`frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`. Public discovery/token endpoints and `/mcp` use non-credentialed CORS (`Access-Control-Allow-Origin: *`), and `/mcp` exposes `WWW-Authenticate` via `Access-Control-Expose-Headers`.
6. **Secret Hygiene:** Local development uses gitignored `.dev.vars`; production uses a separate 32-byte random `BETTER_AUTH_SECRET` uploaded via `npx wrangler secret put`. Only `.dev.vars.example` with placeholder values is committed.

## Enterprise-Managed Authorization (ID-JAG) vs Company SSO

- **Company SSO (`@better-auth/sso`):** Interactive browser authentication where an employee signs in through their company's OIDC or SAML identity provider (for example Okta or Microsoft Entra ID) during the OAuth consent flow. SSO proves who the user is, while the MCP server still runs an interactive OAuth authorization/consent step and enforces its own company membership and role rules.
- **Enterprise-Managed Authorization (EMA / ID-JAG):** An official MCP authorization extension (`io.modelcontextprotocol/enterprise-managed-authorization`) built on the Identity Assertion JWT Authorization Grant (`draft-ietf-oauth-identity-assertion-authz-grant`). Instead of each employee clicking through an interactive login and consent screen, the enterprise IT admin approves the MCP server once in the corporate IdP. The IdP issues a signed Identity Assertion JWT Authorization Grant (ID-JAG) to the AI host, which exchanges it at our authorization server's token endpoint for a normal resource-bound MCP access token without interactive user consent.
- **What Our Authorization Server Would Need to Accept an ID-JAG:**
  1. Fetch and cache the company's configured IdP signing keys (JWKS) over HTTPS and verify the ID-JAG signature.
  2. Validate `iss` matches the tenant's registered enterprise IdP issuer.
  3. Validate `aud` matches our authorization server's issuer/token endpoint and check `exp`/`iat`/`nbf` and single-use `jti` replay protection.
  4. Map `sub` (and verified `email` for linking existing accounts) to a local Better Auth user and the company organization bound to that IdP, verifying active membership in D1.
  5. Mint and return our own short-lived, resource-bound (`aud = <origin>/mcp`) access token carrying `sub` and `org_id` without passing the upstream IdP token through.
- **Better Auth Support Status (v1.7.28):** Better Auth provides `@better-auth/sso` for company OIDC/SAML SSO and exposes an extension point (`extendOAuthProvider` with custom `grants` handlers in `@better-auth/oauth-provider`), but does not yet ship a built-in Enterprise-Managed Authorization / ID-JAG plugin. Per the step instructions, ID-JAG is documented here and not custom-built.

## Commands

```bash
cd step-04-auth
npm install
npm run db:migrate:local
npm run db:migrate:remote
npm run typecheck
npm test
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put BETTER_AUTH_URL
npm run deploy
```

## Client Testing Notes

- **Claude (`claude.ai` / Claude Desktop):** Add `https://learn-mcp-step-04.ikhansahab23.workers.dev/mcp` as a custom connector, click Connect, sign up or sign in at `/login`, review company and role at `/consent`, click Approve, then test `create_note`, `list_notes`, `get_note`, `delete_note`, `note://{id}` resources, `summarize_notes`, and `list_company_members`.
- **ChatGPT (ChatGPT Plugins / Custom MCP Server):** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Dr. Gilsdorf Review Summary

- **Round 1 -> Round 2 Findings Resolved:** Fixed `handleConsentPage` (`src/index.ts`) so stale `activeOrganizationId` values fall back to `ensurePersonalOrganization` and fail closed with HTTP 403 if no active membership exists instead of showing placeholder strings; added 64-char note ID bounds check on `note://{id}` resource reads (`src/index.ts`); expanded `test/index.spec.ts` to test same-org per-user isolation across `list_notes`, `delete_note`, `resources/list`, `resources/read`, and `completion/complete`, authenticated forged-consent `400` rejection, `resolveOrigin` host-pinning, and wrong-audience `401` rejection.
- **Final Scores:**
  - **Correctness: 9.7/10** (`npm run typecheck` and all 4 tests in `test/index.spec.ts` pass; live Worker re-deployed to `https://learn-mcp-step-04.ikhansahab23.workers.dev`, Version ID `af238cca-1be2-47ca-bde4-d698cd15c4f0`).
  - **Security & Tenant Isolation: 9.7/10** (Verified JWT signature/issuer/audience via `requireMcpAuth`, live D1 membership and role re-checks on every `/mcp` call, KV key isolation via `tenantNoteKey`/`tenantNotePrefix`, CIMD SSRF protections, and HMAC-signed consent parameters).
  - **Clarity: 9.6/10** (Modular separation across `src/index.ts`, `src/auth.ts`, `src/tenant.ts`, `src/notes.ts`, and `src/pages.ts`; strict TypeScript with zero `any`; tight Zod schemas and clear error messages).

## What This Step Taught Me

- Binding `org_id` into the JWT is necessary but insufficient on its own: checking `lookupActiveMembership` against D1 on every `/mcp` request ensures a removed or demoted user loses access immediately rather than waiting for token expiration.
- Custom `/login` and `/consent` UIs must validate signed Better Auth `oauth_query` parameters (`verifyOAuthQueryParams`), pin `BETTER_AUTH_URL` to prevent `Host`-header spoofing, and enforce strict SSRF guards on CIMD metadata fetches.

## Reflection

- **What I learned:** Combining Better Auth OAuth 2.1 with live D1 organization membership checks on every `/mcp` request closes the gap between token issuance and real-time role or membership revocation.
- **What was hard and how I got past it:** Handling stale `activeOrganizationId` cookies during consent and guarding against forged consent submissions and wrong-audience tokens took writing explicit negative tests in `test/index.spec.ts` and failing closed with HTTP 403/401.
- **What I will learn next on my own:** Configuring enterprise OIDC/SAML single sign-on via `@better-auth/sso` alongside RFC 9728 protected-resource discovery.
