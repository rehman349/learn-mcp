# Step 17 Architecture & Module Boundaries (`learn-mcp-step-17`)

This document records the hard module boundaries of the Stockroom MCP server. Every change must stay inside these boundaries, enforced automatically by `scripts/check-architecture.sh` in CI (`.github/workflows/step-17-ci.yml`). Never change a rule in this file and the code it governs in the same commit.

## Module Map

| Layer | Files | Responsibility |
| --- | --- | --- |
| Transport, OAuth & MCP Wiring | `src/index.ts`, `src/auth.ts`, `src/pages.ts` | Stateless `createMcpHandler` at `/mcp`, Better Auth OAuth + D1 membership verification, per-tool scopes, HTML login/consent pages |
| Tenant Identity & Isolation | `src/tenant.ts`, `src/db.ts`, `src/user-state.ts` | `TenantContext` resolution, `tenantKey` / `tenantObjectName` helpers, `forTenant` Neon transactions (`set_config`), `UserState` SQLite Durable Object |
| Domain & MCP Extensions | `src/sales.ts`, `src/retrieval.ts`, `src/embeddings.ts`, `src/skills.ts`, `src/imports.ts`, `src/reports-workflow.ts`, `src/tasks.ts`, `src/events.ts` | Parameterized SQL queries over `SqlExecutor`, pgvector search, Skills over MCP, Queue consumers, Cloudflare Workflows, MCP Tasks, MCP Events |
| Security & Observability | `src/security.ts`, `src/observability.ts` | Strict token claim checks, HMAC confirmation sealing, secret/PII redaction, structured JSON logs, custom trace spans |
| Generated Assets & Widgets | `widgets/src/**`, `src/generated/widgets.ts`, `src/generated/skills.ts` | Self-contained React MCP Apps widgets using standard `@modelcontextprotocol/ext-apps` APIs only |

## Enforced Boundaries

1. **Database Driver Boundary (`db-driver-boundary`):** Only `src/db.ts` may import `pg`, `@neondatabase/serverless`, or `postgres`. Tool handlers, domain modules, and widgets must never import a database driver directly and must query Neon exclusively through `forTenant` / `SqlExecutor`.
2. **Tenant Transaction Boundary (`tenant-set-config-boundary`):** Only `src/db.ts` may call `set_config('app.tenant_id', ...)` or `set_config('app.user_id', ...)`, always inside a transaction started by `forTenant`.
3. **Durable Object & KV Naming Boundary (`do-id-boundary`):** `src/tenant.ts` owns `tenantKey` and `tenantObjectName`. Only `src/user-state.ts` may call `idFromName(...)`, deriving every Durable Object ID through `tenantObjectName(tenant)`. KV settings keys in `src/sales.ts` are built exclusively with `tenantKey(ctx, "settings")`.
4. **Secret Access Boundary (`secrets-env-boundary`):** Secret bindings (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, `EMBED_ADMIN_TOKEN`, `DATABASE_SHARED_URL`, `DATABASE_ENTERPRISE_URL`) may be read from `env` only in `src/auth.ts`, `src/db.ts`, `src/security.ts`, and `src/index.ts`. No domain module or widget may access secret bindings.
5. **Widget Portability & Safety Boundary (`widget-isolation-boundary`):** Files under `widgets/src/` must never import from `src/` or `cloudflare:workers`, and must never use `dangerouslySetInnerHTML`, `innerHTML`, or client-specific `window.openai` APIs.
6. **Tool Input Identity Boundary:** No MCP tool input schema accepts `orgId`, `org_id`, `userId`, or `user_id`; caller identity comes exclusively from verified OAuth JWT claims plus live D1 membership checks.

## What Static Boundary Checks Cannot Catch

`scripts/check-architecture.sh` uses line-oriented regex scans over `src/` and `widgets/src/`. It cannot catch dynamic imports (`await import(...)`), aliased or re-exported secrets passed through helper objects, missing `WHERE` clauses inside valid `forTenant` calls, or semantic leaks in tool descriptions or output payloads. Those risks are covered by Postgres Forced RLS (`NOBYPASSRLS`), `tests/tenancy/mcp-isolation.spec.ts`, `tests/security/security-hardening.spec.ts`, and `evals/run-evals.ts`.
