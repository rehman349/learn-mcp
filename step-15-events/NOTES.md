https://learn-mcp-step-15.ikhansahab23.workers.dev/mcp

# Step 15: Events (Stockroom Sales MCP Server)

## Done when

- Deployed `learn-mcp-step-15` with `/mcp` stateless (`createMcpHandler`), `UserState` SQLite Durable Object, `TENANT_SETTINGS_STEP_15` KV, `generate-sales-report-step-15` Workflow, `order-imports-step-15` (+ DLQ), and `domain-events-step-15` (+ DLQ).
- Reused existing D1 database `learn-mcp-step-13-auth` (`2eed6718-f19b-4821-a857-ac9c995caf46`) because the Cloudflare Free plan 10-database D1 quota is full across Steps 04-13.
- Applied Neon migration `0014_domain_events.sql` (`public.domain_events` with Forced RLS on `app.tenant_id`, composite PK `(org_id, event_id)`, least-privilege `stockroom_app` grants, `REVOKE TRUNCATE`) on `neondb` and `stockroom_enterprise` across both `step-15` and `dev` branches.
- Implemented `io.modelcontextprotocol/events` capability advertisement and tenant-scoped `events/subscribe`, `events/unsubscribe`, `events/list`, and `events/poll` handlers, plus the `list_recent_events` read-only fallback tool.
- Verified cross-tenant isolation, duplicate `eventId` deduplication, PII-free `order.created`, single-fire `sales.threshold_reached` per `month:threshold`, and live Worker health/auth checks.

## Events Design, Delivery Modes, and Deduplication

- **Events defined (`src/events.ts`):**
  - `order.created`: `{ orderId, total, currency, customerName }` (strictly PII-free: no email, phone, address, or city).
  - `sales.threshold_reached`: `{ month, total, threshold, currency }` (evaluated against tenant `salesThreshold`, default `$10,000`, tracked per `month:threshold` in `UserState` DO `threshold_alerts_sent` so it fires at most once per month/threshold).
- **Non-blocking Queue delivery (`domain-events-step-15`):** `create_order` and `submit_draft` publish events after Neon commits wrapped in the Step 07 tenant envelope (`orgId`, `userId`, `requestId`, `eventId`, `event`). The queue consumer validates the envelope, re-checks active D1 membership, inserts idempotently into `public.domain_events` (`ON CONFLICT (org_id, event_id) DO NOTHING`) inside `forTenant`, and fans out only to active members of the same `orgId`.
- **Three delivery modes (`UserState` DO SQLite tables `event_subscriptions`, `seen_events`, `event_inbox`):**
  - `poll`: stored in the subscriber's `UserState` inbox and retrieved via `events/poll`.
  - `push`: stored in `UserState` inbox ready for push/stream pickup with `cacheScope: "private"`.
  - `webhook`: validated with strict HTTPS + non-private-IP SSRF checks (blocking `http:`, `localhost`, RFC1918, loopback, link-local/metadata `169.254.169.254`, IPv6 literals) and delivered via POST with `X-Stockroom-Event-Id` and `X-Stockroom-Event-Type` headers.
- **Deduplication:** Every event carries a unique `evt_...` ID. Neon ignores replays via `ON CONFLICT (org_id, event_id) DO NOTHING`, and `UserState` records every delivered `eventId` in `seen_events` so duplicate queue deliveries are ignored without duplicating inbox rows or webhook POSTs.

## Client Support Matrix and Verification

- **Client Support Matrix (`https://modelcontextprotocol.io/extensions/client-matrix`):**
  - **Claude (claude.ai / Claude Desktop):** No native `io.modelcontextprotocol/events` support yet. All core tools, widgets, skills, tasks, and the `list_recent_events` fallback work normally.
  - **ChatGPT (custom MCP server):** Webhook-only Events support. Subscribe via `events/subscribe` (`deliveryMode: "webhook"`) or use the `list_recent_events` fallback tool.
- **Triggering and verifying in MCP Inspector:**
  1. Connect MCP Inspector to `https://learn-mcp-step-15.ikhansahab23.workers.dev/mcp` and sign in via OAuth for your company.
  2. Confirm `capabilities.extensions["io.modelcontextprotocol/events"]` appears in the `initialize` response.
  3. Send `events/subscribe` with `{ "eventTypes": ["order.created", "sales.threshold_reached"], "deliveryMode": "poll" }`.
  4. Call `create_order` with `status: "completed"` and quantity high enough to cross the company's `salesThreshold` (default `$10,000`).
  5. Send `events/poll` (or call `list_recent_events`) to inspect both events and their `suggestedAction` hints.

## Reactive Event to Task and Widget Flow

- `sales.threshold_reached` returns a `suggestedAction` pointing the model to start the `generate_sales_report` MCP Task (`SalesReportWorkflow`) for that year and/or call `get_sales_summary` (`groupBy: "month"`) to render the `SalesChart` widget.
- `order.created` returns a `suggestedAction` pointing the model to call `list_orders` to open the `OrdersTable` widget or `get_order` with the new `orderId`.

## Infrastructure Notes

- **Shared D1 and Neon connection:** Due to the Cloudflare Free plan's 10-D1 limit and 10-Hyperdrive limit, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets.
- **Client status:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Project Defence Video

- Defence video: https://drive.google.com/file/d/1Hf0xnw6tGchC_T4EuwcI6ry9dfnmLdLL/view?usp=sharing

## Reflection

- **What I learned:** Pairing a dedicated `domain-events-step-15` Queue with `events/subscribe`, `events/poll`, and a `list_recent_events` fallback lets clients react to PII-free `order.created` and `sales.threshold_reached` events even before every host supports push events.
- **What was hard and how I got past it:** Preventing SSRF on user-supplied webhook URLs and firing `sales.threshold_reached` strictly once per company month required blocking private IP ranges at registration time and verifying deduplication and tenant isolation in `tests/events/mcp-events.spec.ts`.
- **What I will learn next on my own:** Implementing signed webhook delivery with exponential backoff and per-subscription circuit breakers for external client listeners.
