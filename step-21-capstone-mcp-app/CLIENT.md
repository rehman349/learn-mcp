# Client Discovery, Proposal, and Acceptance Record

**Client:** Al-Noor Pharma & FMCG Distribution
**Contacts:** Tariq Mahmood (Operations Director), Hina Siddiqui (Head of Warehouse Operations)
**Profile:** Regional distributor supplying 140 pharmacies and supermarkets across 2 temperature-controlled depots (~450 active SKUs, 8 warehouse staff, 2 approving managers).

---

## 1. 30-Minute Discovery Interview Notes

- **Primary pain — Expiry write-offs (FEFO blind spots):** Staff currently check a morning Excel export that sums stock per SKU without highlighting which lot expires next. Over the past quarter, 3.8% of cold-chain and dairy value (~$4,200/month) had to be written off because newer pallets were picked ahead of older batches.
- **Secondary pain — Fragmented reordering:** Warehouse staff send reorder requests via WhatsApp messages throughout the day. Managers lose track of which SKUs were already ordered, miss supplier unit-cost increases of 5-12% above contracted rates, and approve orders late in the evening.
- **Compliance & control gap:** Staff previously had shared spreadsheet edit rights, leading to accidental row deletions and unlogged write-offs. Tariq requires strict separation: staff may draft POs and log movements/deliveries, while only managers may approve POs, cancel POs, or write off expired stock (with explicit confirmation and audit trail).
- **Client tool preference:** Managers already use Claude and ChatGPT daily and explicitly asked not to deploy another standalone ERP portal that staff have to log into separately.

---

## 2. One-Page Engagement Proposal

### Objective
Deliver **Stockroom Inventory**, a multi-tenant remote MCP App connecting directly to Claude and ChatGPT so Al-Noor warehouse staff and managers can inspect FEFO expiry risk, build purchase orders across conversations, enforce manager approval workflows, and confirm stock receipts without leaving their AI workspace.

### In Scope
- Authenticated multi-tenant MCP server on Cloudflare Workers + Neon Postgres with forced Row-Level Security (RLS) and per-company isolation.
- 3NF inventory schema covering suppliers, products, FEFO stock batches, stock movements, purchase orders, line items, and tool audit logs.
- 4 interactive MCP App widgets (`InventoryKpiCard`, `StockTable` with FEFO pills and Days-of-Stock Runway, `ReorderForm` backed by a per-user Durable Object draft, and `PurchaseOrderCard` with baseline unit-cost variance alerts).
- Durable `PoApprovalWorkflow` that pauses for live manager approval (re-checking D1 role at run time) and pauses for delivery confirmation before posting FEFO batches into Neon.
- Company-specific reorder playbook exposed via Skills over MCP (`io.modelcontextprotocol/skills`) with a plain-tool fallback (`get_reorder_playbook`).
- Manager-only RBAC and HMAC-sealed confirmations on PO cancellations and expired-batch write-offs.

### Out of Scope (Phase 2 Candidates)
- Direct EDI/email transmission to external supplier ERPs (Phase 1 records `sent` status and PO details for procurement dispatch).
- Barcode/RFID handheld scanner hardware integration.
- Enterprise SAML SSO and dedicated single-tenant Postgres clusters (not needed for 10 users).
- Automated Stripe self-serve billing (invoiced monthly via B2B contract).

---

## 3. Monthly Pricing Backed by Infrastructure Cost Math

### Estimated Monthly Unit Infrastructure Cost (1 Client, 10 Users, ~6,000 MCP tool calls/month)

| Component | Usage Estimate | Monthly Cost |
| --- | --- | --- |
| Cloudflare Workers Paid (base + requests) | ~12,000 requests (well within 10M included) | $5.00 (shared across tenants; ~$0.50 allocated at 10 clients) |
| Cloudflare Durable Objects (SQLite DO) | ~6,000 DO reads/writes + <10 MB SQLite | ~$0.15 |
| Cloudflare Workflows | ~150 PO approval runs/month | ~$0.05 |
| Cloudflare D1 (Better Auth) | <50K auth queries/month | $0.00 (included) |
| Neon Postgres (Launch / Shared RLS cluster) | 0.25-1 CU autoscaling, <2 GB storage | $19.00 (shared across tenants; ~$1.90 allocated at 10 clients) |
| **Total direct infrastructure cost (1 dedicated / 10 shared)** | | **$24.20 single-tenant / ~$2.60 per tenant at 10 clients** |

### Proposed Monthly Retainer Price
- **Monthly SaaS + FDE Support Price:** **$450 / month** per distributor (includes hosting, backups, CI/CD updates, and 2 hours/month of playbook/catalog tuning).
- **Client ROI:** Cutting expiry write-offs by even 30% saves Al-Noor ~$1,260/month, delivering a ~2.8x monthly return on top of eliminating manual Excel/WhatsApp reconciliation.
- **Client Reaction to Price:** Tariq Mahmood noted that $450/month is reasonable against their ~$4,200/month write-off baseline but declined an upfront annual contract without live numbers; both Tariq and Hina agreed to start with a paid 30-day pilot at $450/month tied to tracking 14-day expiry write-offs and stockouts before committing to an annual retainer.

---

## 4. Live Demo Feedback Notes

- **What landed well:** Hina immediately praised the FEFO risk pills (`Expired`, `Expiring Soon`, `Safe`) and Days-of-Stock Runway bars inside `StockTable`, noting she could answer "what expires this week?" in one prompt instead of filtering three spreadsheet tabs.
- **Adjustments incorporated from demo:**
  1. Added explicit unit-cost variance badge (`>5%` warning) inside `PurchaseOrderCard` so Tariq spots supplier price creep before clicking Approve.
  2. Added `get_reorder_playbook` plain-tool fallback so staff using ChatGPT see Al-Noor's exact approval threshold and cold-chain reorder rules even when the client does not advertise Skills over MCP.
  3. Added explicit confirmation phrase (`CANCEL <PO-ID>` / `WRITEOFF <BATCH-ID>`) so managers never accidentally trigger a destructive action during a fast chat session.

---

## 5. Client Acceptance Tests (Client's Own Words)

| # | Acceptance Criterion (Client's Words) | Verification Evidence | Result |
| --- | --- | --- | --- |
| 1 | "Show me every cold-chain batch expiring in the next 14 days and tell me how many days of stock runway we have left." | `list_stock_levels(expiringWithinDays: 14)` renders `StockTable` sorted by FEFO expiry with runway bars and risk pills. | PASSED |
| 2 | "Let my warehouse clerk build a supplier reorder list across two or three chat messages without losing the items, then submit it for my approval." | `PurchaseOrderDraft` Durable Object persists items across `add_to_po_draft` / `remove_from_po_draft` / `get_po_draft` and submits a `pending_approval` PO + `PoApprovalWorkflow`. | PASSED |
| 3 | "Never let warehouse staff approve a PO, cancel a PO, or write off an expired batch — even if they ask directly or if a former manager was just demoted." | Server RBAC returns `Forbidden (403)` for staff on all 3 tools, and `PoApprovalWorkflow` re-checks D1 role live before approving (`Test 4` and `Test 8`). | PASSED |
| 4 | "When I cancel a PO or write off an expired batch, make me confirm the exact ID first so no one wipes data by mistake." | `cancel_purchase_order` and `write_off_expired_batch` return `status: "input_required"` with HMAC-sealed `requestState` bound to company, user, and arguments (`Test 5`). | PASSED |
| 5 | "Guarantee that another distributor on Stockroom can never see our SKUs, supplier pricing, POs, or reorder playbook." | Forced Neon RLS (`stockroom_app` `NOBYPASSRLS`), tenant-scoped DO keys, and private Skills URIs verified by cross-tenant suite (`Test 2`, `Test 7`, `Test 9`). | PASSED |
