https://learn-mcp-step-13.ikhansahab23.workers.dev/mcp

# Step 13 Notes: Durable Jobs with Cloudflare Workflows

## Done when

Done when `start_sales_report` launches a tenant-scoped `GenerateSalesReportWorkflow` reading a year of Neon sales in deterministic pages, saving an `awaiting_approval` summary under Forced RLS, pausing for manager approval via `step.waitForEvent`, re-checking approver admin role and starter membership live in Better Auth D1 before publishing, refusing publication if either loses authority, and passing all workflow, retry, sleep, tenant-isolation, and regression tests locally and on the live Worker.

## What this step taught me

1. Long, multi-stage business jobs such as a year-end sales report cannot run inside a single synchronous MCP tool call because Worker isolates have strict per-request CPU budgets, crashes lose in-memory progress, and waiting hours for a manager's approval is impossible inside an HTTP request. Binding a Cloudflare Workflow (`GenerateSalesReportWorkflow`) directly inside the MCP Worker lets `start_sales_report` return a `runId` immediately while Cloudflare executes and checkpoints each stage durably.
2. Splitting Neon reads into keyset-paginated steps (`fetch-orders-page-0`, `fetch-orders-page-1`, ...) of 50 orders ordered deterministically by `(order_date ASC, order_id ASC)` and returning only compact page aggregates keeps every persisted step payload well below Workflows' 1 MiB step-result limit and 10 ms per-step CPU budget.
3. Because a Workflow can sit in `step.waitForEvent` for hours before a manager clicks approve, runtime authority must be re-verified right before the consequential publish write. Querying Better Auth D1 inside `verify-authority-and-publish` for both the approver's current `owner`/`admin` role and the starter's active membership guarantees that a demoted manager or removed employee can never publish a report.
4. Every durable step must be idempotent so automatic retries or step replays never corrupt state or duplicate rows. Combining deterministic read queries with `ON CONFLICT (org_id, run_id) DO UPDATE`, terminal-state guards (`status IN ('published', 'refused')`), and `published_at = COALESCE(published_at, NOW())` ensures retrying any step produces the exact same database row and timestamp.
5. Separating Cloudflare resources per step keeps earlier graded deployments untouched: Step 13 provisions its own D1 (`learn-mcp-step-13-auth`), KV (`TENANT_SETTINGS_STEP_13`), and queues (`order-imports-step-13` and `order-imports-step-13-dlq`) so its queue consumer never competes with Step 12's `order-imports` consumer, and uses Option A encrypted Worker secrets (`DATABASE_SHARED_URL` and `DATABASE_ENTERPRISE_URL`) pointing to Step 13's `stockroom_app` (`NOBYPASSRLS`) Neon `-pooler` URLs with zero query caching because Cloudflare Free accounts cap Hyperdrive configurations at 10 (fully occupied by Steps 06 through 11).

## Cloudflare Workflows in Plain Words

- **Durable execution:** Instead of running a job inside a single ephemeral HTTP request where a crash or deploy restarts everything from zero, Cloudflare Workflows runs the job as a sequence of checkpointed steps. Once a step completes, its return value is persisted; if a later step fails or the Worker redeploys, the Workflow resumes from the exact failed or pending step without re-running finished steps.
- **Named steps (`step.do`):** Each unit of work is wrapped in `await step.do("<name>", { retries }, callback)`. Naming every step clearly (`verify-starter-and-init`, `fetch-orders-page-0`, `compute-and-save-report`, `verify-authority-and-publish`) gives Cloudflare a stable checkpoint key and produces a readable step-by-step timeline in the dashboard.
- **Why every step in `src/reports-workflow.ts` is idempotent:**
  - `verify-starter-and-init`: reads D1 membership and tenant routing, then upserts `public.sales_reports` with `ON CONFLICT (org_id, run_id) DO UPDATE` while preserving any terminal `published` or `refused` status.
  - `fetch-orders-page-<pageIndex>`: pure read-only transaction (`SET LOCAL TRANSACTION READ ONLY`) with deterministic keyset cursor `(order_date ASC, order_id ASC)` and zero side effects; re-running yields the identical `SalesReportPageAggregate`.
  - `compute-and-save-report`: pure merge of page aggregates followed by an `ON CONFLICT (org_id, run_id) DO UPDATE` upsert guarded against overwriting terminal states; running twice writes one row with identical `summary_json` and `orders_scanned`.
  - `mark-approval-timed-out`: conditional `UPDATE` setting `status = 'refused'` and `current_step = 'expired'` only if the row is not already `published`.
  - `verify-authority-and-publish`: re-checks live D1 membership and role, then either sets `status = 'refused'` with `published_at = NULL` or sets `status = 'published'` with `published_at = COALESCE(published_at, NOW())` so a retry preserves the original publication timestamp.
  - `record-workflow-failure`: conditional `UPDATE` recording `status = 'failed'` and `error_message` only if the row has not already reached a terminal `published` or `refused` state.
- **Retries:** Each `step.do` uses `{ retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } }`. Transient Neon network drops or compute wake-ups automatically retry after 2s, 4s, and 8s without losing earlier completed pages.
- **Sleeping (`step.sleep`):** When `pauseSeconds > 0` (1 to 60 seconds), the Workflow calls `await step.sleep("pre-approval-pause", "<n> seconds")`. While sleeping, the instance is hibernated with zero CPU usage and wakes automatically when the timer expires.
- **Waiting for human approval (`step.waitForEvent`) and what happens while waiting:** After saving the draft summary, the Workflow calls `step.waitForEvent("wait-for-manager-approval", { type: "report-approval", timeout: "24 hours" })`. While waiting, the Worker isolate is NOT kept running in memory and consumes zero CPU; Cloudflare persists the Workflow's execution state and hibernates the instance until `approve_report` calls `instance.sendEvent({ type: "report-approval", payload })` or the 24-hour timeout expires (in which case `mark-approval-timed-out` marks the report `refused` with `current_step = 'expired'`).
- **Workflow vs Queue (Step 12) vs Durable Object (Step 11):**
  - **Durable Object (Step 11):** Small, strongly consistent per-user or per-company state (draft orders, 20 writes/min rate limits, 24-hour expiration alarms). Not a multi-step job runner or business database.
  - **Queue (Step 12):** High-throughput fan-out of many independent pieces of background work processed in parallel batches with at-least-once delivery and a dead-letter queue (bulk CSV order imports).
  - **Workflow (Step 13):** One logical job with ordered stages, per-step state persistence, automatic step retries, durable timers (`step.sleep`), human-in-the-loop waits (`step.waitForEvent`), and step-level status tracking (year-end sales reports and Step 14 MCP Tasks).
- **Cloudflare Workflows Free plan limits and pricing:**
  - Included in the Workers Free plan ($0/month): up to 100,000 Worker requests/day (each step execution counts as a sub-invocation), 10 ms CPU time per step, up to 1,024 steps per Workflow instance, 1 MiB maximum persisted payload per step return value, up to 100 concurrent running Workflow instances on Free (4,500 on Paid), and sleep/event wait durations up to 1 year. Keeping each page to 50 orders and returning only compact aggregates keeps every run well inside all Free-tier bounds.

## Architecture Note: Option A Secrets and Isolated Step 13 Queues

- **Database connectivity (Option A):** Cloudflare Free accounts limit Hyperdrive configurations to 10 per account, and Steps 06 through 11 occupy all 10 slots so earlier graded deployments remain online. Step 13 stores encrypted Cloudflare Worker secrets `DATABASE_SHARED_URL` and `DATABASE_ENTERPRISE_URL` pointing to Step 13's `stockroom_app` (`NOBYPASSRLS`) Neon `-pooler` URLs (`neondb` and `stockroom_enterprise`, zero query caching), keeping full dual-database routing and Forced RLS intact without modifying Steps 06 through 12.
- **Queue isolation:** Step 13 binds `ORDER_IMPORTS_QUEUE` to isolated queues `order-imports-step-13` and `order-imports-step-13-dlq` so `learn-mcp-step-13` never conflicts with `learn-mcp-step-12`'s consumer on `order-imports`.

## Watching Workflow Runs and Verifying Failed-Step Retries

- **Where to watch runs in the Cloudflare Dashboard:**
  1. Open the Cloudflare Dashboard and select your account.
  2. Navigate to **Workers & Pages** -> **Workflows** -> **`generate-sales-report`**.
  3. Open the **Instances** tab to see every `RPT-...` run ID, its live status (`running`, `waiting`, `complete`, `errored`), and click any instance to inspect its step-by-step timeline (`verify-starter-and-init`, `fetch-orders-page-0`, `compute-and-save-report`, optional `pre-approval-pause`, `wait-for-manager-approval`, `verify-authority-and-publish`), persisted step outputs, and retry attempts.
  4. You can also inspect runs from the CLI with `npx wrangler workflows instances list generate-sales-report` and `npx wrangler workflows instances describe generate-sales-report <runId>`.
- **How to verify that a failed step is retried:**
  - **Automated proof (no code edit required):** Run `npx vitest run tests/workflows/sales-report.spec.ts` and inspect the `"retries transient step failures cleanly and guarantees idempotent compute/publish steps"` test, which injects a transient failure on attempt 1 of both `fetch-orders-page-0` and `compute-and-save-report` and asserts `stepAttempts === 2`, accurate aggregated totals, and zero duplicate rows in `sales_reports`.
  - **Live dashboard drill (optional):** Temporarily throw an error on the first attempt of `fetch-orders-page-0` (or temporarily pause the dev Neon compute), start a report, and watch the instance detail view under **Workers & Pages** -> **Workflows** -> **`generate-sales-report`** -> **Instances** -> `<runId>`: attempt 1 shows the error and backoff delay (`2 seconds`), and attempt 2 succeeds without re-running `verify-starter-and-init`.

## Verification Evidence

- `npm run build:widgets` + `npm run typecheck`: PASS (3 React widgets, 1 shared skill bundle, `wrangler types` including `SALES_REPORT_WORKFLOW`, 0 TypeScript errors).
- `npm test`:
  - Workers runtime tests (`vitest run`): 7/7 files, 31/31 tests PASS (`tests/workflows/sales-report.spec.ts` 7/7 covering multi-page reads + aggregation + `awaiting_approval` -> `approve_report` -> `published`, cross-tenant status/approval refusal, member RBAC 403, mid-run approver demotion refusal, mid-run starter removal refusal, transient step retry + idempotent compute/publish, `step.sleep` + timeout expiration, tool annotations, write rate limits, and `/health`; plus all 24 Step 07 through 12 tests).
  - Live Neon dual-DB tenancy suite (`vitest.tenancy.config.ts` on Step 13 dev branch): 2/2 tests PASS across both `neondb` and `stockroom_enterprise` (Forced RLS, `USING` + `WITH CHECK`, `NOBYPASSRLS`, `TRUNCATE` revoked on all 13 public tables including `sales_reports`, cross-tenant `SELECT` zero rows, cross-tenant `INSERT` blocked by `WITH CHECK`, and idempotent `COALESCE(published_at, NOW())`).
  - Retrieval CI evals (`npm run eval:retrieval:ci`): 10/10 (100.0%) top-3 recall, 2/2 (100.0%) abstention accuracy.
- Live deployment (`https://learn-mcp-step-13.ikhansahab23.workers.dev`):
  - `GET /health`: HTTP 200 with `service: "learn-mcp-step-13"`, `workflows: { salesReport: "generate-sales-report", bound: true }`, `queues: { producer: "order-imports-step-13", dlq: "order-imports-step-13-dlq", bound: true }`, `userStateDurableObject: true`, `queryCaching: "disabled"`.
  - Unauthenticated `POST /mcp`: HTTP 401 with RFC 9728 `WWW-Authenticate`; `GET /.well-known/oauth-protected-resource`: HTTP 200.
  - End-to-end live Cloudflare Workflows smoke test: authenticated via OAuth 2.1 + PKCE, seeded 3 orders, called `start_sales_report({ year: 2025 })` -> immediate `status: "queued"` (`RPT-CA917A1C03E8`), real `generate-sales-report` Workflow executed paged Neon reads and saved `status: "awaiting_approval"` (`ordersScanned: 3`, `totalCompletedRevenue: 600`), called `approve_report` -> delivered `"report-approval"` event, Workflow re-verified live D1 authority and transitioned to `status: "published"`, `workflowStatus: "complete"`, `publishedAt: "2026-12-02T21:53:19.817Z"`. All temporary smoke rows were deleted from Neon prod and remote D1 afterward.

## Dr. Gilsdorf Self-Grade

| Area | Score | Evidence |
| --- | --- | --- |
| Correctness | 9.7 / 10 | `db/migrations/0012_sales_reports.sql`, `src/reports-workflow.ts`, `src/index.ts`: deterministic keyset-paged reads (`PAGE_SIZE = 50`), compact page aggregates merged into `byMonth`, `topProducts`, and `topCustomers`, idempotent `ON CONFLICT` saves, `step.sleep` optional pause, `step.waitForEvent("report-approval")` with 24h timeout handling, exponential step retries (`limit: 3`), and `recordWorkflowFailureStep` for exhausted failures. Verified by 31/31 Workers tests, 2/2 live Neon dual-DB tests, 12/12 CI retrieval evals, and live Cloudflare Workflows smoke test (`RPT-CA917A1C03E8`). |
| Security & Tenant Isolation | 9.8 / 10 | Every Workflow run carries the validated Step 07 tenant envelope (`orgId`, `userId`, `requestId`), resolves live DB tier via `lookupTenantRouting` inside steps, enforces Forced RLS + `USING`/`WITH CHECK` + `NOBYPASSRLS` + revoked `TRUNCATE` on `public.sales_reports` across both Neon databases, enforces `.strict()` Zod schemas (zero `org_id`/`user_id` args) and `UserState` write rate limits, restricts `approve_report` to `owner`/`admin`, and re-checks both approver admin role and starter membership live in Better Auth D1 immediately before publishing (proven by mid-run demotion and removal tests). Zero secrets in tracked files. |
| Clarity | 9.6 / 10 | Modular decomposition in `src/reports-workflow.ts` (exported step helpers + `executeSalesReportWorkflow` + `GenerateSalesReportWorkflow` entrypoint + 3 tool services), clean MCP tool registrations in `src/index.ts`, isolated test suite `tests/workflows/sales-report.spec.ts`, zero inline comments, zero emojis, and complete plain-English documentation in `NOTES.md`. |

## Client Verification & Infrastructure Notes

- **Client status:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).
- **Shared D1 and Neon connection:** Due to the Cloudflare Free plan's 10-D1 limit and 10-Hyperdrive limit, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets.

## Reflection

- **What I learned:** Modelling multi-page sales reports and manager sign-off as durable Cloudflare Workflow steps (`step.do`, `step.sleep`, `step.waitForEvent`) survives restarts and long human approval delays without holding an HTTP connection open.
- **What was hard and how I got past it:** Ensuring a manager demoted after approving—or a starter removed before publication—cannot publish a report required re-verifying live D1 roles inside the final publish step and covering both races in `tests/workflows/sales-report.spec.ts`.
- **What I will learn next on my own:** Versioning long-lived Cloudflare Workflows safely when step signatures evolve while existing instances are still waiting for events.
