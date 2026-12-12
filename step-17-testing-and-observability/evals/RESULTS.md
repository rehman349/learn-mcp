# Step 17 Eval Results

Last run: `2026-12-12T09:54:05.379Z` (mode: `offline`, score: **30/30**).

## Client & Provider Summary

| Target | Status | Notes |
| --- | --- | --- |
| Offline CI | PASS (30/30) | Deterministic tool registry, Zod schema keys, widget URI, and intent routing |
| OpenAI API (`gpt-4.1-mini`) | Pending API run (`npm run evals -- --provider openai`) | Requires `OPENAI_API_KEY` in `.dev.vars` |
| Claude API (MCP Connector) | Pending API run (`npm run evals -- --provider anthropic`) | Requires `ANTHROPIC_API_KEY` + `EVAL_MCP_BEARER_TOKEN` |
| Claude UI (claude.ai / Desktop) | Pending manual pass | Verify representative prompts and capture `claude.png` |
| ChatGPT UI (Custom MCP Server) | Pending manual pass | Verify representative prompts and capture `chatgpt.png` |

## Per-Prompt Results

| ID | Role | Expected Tool | Actual Tool | Expected Widget | Offline CI | OpenAI API | Claude UI | ChatGPT UI | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | sales_manager | `list_orders` | `list_orders` | `orders-table.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E02 | sales_staff | `list_orders` | `list_orders` | `orders-table.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E03 | sales_staff | `list_orders` | `list_orders` | `orders-table.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E04 | sales_staff | `get_order` | `get_order` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E05 | sales_manager | `get_sales_summary` | `get_sales_summary` | `sales-chart.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E06 | sales_manager | `get_sales_summary` | `get_sales_summary` | `sales-chart.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E07 | sales_manager | `get_sales_summary` | `get_sales_summary` | `sales-chart.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E08 | sales_staff | `open_order_form` | `open_order_form` | `order-form.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E09 | sales_staff | `create_order` | `create_order` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E10 | sales_manager | `cancel_order` | `cancel_order` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E11 | sales_staff | `answer_business_question` | `answer_business_question` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E12 | sales_manager | `answer_business_question` | `answer_business_question` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E13 | sales_manager | `describe_schema` | `describe_schema` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E14 | sales_staff | `search_sales_policy` | `search_sales_policy` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E15 | sales_staff | `search_sales_policy` | `search_sales_policy` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E16 | sales_staff | `find_products` | `find_products` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E17 | sales_manager | `add_policy_document` | `add_policy_document` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E18 | sales_manager | `update_company_playbook` | `update_company_playbook` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E19 | sales_staff | `add_to_draft` | `add_to_draft` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E20 | sales_staff | `view_draft` | `view_draft` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E21 | sales_staff | `submit_draft` | `submit_draft` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E22 | sales_staff | `clear_draft` | `clear_draft` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E23 | sales_staff | `bulk_import_orders` | `bulk_import_orders` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E24 | sales_staff | `get_import_status` | `get_import_status` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E25 | sales_manager | `generate_sales_report` | `generate_sales_report` | `task-status.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E26 | sales_manager | `get_report_status` | `get_report_status` | `task-status.html` | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E27 | sales_manager | `approve_report` | `approve_report` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E28 | sales_manager | `list_recent_events` | `list_recent_events` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E29 | sales_manager | `get_company_settings` | `get_company_settings` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
| E30 | sales_manager | `list_audit_logs` | `list_audit_logs` | none | PASS | Pending | Pending | Pending | Schema, widget, and routing verified |
