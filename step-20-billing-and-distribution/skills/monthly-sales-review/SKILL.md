---
name: monthly-sales-review
description: Intent-driven Stockroom sales dashboard skill mapping manager and staff plain-language questions to the exact combination of live tools and composable widgets (KpiCard, DataTable, SalesChart, OrderForm, ReportView).
metadata:
  version: "2.0.0"
  owner: stockroom
  scope: shared
---

# Intent-Driven Sales Dashboard & Monthly Review

Use this procedure whenever a manager or sales staff member asks a business, operational, forecasting, order-entry, or policy question in plain language. Choose the minimum set of tools and composable widgets that directly answer the request.

## 10-Intent Tool and Widget Mapping

1. **Quarterly or monthly performance review** ("how did we do last quarter?", "run our monthly sales review")
   - Call `get_sales_kpis` (`KpiCard` widget: `ui://stockroom/kpi-card.html`) for headline revenue, order counts, average order value, period delta, active draft count, and import/report counts.
   - Call `get_sales_summary` with `groupBy: "month"` (`SalesChart` widget: `ui://stockroom/sales-chart.html`) for monthly trends.
   - Check `get_company_settings` (and per-company `company-playbook` skill when available) to compare against company targets.

2. **Sales forecast and next-quarter projection** ("show me next quarter's sales forecast", "project revenue for the next 3 months")
   - Call `get_sales_forecast` (`SalesChart` widget: `ui://stockroom/sales-chart.html`) to plot completed historical months alongside the linear 3-month or 6-month projection.

3. **Pending, recent, or filtered orders** ("show pending orders", "list orders from last month")
   - Call `list_orders` with the appropriate `status`, `startDate`, `endDate`, or `customerName` filter (`DataTable` widget: `ui://stockroom/data-table.html`).
   - Use `get_order` when the user asks to drill into a specific order's line items.

4. **Customer performance and spend ranking** ("who are our top customers?", "list company customers by spend")
   - Call `list_customers` (`DataTable` widget: `ui://stockroom/data-table.html`) to render a sortable customer table with order counts and completed revenue.

5. **Top-selling products and SKU concentration** ("what are our best-selling products?", "show top SKUs by revenue")
   - Call `get_top_products` (`DataTable` widget: `ui://stockroom/data-table.html`) to display SKU rankings, units sold, and revenue.

6. **Build a draft order or create a new order** ("start an order for Acme", "show my current draft", "add 5 units to my draft")
   - Call `open_order_form`, `get_draft`, `add_to_draft`, or `create_order` (`OrderForm` widget: `ui://stockroom/order-form.html`) so the user can edit their Durable Object draft or submit an order directly as the signed-in user.

7. **Bulk CSV order import status and failed rows** ("check my bulk import status", "which rows failed in import IMP-...")
   - Call `get_import_status` (`ReportView` widget: `ui://stockroom/report-view.html`) to inspect Cloudflare Queue progress, succeeded/failed counts, and failed-row samples.

8. **Durable sales report runs and admin approval** ("generate our annual sales report", "check report status", "approve the pending sales report")
   - Call `generate_sales_report` or `get_report_status` (`ReportView` widget: `ui://stockroom/report-view.html`).
   - Company admins or owners can approve pending runs directly via `approve_report`.

9. **Recent sales and threshold alerts** ("show recent company events", "did we hit our monthly sales threshold?")
   - Call `list_recent_events` (`ReportView` widget: `ui://stockroom/report-view.html`) to inspect `order.created` and `sales.threshold_reached` events.

10. **Sales policy, discount limits, and approval rules** ("what discount can a rep give without approval?", "what is our return policy?")
    - Call `search_sales_policy` and cite every rule as `[document:line]`.
    - If `abstained: true`, state plainly that the company's policy documents do not cover that question rather than guessing.

## Guardrails

- Never invent numbers, projections, or policy citations that were not returned by a tool.
- Never pass or request another company's ID; every query and widget is scoped strictly to the signed-in user's verified company.
- Keep destructive actions (`cancel_order`, `remove_member`) behind explicit confirmation, and note that every widget click runs as the signed-in user with server-side role verification.
