# Stockroom Inventory — Security Threat Model and Controls

## Ranked Threat Model

| Rank | Threat | Impact | Control Implemented | Verification Test |
| --- | --- | --- | --- | --- |
| 1 | Cross-tenant data exposure across distributors (products, FEFO batches, suppliers, POs, DO drafts, or playbooks) | Critical: competitor sees stock valuation, supplier pricing, and reorder playbooks | Single verified `TenantContext` resolved from OAuth token + live D1 membership (`src/tenant.ts`). Zero tools accept `orgId` or `userId`. All 8 Neon tables enforce `ENABLE` + `FORCE ROW LEVEL SECURITY` on `current_setting('app.tenant_id', true)` set per transaction via `forTenant` (`src/db.ts`), using `NOBYPASSRLS` role `stockroom_app` with `TRUNCATE` revoked. Durable Object keys use `org:<orgId>:user:<userId>`. Skills extension returns `cacheScope: "private"` and scopes tenant URIs to `ctx.orgId`. | `inventory-capstone.spec.ts` Test 2, Test 7, Test 9 |
| 2 | Unauthorized destructive actions (accidental or malicious PO cancellation or expired-batch write-off) | High: supplier order voided or inventory value zeroed without sign-off | Manager-only RBAC gate (`owner`/`admin` -> `manager`) plus stateless form-mode elicitation (`status: "input_required"`) with HMAC-SHA256 `requestState` bound to `(orgId, userId, toolName, canonicalArgs, confirmPhrase, exp)` and 5-minute TTL (`src/security.ts`), plus two-call fallback for clients without elicitation. | `inventory-capstone.spec.ts` Test 4, Test 5 |
| 3 | Mid-run privilege escalation or stale role in durable PO approvals | High: a manager demoted or removed after PO submission still approves spend | `PoApprovalWorkflow` re-queries Better Auth D1 (`lookupActiveMembership`) immediately before marking a PO `sent` and again before recording delivery stock batches (`src/po-workflow.ts`). Demoted or removed users are refused and the PO is marked `refused`. | `inventory-capstone.spec.ts` Test 8 |
| 4 | Indirect prompt injection inside supplier notes or purchase order notes | High: attacker-controlled text tricks the model into calling write/cancel tools | All free-text database fields (`suppliers.notes`, `purchase_orders.notes`) are returned wrapped in `<untrusted_data policy="...">...</untrusted_data>` with `structuredContent.untrustedData = true` (`src/security.ts`). Read tools run in `BEGIN TRANSACTION READ ONLY` transactions and write/destructive tools require explicit manager authorization and sealed confirmation. | `inventory-capstone.spec.ts` Test 6 |
| 5 | Token confusion, wrong audience, or expired JWT replay | High: token issued for another service accepted on `/mcp` | `verifyTokenClaimsStrict` validates exact `iss`, `aud` matching `<origin>/mcp`, non-empty `sub`, and `exp > now` (`src/security.ts`). Unauthenticated `/mcp` requests return `401` with RFC 9728 `WWW-Authenticate` metadata header. | `inventory-capstone.spec.ts` Test 1, Test 3 |
| 6 | Secret leakage in error messages, tool outputs, or structured logs | Medium: Neon credentials or HMAC keys exposed to clients or log aggregators | `redactSecrets` strips connection string credentials, Bearer tokens, and known Worker secrets (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`) from every error message and structured JSON log entry (`src/security.ts`, `src/observability.ts`). | `inventory-capstone.spec.ts` Test 6, Test 10 |
| 7 | Per-user tool flooding or runaway automation loops | Medium: excessive Neon queries or PO spam | `PurchaseOrderDraft` SQLite Durable Object enforces atomic per-user sliding-window limits (60 read calls/min, 20 write calls/min) before database access (`src/po-draft-do.ts`). | `src/po-draft-do.ts` + `src/index.ts` wrapper |
| 8 | Cross-site scripting (XSS) or data exfiltration from MCP App widgets | Medium: malicious SKU name or supplier note executes script in client iframe | Zero `dangerouslySetInnerHTML` enforced at widget build time (`scripts/build-widgets.ts`). All database strings render as plain React text nodes. Strict CSP sets empty `connectDomains`, `resourceDomains`, `frameDomains`, and `baseUriDomains`. Zero `window.openai` calls and zero external URLs. | `scripts/build-widgets.ts` + `inventory-capstone.spec.ts` Test 10 |

## Secret Rotation Procedure

All runtime secrets are stored strictly as encrypted Cloudflare Worker secrets (never in `wrangler.jsonc` or Git). Staging (`learn-mcp-step-21-staging`) and production (`learn-mcp-step-21`) maintain independent secret sets.

1. **`CONFIRMATION_HMAC_SECRET` (32-byte random hex)**
   - Generate a fresh 32-byte hex secret locally.
   - Upload via `wrangler secret put CONFIRMATION_HMAC_SECRET` (staging first, then production).
   - Impact: any in-flight 5-minute confirmation prompts expire cleanly and the user retries the confirmation step once.
2. **`DATABASE_URL` (`stockroom_app` Neon `-pooler` role password)**
   - Rotate the `stockroom_app` role password in Neon (`ALTER ROLE stockroom_app WITH PASSWORD '...'`) on the staging branch first, update `DATABASE_URL` via `wrangler secret put DATABASE_URL --env staging`, and verify `GET /health` + `list_stock_levels`.
   - Repeat for the production Neon branch and production Worker (`wrangler secret put DATABASE_URL`).
3. **`BETTER_AUTH_SECRET` (32-byte random hex)**
   - Generate a fresh 32-byte hex secret.
   - Upload via `wrangler secret put BETTER_AUTH_SECRET` (staging first, then production).
   - Impact: existing OAuth sessions require re-authentication on next login; JWKS keys in D1 continue signing smoothly.
4. **Incident Compromise Response**
   - Immediately rotate all three secrets above, revoke active Better Auth sessions in D1 (`DELETE FROM session`), and inspect `public.tool_audit_logs` plus Cloudflare Workers Logs filtered by `orgId` and `traceId`.
