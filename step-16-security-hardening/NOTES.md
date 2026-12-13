https://learn-mcp-step-16.ikhansahab23.workers.dev/mcp

# Step 16: Security Hardening (`learn-mcp-step-16`)

## Done when

- Deployed `learn-mcp-step-16` with stateless `/mcp` (`createMcpHandler`), SQLite `UserState` DO, KV `TENANT_SETTINGS_STEP_16`, Workflow `generate-sales-report-step-16`, Queues `order-imports-step-16` (+ DLQ) and `domain-events-step-16` (+ DLQ), and reused D1 `learn-mcp-step-13-auth` (10/10 Cloudflare Free D1 quota full; per-Worker `iss`/`aud` isolation enforced).
- Applied Neon migration `0015_tool_audit_logs.sql` (`public.tool_audit_logs` with Forced RLS, composite PK `(org_id, audit_id)`, append-only `SELECT, INSERT` grants for `stockroom_app`, `REVOKE TRUNCATE`) + `setup-app-role` across `neondb` and `stockroom_enterprise` on both `step-16` and `dev`.
- Uploaded all 6 encrypted Worker secrets (`DATABASE_SHARED_URL`, `DATABASE_ENTERPRISE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `EMBED_ADMIN_TOKEN`, `CONFIRMATION_HMAC_SECRET`).
- Wrote full ranked threat model, controls, secret rotation runbook, and test mapping in [SECURITY.md](./SECURITY.md).
- Verified `wrangler types`, `tsc`, full Worker test suite (including `tests/security/security-hardening.spec.ts`), and live `/health` (200) + unauthenticated `/mcp` (401).

## Key Security Fixes

- **Token & Scope Enforcement (`src/security.ts`, `src/auth.ts`, `src/index.ts`):** Independent `verifyTokenClaimsStrict` check on every `/mcp` request enforcing exact `iss`, exact `aud` (`${origin}/mcp`), and `exp` (401 on failure); zero token passthrough; per-tool OAuth scopes (`orders:read`, `orders:write`, `orders:cancel`, `reports:read`, `reports:write`, `reports:approve`, `policies:read`, `policies:write`, `events:read`) returning `403 Forbidden` when missing.
- **Destructive Action Confirmation (`cancel_order`):** Requires `orders:cancel` scope + admin/owner role; first call returns `input_required` form-mode elicitation requiring exact typed `orderId` (never passwords/tokens/payment details) plus an HMAC-SHA256 sealed `requestState` / `confirmationToken` (5-minute expiry, bound to `orgId`, `userId`, `toolName`, `argsHash`, `confirmPhrase`). Refuses tampered, expired, changed-arg, or cross-company retries.
- **Untrusted Output, Runtime Authority & Validation:** Explicit `untrustedData: true` + `dataPolicy` markers and `<untrusted_data>` delimiters on DB/draft/order/event text; zero `dangerouslySetInnerHTML`/`innerHTML`/`eval` in widgets; `.strict()` Zod bounds; mid-run D1 membership/role re-checks in background consumers/workflows/tasks/events + `SERVICE_MAINTENANCE_IDENTITY` for non-user maintenance.
- **Secret Redaction, Rate Limits & Audit Log:** `redactSecrets` applied across errors and logs; per-user sliding-window read (`60/min`) and write (`20/min`) rate limits in `UserState` DO; append-only `public.tool_audit_logs` recording `(user_id, tool_name, outcome, error_code, created_at)` with zero secrets or PII.

## Client Verification Scenarios (Claude & ChatGPT)

1. Connect `https://learn-mcp-step-16.ikhansahab23.workers.dev/mcp` in Claude (claude.ai / Claude Desktop) and ChatGPT (custom MCP server) and sign in via OAuth.
2. Verify normal reads (`list_orders`, `get_company_settings`), a refused request (missing scope, cross-tenant guessed ID, or unauthenticated 401), and a safe untrusted-note check (`add_to_draft` with an injected instruction followed by `view_draft` showing `<untrusted_data>` and zero writes).
3. Test `cancel_order` first call (`input_required` form elicitation / `confirmationToken`) and retry with typed `confirmOrderId` + `confirmationToken`.


## Client Verification & Infrastructure Notes

- **Client status:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).
- **Shared D1 and Neon connection:** Due to the Cloudflare Free plan's 10-D1 limit and 10-Hyperdrive limit, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets.

## Reflection

- **What I learned:** Treating OAuth scopes, HMAC-sealed destructive confirmations, `<untrusted_data>` delimiters, and append-only audit logs as server-side invariants keeps security enforceable regardless of how a model phrases a call.
- **What was hard and how I got past it:** Sealing `cancel_order` confirmations so tampered, expired, or cross-company retries fail closed took careful binding of `orgId`, `userId`, `toolName`, and argument hashes, which I verified end to end in `tests/security/security-hardening.spec.ts`.
- **What I will learn next on my own:** Deeper threat modeling for multi-tenant MCP extensions and automated red-team prompt-injection suites in CI.
