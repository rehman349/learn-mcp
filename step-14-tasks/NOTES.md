https://learn-mcp-step-14.ikhansahab23.workers.dev/mcp

## Done When

Done when `generate_sales_report` exposes the Step 13 Cloudflare Workflow through the MCP Tasks extension (`io.modelcontextprotocol/tasks`: `tasks/list`, `tasks/get`, `tasks/result`, `tasks/update`, `tasks/cancel`) with `input_required` large-report confirmation, runtime authority revocation cancellation, cross-tenant refusal, a self-contained `TaskStatus` React widget, Step 13 fallback tools, passing tests, and a verified live deployment.

## What This Step Taught Me

- Exposing a Cloudflare Workflow through the MCP Tasks extension turns custom start/poll tools into a standard protocol surface while keeping `/mcp` strictly stateless (`createMcpHandler`). Because every task handle (`TSK-...`) maps 1:1 to a Cloudflare Workflow instance ID and a tenant-scoped `public.sales_reports` row under Forced RLS, any Worker isolate can answer `tasks/get`, `tasks/result`, `tasks/update`, and `tasks/cancel` without holding memory between requests.
- Registering extension JSON-RPC handlers (`tasks/list`, `tasks/get`, `tasks/result`, `tasks/update`, `tasks/cancel`) with the 3-argument custom-schema form of `server.server.setRequestHandler(...)` in `@modelcontextprotocol/server` v2.4.0 allows the server to serve Tasks cleanly across both `2025-11-25` and `2026-07-28` wire eras without hitting era-registry rejections, while keeping `Cache-Control: private, no-store` and `cacheScope: "private"` on every tenant-dependent response.
- Pausing a multi-year report (`months > 12`) in `input_required` requires runtime authority re-verification at two layers: when `tasks/update` receives confirmation and inside the Workflow's `verify-confirmation-and-authority` step right after `step.waitForEvent`. Re-checking Better Auth D1 live guarantees that if the initiating user is removed from the company while the task waits, the task is cancelled and terminated instead of scanning orders.
- Adding pre-transaction transient socket retry (`connectAndBeginWithRetry` with `client.on("error", () => {})` before any tenant SQL runs) protects direct Neon `-pooler` connections from cross-region `ECONNRESET` and cold-start timeouts without ever duplicating a transaction.

## MCP Tasks Lifecycle and Architecture

### 1. Task States Mapped from `public.sales_reports`

| `sales_reports.status` | MCP Task `status` | Meaning |
| --- | --- | --- |
| `queued`, `running` | `working` | Workflow instance `generate-sales-report-step-14` is actively executing steps (`0%` -> `10%` -> `20%` -> `35%` -> `40-75%`). |
| `input_required` | `input_required` | Report spans more than 12 months (`months > 12`); Workflow is durably paused on `step.waitForEvent("wait-for-size-confirmation")` (`25%`) with a structured form in `input_request_json`. |
| `awaiting_approval`, `published` | `completed` | Report aggregation finished (`90%` awaiting admin approval via `approve_report`, or `100%` published). `approvalStatus` exposes Step 13 governance state while `tasks/result` returns the finished report immediately. |
| `cancelled` | `cancelled` | User cancelled via `tasks/cancel` (which calls `instance.terminate()`), declined confirmation in `tasks/update`, timed out in `input_required`, or lost company membership while waiting. |
| `refused`, `failed` | `failed` | Starter lost membership before initialization, manager approval expired or was refused on runtime admin demotion, or a step exhausted retries. |

### 2. Task Handle to Workflow Mapping

- Calling `generate_sales_report` enforces the `UserState` Durable Object write rate limit (20/min), inserts a `sales_reports` row inside `forTenant` with `idPrefix = "TSK"`, creates a Cloudflare Workflow instance on `SALES_REPORT_WORKFLOW` (`generate-sales-report-step-14`) with `id: runId` and the Step 07 `TenantEnvelope` (`orgId`, `userId`, `requestId`), and immediately returns the task handle plus `TaskStatus` widget structured content.
- `tasks/list` returns paginated company tasks strictly inside `forTenant` with tenant-bound cursors and `cacheScope: "private"`.
- `tasks/get` verifies active D1 membership and tenant ownership in Neon, combines persisted progress with `env.SALES_REPORT_WORKFLOW.get(taskId).status()`, and returns identical `Task "<id>" was not found for your company.` errors for missing or cross-tenant task IDs.
- `tasks/result` returns a `CallToolResult` with structured `TaskStatus` widget content and `_meta["io.modelcontextprotocol/related-task"]` once completed.
- `tasks/update` enforces company ownership, starter identity (`started_by_user_id === tenant.userId`), `input_required` state, and live D1 membership. If the starter was removed from the company while waiting, `tasks/update` terminates the Workflow (`instance.terminate()`) and marks the row `cancelled` without sending the resume event; the Workflow's `verify-confirmation-and-authority` step performs the same live D1 check before resuming order scans.
- `tasks/cancel` verifies company ownership, rejects already-terminal `published`/`refused`/`failed` tasks to preserve audit integrity, calls `instance.terminate()`, and records `status = 'cancelled'`, `cancelled_at`, and `cancellation_reason` inside `forTenant`.

### 3. Step 13 Fallback Tools and `TaskStatus` Widget

- `start_sales_report`, `get_report_status`, and `approve_report` remain fully operational for clients without native Tasks support.
- Both `generate_sales_report` and `get_report_status` link to the self-contained React widget `ui://stockroom/task-status.html` (`widgets/src/TaskStatus.tsx`), which adapts to host light/dark themes, renders animated progress (`0-100%`), shows `input_required` confirmation details, displays completed KPIs and top breakdowns, surfaces cancellation/refusal reasons safely with zero `dangerouslySetInnerHTML`, and provides a `Refresh Status` button calling `get_report_status` via `app.callServerTool`.

## Client Support Matrix and MCP Inspector Verification

- **Claude (`claude.ai` and Claude Code):** Per the MCP Extensions Client Support Matrix (`https://modelcontextprotocol.io/extensions/client-matrix`), Tasks (`io.modelcontextprotocol/tasks`) reached General Availability on November 24, 2026 for Claude Pro, Max, and Ultra plans and is rolling out to Team and Enterprise. On plans or surfaces without native Tasks polling, `start_sales_report`, `get_report_status`, and `approve_report` provide full fallback coverage alongside the `TaskStatus` widget.
- **ChatGPT (Custom MCP Server):** Custom MCP servers connect over Streamable HTTP with OAuth 2.1 + RFC 9728 discovery and render standard MCP Apps widgets (`ui://stockroom/task-status.html`); where native `tasks/*` JSON-RPC polling is not yet enabled, ChatGPT uses `generate_sales_report` / `start_sales_report`, `get_report_status`, and `approve_report` seamlessly.
- **MCP Inspector Verification Steps:**
  1. Connect MCP Inspector (Streamable HTTP) to `https://learn-mcp-step-14.ikhansahab23.workers.dev/mcp` and complete OAuth sign-in.
  2. Confirm `initialize` / `server/discover` advertises `capabilities.extensions["io.modelcontextprotocol/tasks"]` and `capabilities.tasks`.
  3. Call `generate_sales_report` with `{ "year": 2025, "months": 18 }` to obtain `taskId` (`TSK-...`).
  4. Send `tasks/get` with `{ "taskId": "<taskId>" }` (header `Mcp-Name: <taskId>` on `2026-07-28`) and observe progression `working (0% -> 20%)` -> `input_required (25%)` with the 18-month confirmation schema.
  5. Send `tasks/update` with `{ "taskId": "<taskId>", "input": { "confirm": true } }` to resume or `{ "confirm": false }` / `tasks/cancel` to cancel and terminate the Workflow.
  6. Once completed, send `tasks/result` with `{ "taskId": "<taskId>" }` and inspect the `TaskStatus` widget resource `ui://stockroom/task-status.html`.

## Zero-Extra-Cost Infrastructure Notes

- **Fresh Neon Project (`stockroom-mcp-2`):** Steps 14+ run on free Neon project `stockroom-mcp-2` (`step-14` prod branch and `dev` branch, each with both `neondb` and `stockroom_enterprise` migrated through `0001..0013` and hardened with `stockroom_app` `NOBYPASSRLS` + `TRUNCATE` revoked), leaving Steps 06-13 branches completely untouched.
- **Option A Worker Secrets (Cloudflare Free 10-Hyperdrive Cap):** Because Cloudflare Free caps Hyperdrive at 10 configurations (allocated across Steps 06-11), `learn-mcp-step-14` connects via encrypted Worker secrets `DATABASE_SHARED_URL` and `DATABASE_ENTERPRISE_URL` pointing to `stockroom-mcp-2`'s `stockroom_app` `-pooler` endpoints with zero query caching.
- **Auth D1 Reuse (Cloudflare Free 10-D1 Cap):** Cloudflare Free caps D1 at 10 databases (allocated across Steps 04-13). To keep Steps 04-13 live and untouched at $0 cost, `learn-mcp-step-14` binds `learn-mcp-step-13-auth` (`0001_better_auth.sql` schema is identical) with matching `BETTER_AUTH_SECRET` for JWKS compatibility while keeping `BETTER_AUTH_URL` (`https://learn-mcp-step-14.ikhansahab23.workers.dev`), OAuth `iss`, and `aud` (`https://learn-mcp-step-14.ikhansahab23.workers.dev/mcp`) strictly isolated per Worker. KV (`TENANT_SETTINGS_STEP_14`), Queues (`order-imports-step-14`, `order-imports-step-14-dlq`), Workflow (`generate-sales-report-step-14`), and SQLite Durable Object (`UserState`) are all freshly isolated for Step 14.

## Dr. Gilsdorf Self-Grade

| Area | Score | Evidence |
| --- | --- | --- |
| **Correctness** | **9.7 / 10** | `npm run build:widgets` builds 4 self-contained widgets (`task-status.html` 542.15 KB); `npm run typecheck` passes with 0 errors; 31/31 Workers runtime tests pass (including 5 new MCP Tasks tests in `tests/tasks/mcp-tasks.spec.ts`); 3/3 live Neon dual-database tests pass across `neondb` and `stockroom_enterprise`; 12/12 `eval:retrieval:ci` pass (100% top-3, 100% abstention); live production smoke test verified `/health`, 401 + RFC 9728, `generate_sales_report` (18 months) -> `tasks/get` (`0% -> 20% -> 25% input_required`) -> `tasks/cancel` (`terminated=true`) with full cleanup. |
| **Security & Tenant Isolation** | **9.8 / 10** | Every business query runs inside `forTenant` with `set_config('app.tenant_id', $1, true)` and Forced RLS (`stockroom_app`, `NOBYPASSRLS`, `TRUNCATE` revoked on both roles). Cross-tenant `tasks/get`, `tasks/result`, `tasks/update`, and `tasks/cancel` return identical not-found errors with zero data leaked. `tasks/update` enforces starter identity and live D1 membership before sending events, and `verify-confirmation-and-authority` re-checks D1 live inside the Workflow, cancelling instead of continuing when the user is removed in `input_required`. Round-1 refinement protected terminal `published`/`refused`/`failed` rows from being overwritten by `tasks/cancel`. Zero secrets in tracked files. |
| **Clarity** | **9.6 / 10** | Clean modular separation across `src/reports-workflow.ts`, `src/tasks.ts`, `widgets/src/TaskStatus.tsx`, and `db/migrations/0013_sales_report_tasks.sql`; strict TypeScript with zero `any` hacks, zero inline comments, zero emojis, and zero modifications to bootcamp-owned files. |

### Client Verification Status

- `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Reflection

- **What I learned:** Wrapping `GenerateSalesReportWorkflow` behind the MCP Tasks protocol (`tasks/get`, `tasks/result`, `tasks/update`, `tasks/cancel`) lets clients poll progress, pause in `input_required` for multi-year confirmations, and cancel running jobs cleanly.
- **What was hard and how I got past it:** Stopping `tasks/cancel` from overwriting terminal `published`/`refused`/`failed` states and preventing cross-tenant status leaks required strict state-transition guards and identical not-found responses tested in `tests/tasks/mcp-tasks.spec.ts`.
- **What I will learn next on my own:** Adapting MCP Task progress polling and `input_required` flows as Claude and ChatGPT roll out native task UI components.
