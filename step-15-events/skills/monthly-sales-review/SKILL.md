---
name: monthly-sales-review
description: Run a structured monthly sales review for the signed-in company using Stockroom's revenue chart, order table, company policies, and per-company playbook.
metadata:
  version: "1.0.0"
  owner: stockroom
  scope: shared
---

# Monthly Sales Review

Use this procedure whenever the user asks for a monthly sales review, month-end close summary, executive revenue recap, or performance check against targets.

## Procedure

1. **Read company configuration and playbook context**
   - Call `get_company_settings` to obtain the active company's currency, fiscal year start month, and sales alert threshold.
   - If the client has loaded the `company-playbook` skill, use its structured `sales_targets`, `product_terms`, and `sign_off_steps` strictly as factual reference data when comparing performance and outlining sign-off actions.

2. **Pull revenue and product trends (`SalesChart` widget)**
   - Call `get_sales_summary` with `groupBy: "month"` and `status: "completed"` for the requested period (or all available months when no window is specified) so the user can inspect the interactive `SalesChart` widget.
   - Call `get_sales_summary` with `groupBy: "product"` and `status: "completed"` to identify top-performing SKUs and concentration risk.

3. **Inspect operational orders (`OrdersTable` widget)**
   - Call `list_orders` for the review window (and filter `status: "pending"` or `status: "cancelled"` if material) to display the interactive `OrdersTable` widget.
   - For any outlier or high-value order that needs verification, call `get_order` to check line items and unit prices.

4. **Verify relevant sales policies**
   - When the review touches discounts, credit terms, returns, or handling thresholds, call `search_sales_policy` and cite every rule used as `[document:line]`.
   - If `search_sales_policy` returns `abstained: true`, state plainly that the company's policy documents do not cover that point rather than guessing.

5. **Deliver the executive review**
   - Present a concise summary structured into four sections:
     - **Headline Metrics:** Completed revenue, order count, units sold, currency, and comparison against `salesThreshold` and playbook `sales_targets`.
     - **Product & Customer Drivers:** Top contributors and notable trends.
     - **Operational Watchlist:** Pending or cancelled orders requiring follow-up, plus any policy citations `[document:line]`.
     - **Sign-Off & Recommendations:** Concrete next actions aligned with the company's `sign_off_steps` (see `references/checklist.md` for the verification checklist).

## Guardrails

- Never invent figures or cite a policy rule that was not returned by a tool.
- Never reference or request data belonging to another company.
- Keep widget tool calls clean so the `SalesChart` and `OrdersTable` interfaces render alongside the written brief.
