# Step 18 Cross-Client Manual Test Plan

Production MCP endpoint: `https://learn-mcp-step-18.ikhansahab23.workers.dev/mcp`
Staging MCP endpoint: `https://learn-mcp-step-18-staging.ikhansahab23.workers.dev/mcp`

Run this checklist across all three target hosts (`claude.ai`, `Claude Desktop`, and `ChatGPT` custom MCP server) before promoting a release and after Step 21 final verification.

## 1. Connection, OAuth, and Tenant Isolation

| Check | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- |
| Unauthenticated `POST /mcp` returns HTTP 401 with `WWW-Authenticate` metadata | [ ] | [ ] | [ ] | Required for OAuth discovery |
| OAuth login and consent screen displays company selector and role | [ ] | [ ] | [ ] | Select Company A on first sign-in |
| Token binds strictly to chosen company (`iss`/`aud` match environment URL) | [ ] | [ ] | [ ] | No switch-company tool exposed |
| Re-connect as Company B user and confirm zero leakage of Company A orders, settings, or drafts | [ ] | [ ] | [ ] | Cross-tenant isolation check |
| Staging vs production settings stay isolated (updating staging currency does not change production) | [ ] | [ ] | [ ] | Verified via `${ENVIRONMENT}:` KV prefix |

## 2. Tools Checklist (All 31 Tools)

### Orders and Analytics Tools

| Tool | Test Prompt / Scenario | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `list_orders` | "Show my latest 5 orders" and test status filter + next-page cursor | [ ] | [ ] | [ ] |
| `get_order` | "Show full details for order `<orderId>`" | [ ] | [ ] | [ ] |
| `get_sales_summary` | "Show monthly sales summary for the last quarter" | [ ] | [ ] | [ ] |
| `open_order_form` | "Open the interactive form to create a new order" | [ ] | [ ] | [ ] |
| `create_order` | "Create a pending order for customer `<id>` with 2 units of `<productId>`" | [ ] | [ ] | [ ] |
| `cancel_order` | "Cancel order `<orderId>` because the customer requested it" | [ ] | [ ] | [ ] |
| `describe_schema` | "Describe the public sales database schema" | [ ] | [ ] | [ ] |
| `answer_business_question` | "What is our monthly revenue trend?" | [ ] | [ ] | [ ] |
| `compare_designs` | "Compare normalized vs denormalized order item design" | [ ] | [ ] | [ ] |

### Draft Order Tools (Durable Objects)

| Tool | Test Prompt / Scenario | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `add_to_draft` | "Add 3 units of `<productId>` for customer `<id>` to my draft" | [ ] | [ ] | [ ] |
| `view_draft` | "Show my current draft order" | [ ] | [ ] | [ ] |
| `submit_draft` | "Submit my draft order" | [ ] | [ ] | [ ] |
| `clear_draft` | "Clear my draft order" | [ ] | [ ] | [ ] |

### Semantic Search, Policies, and Skills Tools

| Tool | Test Prompt / Scenario | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `search_sales_policy` | "What is the maximum discount a rep can grant without approval?" (verifies citation) and an out-of-scope query (verifies abstention) | [ ] | [ ] | [ ] |
| `find_products` | "Find wireless office products under catalog" | [ ] | [ ] | [ ] |
| `add_policy_document` | Admin adds a short numbered policy document and retrieves it via search | [ ] | [ ] | [ ] |
| `update_company_playbook` | Admin updates per-company playbook skill and verifies it reflects in skills read | [ ] | [ ] | [ ] |

### Bulk Imports (Queues) and Durable Reports (Workflows + Tasks)

| Tool | Test Prompt / Scenario | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `bulk_import_orders` | Submit a 3-row CSV with 2 valid rows and 1 invalid SKU | [ ] | [ ] | [ ] |
| `get_import_status` | Poll import ID until completed and verify 2 succeeded, 1 failed | [ ] | [ ] | [ ] |
| `generate_sales_report` | Start MCP Task report generation for 2025 (12 months) and poll until waiting approval | [ ] | [ ] | [ ] |
| `start_sales_report` | Start sales report via explicit tool for 2025 (6 months) | [ ] | [ ] | [ ] |
| `get_report_status` | Poll `runId` to inspect progress and summary | [ ] | [ ] | [ ] |
| `approve_report` | Admin approves pending report run; verify non-admin receives 403 | [ ] | [ ] | [ ] |

### Company Admin, Events, and Audit Tools

| Tool | Test Prompt / Scenario | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `list_my_companies` | "Which companies do I belong to?" | [ ] | [ ] | [ ] |
| `get_company_settings` | "Show our company currency and sales threshold" | [ ] | [ ] | [ ] |
| `update_company_settings` | Admin updates `salesThreshold`; verify KV cache invalidation and non-admin 403 | [ ] | [ ] | [ ] |
| `list_company_members` | "List members in my company" | [ ] | [ ] | [ ] |
| `invite_member` | Admin invites a test email as `member` | [ ] | [ ] | [ ] |
| `remove_member` | Admin removes the invited test member; verify last-admin guard | [ ] | [ ] | [ ] |
| `list_recent_events` | "List recent order and threshold domain events" | [ ] | [ ] | [ ] |
| `list_audit_logs` | Admin inspects recent tool audit log entries | [ ] | [ ] | [ ] |

## 3. Resources, Prompts, and Skills Checklist

| Primitive | URI / Name | Verification | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Resource | `stockroom://company/settings` | Returns current company JSON settings (`cacheScope: private`) | [ ] | [ ] | [ ] |
| Resource Template | `stockroom://orders/{orderId}` | Returns order details for own company; rejects cross-tenant ID | [ ] | [ ] | [ ] |
| Prompt | `sales_review_prompt` | Generates structured review prompt for requested period | [ ] | [ ] | [ ] |
| Skills Extension | `io.modelcontextprotocol/skills` | Shared skill + company playbook visible only to owning tenant | [ ] | [ ] | [ ] |

## 4. MCP Apps Widgets Checklist (All 4 Widgets)

| Widget | Resource URI | Trigger Tool | Interactive Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| Orders Table | `ui://stockroom/orders-table.html` | `list_orders` | Renders rows, status badges, pagination, and view-order action | [ ] | [ ] | [ ] |
| Sales Chart | `ui://stockroom/sales-chart.html` | `get_sales_summary` | Renders grouped revenue bars and currency formatting | [ ] | [ ] | [ ] |
| Order Form | `ui://stockroom/order-form.html` | `open_order_form` | Selects customer/product, adds line items, submits order | [ ] | [ ] | [ ] |
| Task Status | `ui://stockroom/task-status.html` | `generate_sales_report` / `get_report_status` | Shows live progress bar, approval state, and report metrics | [ ] | [ ] | [ ] |

## 5. Extensions: Tasks, Events, and Elicitation Confirmations

| Feature | Scenario | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| MCP Tasks (`io.modelcontextprotocol/tasks`) | Call `generate_sales_report` with task execution | Returns task handle, supports `tasks/get`, `tasks/list`, `tasks/result`, and `tasks/cancel` | [ ] | [ ] | [ ] |
| MCP Events (`io.modelcontextprotocol/events`) | Subscribe to `order.created`, create an order, then replay/list | Event queued, deduplicated, visible in `list_recent_events`, and isolated per tenant | [ ] | [ ] | [ ] |
| Elicitation (Form Mode) | Call `cancel_order` on a client supporting elicitation | Prompts user to confirm cancellation before mutating DB | [ ] | [ ] | [ ] |
| Elicitation Fallback (Two-Call `input_required`) | Call `cancel_order` without confirmation on a client without elicitation | Returns `status: "input_required"` + HMAC-sealed `requestState` bound to org/user/tool/args; re-call with `confirm: true` + `requestState` succeeds; tampered or cross-user `requestState` is rejected | [ ] | [ ] | [ ] |

## 6. Host Differences Log

Record observed differences during manual testing before committing `claude.png` and `chatgpt.png`:

- `claude.ai`: OAuth flow, widget sandbox sizing, Skills/Tasks/Events support status.
- `Claude Desktop`: Local connector config, OAuth browser handoff, widget rendering.
- `ChatGPT`: Custom MCP server connection, widget height/theme adaptation, two-call fallback behavior if elicitation is unavailable.
