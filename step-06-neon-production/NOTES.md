https://learn-mcp-step-06.ikhansahab23.workers.dev/mcp

**Done when:** Stockroom's sales MCP server connects to Neon through Cloudflare Hyperdrive with query caching disabled as a least-privilege `NOBYPASSRLS` role, forces row-level security with all Lesson 19.10 gaps closed across `step-06-dev` and `step-06`, serves paginated `list_orders`, `get_sales_summary`, and transactional `create_order` alongside Step 05 tools through one `forTenant` helper, and passes `typecheck`, Workers tests, the Data Matrix with all three planted bugs caught, and live deployment verification.

## Architecture and Hyperdrive Pooling

- **Worker:** `learn-mcp-step-06` (`compatibility_date: "2026-11-29"`, stateless `createMcpHandler` from `agents/mcp/server`, MCP SDK v2 `@modelcontextprotocol/server`, standard `pg` driver).
- **Isolated Auth Database (D1):** `learn-mcp-step-06-auth` (`AUTH_DB`), migrated with `migrations/0001_better_auth.sql`. Every `/mcp` request verifies the Better Auth OAuth JWT (`aud`/`resource` bound to `/mcp`) and re-checks live company membership and role in D1 before calling any tool.
- **Neon Branches per Environment:**
  - Development branch (`step-06-dev`): used locally via gitignored `.dev.vars` (`DATABASE_URL` and `DATABASE_ADMIN_URL`) and targeted by `npm run test:matrix` so local development and planted-bug tests never touch production.
  - Production branch (`step-06`): served exclusively through Cloudflare Hyperdrive (`learn-mcp-step-06-db`, ID `14ac242783e44f03b59a2c5541527b61`) pointing to the direct non-pooled Neon host using the least-privilege `stockroom_app` role.
- **Dual Database Roles:**
  - Owner role (`neondb_owner`): used strictly in CLI scripts (`scripts/migrate-neon.ts`, `scripts/setup-app-role.ts`, `scripts/seed-org.ts`) over direct non-pooled connections.
  - Connector role (`stockroom_app`): `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`, granted only `SELECT, INSERT, UPDATE, DELETE` on `public.{customers,categories,products,orders,order_items}` and `SELECT` on `staging.*`, with zero DDL rights.
- **Single Tenant Transaction Helper (`forTenant` in `src/db.ts`):** Every database tool routes through `forTenant(ctx, fn)`, which opens a transaction (`BEGIN`), enforces `SET LOCAL TRANSACTION READ ONLY` for read tools (and read-write only for `create_order`), executes `SELECT set_config('app.tenant_id', $1, true)` and `SELECT set_config('app.user_id', $1, true)` from the verified Better Auth + D1 caller, runs the tool callback, commits on success, rolls back on error, and closes the client cleanly.

### Why Hyperdrive Pooling Matters and Why Query Caching Must Stay Off with RLS

- **What pooling solves:** Each short-lived Cloudflare Worker request connecting directly to Postgres pays a full TCP + TLS + Postgres authentication handshake and opens a new backend connection on Neon, which increases latency and exhausts connection limits under concurrent MCP tool calls. Hyperdrive maintains a regional connection pool near Neon so the Worker connects over a local edge socket and reuses warm Postgres connections.
- **Why query caching is explicitly disabled (`--caching-disabled=true`):** Hyperdrive's SQL query cache keys cached responses by the SQL statement text and bound parameters. It does not include transaction-local Postgres GUC settings such as `app.tenant_id` set via `set_config('app.tenant_id', $1, true)`. Even with Forced RLS active in Postgres, a cached `SELECT` result computed for Company A could be served to Company B if the SQL and parameter values match (or if a query omitted a tenant predicate). Disabling query caching at the Hyperdrive config level guarantees every read executes inside the caller's own `forTenant` transaction on Postgres.

## Production Data Tools

1. `list_orders` (`readOnlyHint: true`): Filters by `startDate`, `endDate`, `customerId`, `customerName`, `productId`, `sku`, and `status`, ordered deterministically by `(order_date DESC, order_id DESC)` with an index (`idx_orders_org_date_id`), capped at 50 rows (default 10), returning compact order summaries and an opaque tenant-scoped base64url cursor (`nextCursor`, `hasMore`).
2. `get_sales_summary` (`readOnlyHint: true`): Aggregates completed (or filtered status) order count, units sold, and revenue grouped by `month`, `product`, or `customer` with optional date filters and row cap (default 12, max 50), returning `product_id`/`sku`/`catalog_price` (product mode) and `customer_id` (customer mode) so AI clients can construct valid `create_order` calls.
3. `create_order` (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`): Strictly validates input with Zod (rejects duplicate `productId` lines, invalid dates, out-of-range quantities, and inactive products), runs inside `forTenant(..., "read_write")` in one atomic transaction inserting into `public.orders` and `public.order_items`, and always copies each product's current `catalog_price` from `public.products` into `order_items.unit_price` (never accepting caller-supplied prices).
4. Step 05 tools preserved and routed through `forTenant`: `describe_schema`, `answer_business_question`, `compare_designs`, plus admin-only D1 `list_company_members`.

## Lesson 19.10 Hardening Checklist

| Gap (Book Lesson 19.10) | Control Implemented | Verification Evidence |
| --- | --- | --- |
| 1. `TRUNCATE` bypasses RLS | Migration `0006_lesson_19_10_hardening.sql` and `scripts/setup-app-role.ts` revoke `TRUNCATE` on all 10 tables from `PUBLIC`, `stockroom_app`, and `neondb_owner`. | Verified `has_table_privilege(..., 'TRUNCATE') = false` for both `stockroom_app` and `neondb_owner` on all 5 public business tables on both `step-06-dev` and `step-06`, plus rejected `TRUNCATE TABLE public.orders` execution tests. |
| 2. `SECURITY DEFINER` functions | Migration `0006` revokes `EXECUTE` on any `SECURITY DEFINER` functions in `public`/`staging` from `PUBLIC` and `stockroom_app`. | Verified `0` `SECURITY DEFINER` functions executable by `stockroom_app` in `pg_proc` on both branches. |
| 3. Non-`security_invoker` views and materialized views | No views or materialized views are exposed to `stockroom_app`; test asserts any readable view has `security_invoker=true` and `relkind <> 'm'`. | Verified `0` reachable views or materialized views in `pg_class` for `stockroom_app` on both branches. |
| 4. Roles with `BYPASSRLS` or `SUPERUSER` | `stockroom_app` provisioned with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`; Hyperdrive connects strictly as `stockroom_app`. | Verified `rolsuper = false` and `rolbypassrls = false` via `pg_roles` and `wrangler hyperdrive get` showing `"user": "stockroom_app"`. |
| 5. Existence-leaking errors | `create_order` returns identical `"Customer not found."` and `"Product not found."` errors whether an ID is missing or belongs to another company; `list_orders` returns `0` rows for cross-tenant filter IDs. | Asserted exact string equality (`errMissingCustomer === errCrossTenantCustomer`, `errMissingProduct === errCrossTenantProduct`) in `test/index.spec.ts` and `test/data-matrix.integration.spec.ts`. |
| 6. Tenant-scoped keys and cursors | `org_id` leads every PK/UK/FK/index; pagination cursors embed a SHA-256 scope tag bound to `caller.orgId` and reject cross-tenant replay with an identical generic cursor error. | Verified Company B replaying Company A's `nextCursor` fails with `"Invalid pagination cursor. Omit cursor to start from the first page."`. |
| 7. Caches, logs, and error details | Hyperdrive query caching is disabled (`caching.disabled: true`); `formatDatabaseToolError` never emits raw Postgres details, SQL, business rows, or PII; zero row logging in application code. | Verified via `wrangler hyperdrive get`, live `GET /health`, and `src/index.ts`. |

## Lesson 19.12 Data Matrix and Three Planted Bugs Proof

Executed `npm run test:matrix` (`test/data-matrix.integration.spec.ts`) against live Neon `step-06-dev` with seeded Company A (`org_matrix_alpha`, 12 orders) and Company B (`org_matrix_beta`, 2 orders), probing all 5 public business tables, `staging.flat_sales`, and all 6 Neon MCP tools.

### Planted Bug 1: Tool Query Missing `WHERE org_id` Filter

- **Bug planted:** Replaced `o.org_id = $1` with `1 = 1` in `listOrders` (`src/sales.ts`).
- **Observed Data Matrix failure:**
  ```text
  FAIL  test/data-matrix.integration.spec.ts > Lesson 19.12 Data Matrix and Lesson 19.10 Hardening on Neon step-06-dev > proves every production and Step 05 tool runs through forTenant with explicit org_id predicates, cursor isolation, atomic writes, and identical not-found errors
  AssertionError: Missing explicit org_id predicate in SQL:
  SELECT o.order_id, ... FROM public.orders o ... WHERE 1 = 1 ... LIMIT $1: expected false to be true
   ❯ Object.query test/data-matrix.integration.spec.ts:89:11
   ❯ listOrders src/sales.ts:635:24
  ```
- **Revert status:** Restored `o.org_id = $1` immediately and confirmed `test:matrix` passed 3/3.

### Planted Bug 2: Policy Without `WITH CHECK`

- **Bug planted:** Weakened `tenant_isolation` on `public.orders` in `step-06-dev` to `USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true)`.
- **Observed Data Matrix failure (caught by both catalog check and live cross-tenant INSERT probe):**
  ```text
  FAIL  test/data-matrix.integration.spec.ts > verifies roles, forced RLS, USING + WITH CHECK policies, revoked TRUNCATE on both roles, and zero reachable SECURITY DEFINER functions or unsafe views
  AssertionError: expected 'true' to contain 'app.tenant_id'
   ❯ test/data-matrix.integration.spec.ts:325:41

  FAIL  test/data-matrix.integration.spec.ts > enforces fail-closed reads when app.tenant_id is unset and blocks cross-tenant SELECT, INSERT, UPDATE, DELETE, and TRUNCATE across every table
  AssertionError: promise resolved "Result{ command: 'INSERT', ..., rowCount: 1 }" instead of rejecting
   ❯ test/data-matrix.integration.spec.ts:435:51
  ```
- **Revert status:** Restored `WITH CHECK (org_id = current_setting('app.tenant_id', true))` immediately on `step-06-dev`.

### Planted Bug 3: Query Executed Outside `forTenant`

- **Bug planted:** Removed `SELECT set_config('app.tenant_id', $1, true)` inside `forTenant` (`src/db.ts`), simulating queries running without transaction-local tenant scope.
- **Observed Data Matrix failure (Forced RLS failed closed and returned 0 rows to Company A):**
  ```text
  FAIL  test/data-matrix.integration.spec.ts > proves every production and Step 05 tool runs through forTenant with explicit org_id predicates, cursor isolation, atomic writes, and identical not-found errors
  AssertionError: expected 1 to be 3 // Object.is equality
   ❯ test/data-matrix.integration.spec.ts:521:23
  ```
- **Revert status:** Restored `SELECT set_config('app.tenant_id', $1, true)` in `src/db.ts` and verified `npm run typecheck`, `npm test`, and `npm run test:matrix` all pass 100%.

## Verification and Live Deploy Evidence

- **Typecheck (`npm run typecheck`):** 0 TypeScript errors (`wrangler types && tsc`).
- **Workers Runtime Tests (`npm test`):** 3/3 passed (`test/index.spec.ts`) covering `/health` Hyperdrive + disabled query caching metadata, OAuth + RFC 9728 + CIMD SSRF checks, live D1 role checks (`member` 403), exact tool annotations, cursor pagination, cross-tenant cursor rejection, `get_sales_summary`, transactional `create_order`, identical `"not found"` errors, and validation errors.
- **Data Matrix Integration Suite (`npm run test:matrix`):** 3/3 passed against live Neon `step-06-dev` after reverting all 3 planted bugs.
- **Live Cloudflare Deployment (`learn-mcp-step-06`, Version ID `be573313-88b4-48a9-982d-940ab80b8bfa`):**
  - `GET /health` returned HTTP `200`: `{"status":"ok","service":"learn-mcp-step-06","dbTransport":"hyperdrive","queryCaching":"disabled"}`.
  - Unauthenticated `POST /mcp` returned HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-06.ikhansahab23.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-authorization-server` returned HTTP `200` with `client_id_metadata_document_supported: true` and scopes `sales:read`, `sales:write`.
  - End-to-end live authenticated smoke test over `/mcp` (`describe_schema`, `list_orders`, `get_sales_summary`) returned HTTP `200` through Cloudflare Hyperdrive (`14ac242783e44f03b59a2c5541527b61`) confirming Forced RLS enabled and forced on all 5 public business tables and 0 leaked rows for a newly created org (temporary smoke-test user cleaned from remote D1).
- **Cross-Client Screenshots:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Dr. Gilsdorf Self-Grade

- **Round 1 Refinements:** Resolved `pg-protocol` CJS alias in `vitest.config.ts` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` local emulation fallback so `wrangler.jsonc` carries zero DB URLs; updated `scripts/setup-app-role.ts` to verify `rolsuper=false` and `rolbypassrls=false` without invoking superuser-only `ALTER ROLE` flags on Neon; normalized `sslmode=verify-full` in Node scripts; added `member` 403 and invalid date-range tests to `test/index.spec.ts`; verified zero inline comments, zero emojis, and zero secrets across all tracked files.
- **Final Grades:**
  - **Correctness: 9.7/10** (`npm run typecheck` 0 errors, `npm test` 3/3 pass, `npm run test:matrix` 3/3 pass, all 3 planted bugs proven and reverted, live `/health`, `/mcp`, OAuth discovery, and authenticated Hyperdrive tool execution verified).
  - **Security and Tenant Isolation: 9.8/10** (Better Auth + live D1 membership/role check on every request, single `forTenant` transaction helper with read-only default and explicit read-write for `create_order`, Forced RLS with `USING` and `WITH CHECK` on all 10 tables, Hyperdrive query caching off with `stockroom_app` `NOBYPASSRLS`, all 7 Lesson 19.10 gaps closed and tested).
  - **Clarity: 9.6/10** (Clean modular TypeScript across `src/`, `scripts/`, `db/migrations/`, and `test/`; strict mode with zero `any`, zero inline comments, tight Zod schemas, and context-budgeted responses).

## What This Step Taught Me

- Row-level security protects rows inside Postgres, but production multi-tenancy still leaks if surrounding layers are overlooked: Hyperdrive's query cache does not see `app.tenant_id` and must stay disabled, `TRUNCATE` bypasses RLS and must be revoked from both the app role and table owner, and error messages or pagination cursors must never disclose another tenant's records.
- Planting deliberate defects (missing `WHERE org_id`, weakened `WITH CHECK`, and bypassing `forTenant`) against a real database proves the test suite actually catches regressions instead of giving false confidence.
- Separating `step-06-dev` from `step-06` behind Hyperdrive with dedicated `stockroom_app` credentials keeps destructive testing isolated from production while reusing warm pooled connections at the edge.

## Reflection

- **What I learned:** Production Postgres multi-tenancy depends on the layers around RLS—disabling Hyperdrive query caching, revoking `TRUNCATE`, enforcing keyset pagination, and using read-only transactions by default.
- **What was hard and how I got past it:** Emulating Hyperdrive cleanly in Vitest without putting any database URL in `wrangler.jsonc` required aliasing `pg-protocol` and verifying three deliberately planted isolation bugs against `step-06-dev`.
- **What I will learn next on my own:** Tuning Postgres connection pool limits and statement timeouts for high-concurrency edge Workers behind Hyperdrive.
