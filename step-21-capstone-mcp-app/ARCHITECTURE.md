# Step 21 Architecture & Module Boundaries (`learn-mcp-step-21` — Stockroom Inventory)

This document records the hard module boundaries of the Stockroom Inventory capstone MCP App across staging (`learn-mcp-step-21-staging`) and production (`learn-mcp-step-21`). Every change must stay inside these boundaries, enforced automatically by `scripts/check-architecture.sh` in CI (`.github/workflows/step-21-cd.yml`). Never change a rule in this file and the code it governs in the same commit.

## Module Map

| Layer | Files | Responsibility |
| --- | --- | --- |
| Transport, OAuth & MCP Wiring | `src/index.ts`, `src/auth.ts`, `src/pages.ts` | Stateless `createMcpHandler` at `/mcp`, `/health`, Better Auth OAuth + D1 organization/role verification, 15 inventory tools, 4 MCP App widget resources (`ui://stockroom-inv/*.html`) |
| Tenant Identity & Isolation | `src/tenant.ts`, `src/db.ts`, `src/po-draft-do.ts` | `TenantContext` resolution, `tenantObjectName`, `forTenant` Neon transactions (`set_config('app.tenant_id', ...)`), `PurchaseOrderDraft` SQLite Durable Object (per-user drafts and rate limits) |
| Inventory Domain & Extras | `src/inventory.ts`, `src/po-workflow.ts`, `src/skills.ts` | Parameterized 3NF FEFO stock/supplier/PO queries over `SqlExecutor`, `PoApprovalWorkflow` (durable approval & delivery checkpoints with live D1 role re-checks), Skills over MCP (`weekly-reorder-review` + private company playbook) |
| Security & Observability | `src/security.ts`, `src/observability.ts` | Strict JWT `iss`/`aud`/`exp` checks, HMAC-sealed confirmations on PO cancellation and expired-batch write-offs, `<untrusted_data>` wrapping, secret redaction, trace-correlated JSON logs |
| Composable Inventory Widgets | `widgets/src/InventoryKpiCard.tsx`, `widgets/src/StockTable.tsx`, `widgets/src/ReorderForm.tsx`, `widgets/src/PurchaseOrderCard.tsx`, `widgets/src/shared/**`, `widgets/shared/**`, `src/generated/widgets.ts` | Four self-contained React MCP Apps widgets using standard `@modelcontextprotocol/ext-apps` APIs only |

## Enforced Boundaries

1. **Database Driver Boundary (`db-driver-boundary`):** Only `src/db.ts` may import `pg`, `@neondatabase/serverless`, or `postgres`. Domain modules (`src/inventory.ts`, `src/po-workflow.ts`, `src/skills.ts`) and widgets must query Neon exclusively through `forTenant` / `SqlExecutor`.
2. **Tenant Transaction Boundary (`tenant-set-config-boundary`):** Only `src/db.ts` may call `set_config('app.tenant_id', ...)` or `set_config('app.user_id', ...)`, always inside a transaction started by `forTenant`.
3. **Durable Object Naming Boundary (`do-id-boundary`):** `src/tenant.ts` owns `tenantObjectName`. Only `src/po-draft-do.ts` may call `idFromName(...)`, scoping every `PurchaseOrderDraft` instance to `org:<orgId>:user:<userId>`.
4. **Secret Access Boundary (`secrets-env-boundary`):** Secret bindings (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, `DATABASE_URL`) may be read from `env` only in `src/auth.ts`, `src/db.ts`, `src/security.ts`, and `src/index.ts`.
5. **Widget Portability & Safety Boundary (`widget-isolation-boundary`):** Files under `widgets/` must never import from `src/` or `cloudflare:workers`, and must never use `dangerouslySetInnerHTML`, `innerHTML`, or client-specific `window.openai` APIs.
6. **Tool Input Identity Boundary:** None of the 15 MCP tools accepts `orgId`, `org_id`, `userId`, or `user_id`; caller identity and manager/staff role come exclusively from verified OAuth JWT claims and live D1 membership checks.

## What Static Boundary Checks Cannot Catch

`scripts/check-architecture.sh` uses line-oriented regex scans over `src/` and `widgets/`. It cannot catch dynamic imports, FEFO batch sorting errors, mid-workflow manager demotions, or cross-tenant leaks inside SQL joins. Those risks are covered by Postgres Forced RLS (`NOBYPASSRLS`), `tests/capstone/inventory-capstone.spec.ts` (13 Workers runtime specs), and `evals/run-evals.ts`.
