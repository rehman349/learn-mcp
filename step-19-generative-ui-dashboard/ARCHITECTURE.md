# Step 19 Architecture & Module Boundaries (`learn-mcp-step-19`)

This document records the hard module boundaries of the Stockroom intent-driven sales dashboard MCP server. Every change must stay inside these boundaries, enforced automatically by `scripts/check-architecture.sh` (`npm run check:architecture`). Never change a rule in this file and the code it governs in the same commit.

## Module Map

| Layer | Files | Responsibility |
| --- | --- | --- |
| Transport, OAuth & MCP Wiring | `src/index.ts`, `src/auth.ts`, `src/pages.ts` | Stateless `createMcpHandler` at `/mcp`, Better Auth OAuth + D1 membership verification, per-tool scopes, widget resource registration (`ui://stockroom/*.html`) |
| Tenant Identity & Isolation | `src/tenant.ts`, `src/db.ts`, `src/user-state.ts` | `TenantContext` resolution, `tenantKey` / `tenantObjectName` helpers, `forTenant` Neon transactions (`set_config`), `UserState` SQLite Durable Object |
| Domain & MCP Extensions | `src/sales.ts`, `src/retrieval.ts`, `src/embeddings.ts`, `src/skills.ts`, `src/imports.ts`, `src/reports-workflow.ts`, `src/tasks.ts`, `src/events.ts` | KPI/forecast/customer/product/order SQL queries over `SqlExecutor`, pgvector search, `monthly-sales-review` + per-company Skills, Queue imports, Workflows, Tasks, Events |
| Security & Observability | `src/security.ts`, `src/observability.ts` | Strict token claim checks, HMAC confirmation sealing, untrusted text wrapping, secret/PII redaction, structured JSON logs, custom trace spans |
| Composable Dashboard Widgets | `widgets/src/KpiCard.tsx`, `widgets/src/DataTable.tsx`, `widgets/src/SalesChart.tsx`, `widgets/src/OrderForm.tsx`, `widgets/src/ReportView.tsx`, `widgets/src/shared/**`, `widgets/shared/**`, `src/generated/widgets.ts` | Five self-contained Light/Dark React MCP Apps widgets using standard `@modelcontextprotocol/ext-apps` APIs only |

## Enforced Boundaries

1. **Database Driver Boundary (`db-driver-boundary`):** Only `src/db.ts` may import `pg`, `@neondatabase/serverless`, or `postgres`. Dashboard tools and widgets must never import a database driver directly and must query Neon exclusively through `forTenant` / `SqlExecutor`.
2. **Tenant Transaction Boundary (`tenant-set-config-boundary`):** Only `src/db.ts` may call `set_config('app.tenant_id', ...)` or `set_config('app.user_id', ...)`, always inside a transaction started by `forTenant`.
3. **Durable Object & KV Naming Boundary (`do-id-boundary`):** `src/tenant.ts` owns `tenantKey` and `tenantObjectName`. Only `src/user-state.ts` may call `idFromName(...)`, deriving every Durable Object ID through `tenantObjectName(tenant)`.
4. **Secret Access Boundary (`secrets-env-boundary`):** Secret bindings (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, `EMBED_ADMIN_TOKEN`, `DATABASE_SHARED_URL`, `DATABASE_ENTERPRISE_URL`) may be read from `env` only in `src/auth.ts`, `src/db.ts`, `src/security.ts`, and `src/index.ts`.
5. **Widget Portability & Safety Boundary (`widget-isolation-boundary`):** Files under `widgets/` must never import from `src/` or `cloudflare:workers`, and must never use `dangerouslySetInnerHTML`, `innerHTML`, or client-specific `window.openai` APIs.
6. **Tool Input Identity Boundary:** No dashboard tool schema accepts `orgId`, `org_id`, `userId`, or `user_id`; every widget `callServerTool` callback re-checks caller identity, role, and tenant membership on the Worker.

## What Static Boundary Checks Cannot Catch

`scripts/check-architecture.sh` uses line-oriented regex scans over `src/` and `widgets/`. It cannot catch dynamic imports, incorrect OLS forecast math, model tool-routing drift across intents, or visual layout regressions in Claude or ChatGPT iframes. Those risks are covered by Postgres Forced RLS (`NOBYPASSRLS`), `tests/dashboard/generative-ui.spec.ts`, `tests/tenancy/mcp-isolation.spec.ts`, `evals/run-dashboard-evals.ts`, and cross-client UI verification.
