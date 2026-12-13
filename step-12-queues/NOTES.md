https://learn-mcp-step-12.ikhansahab23.workers.dev/mcp

# Step 12 Notes: Background Work with Queues

## Done when

Done when `bulk_import_orders` validates CSV headers and size limits, enqueues 50-row batches with tenant envelopes to `order-imports`, the Worker `queue()` consumer re-checks runtime user membership and role in D1 and writes valid orders idempotently through Neon Forced RLS with DLQ fallback, `get_import_status` reports compact per-user status and failed-row reasons, and all queue, idempotency, mid-import revocation, cross-tenant, and regression tests pass locally and live.

## What this step taught me

1. Large CSV imports cannot safely run inside a single synchronous MCP tool call because Cloudflare Workers enforce per-request CPU and subrequest limits and chat clients time out waiting for a reply. Moving the inserts onto Cloudflare Queues lets `bulk_import_orders` validate the header and size limits, persist an `order_imports` header row, enqueue 50-row batches, and return an `importId` in under a second while the chat stays responsive.
2. Queue delivery is at-least-once, so idempotency must be enforced in the database itself rather than in application memory. Pairing a composite primary key `(org_id, import_id, row_number)` on `public.order_import_rows` with a partial unique index `UNIQUE (org_id, import_id, import_row_number) WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL` on `public.orders` and recomputing progress counts from `order_import_rows` guarantees that delivering the exact same batch twice creates zero duplicate orders and never double-counts progress.
3. Authority at run time matters even more for background work than for synchronous HTTP calls: a user who was authorized when `bulk_import_orders` ran can be removed or demoted before later batches are consumed. Re-checking the Better Auth D1 `member` table before every batch ensures remaining batches are marked `refused` with a clear reason and write zero orders.
4. Separating retryable transient errors from permanent errors prevents infinite retry storms: transient Postgres or network failures call `msg.retry()` (eventually moving to `order-imports-dlq` after `max_retries`), whereas bad CSV rows (unknown customer, unknown SKU, negative quantity, invalid date), malformed poison envelopes, and revoked-user refusals are recorded cleanly and call `msg.ack()`.
5. Cloudflare Free accounts cap Hyperdrive configurations at 10 per account, and Steps 06 through 11 currently occupy all 10 slots so earlier graded deployments remain live. For Step 12, Option A stores the `step-12` Neon branch `stockroom_app` (`NOBYPASSRLS`) `-pooler` URLs for `neondb` and `stockroom_enterprise` as encrypted Cloudflare Worker secrets (`DATABASE_SHARED_URL` and `DATABASE_ENTERPRISE_URL`) with zero query caching, preserving full dual-database routing and Forced RLS without deleting or modifying any earlier step's Hyperdrive configuration.

## Cloudflare Queues in Plain Words

- **Producers and consumers:** A producer is code that puts messages onto a queue (`env.ORDER_IMPORTS_QUEUE.sendBatch(...)` inside `bulk_import_orders`). A consumer is the `queue(batch, env, ctx)` handler exported on the same Worker that Cloudflare invokes asynchronously in the background to process those messages.
- **Batching (`max_batch_size: 10`, `max_batch_timeout: 5`):** Instead of waking the Worker once per message, Cloudflare collects up to 10 queue messages (or waits up to 5 seconds, whichever happens first) and delivers them together in one `MessageBatch`. Because each message carries up to 50 CSV rows, batching keeps connection setup overhead low while preventing huge transactions from overwhelming Neon.
- **At-least-once delivery:** Cloudflare Queues guarantees every accepted message is delivered at least once, which means network retries or consumer restarts can deliver the same message more than once. Every write in `src/imports.ts` is therefore keyed on `(org_id, import_id, row_number)` with `ON CONFLICT DO NOTHING` so duplicate deliveries are harmless no-ops.
- **Retries (`max_retries: 3`, `retry_delay: 10`) and dead-letter queue (`order-imports-dlq`):** When a consumer calls `msg.retry()`, Cloudflare waits 10 seconds before redelivering the message, up to 3 retry attempts. If a message still fails after all retries are exhausted, Cloudflare moves it into `order-imports-dlq` instead of dropping it so operators can inspect and replay it later.
- **Retryable vs non-retryable errors:**
  - **Retryable (`msg.retry()`):** Transient database connection drops (`ECONNRESET`), timeouts, deadlocks, temporary Neon compute wake-up failures, or transient D1 read failures. Retrying after `retry_delay` usually succeeds.
  - **Non-retryable (`msg.ack()`):** Bad CSV row data (unknown `customer_id`, unknown or inactive `product_sku`, non-positive or non-integer `quantity`, invalid `status` or calendar `order_date`), revoked or demoted user membership, cross-tenant `importId` mismatch, or a malformed poison message envelope. Retrying these would never succeed, so row errors and refusals are written to Neon (`order_import_rows` / `order_imports`) and acknowledged cleanly.
- **Queue vs Workflow (Step 13):** Use a **Queue** when work splits into many independent pieces that can be processed in parallel batches with simple retries (like bulk CSV order rows or outbound event fan-out). Use a **Cloudflare Workflow** (Step 13) when a single job requires ordered multi-step orchestration, durable waits (`step.sleep` or `step.waitForEvent` for human approval), per-step state persistence, and a tracked step-by-step execution history.

## Looking Ahead: MCP File Uploads Extension (November 2026 Draft)

In this step, CSV text travels inline inside the `bulk_import_orders` tool arguments, so it passes through the model's context window and must stay bounded (128 KB and 500 rows max). Under MCP's experimental File Uploads extension (November 2026 draft), `bulk_import_orders` would evolve into a two-phase direct-upload flow so large multi-megabyte CSV files bypass the model's context entirely:

1. The model calls `request_order_import_upload` (or `bulk_import_orders` with `mode: "upload"`), which validates caller membership, generates a unique `importId`, creates a `pending_upload` row in `public.order_imports`, and mints a short-lived, single-use pre-signed PUT URL to a Cloudflare R2 bucket scoped strictly under `org:<orgId>/imports/<importId>.csv` with content-type and max-byte-size conditions.
2. The MCP client uploads the raw CSV bytes directly from the user's device to Cloudflare R2 over HTTPS; the bytes never enter the LLM prompt or response context.
3. Once uploaded (triggered either by an R2 event notification or a client `confirm_order_import_upload` call verified against `(orgId, userId)`), the Worker streams the object from R2 in bounded chunks, validates the CSV header, splits rows into 50-row messages wrapped in the Step 07 tenant envelope, enqueues them onto `order-imports`, and deletes or expires the raw R2 file via lifecycle rules after completion.

## Inspecting `order-imports` and `order-imports-dlq` in the Cloudflare Dashboard

1. Open the Cloudflare Dashboard and select your account.
2. In the left sidebar, navigate to **Storage & Databases** -> **Queues** (or **Compute (Workers)** -> **Queues**).
3. Select **`order-imports`** to inspect live backlog depth, throughput, producer bindings (`learn-mcp-step-12` / `ORDER_IMPORTS_QUEUE`), consumer batch settings (`max_batch_size: 10`, `max_batch_timeout: 5s`, `max_retries: 3`, `retry_delay: 10s`), and recent delivery metrics.
4. Select **`order-imports-dlq`** from the Queues list and open the **Messages** tab (click **Pull messages** or **Preview**) to inspect any messages that exhausted retries and landed in the dead-letter queue.
5. To view consumer execution logs and structured JSON error events, navigate to **Compute (Workers)** -> **Workers & Pages** -> **learn-mcp-step-12** -> **Observability** -> **Logs** (or run `npx wrangler tail learn-mcp-step-12`).

## Verification Evidence

- `npm run build:widgets` + `npm run typecheck`: PASS (3 React widgets, 1 shared skill bundle, `wrangler types`, 0 TypeScript errors).
- `npm test`:
  - Workers runtime tests (`vitest run`): 6/6 files, 24/24 tests PASS (`tests/queues/bulk-import.spec.ts` 8/8 covering batching of 50, partial row failures, catalog pricing enforcement, duplicate delivery idempotency, mid-import user removal, mid-import role demotion, cross-tenant tampering and cross-user status blocking, transient retry vs poison ack, CSV validation, and write rate limits; plus `user-state.spec.ts` 4/4, `helpers.spec.ts` 6/6, `mcp-isolation.spec.ts` 2/2, `mcp-apps.spec.ts` 1/1, `skills-over-mcp.spec.ts` 3/3).
  - Live Neon dual-DB tenancy suite (`vitest.tenancy.config.ts` on `step-12-dev`): 2/2 tests PASS across both `neondb` and `stockroom_enterprise` (Forced RLS, `USING` + `WITH CHECK`, `NOBYPASSRLS`, `TRUNCATE` revoked on all 12 public tables including `order_imports` and `order_import_rows`, cross-tenant isolation, and real Postgres `ON CONFLICT` idempotency on `orders(org_id, import_id, import_row_number)`).
  - Retrieval CI evals (`npm run eval:retrieval:ci`): 10/10 (100.0%) top-3 recall, 2/2 (100.0%) abstention accuracy.
- Live deployment (`https://learn-mcp-step-12.ikhansahab23.workers.dev`):
  - `GET /health`: HTTP 200 with `service: "learn-mcp-step-12"`, `queues: { producer: "order-imports", dlq: "order-imports-dlq", bound: true }`, `userStateDurableObject: true`, `queryCaching: "disabled"`, `sharedDbTransport: "local_dev_direct"`, `enterpriseDbTransport: "local_dev_direct"`.
  - Unauthenticated `POST /mcp`: HTTP 401 with RFC 9728 `WWW-Authenticate` discovery; `GET /.well-known/oauth-protected-resource`: HTTP 200.
  - End-to-end live OAuth + Cloudflare Queues smoke test: authenticated a temporary user via OAuth 2.1 + PKCE, called `bulk_import_orders` with 3 valid rows + 2 deliberately bad rows -> immediate `status: "queued"` (`IMP-0E8A8CA10524`, 5 rows, 1 batch), real `order-imports` queue consumer processed the batch asynchronously with D1 runtime authority check and Neon Forced RLS, `get_import_status` reported `status: "completed_with_errors"`, `finished: true`, `processedRows: 5`, `succeededRows: 3`, `failedRows: 2`, exact grouped failure reasons and row samples; all temporary smoke rows were cleaned from Neon prod and remote D1 afterward.

## Dr. Gilsdorf Self-Grade

| Area | Score | Evidence |
| --- | --- | --- |
| Correctness | 9.7 / 10 | `db/migrations/0011_bulk_order_imports.sql`, `src/imports.ts`, `src/index.ts`: strict CSV header/size/row validation, 50-row batching, DB catalog pricing, idempotent inserts via partial unique index + `order_import_rows` PK, atomic aggregate recomputation, compact `get_import_status` failure summaries capped at 10 samples, and retryable vs non-retryable classification. Verified by 24/24 Workers tests, 2/2 live Neon dual-DB tests, 12/12 CI retrieval evals, and live production queue smoke test. |
| Security & Tenant Isolation | 9.8 / 10 | Every queue message carries the validated Step 07 `TenantEnvelope` (`orgId`, `userId`, `requestId`); consumer re-checks D1 `member` authority and live tenant DB tier on every batch (refusing both mid-import user removal and mid-import role demotion with zero writes); `order_imports` and `order_import_rows` enforce Forced RLS + `NOBYPASSRLS` + revoked `TRUNCATE` across both Neon databases; `get_import_status` filters by both `org_id` and `started_by_user_id`; `.strict()` Zod schemas reject `org_id`/`user_id`; zero secrets in tracked files. |
| Clarity | 9.6 / 10 | Clean separation between CSV/queue/import domain logic (`src/imports.ts`), schema migration (`0011_bulk_order_imports.sql`), MCP registration and `queue()` export (`src/index.ts`), and focused test suite (`tests/queues/bulk-import.spec.ts`), with zero inline comments, zero emojis, and complete plain-English documentation in `NOTES.md`. |

## Client Verification & Infrastructure Notes

- **Client status:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).
- **Neon connection:** Due to the Cloudflare Free plan's 10-Hyperdrive limit (allocated across Steps 06–11), Steps 12–21 connect to Neon via encrypted Worker secrets rather than Hyperdrive bindings.

## Reflection

- **What I learned:** Offloading CSV bulk imports into 50-row Cloudflare Queue batches carrying a signed `TenantEnvelope` keeps tool latency low while preserving strict tenant isolation, idempotency, and dead-letter recovery.
- **What was hard and how I got past it:** Preventing a user who was removed or demoted mid-import from continuing to write rows required re-checking D1 organization membership on every batch in the queue consumer and verifying both cases in `tests/queues/bulk-import.spec.ts`.
- **What I will learn next on my own:** Designing dead-letter queue replay tooling and backpressure controls for high-volume multi-tenant ingestion pipelines.
