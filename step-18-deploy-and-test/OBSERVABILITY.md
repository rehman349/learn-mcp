# Observability Guide (`learn-mcp-step-18`)

This document describes structured logging, trace correlation, custom spans, Cloudflare dashboard locations, and incident triage runbooks for the Stockroom remote MCP server (`learn-mcp-step-18` production and `learn-mcp-step-18-staging`).

## 1. Configuration

`wrangler.jsonc` enables Cloudflare Workers Observability at 100% sampling (`head_sampling_rate: 1`) for both persisted Workers Logs and Traces:

- `observability.enabled = true`
- `observability.logs.enabled = true`, `invocation_logs = true`, `persist = true`
- `observability.traces.enabled = true`, `persist = true`

Every `/mcp` response returns an `X-Trace-Id` header so clients, QA runs, and operators can correlate an end-user call directly with Cloudflare Logs and Traces.

## 2. Structured Log Schema

All logs are emitted as single-line JSON by `src/observability.ts` without secrets, tokens, SQL bind values, CSV payloads, or personal data (emails, phone numbers, and known environment secrets are redacted automatically).

### Tool Call Event (`mcp.tool.call`)

Emitted once per MCP tool invocation (including `ok`, `denied`, `error`, and `input_required`):

```json
{
  "level": "info",
  "event": "mcp.tool.call",
  "environment": "production",
  "releaseVersion": "1.0.0",
  "traceId": "trc_8a1b2c3d4e5f60718293a4b5c6d7e8f9",
  "tool": "list_orders",
  "orgId": "org_company_a",
  "userId": "usr_alice",
  "durationMs": 42,
  "outcome": "ok",
  "errorCode": null,
  "timestamp": "2026-12-03T14:00:00.000Z"
}
```

| Field | Type | Description |
| --- | --- | --- |
| `level` | `"info" \| "warn" \| "error"` | `info` for `ok`/`input_required`, `warn` for `denied`, `error` for `error` |
| `event` | `"mcp.tool.call"` | Constant discriminator for filtering tool calls in Workers Logs |
| `environment` | `"staging" \| "production"` | Deployment environment from `ENVIRONMENT` var |
| `releaseVersion` | `string` | Deployed release version from `RELEASE_VERSION` var |
| `traceId` | `string` | Request trace ID (`X-Trace-Id` header, `cf-ray`, or generated `trc_*`) |
| `tool` | `string` | Registered MCP tool name |
| `orgId` | `string` | Verified tenant organization ID from OAuth token + D1 membership |
| `userId` | `string` | Verified authenticated user ID |
| `durationMs` | `number` | End-to-end tool handler execution time in milliseconds |
| `outcome` | `"ok" \| "denied" \| "error" \| "input_required"` | Execution outcome |
| `errorCode` | `string \| null` | Machine-readable code (`FORBIDDEN_SCOPE`, `RATE_LIMIT_READ`, `RATE_LIMITED`, `FORBIDDEN`, `TOOL_ERROR`, `UNHANDLED_ERROR`, or `null`) |

### Custom Span Event (`mcp.trace.span`)

Emitted by `withTraceSpan(ctx, spanName, attrs, fn)` across every downstream boundary:

| Span Name | Source File | Purpose | Redacted Attributes |
| --- | --- | --- | --- |
| `db.neon.query` | `src/db.ts` | Individual SQL statements inside tenant RLS transactions | `operation`, `mode`, `tier`, `paramCount` |
| `kv.settings.get` | `src/sales.ts` | Tenant settings cache lookups in `TENANT_SETTINGS` KV | `scope` |
| `queue.produce` | `src/imports.ts`, `src/events.ts` | Enqueuing bulk import batches and domain events | `queue`, `importId` or `eventId`, `eventType`, `batchCount`, `totalRows` |
| `queue.consume` | `src/imports.ts`, `src/events.ts` | Consuming queue messages with runtime authority re-check | `queue`, `messageId`, `attempts`, `eventId`, `eventType` |
| `workflow.start` | `src/reports-workflow.ts` | Starting a `GenerateSalesReportWorkflow` instance | `workflow`, `runId`, `year`, `months` |
| `workflow.step` | `src/reports-workflow.ts` | Durable step execution inside the report workflow | `workflow`, `runId`, `stepName` |

## 3. Cross-Service Trace Correlation

`traceId` flows end-to-end across synchronous and asynchronous boundaries:

1. **Worker `/mcp` ingress (`src/index.ts`)**: Reads a safe `X-Trace-Id` header, falls back to `ray_<cf-ray>`, or generates `trc_<uuid>`. Stores `{ traceId, orgId, userId }` in `AsyncLocalStorage` and echoes `X-Trace-Id` on the response.
2. **Neon Postgres (`src/db.ts`)**: Every `tx.query` inside `forTenant` inherits `traceId` from `AsyncLocalStorage` and emits `db.neon.query` spans.
3. **Cloudflare Queues (`src/imports.ts`, `src/events.ts`)**: Producers write `traceId` into `TenantEnvelope.requestId`. Queue consumers restore `AsyncLocalStorage` from `message.body.requestId`, linking `queue.consume` and subsequent `db.neon.query` spans to the originating `/mcp` call.
4. **Cloudflare Workflows (`src/reports-workflow.ts`)**: `startSalesReport` passes `traceId` into `workflow.create({ params: { requestId: traceId, ... } })`. Each `workflow.step` restores `AsyncLocalStorage` with `params.requestId`, correlating multi-page scans and approval publication with the original tool call.

## 4. Where to Look in the Cloudflare Dashboard

Navigate to **Workers & Pages -> `learn-mcp-step-18` (or `learn-mcp-step-18-staging`) -> Observability**:

1. **Workers Logs (`Observability -> Logs`)**:
   - Filter by `event == "mcp.tool.call"` to inspect all tool invocations.
   - Filter by `traceId == "<id>"` to reconstruct the full timeline (tool call + `db.neon.query` + `queue.*` + `workflow.*`).
   - Filter by `outcome != "ok"` or `level == "error"` to surface failures and authorization denials.
   - Filter by `orgId == "<org>"` to isolate one company's activity.
2. **Workers Traces (`Observability -> Traces`)**:
   - Inspect request waterfalls across Worker fetch, D1 (`AUTH_DB`), KV (`TENANT_SETTINGS`), Durable Objects (`UserState`), Queue producers/consumers, and Workflow invocations.
3. **Metrics & Analytics (`Metrics` tab)**:
   - Monitor request volume, 4xx/5xx error rates, CPU time (P50/P99), Durable Object invocations, Queue backlog/DLQ depth (`order-imports-step-18-prod-dlq`, `domain-events-step-18-prod-dlq`, and `-staging-dlq`), and Workflow run outcomes.

## 5. Incident Triage Runbooks

### Runbook A: A Tool Call Fails or Returns Unexpected Errors
1. Capture the `X-Trace-Id` response header (or filter Workers Logs by `event == "mcp.tool.call"` and `tool == "<toolName>"` and `outcome == "error"`).
2. Filter all logs by that `traceId` to inspect nested `db.neon.query` spans.
3. Check `errorCode`:
   - `FORBIDDEN_SCOPE`: OAuth token lacks the required scope in `TOOL_SECURITY_POLICY`; re-authorize the client with the needed scope.
   - `RATE_LIMIT_READ` / `RATE_LIMITED`: Caller hit per-user Durable Object rate limits; wait until `resetAt`.
   - `TOOL_ERROR` with `db.neon.query` `status == "error"`: Check Neon connectivity, `stockroom_app` role permissions, or missing migrations.
   - `UNHANDLED_ERROR`: Inspect Cloudflare Traces for the exact failing subrequest or exception stack.
4. Cross-check `list_audit_logs` (or `public.tool_audit_logs` in Neon) for persisted tenant audit records.

### Runbook B: A Bulk Import or Domain Event Queue Job Fails or Stalls
1. Filter Workers Logs by `event == "mcp.trace.span"` and `span == "queue.produce"` with `attributes.importId` (or `attributes.eventId`) to obtain the `traceId`.
2. Filter by that `traceId` and check `span == "queue.consume"`:
   - If `queue.consume` is absent, check Cloudflare **Queues -> `order-imports-step-18-prod`** (or `domain-events-step-18-prod` / `-staging`) consumer health and backlog.
   - If messages retried 3 times and landed in `order-imports-step-18-prod-dlq` or `domain-events-step-18-prod-dlq`, inspect `queue_message_transient_error_retried` logs for Neon transient failures or revoked membership (`status == "refused"`).
3. Verify idempotency before replaying DLQ messages: `order_import_rows` (`ON CONFLICT (org_id, import_id, row_number)`) and `domain_events` (`ON CONFLICT (org_id, event_id)`) safely ignore duplicates.

### Runbook C: A Sales Report Workflow Fails or Hangs in `awaiting_approval` / `input_required`
1. Call `get_report_status` (or MCP `tasks/get`) with the `runId` to inspect `status`, `currentStep`, `refusalReason`, and `errorMessage`.
2. Filter Workers Logs by `attributes.runId == "<runId>"` and `span == "workflow.step"` to locate the last executed durable step and its `durationMs` / `status`.
3. Open Cloudflare **Workflows -> `generate-sales-report-step-18-prod`** (or `-staging`) and inspect the instance by ID (`runId`):
   - `input_required`: Multi-year report (>12 months) is waiting for user confirmation via `tasks/update`.
   - `awaiting_approval`: Report completed aggregation and requires a company admin/owner to call `approve_report`.
   - `refused`: Initiator or approver lost company membership or admin role mid-run (expected authority enforcement).

### Runbook D: Tenant Isolation or Authorization Check Fails
1. Filter Workers Logs by `event == "mcp.tool.call"` and `outcome == "denied"`.
2. Check whether `errorCode` is `FORBIDDEN_SCOPE` (missing OAuth scope) or `FORBIDDEN` (role check, removed member, or mismatched sealed confirmation `requestState`).
3. Verify the caller's active membership and role in `AUTH_DB` (`learn-mcp-step-13-auth`) and confirm the JWT `iss` and `aud` match `https://learn-mcp-step-18.ikhansahab23.workers.dev` (or staging URL) and `/mcp`.
4. If cross-tenant data exposure is ever suspected, immediately run `npm run test:workers` (including `tests/tenancy/mcp-isolation.spec.ts` and `tests/observability/mcp-integration-observability.spec.ts`) and audit Neon Forced RLS policies via `describe_schema`.
