https://learn-mcp-step-07.ikhansahab23.workers.dev/mcp

**Done when:** Every `/mcp` request resolves `{ orgId, userId, role, tier }` once from the verified token plus live D1 membership, the Tenant Router transparently directs shared-tier companies to `neondb` (`HYPERDRIVE_SHARED`) with Forced RLS and enterprise-tier companies to `stockroom_enterprise` (`HYPERDRIVE_ENTERPRISE`) with identical migrations, per-company settings cache in Workers KV under `tenantKey(ctx, "settings")`, all Step 06 and Step 07 tools enforce role and tenant boundaries without accepting `orgId`/`userId` inputs, and `npm run typecheck`, `npm test` (including `tests/tenancy/`), and live deployment verification pass.

## Tenant Routing and KV Caching Architecture

- **Single Per-Request Tenant Resolution (`src/index.ts`, `src/tenant.ts`, `src/db.ts`):**
  - On every `/mcp` request, Better Auth verifies the OAuth JWT (`aud`/`resource` bound to `/mcp`), extracts `sub` (`userId`) and `org_id` (`orgId`), and re-queries D1 (`learn-mcp-step-07-auth`) via `lookupActiveMembership` so a removed member loses access immediately and a demoted admin receives 403 on the next call (closing Lesson 18.14).
  - `lookupTenantRouting` queries `public.tenants` in `neondb` under `set_config('app.tenant_id', $1, true)` to resolve `{ tier, databaseBindingName }` (defaulting safely to `shared` / `HYPERDRIVE_SHARED`).
  - The resulting `TenantContext = { orgId, userId, role, tier, databaseBindingName }` is passed to every tool, resource, and prompt handler. No tool accepts `orgId`, `org_id`, `userId`, or `user_id` (enforced via `.strict()` Zod schemas).
- **Hybrid Pool + Silo Tenant Router (`forTenant` in `src/db.ts`):**
  - Standard companies route through `HYPERDRIVE_SHARED` (`learn-mcp-step-07-shared-db`, ID `cb6e9ce246a84b629bfb63f17ccfd59a`) to `neondb` with Forced RLS (`USING` + `WITH CHECK` on `app.tenant_id`).
  - Enterprise companies route through `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-07-enterprise-db`, ID `831b259d867a49aeb5e3bbe3df78618d`) to dedicated Neon database `stockroom_enterprise` with identical migrations (`0001`–`0007`) and Forced RLS retained as defense-in-depth.
  - Both Hyperdrive configurations connect as least-privilege `stockroom_app` (`NOSUPERUSER`, `NOBYPASSRLS`, `TRUNCATE` revoked on both `stockroom_app` and `neondb_owner`) with query caching explicitly disabled (`--caching-disabled=true`).
  - No tool code branches on tier or database binding; every tool calls `forTenant(ctx, fn)`.
- **Tenant-Scoped Helpers (`src/tenant.ts`):**
  - `tenantKey(ctx, ...parts)` builds `org:<orgId>:<parts>` and rejects empty, colon, whitespace, or traversal segments.
  - `tenantObjectName(ctx, ...parts)` builds deterministic Durable Object names (`org:<orgId>:user:<userId>` by default).
  - `TenantEnvelope` (`{ orgId, userId, requestId }`) with `createTenantEnvelope` and `validateTenantEnvelope` standardizes tenant propagation for future Queues, Workflows, Tasks, and Events.
- **Per-Company Settings Cache (`TENANT_SETTINGS` KV):**
  - `get_company_settings` reads `tenantKey(ctx, "settings")` (`org:<orgId>:settings`) from Workers KV, re-verifies the embedded `orgId`, falls back to `public.company_settings` through `forTenant`, and caches for 300 seconds.
  - Admin-only `update_company_settings` upserts in Postgres through `forTenant(..., "read_write")` and immediately deletes `tenantKey(ctx, "settings")` in KV so subsequent reads never see stale values.
- **Company Switching and Membership Lifecycle:**
  - `list_my_companies` lists all companies a user belongs to with their role and tier and directs the user to reconnect to switch companies (no MCP tool mutates the token's active company). The OAuth `/consent` page renders a company selector backed by session-authenticated, D1-membership-verified `POST /api/company/select` (returning HTTP 403 for any company the user does not belong to).
  - Admin-only `invite_member` and `remove_member` manage organization membership in D1, preventing removal of the last owner/admin and returning identical `"Member not found."` errors for missing or other-company emails.
  - Optional external IdP SSO (Step 6 in README) was skipped under the zero-extra-cost plan; see `TENANCY.md` for full isolation model analysis and test results.

## Verification and Live Deploy Evidence

- **Multi-Tenant Migrations (`npm run db:migrate:all` and `npm run db:migrate:all:prod`):** Created `stockroom_enterprise` on both `step-07-dev` and `step-07`, applied migrations `0001`–`0007` to all 4 databases (`dev:neondb`, `dev:stockroom_enterprise`, `prod:neondb`, `prod:stockroom_enterprise`), and provisioned `stockroom_app` with `TRUNCATE` revoked from both `stockroom_app` and `neondb_owner`.
- **Typecheck (`npm run typecheck`):** 0 TypeScript errors (`wrangler types && tsc`).
- **Unified Cross-Tenant Test Suite (`npm test`):**
  - `tests/tenancy/helpers.spec.ts`: 3/3 passed (`tenantKey`, `tenantObjectName`, `TenantEnvelope`).
  - `tests/tenancy/mcp-isolation.spec.ts`: 2/2 passed covering dual Hyperdrive `/health`, strict rejection of `orgId`/`org_id`/`userId`/`user_id` inputs, identical `"Order not found."` on guessed order IDs and resource URIs (`stockroom://orders/{orderId}`), prompt scoping, KV isolation and invalidation, unauthorized company-switch 403, member 403, demoted admin immediate 403, removed member immediate HTTP 403, and last-owner lockout guard.
  - `tests/tenancy/live-neon-tenancy.spec.ts`: 2/2 passed against live `step-07-dev` (`neondb` shared + `stockroom_enterprise` dedicated) proving Forced RLS, revoked `TRUNCATE` on both roles, transparent Tenant Router routing (`current_database()` = `neondb` vs `stockroom_enterprise`), and zero cross-tenant leakage on raw queries with `WHERE org_id` omitted.
- **Live Production Deployment (`learn-mcp-step-07`, Version ID `ee6d75e1-0037-4ede-a616-81bb50800336`):**
  - `GET /health`: HTTP `200` (`{"status":"ok","service":"learn-mcp-step-07","sharedDbTransport":"hyperdrive","enterpriseDbTransport":"hyperdrive","queryCaching":"disabled","settingsCache":"kv"}`).
  - Unauthenticated `POST /mcp`: HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-07.ikhansahab23.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-authorization-server`: HTTP `200`, `client_id_metadata_document_supported: true`.
  - Live authenticated edge smoke test verified both routing paths (`HYPERDRIVE_SHARED` -> 7 tables, `HYPERDRIVE_ENTERPRISE` -> 7 tables) and KV cache promotion (`database` -> `kv_cache`); temporary smoke records cleaned from D1, KV, and `public.tenants`.
- **Cross-Client Screenshots:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Dr. Gilsdorf Self-Grade

- **Round 1 Refinements:** Added MCP 2026-07-28 `Mcp-Name` URI header handling to the resource isolation tests and asserted identical `"Order not found."` responses between missing and cross-tenant `stockroom://orders/{orderId}` reads; confirmed 0 inline comments, 0 emojis, and 0 secrets across all tracked files including `TENANCY.md` and `NOTES.md`.
- **Final Grades:**
  - **Correctness: 9.7/10** (0 typecheck errors, 7/7 tests passing across unit, Workers runtime, and live dual-database Neon suites via `npm test`, and live Cloudflare edge verification across both Hyperdrive pools and KV).
  - **Security and Tenant Isolation: 9.8/10** (Per-request D1 membership and role verification closing Lesson 18.14, strict `.strict()` Zod schemas forbidding tenant/user ID inputs, `remove_member` keyed by email instead of `userId`, Forced RLS + revoked `TRUNCATE` across both shared and dedicated databases, Hyperdrive query caching disabled, and tenant-scoped KV keys).
  - **Clarity: 9.6/10** (Clean separation across `src/tenant.ts`, `src/db.ts`, `src/sales.ts`, `src/index.ts`, `TENANCY.md`, and `tests/tenancy/` with strict TypeScript, zero `any`, and zero tier branching inside tools).

## What This Step Taught Me

- Resolving `{ orgId, userId, role, tier }` once at the request boundary from the verified token and live D1 membership makes every downstream tool, resource, prompt, KV entry, and database query follow one uniform contract without repeating authorization logic.
- Running the exact same numbered migrations and Forced RLS policies on both `neondb` (shared) and `stockroom_enterprise` (dedicated) lets a single Tenant Router serve small distributors and enterprise retailers from one Worker deployment with zero tier-specific branches in tool code.
- Re-checking membership and role in D1 on every request closes the stale-JWT window: a demoted admin loses write rights immediately and a removed member's existing token is rejected with HTTP 403 on the very next call.

## Reflection

- **What I learned:** Centralizing tenant routing and `tenantKey`/`tenantObjectName` helpers lets one Worker serve both shared-RLS and dedicated-database enterprise companies without branching inside MCP tools.
- **What was hard and how I got past it:** Guaranteeing identical not-found responses across missing and cross-tenant `stockroom://orders/{orderId}` reads and closing stale-JWT windows took adding dedicated isolation specs in `tests/tenancy/mcp-isolation.spec.ts` and `live-neon-tenancy.spec.ts`.
- **What I will learn next on my own:** Automating zero-downtime tenant migrations from a shared RLS database into a dedicated enterprise Neon database.
