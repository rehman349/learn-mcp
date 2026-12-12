# Step 20 Architecture & Module Boundaries (`learn-mcp-step-20`)

This document records the hard module boundaries of the Stockroom MCP server with Stripe Test Mode billing, per-company usage meters, and directory metadata. Every change must stay inside these boundaries, enforced automatically by `scripts/check-architecture.sh` (`npm run check:architecture`). Never change a rule in this file and the code it governs in the same commit.

## Module Map

| Layer | Files | Responsibility |
| --- | --- | --- |
| Transport, OAuth & MCP Wiring | `src/index.ts`, `src/auth.ts`, `src/pages.ts` | Stateless `createMcpHandler` at `/mcp`, `POST /billing/webhook`, `/billing/upgrade`, `/billing/success`, `/billing/cancel`, Better Auth OAuth + D1 membership checks |
| Billing & Usage Metering | `src/billing.ts`, `src/org-usage.ts` | Stripe Test Mode Checkout session creation, HMAC-SHA256 webhook verification with 5-minute replay tolerance and event deduplication, server-side checkout-to-org lookup, atomic monthly metering in `OrgUsage` SQLite Durable Object |
| Tenant Identity & Isolation | `src/tenant.ts`, `src/db.ts`, `src/user-state.ts` | `TenantContext` resolution, `tenantKey` / `tenantObjectName` helpers, `forTenant` Neon transactions (`set_config`), `UserState` SQLite Durable Object |
| Domain & MCP Extensions | `src/sales.ts`, `src/retrieval.ts`, `src/embeddings.ts`, `src/skills.ts`, `src/imports.ts`, `src/reports-workflow.ts`, `src/tasks.ts`, `src/events.ts` | Parameterized SQL queries over `SqlExecutor`, pgvector search, Skills over MCP, Queue consumers, Workflows, Tasks, Events |
| Security & Observability | `src/security.ts`, `src/observability.ts` | Strict JWT claim checks, HMAC confirmation sealing, secret/PII redaction, structured JSON logs, custom trace spans |
| Widgets | `widgets/**`, `src/generated/widgets.ts`, `src/generated/skills.ts` | Six self-contained React MCP Apps widgets including read-only `PlanUsage` (`ui://stockroom/plan-usage.html`); zero embedded payment forms |

## Enforced Boundaries

1. **Database Driver Boundary (`db-driver-boundary`):** Only `src/db.ts` and `src/billing.ts` may import `pg`, `@neondatabase/serverless`, or `postgres`. `src/billing.ts` uses a direct client exclusively for pre-tenant webhook event deduplication (`stripe_webhook_events`) and server-side checkout/subscription lookup (`resolve_billing_org_by_session` / `resolve_billing_org_by_subscription`), then runs all subscription mutations inside `runForTenant`.
2. **Tenant Transaction Boundary (`tenant-set-config-boundary`):** Only `src/db.ts` may call `set_config('app.tenant_id', ...)` or `set_config('app.user_id', ...)`, always inside a transaction started by `forTenant`.
3. **Durable Object Naming Boundary (`do-id-boundary`):** Only `src/user-state.ts` (`UserState`) and `src/org-usage.ts` (`OrgUsage`) may call `idFromName(...)`, deriving every Durable Object ID through `tenantObjectName(...)`.
4. **Secret Access Boundary (`secrets-env-boundary`):** Secret bindings (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, `EMBED_ADMIN_TOKEN`, `DATABASE_SHARED_URL`, `DATABASE_ENTERPRISE_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) may be read from `env` only in `src/auth.ts`, `src/db.ts`, `src/billing.ts`, `src/security.ts`, and `src/index.ts`.
5. **Widget Portability & Payment Safety Boundary (`widget-isolation-boundary`):** Files under `widgets/` must never import from `src/` or `cloudflare:workers`, must never use `dangerouslySetInnerHTML`, `innerHTML`, or `window.openai`, and must never load Stripe JS (`js.stripe.com`) or collect payment details inside an iframe.
6. **Tool Input Identity Boundary:** Neither `get_my_plan` nor `request_plan_upgrade` accepts `orgId`, `org_id`, `userId`, or `user_id`; Stripe webhooks never trust event metadata to identify a company.

## What Static Boundary Checks Cannot Catch

`scripts/check-architecture.sh` uses line-oriented regex scans over `src/` and `widgets/`. It cannot catch dynamic imports, subtle Stripe replay/out-of-order state bugs, race conditions in monthly quota checks, or live-key misconfiguration at deploy time. Those risks are covered by Postgres Forced RLS (`NOBYPASSRLS`), `tests/billing/billing-security.spec.ts`, `tests/security/security-hardening.spec.ts`, and `tests/tenancy/mcp-isolation.spec.ts`.
