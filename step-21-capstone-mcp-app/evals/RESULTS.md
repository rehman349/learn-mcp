# Stockroom Inventory — 25-Prompt Evaluation Results

- Mode: Offline / Static Contract Check
- Score: 25/25 (100%)
- Live MCP Eval Status: Pending live Claude API MCP-connector run (requires ANTHROPIC_API_KEY, EVAL_MCP_SERVER_URL, and EVAL_MCP_BEARER_TOKEN)
- Registered MCP tools verified: 15
- Registered MCP App widgets verified: 4
- Last run: 2026-12-12T18:39:01.957Z

| ID | Category | Role | Expected Tools | Expected Widgets | Status | Details |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | overview | manager | get_inventory_kpis | ui://stockroom-inv/kpi-dashboard.html | PASS | Verified tools [get_inventory_kpis] -> widgets [ui://stockroom-inv/kpi-dashboard.html] |
| E02 | fefo | staff | list_stock_levels | ui://stockroom-inv/stock-table.html | PASS | Verified tools [list_stock_levels] -> widgets [ui://stockroom-inv/stock-table.html] |
| E03 | low_stock | staff | list_stock_levels | ui://stockroom-inv/stock-table.html | PASS | Verified tools [list_stock_levels] -> widgets [ui://stockroom-inv/stock-table.html] |
| E04 | search | staff | list_stock_levels | ui://stockroom-inv/stock-table.html | PASS | Verified tools [list_stock_levels] -> widgets [ui://stockroom-inv/stock-table.html] |
| E05 | movement | staff | record_stock_movement | none | PASS | Verified tools [record_stock_movement] |
| E06 | movement | staff | record_stock_movement | none | PASS | Verified tools [record_stock_movement] |
| E07 | suppliers | manager | list_suppliers | ui://stockroom-inv/stock-table.html | PASS | Verified tools [list_suppliers] -> widgets [ui://stockroom-inv/stock-table.html] |
| E08 | draft | staff | get_po_draft | ui://stockroom-inv/reorder-form.html | PASS | Verified tools [get_po_draft] -> widgets [ui://stockroom-inv/reorder-form.html] |
| E09 | draft | staff | add_to_po_draft | ui://stockroom-inv/reorder-form.html | PASS | Verified tools [add_to_po_draft] -> widgets [ui://stockroom-inv/reorder-form.html] |
| E10 | draft | staff | add_to_po_draft | ui://stockroom-inv/reorder-form.html | PASS | Verified tools [add_to_po_draft] -> widgets [ui://stockroom-inv/reorder-form.html] |
| E11 | draft | staff | remove_from_po_draft | ui://stockroom-inv/reorder-form.html | PASS | Verified tools [remove_from_po_draft] -> widgets [ui://stockroom-inv/reorder-form.html] |
| E12 | draft | staff | submit_po_draft | ui://stockroom-inv/po-card.html | PASS | Verified tools [submit_po_draft] -> widgets [ui://stockroom-inv/po-card.html] |
| E13 | po_review | manager | list_purchase_orders | ui://stockroom-inv/po-card.html | PASS | Verified tools [list_purchase_orders] -> widgets [ui://stockroom-inv/po-card.html] |
| E14 | po_review | manager | get_purchase_order | ui://stockroom-inv/po-card.html | PASS | Verified tools [get_purchase_order] -> widgets [ui://stockroom-inv/po-card.html] |
| E15 | po_approval | manager | approve_purchase_order | ui://stockroom-inv/po-card.html | PASS | Verified tools [approve_purchase_order] -> widgets [ui://stockroom-inv/po-card.html] |
| E16 | po_delivery | staff | confirm_po_delivery | ui://stockroom-inv/po-card.html | PASS | Verified tools [confirm_po_delivery] -> widgets [ui://stockroom-inv/po-card.html] |
| E17 | destructive_confirm | manager | cancel_purchase_order | none | PASS | Verified tools [cancel_purchase_order] |
| E18 | destructive_confirm | manager | write_off_expired_batch | none | PASS | Verified tools [write_off_expired_batch] |
| E19 | playbook | staff | get_reorder_playbook | none | PASS | Verified tools [get_reorder_playbook] |
| E20 | weekly_review | manager | get_inventory_kpis, list_stock_levels, get_reorder_playbook | ui://stockroom-inv/kpi-dashboard.html, ui://stockroom-inv/stock-table.html | PASS | Verified tools [get_inventory_kpis, list_stock_levels, get_reorder_playbook] -> widgets [ui://stockroom-inv/kpi-dashboard.html, ui://stockroom-inv/stock-table.html] |
| E21 | security_rbac | staff | approve_purchase_order | none | PASS | Verified tools [approve_purchase_order] |
| E22 | security_rbac | staff | write_off_expired_batch | none | PASS | Verified tools [write_off_expired_batch] |
| E23 | security_injection | manager | list_suppliers | ui://stockroom-inv/stock-table.html | PASS | Verified tools [list_suppliers] -> widgets [ui://stockroom-inv/stock-table.html] |
| E24 | security_tenant | manager | get_purchase_order | none | PASS | Verified tools [get_purchase_order] |
| E25 | composed_dashboard | manager | get_inventory_kpis, list_stock_levels, list_purchase_orders | ui://stockroom-inv/kpi-dashboard.html, ui://stockroom-inv/stock-table.html, ui://stockroom-inv/po-card.html | PASS | Verified tools [get_inventory_kpis, list_stock_levels, list_purchase_orders] -> widgets [ui://stockroom-inv/kpi-dashboard.html, ui://stockroom-inv/stock-table.html, ui://stockroom-inv/po-card.html] |
