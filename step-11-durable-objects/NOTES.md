https://learn-mcp-step-11.ikhansahab23.workers.dev/mcp

# Step 11 Notes: Per-User State with Durable Objects

## Done when

Done when `learn-mcp-step-11` is deployed live with a SQLite-backed `UserState` Durable Object (`org:<orgId>:user:<userId>`), supports multi-call draft orders (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`) with a 24-hour expiration alarm and a strongly consistent 20/min per-user write rate limit, passes all automated tests including cross-tenant isolation, and is verified live.

## What this step taught me

1. Stateless Workers cannot hold cross-request state in memory, and Workers KV is eventually consistent (up to ~60 seconds stale), so neither can safely enforce an exact per-user write rate limit or hold a live draft order built across multiple tool calls.
2. A SQLite-backed Durable Object (`UserState`) solves both cleanly on the Cloudflare Workers Free plan (`new_sqlite_classes: ["UserState"]`): every request for `org:<orgId>:user:<userId>` routes to one single-threaded instance backed by transactional SQLite (`ctx.storage.sql` inside `transactionSync`), eliminating race conditions on parallel tool calls.
3. Keeping `submit_draft` atomic across two systems requires strict ordering: commit the Postgres transaction in Neon first via `createOrder` inside `forTenant`, and clear the draft in `UserState` only after Neon succeeds so a database or validation error never discards the rep's draft.
4. Enforcing `consumeWriteRateLimit` at the start of every mutating tool while leaving read-only tools unthrottled lets sales reps continue inspecting drafts (`view_draft`) and orders (`list_orders`) even when a runaway script trips the 20 writes/minute ceiling.
5. Cloudflare Free accounts cap Hyperdrive configs at 10 per account; keeping Steps 06 through 10 live leaves one Hyperdrive slot for `learn-mcp-step-11-shared-db` (`neondb`, caching disabled), while enterprise routing (`stockroom_enterprise` on the `step-11` Neon branch) stays fully isolated through the encrypted `DATABASE_ENTERPRISE_URL` Worker secret.

## Durable Objects in Plain Words

- **Naming:** Each Durable Object instance has a deterministic key turned into an ID via `USER_STATE.idFromName(name)`. Two callers that compute the same name always reach the exact same instance; two different names reach completely separate instances with separate SQLite databases.
- **SQLite Storage:** With `migrations: [{ tag: "v1", new_sqlite_classes: ["UserState"] }]`, each `UserState` instance owns a private embedded SQLite database (`this.ctx.storage.sql`) storing two tables: `draft_order` (at most one row per user) and `write_events` (timestamps of recent write-tool calls).
- **Strong Consistency:** Cloudflare guarantees at most one active instance of a given Durable Object ID runs globally at any moment, and executes synchronous storage transactions (`ctx.storage.transactionSync`) serially. When 25 parallel write calls arrive at once, the check-and-insert runs atomically so exactly 20 succeed and 5 receive a rate-limit error.
- **Alarms:** An object can schedule one durable timer for itself with `ctx.storage.setAlarm(timestampMs)`. Every `add_to_draft` call sets the alarm to `now + 24h`. If the draft is left untouched for 24 hours, Cloudflare wakes the object, runs `alarm()`, and deletes the stale draft. Clearing or submitting the draft cancels the timer via `ctx.storage.deleteAlarm()`.

## Why `/mcp` Stays Stateless (`createMcpHandler`) vs Legacy `McpAgent`

- **Current pattern (`createMcpHandler` + `UserState` DO):** The `/mcp` endpoint uses Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2 and the 2026-07-28 spec (no MCP protocol sessions, no `initialize` session pinning). Each HTTP request authenticates the Bearer JWT, re-verifies company membership and role in D1, and invokes the user's `UserState` Durable Object only when a tool needs strongly consistent per-user state.
- **Legacy pattern (`McpAgent`):** The deprecated `McpAgent` class pinned one Durable Object to every MCP transport session and held protocol state inside the DO. That coupled transport lifecycle to application data, broke cleanly scaling stateless HTTP requests, and lost draft state whenever a client reconnected with a new session. Separating stateless MCP transport from durable application state behind `(orgId, userId)` means a rep's draft survives reconnects, device switches, and Worker restarts.

## Why the Durable Object Name Must Derive Strictly from Verified `(orgId, userId)`

`getUserStateStub` in `src/user-state.ts` builds the Durable Object name exclusively through Step 07's `tenantObjectName(tenant)` helper (`org:<orgId>:user:<userId>`), using the verified `orgId` and `userId` resolved from the OAuth JWT and re-checked against D1 on every request. No tool accepts `org_id`, `orgId`, `user_id`, or `userId` (every tool schema uses `.strict()`).

If the name omitted `orgId` (using only `userId`), a rep belonging to two companies would see Company A's draft order and hit Company A's rate limit while working inside Company B. If the name accepted tool input, prompt injection or a forged argument could route a caller straight into another user's or another company's Durable Object storage.

## What Happens When No Requests Arrive

When no requests reach a `UserState` instance for a short idle period, Cloudflare automatically hibernates and evicts the in-memory JavaScript object from RAM so it consumes zero active compute. Both its SQLite storage (`draft_order` and `write_events`) and any pending alarm remain durably persisted on disk. The next incoming tool call or the scheduled 24-hour alarm transparently instantiates the object on demand and resumes with exact state intact.

## Comparison with Cloudflare's Built-in Rate Limiting Binding

- **Cloudflare Rate Limiting binding (`ratelimit`):** Runs locally at each Cloudflare edge PoP with eventual global coordination, uses minimal latency, requires no custom class, and works well for coarse volumetric abuse protection (for example blocking IP floods at the perimeter). However, counts are approximate across PoPs and do not return exact `retryAfterSeconds` / `resetAt` values tied to a sliding per-user window.
- **`UserState` Durable Object rate limiter:** Routes all calls for one `(orgId, userId)` to a single strongly consistent SQLite table, enforcing an exact cap of 20 writes per 60 seconds with zero double-spend under concurrency and returning exact `retryAfterSeconds` and `resetAt` timestamps so the AI client can tell the user precisely when to retry.

## When Durable Objects Are the Wrong Choice

- **Shared business records and reporting (use Neon Postgres):** Orders, customers, products, financial aggregations, joins, and multi-row relational constraints belong in Neon with Forced RLS, not scattered across per-user Durable Objects.
- **Read-mostly configuration or caches that tolerate brief staleness (use Workers KV):** Company currency settings or static lookups that are read globally from many PoPs are faster and cheaper in KV than routing every read to one single-region DO.
- **High-fanout global counters with one hot key:** Funneling every tenant's traffic into a single global Durable Object creates a throughput bottleneck; DOs scale horizontally only when keyed finely (per user or per company).
- **Large bulk imports or long multi-step batch jobs (use Queues / Workflows):** Durable Objects are designed for small, fast per-key state transitions, not long-running batch pipelines.

## Inspecting `UserState` in the Cloudflare Dashboard

1. Open the Cloudflare Dashboard and select your account.
2. Navigate to **Compute (Workers)** -> **Workers & Pages** -> **learn-mcp-step-11**.
3. Open **Settings** -> **Bindings** to confirm `USER_STATE` is bound to Durable Object class `UserState` (SQLite storage).
4. Open **Compute (Workers)** -> **Durable Objects** -> select the **`learn-mcp-step-11` / `UserState`** namespace to inspect active objects, request volume, SQLite storage usage, and alarm invocations.

## Verification Evidence

- `npm run build:widgets` + `npm run typecheck`: PASS (3 widgets, 1 shared skill bundle, 0 TypeScript errors).
- `npm test`:
  - Workers runtime tests (`vitest run`): 5/5 files, 16/16 tests PASS (`tests/durable-objects/user-state.spec.ts` 4/4, `tests/tenancy/helpers.spec.ts` 6/6, `tests/tenancy/mcp-isolation.spec.ts` 2/2, `tests/widgets/mcp-apps.spec.ts` 1/1, `tests/skills/skills-over-mcp.spec.ts` 3/3).
  - Live Neon tenancy suite (`vitest.tenancy.config.ts`): 2/2 tests PASS across both `neondb` and `stockroom_enterprise` (Forced RLS, `NOBYPASSRLS`, `TRUNCATE` revoked).
  - Retrieval CI evals (`npm run eval:retrieval:ci`): 10/10 (100.0%) top-3 recall, 2/2 (100.0%) abstention accuracy.
- Live deployment (`https://learn-mcp-step-11.ikhansahab23.workers.dev`):
  - `GET /health`: HTTP 200 with `userStateDurableObject: true`, `sharedDbTransport: "hyperdrive"`, `enterpriseDbTransport: "local_dev_direct"`, `queryCaching: "disabled"`.
  - Unauthenticated `POST /mcp`: HTTP 401 with RFC 9728 `WWW-Authenticate` discovery; `GET /.well-known/oauth-protected-resource`: HTTP 200.
  - End-to-end live OAuth smoke test: two `add_to_draft` calls merged quantities (2 lines, 5 units, `$962`), `view_draft` returned DB catalog preview, `submit_draft` committed order `ORD-552AC3B33D36` in Neon prod and cleared the draft, `get_order` confirmed persistence in Neon, 21st write call returned the exact 20/min rate-limit error with `retryAfterSeconds` and `resetAt`, `view_draft` continued succeeding while write-limited, and all temporary smoke rows were deleted from Neon prod and remote D1.

## Dr. Gilsdorf Self-Grade

| Area | Score | Evidence |
| --- | --- | --- |
| Correctness | 9.7 / 10 | `src/user-state.ts`, `src/index.ts`, `src/sales.ts`: SQLite-backed `UserState` handles draft merge, catalog validation/enrichment, Neon-first commit before `clearDraft()`, atomic 20/min sliding-window rate limit across all 9 write tools, and 24h alarm cleanup. Verified by 16/16 Workers tests, 2/2 live Neon tests, 12/12 CI retrieval evals, and live production smoke test. |
| Security & Tenant Isolation | 9.8 / 10 | `getUserStateStub` derives DO names strictly from verified `(orgId, userId)` via `tenantObjectName`; all tools enforce `.strict()` Zod schemas rejecting `org_id`/`user_id`; cross-tenant DO isolation proven both directly and over `/mcp` with the same user across two companies (`tests/durable-objects/user-state.spec.ts`); zero secrets in tracked files; Forced RLS and `NOBYPASSRLS` verified on both Neon databases. |
| Clarity | 9.6 / 10 | Self-contained `UserState` class with typed RPC return unions (`AddToDraftResult`, `WriteRateLimitResult`), clean separation between DO storage (`src/user-state.ts`), catalog SQL (`src/sales.ts`), and MCP tool handlers (`src/index.ts`), zero inline comments, zero emojis, and complete plain-English documentation in `NOTES.md`. |

## Client Verification Status

- `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Reflection

- **What I learned:** Scoping a SQLite-backed `UserState` Durable Object to `org:<orgId>:user:<userId>` gives each user strongly consistent multi-turn draft state and atomic 20/min write rate limits without hitting Postgres on every draft edit.
- **What was hard and how I got past it:** Guaranteeing drafts survive validation or DB failures while auto-expiring after 24 hours required committing the Neon order before calling `clearDraft()` and testing alarm lifecycles plus same-user cross-company isolation in `tests/durable-objects/user-state.spec.ts`.
- **What I will learn next on my own:** Monitoring Durable Object hibernation patterns and designing idempotent RPC retries between Workers and stateful objects.
