https://learn-mcp-step-05.ikhansahab23.workers.dev/mcp

**Done when:** Numbered SQL migrations build Stockroom's staging and 3NF sales tables on Neon with composite `org_id` keys and forced row-level security, every `/mcp` call resolves tenant identity strictly from Better Auth + live D1 membership, the read-only tools (`describe_schema`, `answer_business_question`, `compare_designs`) answer exclusively through fixed parameterized queries inside a tenant transaction helper, and `typecheck`, Workers runtime tests, forced-RLS leak tests, and Claude/ChatGPT checks pass.

## Architecture: Better Auth (D1) + Neon Postgres (3NF + Forced RLS)

- **Worker:** `learn-mcp-step-05` using stateless `createMcpHandler` (`agents/mcp/server`, created once at module level) with MCP SDK v2 (`@modelcontextprotocol/server`).
- **Auth Database (D1):** Dedicated `learn-mcp-step-05-auth` (`AUTH_DB`) stores Better Auth users, sessions, OAuth clients, tokens, organizations, and memberships. The Workers KV `NOTES` binding and notes tools from Step 04 are removed.
- **Business Database (Neon Postgres):** Connected via `@neondatabase/serverless` `Client` inside a single tenant-scoped transaction helper (`forTenant`). Every query runs inside `BEGIN`, sets transaction-local `SELECT set_config('app.tenant_id', $1, true)` from the verified Better Auth + D1 caller, runs fixed parameterized SQL, and commits.
- **Database Roles and Forced RLS:**
  - `DATABASE_ADMIN_URL` uses the Neon owner role strictly for CLI migrations (`npm run db:neon:migrate`), role setup (`npm run db:neon:setup-role`), and seeding (`npm run db:neon:seed`).
  - `DATABASE_URL` uses a least-privilege non-superuser role (`stockroom_app`, `NOBYPASSRLS`) with read-only `SELECT` grants on the business and staging tables and no `TRUNCATE` or DDL permissions.
  - Every `public` and `staging` table enables `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with `USING (org_id = current_setting('app.tenant_id', true))` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`. Queries with no tenant context fail closed and return zero rows.

## Normalization Walkthrough: Flat Spreadsheet to 3NF

### Starting Point: `staging.flat_sales` (Migration `0001_staging_flat_sales.sql`)

Stockroom's incoming history arrives as one flat table (`staging.flat_sales`) holding a full year of sales (January 2025 through December 2025) for `org_demo_stockroom`. Every row repeats customer details (`customer_name`, `customer_email`, `customer_city`) and product details (`product_sku`, `product_name`, `category_name`, `category_tax_rate`, `catalog_price`) alongside order line facts (`order_code`, `order_date`, `order_status`, `quantity`, `unit_price`).

Three classic anomalies exist directly in `staging.flat_sales`:

1. **Update anomaly:** Customer `Karachi Foods` (`orders@karachifoods.pk`) moved its regional billing hub from `Hyderabad` to `Karachi`, but older rows still say `Hyderabad` while newer rows say `Karachi`, giving the same customer two different cities. Similarly, category `Beverages` carries a drifted `category_tax_rate` (`12.00` on older rows versus `15.00` on newer rows).
2. **Insert anomaly:** You cannot record a new customer, category, or catalog product in `staging.flat_sales` without fabricating a fake order row, because order columns (`order_code`, `order_date`, `quantity`, `unit_price`) are `NOT NULL`.
3. **Delete anomaly:** Deleting the single order placed by `Quetta Mart` (`orders@quettamart.pk`) or the only order containing `SKU-SAFFRON-50G` erases all record of that customer or product from the database.

### First Normal Form (1NF) (Migration `0002_1nf_atomic_sales.sql`)

- **Rule:** Every cell holds one atomic value, and there are no repeating groups.
- **Columns that broke 1NF:** Three rows in `staging.flat_sales` (`ORD-1007`, `ORD-1021`, `ORD-1035`) pack multiple comma-separated values into `product_sku`, `product_name`, `quantity`, `unit_price`, and `catalog_price` (for example `'SKU-RICE-25, SKU-FLOUR-20'`, `'Basmati Rice 25kg, Whole Wheat Flour 20kg'`, `'6, 10'`, `'42.00, 18.50'`, `'46.00, 18.50'`).
- **Fix:** `0002_1nf_atomic_sales.sql` splits repeating groups with `CROSS JOIN LATERAL unnest(string_to_array(...))` into `staging.sales_1nf`, assigning each atomic order line a composite primary key `(org_id, order_code, product_sku)` with integer `quantity` and numeric `unit_price` and `catalog_price`.

### Second Normal Form (2NF) (Migration `0003_2nf_orders_and_products.sql`)

- **Rule:** Already in 1NF, and in a table with a composite primary key `(org_id, order_code, product_sku)`, every non-key column must depend on the whole key, not on part of it.
- **Columns that broke 2NF:**
  - `order_date`, `order_status`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_code)`.
  - `product_name`, `category_name`, `category_tax_rate`, and `catalog_price` depend only on `(org_id, product_sku)`.
- **Fix:** `0003_2nf_orders_and_products.sql` decomposes `staging.sales_1nf` into three tables: `staging.orders_2nf` keyed by `(org_id, order_code)`, `staging.products_2nf` keyed by `(org_id, product_sku)`, and `staging.order_lines_2nf` keyed by `(org_id, order_code, product_sku)` containing only `quantity` and `unit_price`.

### Third Normal Form (3NF) (Migration `0004_3nf_sales_schema.sql`)

- **Rule:** Already in 2NF, and no non-key column may depend transitively on another non-key column.
- **Columns that broke 3NF:**
  - In `staging.orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on `order_code`.
  - In `staging.products_2nf`, `category_tax_rate` depends on `category_name`, not on `product_sku`.
- **Fix:** `0004_3nf_sales_schema.sql` extracts `public.customers` and `public.categories`, leaving five clean 3NF tables (`customers`, `categories`, `products`, `orders`, `order_items`) where `org_id` leads every primary key, unique constraint, foreign key, and index so no foreign key can ever reference another company's row.

### Intentional Copy on Purpose: `order_items.unit_price`

`public.order_items.unit_price` deliberately stores the price charged at the moment of sale alongside `public.products.catalog_price`. Although copying a price looks like redundancy, historical invoices must never change retroactively when a catalog price rises later in the year. For example, `Basmati Rice 25kg` (`SKU-RICE-25`) rose from `42.00` in Q1 to `46.00` in Q3; keeping `unit_price` on `order_items` ensures Q1 revenue stays exact while `catalog_price` reflects today's price.

## Entity-Relationship Diagram (3NF Schema)

```mermaid
erDiagram
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
        timestamptz created_at
    }
    categories {
        text org_id PK
        text category_id PK
        text name UK
        numeric tax_rate
    }
    products {
        text org_id PK
        text product_id PK
        text sku UK
        text name
        text category_id FK
        numeric catalog_price
        boolean is_active
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
        timestamptz created_at
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        text product_id PK,FK
        integer quantity
        numeric unit_price
    }

    customers ||--o{ orders : "places (org_id, customer_id)"
    categories ||--o{ products : "classifies (org_id, category_id)"
    orders ||--|{ order_items : "contains (org_id, order_id)"
    products ||--o{ order_items : "referenced_in (org_id, product_id)"
```

## Commands

```bash
cd step-05-relational-databases
npm install
npm run db:migrate:local
npm run db:migrate:remote
npm run db:neon:migrate
npm run db:neon:setup-role
npm run db:neon:seed -- <your-org-id>
npm run typecheck
npm test
npm run test:rls
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put BETTER_AUTH_URL
npx wrangler secret put DATABASE_URL
npm run deploy
```

## Client Testing Prompts

1. Explain the schema: "Explain the tables, keys, constraints, and row-level security of our Stockroom sales database using `describe_schema`."
2. Business question 1: "What was our monthly revenue and order volume across the year?"
3. Business question 2: "Who are our best customers and what are our top selling products?"
4. Business question 3: "Which products show a price difference between historical order line prices and current catalog prices, and why?"
5. Normalization proof: "Why did the old spreadsheet give Karachi Foods two different cities, and how did the 3NF design fix it? Use `compare_designs`."

## Verification and Live Deploy Evidence

- **Neon Migrations (`npm run db:neon:migrate`):** Applied `0001_staging_flat_sales.sql` through `0005_forced_rls_and_roles.sql` cleanly on Neon and verified idempotent re-run (`0 new migration(s); total 5 file(s)`).
- **Least-Privilege Role and Forced RLS (`npm run db:neon:setup-role`):** Provisioned `stockroom_app` with `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS` and `SELECT`-only grants on the 10 `public` and `staging` tables, with `TRUNCATE` revoked from `PUBLIC`.
- **Typecheck (`npm run typecheck`):** 0 TypeScript errors (`wrangler types && tsc`).
- **Workers Runtime Suite (`npm test`):** 3/3 tests passed in `test/index.spec.ts` covering OAuth 2.0 + CIMD SSRF guards, live D1 role checks, `/health`, schema/tool contracts (no `orgId`/`userId`/`sql` arguments), all 10 business questions, all 4 comparisons, and Company A vs Company B isolation.
- **Live Neon Forced-RLS Suite (`npm run test:rls`):** 6/6 tests passed in `test/rls.integration.spec.ts` against live Neon Postgres proving `rolsuper = false` and `rolbypassrls = false` on `stockroom_app`, `ENABLE`/`FORCE ROW LEVEL SECURITY` with `USING` + `WITH CHECK` policies on all 10 tables, zero rows returned when `app.tenant_id` is unset (fail closed), zero cross-tenant leakage on raw `SELECT` queries without `WHERE org_id`, refusal of cross-tenant `INSERT`/`DELETE`/`TRUNCATE`, and exact 3NF counts (`48` flat rows, `8` customers, `4` categories, `10` products, `44` orders, `51` order items) and anomalies (`1` multi-city customer, `3` 1NF multi-product rows, `1` tax-rate drift, `3` historical price drifts).
- **Live Production Worker (`learn-mcp-step-05`, Version ID `ae7ffe38-7831-4ead-8f00-9243bfdbb2e2`):**
  - `GET /health` returned HTTP `200` (`{"status":"ok","service":"learn-mcp-step-05"}`).
  - Unauthenticated `POST /mcp` returned HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-05.ikhansahab23.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-authorization-server` returned HTTP `200` with `client_id_metadata_document_supported: true` and scope `sales:read`.
- **Cross-Client Screenshots:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Dr. Gilsdorf Review Summary

- **Round 1 -> Round 2 Refinements:** Pinned `DATABASE_URL: ""` inside `vitest.config.ts` Miniflare bindings so local Workers pool tests stay deterministic even when `.dev.vars` holds live Neon credentials; added `GET /health` (`src/index.ts`) with automated test coverage; expanded `test/rls.integration.spec.ts` to assert `pg_policies` defines both `USING` and `WITH CHECK` bound to `app.tenant_id` across all 10 tables and consolidated Alpha/Beta transaction suites for fast, reliable remote execution; pinned `@better-auth/core` to `1.7.28` in `package.json` overrides to match Better Auth `1.7.28`; aligned `compatibility_date` in `wrangler.jsonc` to UTC (`2026-11-28`).
- **Final Scores:**
  - **Correctness: 9.7/10** (0 typecheck errors; 3/3 Workers pool tests + 6/6 live Neon RLS tests passing; all 5 migrations verified idempotent; live `/health`, `/mcp`, and OAuth discovery verified).
  - **Security and Tenant Isolation: 9.8/10** (Better Auth JWT verification + live D1 membership/role check on every `/mcp` request; single `forTenant` read-only transaction helper setting `app.tenant_id` and `app.user_id`; dedicated `NOBYPASSRLS` `stockroom_app` role; Forced RLS proven against raw queries without `WHERE org_id`).
  - **Clarity: 9.6/10** (Modular TypeScript layout across `src/`, `db/migrations/`, `scripts/`, and `test/`; strict TypeScript with zero `any`; tight Zod schemas and recoverable MCP tool errors).

## What This Step Taught Me

- Normalizing a real sales spreadsheet step by step through 1NF, 2NF, and 3NF in numbered SQL migrations makes every anomaly concrete: comma-separated cells silently undercount revenue, repeated customer cities diverge on partial updates, and `order_items.unit_price` must be kept intentionally alongside `products.catalog_price` so past invoices never drift.
- In Neon Postgres, the default owner role (`neondb_owner`) can bypass even `FORCE ROW LEVEL SECURITY`, so production MCP Workers must connect through a dedicated `NOSUPERUSER NOBYPASSRLS` role while the owner role stays strictly limited to CLI migrations and seeding.
- Putting `org_id` at the front of every primary key, unique constraint, foreign key, and index pairs cleanly with transaction-local `set_config('app.tenant_id', $1, true)` so database-level isolation holds even if a query omits a `WHERE` clause.

## Reflection

- **What I learned:** Splitting unnormalized sales data across numbered 1NF-to-3NF migrations with composite `(org_id, id)` keys prevents update anomalies while making Postgres Forced RLS enforceable on every table.
- **What was hard and how I got past it:** Discovering that `neondb_owner` bypasses `FORCE ROW LEVEL SECURITY` forced me to create the dedicated `NOBYPASSRLS` `stockroom_app` role and prove cross-tenant isolation against raw queries in `test/rls.integration.spec.ts`.
- **What I will learn next on my own:** Reading Postgres `EXPLAIN (ANALYZE, BUFFERS)` plans for multi-tenant composite indexes under larger order tables.

