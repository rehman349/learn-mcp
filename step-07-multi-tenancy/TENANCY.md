# Multi-Tenancy Architecture Decision Record

## 1. Problem Statement

Stockroom's remote MCP server (`learn-mcp-step-07`) serves multiple independent customer companies (tenants) from one Cloudflare Workers deployment. Small distributors need low-cost, instant onboarding, while large enterprise retailers require stronger blast-radius isolation, dedicated backup/restore boundaries, and protection from noisy neighbours. One cross-tenant data leak between companies is unacceptable.

## 2. Isolation Model Comparison

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| Data isolation | Logical isolation enforced by Postgres `ENABLE` and `FORCE ROW LEVEL SECURITY` using transaction-local `app.tenant_id`, composite `(org_id, ...)` keys, and a `NOBYPASSRLS` connector role. | Namespace isolation via separate Postgres schemas (`tenant_<id>.*`) inside one database, relying on `search_path` or schema-qualified SQL and per-schema grants. | Physical database boundary (`stockroom_enterprise`) or separate Neon project with dedicated credentials, Hyperdrive pool, and Forced RLS retained as defense-in-depth. |
| Cost | Lowest marginal cost per company; hundreds of small distributors share one Neon database and one Hyperdrive pool on free or starter tiers. | Low database cost, but Postgres catalog bloat (`pg_class`, `pg_attribute`) and per-schema privilege management degrade performance as tenant count grows. | Higher fixed overhead per enterprise tenant (dedicated database/project and Hyperdrive configuration), justified by enterprise subscription pricing. |
| Migrations | One migration run updates all shared tenants atomically; schema drift across shared tenants is impossible. | Must loop DDL across every tenant schema; partial failures leave schemas skewed and require rollback orchestration. | Runs the exact same numbered migration suite across every registered tenant database via `npm run db:migrate:all` with checksum verification in `public.schema_migrations`. |
| Noisy neighbours | Heavy queries from one company share Postgres CPU, memory, I/O, and Hyperdrive pool capacity; mitigated via indexed queries, pagination caps, and per-tenant limits. | Still shares the same Postgres database engine, shared buffers, WAL, and connection pool as other schemas. | Enterprise workloads use a dedicated Hyperdrive pool and isolated database (and can move to a dedicated Neon project/compute without changing tool code). |
| Backups and restore | Point-in-time recovery restores the shared database as a whole; single-tenant restore requires staging extraction by `org_id`. | Single-schema dump/restore (`pg_dump -n`) is possible, though WAL/PITR still spans the shared database. | Independent database-level backup, restore, and offboarding (drop or archive one database without touching shared tenants). |
| Compliance and offboarding | Meets standard SaaS requirements when paired with Forced RLS, Lesson 19.10 controls, and automated cross-tenant tests; deletion requires scoped `DELETE WHERE org_id = $1`. | Weak enterprise acceptance because shared system catalogs and `search_path` mistakes remain a risk surface. | Meets strict enterprise procurement, audit, residency, and contractual isolation requirements. |

## 3. Architectural Decision: Hybrid Pool + Silo

Stockroom adopts a **hybrid isolation architecture** behind one central Tenant Router:

1. **Standard tier (`shared`):** Stored in shared tables in Neon database `neondb`, accessed through Cloudflare Hyperdrive config `learn-mcp-step-07-shared-db` (`HYPERDRIVE_SHARED`, query caching disabled), protected by composite `org_id` primary/foreign keys, `ENABLE` and `FORCE ROW LEVEL SECURITY` (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), revoked `TRUNCATE` on both `stockroom_app` and `neondb_owner`, and a least-privilege `NOBYPASSRLS` role (`stockroom_app`).
2. **Enterprise tier (`enterprise`):** Routed to dedicated Neon database `stockroom_enterprise`, accessed through its own Cloudflare Hyperdrive config `learn-mcp-step-07-enterprise-db` (`HYPERDRIVE_ENTERPRISE`, query caching disabled) as `stockroom_app`, running the exact same numbered SQL migrations (`0001` through `0007`) and keeping Forced RLS active as defense-in-depth.
3. **Zero tier awareness in tools:** `public.tenants` records `(org_id, tier, database_binding_name)`. At the start of every `/mcp` request, the tenant module resolves `TenantContext = { orgId, userId, role, tier, databaseBindingName }` once. Every data tool calls `forTenant(ctx, fn)` and never inspects connection strings or branches on tier.
4. **Why schema-per-tenant is rejected:** Schema-per-tenant adds migration complexity and `search_path` failure modes without giving true compute, connection-pool, or backup isolation. Hybrid pool + silo delivers both low unit economics for small distributors and real isolation for enterprise retailers.

## 4. Every Surface Touching Company Data

| Surface | Tenant Scoping Mechanism | How `TenantContext` Is Supplied |
| --- | --- | --- |
| OAuth & D1 auth (`AUTH_DB`) | Better Auth JWT carries `sub` (`userId`) and `org_id` (`orgId`) bound to `/mcp`. Every `/mcp` request re-queries D1 `"member"` and `"organization"` so removed members lose access immediately and demoted admins receive 403 on the next call. | Resolved once in `src/index.ts` via `resolveTenantContext` before calling `createMcpHandler`. |
| MCP Tools (`list_orders`, `get_order`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `compare_designs`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `list_company_members`) | Strict Zod `.strict()` schemas forbid `orgId`, `org_id`, `userId`, and `user_id` inputs. Every Postgres query runs through `forTenant(ctx, fn)` with `set_config('app.tenant_id', $1, true)`. Admin mutations check `isAdminRole(ctx.role)`. | `TenantContext` is bound into `createServer(ctx)` per authenticated request via verified `authInfo.extra.tenantContext`. |
| MCP Resources (`stockroom://company/settings`, `stockroom://orders/{orderId}`) | Static and templated resources query only `ctx.orgId` through `forTenant` and `TENANT_SETTINGS` KV; guessed cross-tenant order URIs return identical `"Order not found."` errors. | Bound directly to `ctx` inside `createServer(ctx)`. |
| MCP Prompts (`sales_review_prompt`) | Generates company-scoped review instructions using `ctx.orgId` and `ctx.tier` without accepting any tenant override argument. | Bound directly to `ctx` inside `createServer(ctx)`. |
| Workers KV (`TENANT_SETTINGS`) | Every key is built via `tenantKey(ctx, "settings")` producing `org:<orgId>:settings`; cached payloads embed and re-verify `orgId` on read and are deleted on update. | Passed `ctx` directly into `tenantKey(ctx, ...parts)`. |
| Postgres (`neondb` and `stockroom_enterprise`) | Routed through `forTenant(ctx, fn)` via `HYPERDRIVE_SHARED` or `HYPERDRIVE_ENTERPRISE` (both with query caching disabled), transaction-local `set_config('app.tenant_id', $1, true)`, Forced RLS (`USING` + `WITH CHECK`), and `TRUNCATE` revoked on both roles. | Resolved from `ctx.databaseBindingName` inside `src/db.ts`. |
| Future Durable Objects, Queues, Workflows, Tasks, and Events | `tenantObjectName(ctx, ...parts)` names DOs deterministically as `org:<orgId>:...`; `TenantEnvelope` (`{ orgId, userId, requestId }`) with `validateTenantEnvelope` carries and re-validates tenant identity on background work. | Constructed from `ctx` via `src/tenant.ts` helpers. |
| Logs and Error Responses | Error formatters return fixed recoverable messages (`"Order not found."`, `"Customer not found."`, `"Product not found."`, `"Member not found."`, `"Forbidden (403)..."`) without SQL, row contents, or PII. | Controlled centrally in `src/index.ts` and `src/sales.ts`. |

## 5. Cross-Tenant Isolation Test Results (`tests/tenancy/`)

Executed via `npm test` (`vitest run && vitest run --config vitest.tenancy.config.ts`) covering unit helpers (`tests/tenancy/helpers.spec.ts`, 3/3 passed), Workers runtime + Better Auth + D1 + KV + MCP protocol isolation (`tests/tenancy/mcp-isolation.spec.ts`, 2/2 passed), and live dual-database Neon isolation (`tests/tenancy/live-neon-tenancy.spec.ts`, 2/2 passed against Company A on shared `neondb` and Company B on dedicated `stockroom_enterprise`).

| Test Case | Target Surface | Result |
| --- | --- | --- |
| `tenantKey`, `tenantObjectName`, and `TenantEnvelope` validation | `src/tenant.ts` (`tests/tenancy/helpers.spec.ts`) | PASS (3/3): deterministic `org:<orgId>:...` prefixes; rejects empty, `:`, `..`, whitespace, and malformed envelopes |
| Guessed order ID from another company (`get_order`, `list_orders`) | Shared `neondb` vs Enterprise `stockroom_enterprise` | PASS: identical `"Order not found."` for missing and cross-tenant IDs; 0 leaked rows |
| Resource URI guessing (`stockroom://orders/{orderId}`) | MCP Resources (`resources/read`) | PASS: Company A reading `stockroom://orders/ORD-ENT-B1` returns identical `"Order not found."` error; own resource succeeds |
| Prompt tenant scoping (`sales_review_prompt`) | MCP Prompts (`prompts/get`) | PASS: binds strictly to caller's verified `orgId` and `tier` |
| KV key isolation (`TENANT_SETTINGS` at `tenantKey(ctx, "settings")`) | Workers KV + `get_company_settings` / `update_company_settings` | PASS: Company A cached under `org:<orgA>:settings` (`EUR`); Company B reads independent defaults (`USD`); cache invalidation affects only caller's key |
| Raw SQL query with `WHERE org_id` omitted | Live Neon `neondb` Forced RLS (`stockroom_app`) | PASS: returns only Company A's rows (`0` rows from Company A2); `TRUNCATE` rejected on both `stockroom_app` and `neondb_owner` across both databases |
| Spoofing `orgId` / `org_id` / `userId` / `user_id` tool arguments | Strict Zod `.strict()` schemas on all 13 tools | PASS: rejected by schema validation; no tool schema exposes tenant or user ID parameters |
| Switching to a company the user does not belong to | `list_my_companies` + `POST /api/company/select` | PASS: no switch-company tool; unauthorized `POST /api/company/select` returns HTTP 403; authorized switch after invite returns HTTP 200 |
| Access immediately denied after `remove_member` | Live D1 membership re-check on `/mcp` | PASS: removed member's existing OAuth token immediately receives HTTP 403 on the next tool call |
| Demoted admin calling admin tools (`update_company_settings`, `invite_member`, `remove_member`) | Live D1 role re-check on `/mcp` | PASS: demoted admin's existing token immediately receives 403-style denial on all admin tools; last-owner self-lockout prevented |
| Dual-database Tenant Router verification | `HYPERDRIVE_SHARED` (`neondb`) vs `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`) | PASS: `current_database()` confirmed `neondb` for Company A (`shared`) and `stockroom_enterprise` for Company B (`enterprise`) with zero tier logic in tools |
