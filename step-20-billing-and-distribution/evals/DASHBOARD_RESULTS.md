# Step 19 Dashboard Evaluation Results

- Generated: 2026-12-03T20:02:35.898Z
- Mode: `offline`
- Score: **20/20 (100.0%)**

| Client / Runner | Status | Notes |
| --- | --- | --- |
| Automated CI (offline) | 20/20 (100.0%) | Verifies 10 intents, multi-widget combos, and all 5 `ui://stockroom/*.html` links |
| Claude (claude.ai / Desktop) | Ready for manual pass | Run prompts D01 and D04 (or D06) and capture `claude.png` |
| ChatGPT (Custom MCP Server) | Ready for manual pass | Run prompts D01 and D04 (or D06) and capture `chatgpt.png` |

## Per-Prompt Breakdown

| ID | Intent | Expected Tools | Actual Tools | Expected Widgets | Offline CI | Claude UI | ChatGPT UI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D01 | quarterly_review | `get_sales_kpis`, `get_sales_summary` | `get_sales_kpis`, `get_sales_summary` | `kpi-card.html`, `sales-chart.html` | PASS | Pending | Pending |
| D02 | monthly_review | `get_sales_kpis`, `get_sales_summary` | `get_sales_kpis`, `get_sales_summary` | `kpi-card.html`, `sales-chart.html` | PASS | Pending | Pending |
| D03 | kpi_snapshot | `get_sales_kpis` | `get_sales_kpis` | `kpi-card.html` | PASS | Pending | Pending |
| D04 | sales_forecast | `get_sales_forecast` | `get_sales_forecast` | `sales-chart.html` | PASS | Pending | Pending |
| D05 | sales_forecast | `get_sales_forecast` | `get_sales_forecast` | `sales-chart.html` | PASS | Pending | Pending |
| D06 | pending_orders | `list_orders` | `list_orders` | `data-table.html` | PASS | Pending | Pending |
| D07 | filtered_orders | `list_orders` | `list_orders` | `data-table.html` | PASS | Pending | Pending |
| D08 | top_customers | `list_customers` | `list_customers` | `data-table.html` | PASS | Pending | Pending |
| D09 | customer_search | `list_customers` | `list_customers` | `data-table.html` | PASS | Pending | Pending |
| D10 | top_products | `get_top_products` | `get_top_products` | `data-table.html` | PASS | Pending | Pending |
| D11 | product_performance | `get_top_products`, `get_sales_summary` | `get_sales_summary`, `get_top_products` | `data-table.html`, `sales-chart.html` | PASS | Pending | Pending |
| D12 | build_order_draft | `get_draft` | `get_draft` | `order-form.html` | PASS | Pending | Pending |
| D13 | build_order_draft | `open_order_form` | `open_order_form` | `order-form.html` | PASS | Pending | Pending |
| D14 | build_order_draft | `add_to_draft` | `add_to_draft` | `order-form.html` | PASS | Pending | Pending |
| D15 | bulk_import_status | `get_import_status` | `get_import_status` | `report-view.html` | PASS | Pending | Pending |
| D16 | durable_sales_report | `generate_sales_report` | `generate_sales_report` | `report-view.html` | PASS | Pending | Pending |
| D17 | durable_sales_report | `get_report_status` | `get_report_status` | `report-view.html` | PASS | Pending | Pending |
| D18 | recent_events | `list_recent_events` | `list_recent_events` | `report-view.html` | PASS | Pending | Pending |
| D19 | policy_lookup | `search_sales_policy` | `search_sales_policy` | none | PASS | Pending | Pending |
| D20 | multi_source_executive_brief | `get_sales_kpis`, `get_sales_forecast`, `list_orders` | `get_sales_kpis`, `get_sales_forecast`, `list_orders` | `kpi-card.html`, `sales-chart.html`, `data-table.html` | PASS | Pending | Pending |
