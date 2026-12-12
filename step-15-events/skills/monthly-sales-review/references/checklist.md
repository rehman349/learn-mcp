# Monthly Sales Review Verification Checklist

Verify every item below before finalizing a monthly sales review:

1. Currency matches `get_company_settings` (`currency` field).
2. Completed revenue and order counts match `get_sales_summary` (`groupBy: "month"`, `status: "completed"`).
3. Top products match `get_sales_summary` (`groupBy: "product"`, `status: "completed"`).
4. Pending and cancelled order counts are checked via `list_orders` before calling out operational risks.
5. Every discount, return, credit, or handling rule cited includes an exact `[document:line]` citation from `search_sales_policy`.
6. Any company-specific target, product term, or sign-off step comes strictly from the active company's `company-playbook` skill data.
