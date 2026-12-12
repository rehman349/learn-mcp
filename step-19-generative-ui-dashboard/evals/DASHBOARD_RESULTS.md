# Step 19 Dashboard Evaluation Results

- Generated: 2026-12-04T19:04:32.135Z
- Mode: `openai` (model tool-selection against tool schemas extracted statically from `src/index.ts`; did **not** invoke the deployed MCP Worker over HTTP)
- Score: **18/20 (90.0%)**
- Live MCP Connector Eval (`--provider anthropic`): Pending API credit/run against `https://learn-mcp-step-19.ikhansahab23.workers.dev/mcp`

| Client / Runner | Status | Notes |
| --- | --- | --- |
| Offline CI (`--offline`) | 20/20 (100.0%) | Deterministic registry, widget URI, and local routing check |
| OpenAI Tool-Selection Eval (`openai`) | 18/20 (90.0%) | Evaluated `gpt-4o-mini` tool selection against extracted tool schemas from `src/index.ts` (not live deployed MCP calls); missed D12 (`view_draft` vs `get_draft`) and D18 (extra `get_company_settings`) |
| Claude API MCP Connector (`anthropic`) | Pending | Requires `ANTHROPIC_API_KEY` + `EVAL_MCP_BEARER_TOKEN` against deployed Worker |
| Claude (`claude.ai` / Desktop) | Verified (`claude.png`) | Captured in `step-19-generative-ui-dashboard/claude.png` |
| ChatGPT (Custom MCP Server) | Pending | `chatgpt.png` not yet captured |

## Per-Prompt Breakdown

| ID | Intent | Expected Tools | Actual Tools | Expected Widgets | Offline CI | Claude UI | ChatGPT UI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D01 | quarterly_review | `get_sales_kpis`, `get_sales_summary` | `get_sales_kpis`, `get_sales_summary` | `kpi-card.html`, `sales-chart.html` | Pending | Pending | Pending |
| D02 | monthly_review | `get_sales_kpis`, `get_sales_summary` | `get_sales_kpis`, `get_sales_summary` | `kpi-card.html`, `sales-chart.html` | Pending | Pending | Pending |
| D03 | kpi_snapshot | `get_sales_kpis` | `get_sales_kpis` | `kpi-card.html` | Pending | Pending | Pending |
| D04 | sales_forecast | `get_sales_forecast` | `get_sales_forecast` | `sales-chart.html` | Pending | Pending | Pending |
| D05 | sales_forecast | `get_sales_forecast` | `get_sales_forecast` | `sales-chart.html` | Pending | Pending | Pending |
| D06 | pending_orders | `list_orders` | `list_orders` | `data-table.html` | Pending | Pending | Pending |
| D07 | filtered_orders | `list_orders` | `list_orders` | `data-table.html` | Pending | Pending | Pending |
| D08 | top_customers | `list_customers` | `list_customers` | `data-table.html` | Pending | Pending | Pending |
| D09 | customer_search | `list_customers` | `list_customers` | `data-table.html` | Pending | Pending | Pending |
| D10 | top_products | `get_top_products` | `get_top_products` | `data-table.html` | Pending | Pending | Pending |
| D11 | product_performance | `get_top_products`, `get_sales_summary` | `get_top_products`, `get_sales_summary` | `data-table.html`, `sales-chart.html` | Pending | Pending | Pending |
| D12 | build_order_draft | `get_draft` | `view_draft` | `order-form.html` | Pending | Pending | Pending |
| D13 | build_order_draft | `open_order_form` | `open_order_form` | `order-form.html` | Pending | Pending | Pending |
| D14 | build_order_draft | `add_to_draft` | `add_to_draft` | `order-form.html` | Pending | Pending | Pending |
| D15 | bulk_import_status | `get_import_status` | `get_import_status` | `report-view.html` | Pending | Pending | Pending |
| D16 | durable_sales_report | `generate_sales_report` | `generate_sales_report` | `report-view.html` | Pending | Pending | Pending |
| D17 | durable_sales_report | `get_report_status` | `get_report_status` | `report-view.html` | Pending | Pending | Pending |
| D18 | recent_events | `list_recent_events` | `list_recent_events`, `get_company_settings` | `report-view.html` | Pending | Pending | Pending |
| D19 | policy_lookup | `search_sales_policy` | `search_sales_policy` | none | Pending | Pending | Pending |
| D20 | multi_source_executive_brief | `get_sales_kpis`, `get_sales_forecast`, `list_orders` | `get_sales_kpis`, `get_sales_forecast`, `list_orders` | `kpi-card.html`, `sales-chart.html`, `data-table.html` | Pending | Pending | Pending |
