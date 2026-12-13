# Stockroom Inventory — Release Checklist and Runbook

## 1. Pre-Release Gate (Local and CI)

Run all commands inside `step-21-capstone-mcp-app/`:

1. `npm run build:widgets` — builds all 4 self-contained React MCP App widgets (`kpi-dashboard`, `stock-table`, `reorder-form`, `po-card`) and verifies zero `dangerouslySetInnerHTML`, zero `window.openai`, and zero external URLs, plus compiles the shared `weekly-reorder-review` skill bundle.
2. `npm run typecheck` — runs `wrangler types && tsc` with strict TypeScript checking.
3. `npm run test:workers` — executes all 38 capstone Workers-runtime tests (all 15 tools, Forced RLS cross-tenant isolation across all 8 tables, RBAC and OAuth scopes, live D1 demotion/removal checks in `/mcp` and `PoApprovalWorkflow`, idempotent PO receive, HMAC confirmation expiry/replay/two-call fallback, `<untrusted_data>` wrapping, `PurchaseOrderDraft` DO rate-limit/isolation, private Skills + plain-tool fallback, widget CSP, OAuth/JWKS isolation, and structured logging).
4. `npm run evals:ci` — verifies 25/25 prompt contracts and tool/widget mappings and updates `evals/RESULTS.md`.

## 2. Staging Deploy and Verification

1. Apply any new Neon migration to the staging branch first (`npm run db:migrate`), confirming `stockroom_app` remains `NOBYPASSRLS` with `TRUNCATE` revoked.
2. Deploy staging: `npm run deploy:staging` (or push to `main` via `.github/workflows/step-21-cd.yml`).
3. Verify staging endpoints:
   - `GET https://learn-mcp-step-21-staging.ikhansahab23.workers.dev/health` -> HTTP `200`, `environment: "staging"`, `databaseConfigured: true`.
   - Unauthenticated `POST https://learn-mcp-step-21-staging.ikhansahab23.workers.dev/mcp` -> HTTP `401` with `WWW-Authenticate: Bearer`.
4. Run a smoke test in Claude and ChatGPT against staging covering KPIs, FEFO stock table, PO draft creation, manager approval, and destructive confirmation.

## 3. Production Gradual Rollout

For production releases (`learn-mcp-step-21`), prefer gradual traffic shifting with Wrangler versions before promoting to 100%:

1. Upload a new production version without shifting traffic:
   ```bash
   npx wrangler versions upload
   ```
2. Shift 10% of traffic to the new version ID alongside the current stable version ID:
   ```bash
   npx wrangler versions deploy <NEW_VERSION_ID>@10 <STABLE_VERSION_ID>@90 --yes
   ```
3. Monitor Cloudflare Workers Logs and Traces for 10 minutes (`outcome: "error"`, HTTP 5xx, Neon query duration).
4. Promote to 50%, then 100%:
   ```bash
   npx wrangler versions deploy <NEW_VERSION_ID>@100 --yes
   ```
5. Verify production endpoints:
   - `GET https://learn-mcp-step-21.ikhansahab23.workers.dev/health` -> HTTP `200`, `environment: "production"`, `databaseConfigured: true`.
   - Unauthenticated `POST https://learn-mcp-step-21.ikhansahab23.workers.dev/mcp` -> HTTP `401`.

## 4. One-Step Rollback Procedure

If error rates spike or a regression appears after production deployment:

1. Roll back immediately to the previous stable version:
   ```bash
   npx wrangler rollback --yes
   ```
2. Confirm recovery on `GET https://learn-mcp-step-21.ikhansahab23.workers.dev/health`.
3. Note: never run destructive SQL migrations (dropping columns or tables) in the same release as code changes; keep migrations backward-compatible so `wrangler rollback` always stays safe.

## 5. Optional Custom Domain Configuration

This deployment runs on `workers.dev` without a purchased custom domain. When attaching a client-owned domain (for example `inventory-mcp.stockroom.example`), add the following block to `wrangler.jsonc` and update `BETTER_AUTH_URL` to match:

```jsonc
"routes": [
  {
    "pattern": "inventory-mcp.stockroom.example",
    "custom_domain": true
  }
]
```

## 6. Workers Logs and Traces Triage

1. Capture the `X-Trace-Id` response header from any failing `/mcp` call.
2. In Cloudflare Dashboard -> Workers & Pages -> `learn-mcp-step-21` -> Logs / Traces, filter by `traceId == "<id>"` or `orgId == "<orgId>"`.
3. Inspect correlated spans (`db.neon.query`, `do.draft.add`, `workflow.po.start`, `workflow.po.approval`, `workflow.po.delivery`) and structured `mcp.tool.call` events (`tool`, `durationMs`, `outcome`, `errorCode`).
4. Cross-reference denied or error outcomes in Neon `public.tool_audit_logs` scoped to the affected `org_id`.
