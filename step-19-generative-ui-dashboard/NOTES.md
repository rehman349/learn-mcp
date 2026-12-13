https://learn-mcp-step-19.ikhansahab23.workers.dev/mcp

## Done When

- Five composable, Light/Dark adaptive MCP Apps widgets (`KpiCard`, `DataTable`, `SalesChart`, `OrderForm`, `ReportView`) build cleanly as self-contained single-file HTML bundles with zero external assets, zero `window.openai`, and zero `dangerouslySetInnerHTML`.
- All 10 plain-language manager and sales staff intents map cleanly to live tenant-scoped tools backed by Neon Postgres, `UserState` Durable Objects, Cloudflare Queues, and Cloudflare Workflows, guided by the updated `monthly-sales-review` skill.
- `npm run build:widgets`, `npm run typecheck`, `npm run test:workers` (12/12 files, 47/47 tests including cross-tenant isolation and untrusted-text escaping), and `npm run evals:dashboard:ci` (20/20 prompts) all pass 100%.
- `learn-mcp-step-19` is deployed live on Cloudflare Workers with isolated KV (`TENANT_SETTINGS_STEP_19`), Queues (`order-imports-step-19`, `domain-events-step-19` + DLQs), Workflow (`generate-sales-report-step-19`), encrypted Worker secrets, verified `GET /health` (HTTP 200), and unauthenticated `POST /mcp` (HTTP 401).

## 10-Intent Architecture Mapping (Intent -> Tool + Skill + Widget)

| # | User Intent | Primary Tool(s) | Data Source(s) | Skill Guidance | Widget Resource (`ui://stockroom/*.html`) |
| --- | --- | --- | --- | --- | --- |
| 1 | Quarterly / monthly performance review | `get_sales_kpis`, `get_sales_summary`, `get_company_settings` | Neon Postgres, `UserState` DO, Queues, Workflows, KV | `monthly-sales-review` + `company-playbook` | `kpi-card.html` + `sales-chart.html` |
| 2 | Next-quarter or 6-month sales forecast | `get_sales_forecast` | Neon Postgres (OLS linear trend over completed monthly revenue) | `monthly-sales-review` | `sales-chart.html` (forecast mode) |
| 3 | Pending or filtered orders inspection | `list_orders`, `get_order` | Neon Postgres (cursor-paginated Forced RLS) | `monthly-sales-review` | `data-table.html` (orders mode) |
| 4 | Top customers and spend ranking | `list_customers` | Neon Postgres | `monthly-sales-review` | `data-table.html` (customers mode) |
| 5 | Top-selling products and SKU rankings | `get_top_products` | Neon Postgres | `monthly-sales-review` | `data-table.html` (products mode) |
| 6 | Build, review, or submit an order draft | `open_order_form`, `get_draft`, `add_to_draft`, `submit_draft`, `create_order` | `UserState` SQLite DO + Neon catalog | `monthly-sales-review` | `order-form.html` |
| 7 | Bulk CSV order import status and failed rows | `get_import_status` | Cloudflare Queues + Neon `order_imports` | `monthly-sales-review` | `report-view.html` (import mode) |
| 8 | Durable sales report progress and admin approval | `generate_sales_report`, `get_report_status`, `approve_report` | Cloudflare Workflows + MCP Tasks + Neon | `monthly-sales-review` | `report-view.html` (report mode) |
| 9 | Recent company sales and threshold events | `list_recent_events` | Cloudflare Queues + MCP Events + Neon | `monthly-sales-review` | `report-view.html` (events mode) |
| 10 | Sales policy, discount limits, and approval rules | `search_sales_policy` | Neon pgvector (`bge-m3` via Workers AI) | `monthly-sales-review` | Text response with `[document:line]` citations (or abstention) |

## Composable Widget Library & Governance

All 5 widgets share `widgets/shared/theme.css`, `widgets/src/shared/theme.ts`, and `widgets/src/shared/WidgetShell.tsx` (adaptive Light/Dark tokens, high-contrast typography, consistent header/badge/error/empty/action slots):

1. **`KpiCard` (`ui://stockroom/kpi-card.html`)**: Headline revenue, order counts, average order value, month-over-month delta, caller's active DO draft summary, active bulk imports, and reports awaiting approval.
2. **`DataTable` (`ui://stockroom/data-table.html`)**: Sortable, filterable executive table covering orders (with status pills, pagination, and `get_order` drilldown), customers, top products, and import error rows.
3. **`SalesChart` (`ui://stockroom/sales-chart.html`)**: Responsive SVG bar + trend-line chart supporting monthly/product/customer breakdowns (`get_sales_summary`) and solid-historical + dashed-projected linear forecasts (`get_sales_forecast`).
4. **`OrderForm` (`ui://stockroom/order-form.html`)**: Interactive builder wired via `app.callServerTool` to the caller's `UserState` DO draft (`add_to_draft`, `submit_draft`, `clear_draft`) and direct order placement (`create_order`).
5. **`ReportView` (`ui://stockroom/report-view.html`)**: Unified operations view for Workflow report runs (with Refresh and Admin-only Approve button), Queue bulk import status/failed rows, and recent company domain events.

**Governance Controls:**
- **Click authority**: Every widget `app.callServerTool` call flows back through the MCP host under the signed-in user's OAuth bearer token. The Worker re-verifies D1 company membership, role (e.g., admin-only `approve_report`), OAuth scopes, and per-user DO rate limits on every click.
- **Untrusted text safety**: Zero `dangerouslySetInnerHTML` across all widget sources (enforced at build time in `scripts/build-widgets.ts`); all customer names, cities, notes, and error strings render strictly as escaped React text nodes, and tool text outputs wrap DB strings with `<untrusted_data>` policy tags.
- **Tenant isolation**: No tool accepts `org_id` or `user_id`; all Neon queries execute inside `forTenant` with Forced RLS, `UserState` DO names use `org:<orgId>:user:<userId>`, and KV keys use `${ENVIRONMENT}:org:<orgId>:settings`.

## Evaluation Results

- 20-prompt dashboard evaluation suite: [evals/DASHBOARD_RESULTS.md](./evals/DASHBOARD_RESULTS.md)
  - Offline CI (`npm run evals:dashboard:ci`): **20/20 (100.0%) PASS**
  - OpenAI model tool-selection run (`--provider openai`): **18/20 (90.0%)** — evaluated `gpt-4o-mini` tool selection against tool schemas extracted from `src/index.ts`, not live calls to the deployed MCP Worker. Live Claude API MCP-connector evals (`--provider anthropic`) are pending API credit/run.
  - Client verification: `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Infrastructure Notes

- **Shared D1 and Neon connection:** Due to the Cloudflare Free plan's 10-database D1 cap and 10-Hyperdrive cap, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets rather than Hyperdrive bindings.

## Retrospective: Where Generative UI Worked Well vs. Where a Fixed UI Is Better

**Where Generative UI Worked Well:**
- **Ad-hoc manager questions**: Asking "how did we do last quarter and what is our next-quarter forecast?" immediately combines `KpiCard` and `SalesChart` without navigating menus or building a custom BI report.
- **Cross-source operational summaries**: Pulling Neon revenue, a personal Durable Object draft, Queue import counts, and Workflow approvals into one conversational answer saves multiple tab switches.
- **Role-aware progressive disclosure**: Non-admins get read-only views and clear 403 explanations without cluttered disabled menus, while admins get approval controls only when a report is actually `awaiting_approval`.

**Where a Fixed UI Is Better:**
- **High-frequency repetitive data entry**: Warehouse clerks entering 80 orders per hour need keyboard-first hotkeys, barcode focus management, and sub-50ms local state rather than LLM round-trips.
- **Complex multi-panel comparisons and bulk editing**: Comparing 50 SKUs side-by-side with inline spreadsheet edits, pinned columns, and saved custom filters is faster and more deterministic in a dedicated web workspace.
- **Strict layout compliance**: Pixel-exact printable invoices, accounting exports, and audited sign-off screens should remain deterministic fixed templates rather than model-selected compositions.

## Ready-to-Copy Claude & ChatGPT Test Prompts (Screenshots)

Run these two distinct intents in Claude and ChatGPT to capture `claude.png` and `chatgpt.png` showing two different dashboard widgets:

1. **Intent 1 -> `KpiCard` (`ui://stockroom/kpi-card.html`) + `SalesChart` (`ui://stockroom/sales-chart.html`)**:
   `How did we do overall? Show our headline sales KPIs and next quarter's sales forecast.`
2. **Intent 2 -> `DataTable` (`ui://stockroom/data-table.html`)**:
   `Show our top customers by completed spend and list our pending orders in a table.`
3. **Intent 3 (optional interactive test) -> `OrderForm` (`ui://stockroom/order-form.html`)**:
   `Open the order builder with our customers and catalog so I can add items to my draft.`


## Reflection

- **What I learned:** Composing five reusable React MCP Apps widgets (`KpiCard`, `DataTable`, `SalesChart`, `OrderForm`, `ReportView`) around user intent lets the model assemble task-specific views while the Worker continues to enforce OAuth, RBAC, and Forced RLS on every widget tool call.
- **What was hard and how I got past it:** Keeping all five widgets self-contained with adaptive Light/Dark styling, zero `dangerouslySetInnerHTML`, and zero client-specific APIs required extracting shared theme/shell helpers and validating every intent through `evals/run-dashboard-evals.ts`.
- **What I will learn next on my own:** Designing multi-widget conversational workflows and measuring when to hand off from generative UI to dedicated fixed screens.
