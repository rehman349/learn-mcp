https://learn-mcp-step-21.ikhansahab23.workers.dev/mcp

# Step 21 Capstone — Stockroom Inventory (FEFO Batch/Expiry & Purchasing)

## Done When

Stockroom Inventory is live on both staging (`https://learn-mcp-step-21-staging.ikhansahab23.workers.dev/mcp`) and production (`https://learn-mcp-step-21.ikhansahab23.workers.dev/mcp`) with Better Auth OAuth + D1 organizations, a fresh 3NF inventory schema with forced Row-Level Security on Neon, 15 tenant-scoped MCP tools, 4 composable React MCP App widgets, 3 justified extras (SQLite Durable Object `PurchaseOrderDraft`, Cloudflare Workflow `PoApprovalWorkflow`, and Skills over MCP with plain-tool fallback), 38/38 passing Workers runtime tests, 25/25 passing evaluation checks, CI/CD in GitHub Actions, and full client handover documentation.

---

## Architecture Diagram

```mermaid
flowchart TD
    Clients["Claude & ChatGPT Clients (Streamable HTTP /mcp)"] --> Worker["Cloudflare Worker: learn-mcp-step-21 (createMcpHandler)"]
    Worker --> Auth["Better Auth OAuth + Organizations (Cloudflare D1)"]
    Worker --> Tenant["Tenant Context & Security Guard (RBAC, Scopes, HMAC Confirm, Untrusted Wrapper)"]
    Tenant --> Neon["Neon Postgres 3NF Schema (Forced RLS via stockroom_app)"]
    Tenant --> DO["SQLite Durable Object: PurchaseOrderDraft (Per-User Draft & Rate Limits)"]
    Tenant --> WF["Cloudflare Workflow: PoApprovalWorkflow (Approval & Delivery Signals)"]
    WF --> Auth
    WF --> Neon
    Tenant --> Skills["Skills over MCP (weekly-reorder-review + Private Company Playbook)"]
    Worker --> Widgets["4 Self-Contained React MCP App Widgets (ui://stockroom-inv/*.html)"]
```

---

## Core Requirements Summary

| # | Core Requirement | Implementation in Step 21 | Status |
| --- | --- | --- | --- |
| 1 | Remote stateless MCP server on Cloudflare Workers | `createMcpHandler` at `/mcp` (`src/index.ts`), `wrangler.jsonc` staging + prod | Complete |
| 2 | Well-designed, Zod-validated, annotated tools | 15 strict Zod-validated tools with `readOnlyHint`/`destructiveHint` and structured content | Complete |
| 3 | OAuth authentication + companies & roles | Better Auth + D1 (`learn-mcp-step-13-auth`) with `owner`/`admin` -> `manager` and `member` -> `staff` | Complete |
| 4 | 3NF relational business database on Neon | `db/migrations/0001_stockroom_inventory.sql` (8 normalized tables) + 2-company seed | Complete |
| 5 | Multi-tenancy with forced Row-Level Security | `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table, `set_config('app.tenant_id', $1, true)`, `NOBYPASSRLS` role | Complete |
| 6 | Composable MCP App widgets (React, standard ext-apps) | 4 single-file widgets: `InventoryKpiCard`, `StockTable`, `ReorderForm`, `PurchaseOrderCard` | Complete |
| 7 | Security hardening | Strict JWT `iss`/`aud`/`exp`, manager RBAC, HMAC-sealed confirmations, `<untrusted_data>` wrapping, secret redaction | Complete |
| 8 | Tests, 25-prompt evals, and observability | 38 Workers runtime tests (`@cloudflare/vitest-plugin`), 25-prompt eval suite, trace-correlated JSON logs | Complete |
| 9 | Staging + production deploy, CI/CD, and handover docs | `wrangler.jsonc` prod + staging, `.github/workflows/step-21-cd.yml`, `SECURITY.md`, `RELEASE_CHECKLIST.md`, `CLIENT.md` | Complete |

---

## Justified Extras (3 Chosen)

| Extra | Business Need | Why a Simpler Option Is Not Enough | Estimated Running Cost |
| --- | --- | --- | --- |
| **1. Durable Objects (`PurchaseOrderDraft`)** | Warehouse clerks build supplier reorder baskets across multiple chat turns while also needing strict per-user read/write rate limits. | Worker memory is ephemeral across requests and isolates; writing unfinished draft clicks to Neon adds write contention and pollutes transactional purchase orders. A SQLite DO (`org:<orgId>:user:<userId>`) gives atomic, strongly consistent per-user state and rate limiting. | ~$0.15 / month per distributor (included in Workers Paid base for small teams) |
| **2. Cloudflare Workflows (`PoApprovalWorkflow`)** | A submitted PO waits hours or days for a manager's approval, and then days or weeks for physical truck delivery before posting FEFO batches into Neon. | A single MCP tool call cannot hold open for days, and a plain DB status column cannot orchestrate durable `waitForEvent` timeouts plus live D1 authority re-checks before executing each state transition. | ~$0.05 / month per distributor (~150 PO runs/month) |
| **3. Skills over MCP (`io.modelcontextprotocol/skills`)** | Every distributor follows the shared weekly FEFO review checklist plus its own private approval threshold and cold-chain reorder rules. | Hard-coding company procedures into tool descriptions bloats every tool call's token budget and leaks tenant rules across companies. Skills over MCP delivers on-demand, private (`cacheScope: "private"`) playbooks per tenant. | $0.00 incremental (served directly from Worker bundle + existing Neon `tenants` row) |

### Skills Fallback Plan
Clients that do not yet advertise `io.modelcontextprotocol/skills` (such as ChatGPT Plugins or older MCP hosts) call the plain read-only tool `get_reorder_playbook`, which reads the exact same tenant-scoped Neon playbook and approval threshold under forced RLS with `cacheScope: "private"`.

---

## Omitted Extras (10 Intentionally Excluded)

1. **Reference data & prompts:** Replaced by Skills over MCP and `get_reorder_playbook`, keeping tool and resource surfaces lean per the 2026-07-28 spec guidance.
2. **Company SSO (`@better-auth/sso`):** Target SMB distributors (5-25 warehouse users) sign in with email/password OAuth; enterprise IdP integration is deferred to Phase 2.
3. **Enterprise tier (dedicated Neon DB per tenant):** Shared Neon tables with forced RLS provide strong isolation for SMB distributors without paying for idle per-tenant Postgres clusters.
4. **Search by meaning (pgvector + Workers AI):** Warehouse operations filter by exact SKU, category, supplier, low-stock flag, and FEFO expiry window; semantic embeddings add latency and cost without improving deterministic stock lookups.
5. **Workers KV:** Inventory levels and PO approvals require strong consistency rather than eventually consistent 60-second cached reads, so Neon + SQLite DO cover all storage needs.
6. **Cloudflare Queues:** Purchase order creation and movement receipts are interactive, single-order transactions rather than high-fanout bulk CSV ingestion jobs.
7. **MCP Tasks:** `PoApprovalWorkflow` is driven cleanly through explicit human-checkpoint tools (`approve_purchase_order`, `confirm_po_delivery`), avoiding polling overhead for multi-day waiting periods.
8. **MCP Events:** Warehouse staff and managers pull live stock and PO state on demand during morning and weekly reviews; push event subscriptions are not required in Phase 1.
9. **Self-serve billing (Stripe):** B2B distributors are onboarded under annual or monthly invoiced retainers ($450/month) rather than self-serve credit card checkout.
10. **Directory listing:** Stockroom Inventory is deployed directly to paying B2B distributor clients by the FDE rather than distributed through a public consumer app directory.

---

## Evaluation Summary (25 Prompts)

- Evaluation suite: `evals/inventory-prompts.json` (25 prompts covering morning KPIs, FEFO expiry alerts, low-stock runway, stock movements, supplier directory, multi-turn DO draft building, PO approval & delivery workflows, HMAC-sealed destructive confirmations, RBAC denials, prompt injection resilience, cross-tenant refusal, and composed briefings).
- Full per-prompt results: [evals/RESULTS.md](evals/RESULTS.md) — **25/25 PASS (Offline / Static Contract Check)**; live Claude API MCP-connector eval execution is pending API credit/run.
- **Infrastructure note:** Due to the Cloudflare Free plan's 10-D1 limit and 10-Hyperdrive limit, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets.
- **Cross-Client Screenshots:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

---

## New Client Onboarding Steps

1. Create the client's Better Auth organization in D1 (`learn-mcp-step-13-auth`), invite their warehouse managers (`owner`/`admin`) and staff (`member`).
2. Insert the client's row into Neon `public.tenants` (`org_id`, `company_name`, `currency`, `reorder_approval_threshold_cents`, `playbook_markdown`) and load initial `suppliers`, `products`, and `stock_batches` with FEFO expiry dates.
3. Have each user connect `https://learn-mcp-step-21.ikhansahab23.workers.dev/mcp` in Claude (Settings -> Connectors) or ChatGPT (Custom MCP / Plugins), sign in, and select their company on the OAuth consent screen.
4. Run the 5 client acceptance prompts from `CLIENT.md` to confirm live FEFO data, RBAC separation, and widget rendering.

---

## Pricing and Infrastructure Cost Summary

- **Infrastructure cost:** ~$24.20/month for a standalone instance (Workers Paid $5 + Neon Launch $19 + DO/Workflows ~$0.20), dropping to **~$2.60/month per tenant** at 10 distributors on shared RLS.
- **Recommended B2B pricing:** **$450/month per distributor** (supported by ~$1,260/month average reduction in expiry write-offs documented in `CLIENT.md`).

---

## 3-Minute Demo Script

1. **0:00 - 0:40 (Problem & Executive Overview):** Sign in as Al-Noor Pharma & FMCG Distribution manager in Claude and ask for the morning warehouse overview (`get_inventory_kpis` -> `InventoryKpiCard` shows total valuation, low-stock SKUs, expiring/expired FEFO batches, and pending POs).
2. **0:40 - 1:25 (FEFO Expiry & Multi-Turn DO Reorder):** Ask for SKUs expiring within 14 days (`list_stock_levels` -> `StockTable` highlights expired and expiring-soon batches with Days-of-Stock Runway). Add low-stock SKUs across two turns into `PurchaseOrderDraft` (`add_to_po_draft` -> `ReorderForm`) and submit (`submit_po_draft` -> starts `PoApprovalWorkflow`).
3. **1:25 - 2:20 (Workflow Approval, Cost Variance & Security Guardrails):** Inspect the submitted PO (`PurchaseOrderCard` flags supplier unit-cost variance above baseline), approve as manager (`approve_purchase_order`), confirm delivery to auto-receive FEFO batches (`confirm_po_delivery`), and demonstrate HMAC-sealed confirmation when requesting a PO cancellation or expired-batch write-off.
4. **2:20 - 3:00 (Multi-Tenant Proof & Handover):** Switch to Harbor Fresh Wholesale to show completely isolated SKUs, POs, and private company reorder playbook, then show 38/38 passing Workers tests and 25/25 evals in CI.

---

## Video Links (To Be Added Before Final Submission)

- **Demo Video (<= 3 min):** `[ADD_DEMO_VIDEO_LINK]`
- **Technical Defence Video (<= 10 min):** `[ADD_DEFENCE_VIDEO_LINK]`

---

## 3 Distinct Client Test Prompts (Triggering 3 Different Widgets)

1. **Triggers `InventoryKpiCard` (`ui://stockroom-inv/kpi-dashboard.html`):**
   > "Give me our morning warehouse overview: total stock valuation, low-stock SKUs, FEFO batches expiring within 14 days, and pending purchase orders."
2. **Triggers `StockTable` (`ui://stockroom-inv/stock-table.html`):**
   > "Show me all products with batches expiring in the next 14 days or below their reorder point, including Days-of-Stock Runway and FEFO expiry status."
3. **Triggers `ReorderForm` (`ui://stockroom-inv/reorder-form.html`) and `PurchaseOrderCard` (`ui://stockroom-inv/po-card.html`):**
   > "Open my purchase order draft, add 60 packs of MED-INS-01 from sup_medcore, and then show me our open purchase orders waiting for manager approval."

---

## Sell the Work, Not the Software

Instead of pitching an MCP server license, the first service I would sell is a managed **Weekly FEFO Expiry Audit and Purchase-Order Prep Service** for regional pharma and FMCG cold-chain distributors (1 to 3 depots, 200 to 1,000 SKUs, like Al-Noor Pharma & FMCG Distribution in `CLIENT.md`). Each week, I run the Stockroom Inventory workflow on their batch data to deliver a prioritized 14-day expiry action list, cost-variance-checked supplier reorder drafts ready for manager approval, and a logged reconciliation of received and written-off stock inside Claude or ChatGPT. I would price it per result at **$125 per completed weekly replenishment and FEFO audit cycle** (~$500/month for four cycles), backed by the client's ~$4,200/month expiry write-off baseline where preventing even 30% of write-offs saves ~$1,260/month.

---

## Reflection

- **What I learned:** Turning a client brief into a multi-tenant MCP product is primarily an architecture and judgment exercise—keeping the core tight (forced Neon RLS, Better Auth organizations, standard MCP App widgets, and HMAC-confirmed guardrails) and justifying every extra by operational need and unit cost rather than showcasing unused services.
- **What was hard and how I got past it:** Keeping OAuth token verification, isolated JWKS keys, Durable Object per-user drafts, and Cloudflare Workflow manager re-checks working cleanly together inside the Workers test runtime took careful debugging; isolating each failure into deterministic Vitest runtime tests (expanding from 10 to 13 specs) let me prove every security and isolation boundary end to end.
- **What I will learn next on my own:** I will study production Hyperdrive connection pooling with dedicated enterprise tenant databases and practice live Claude and ChatGPT connector evals across changing MCP extension support matrices.
