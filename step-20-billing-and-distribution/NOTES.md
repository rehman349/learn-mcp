https://learn-mcp-step-20.ikhansahab23.workers.dev/mcp

## Done When

- Three cost-backed monthly plans (`free`, `pro`, `team`) and tenant-scoped billing tables (`billing_plans`, `company_subscriptions`, `stripe_checkout_sessions`, `stripe_webhook_events`) are migrated (`0016_billing_plans.sql`) with Forced RLS, `REVOKE TRUNCATE`, and least-privilege `stockroom_app` grants across both `dev` and `step-20` Neon branches (`neondb` and `stockroom_enterprise`).
- Per-company monthly usage is counted atomically in the SQLite-backed `OrgUsage` Durable Object (`idFromName("org:" + orgId)`) and enforced at the start of every non-exempt MCP tool call, while background Queue imports and Workflow reports re-check active subscription status at runtime.
- Upgrades run outside the chat via Stripe Checkout (URL-mode elicitation + plain external link fallback, admin/owner only), heavy-quota report/import actions ask for HMAC-sealed form-mode confirmation first, and `POST /billing/webhook` verifies Stripe HMAC-SHA256 signatures, deduplicates events, ignores out-of-order events, and resolves company ownership strictly from Neon stored records.
- `PlanUsage` (`ui://stockroom/plan-usage.html`) displays live plan limits and monthly meters with an external upgrade link (`checkoutInWidget: false`).
- `npm run build:widgets`, `npm run typecheck`, and `npm run test:workers` (13/13 files, 49/49 tests including all 7 billing attack scenarios in `tests/billing/billing-security.spec.ts`) pass 100%.
- `learn-mcp-step-20` is deployed live on Cloudflare Workers with encrypted secrets, verified `GET /health` (200), unauthenticated `POST /mcp` (401), and unsigned `POST /billing/webhook` (400).

## 3-Plan Pricing & Unit Economics (Cloudflare + Neon)

Because Stockroom is a connector-native MCP app, customers bring their own Claude or ChatGPT model subscription. Pricing covers Cloudflare Workers, Durable Objects, Queues, Workflows, Workers AI (`bge-m3` embeddings), Neon serverless Postgres compute/storage, and Stripe processing fees (~2.9% + $0.30):

| Plan | Monthly Price | Monthly Tool Calls | Monthly Sales Reports (Workflow) | Monthly Bulk Imports (Queue) | Estimated Infra + Stripe Cost / Co. | Gross Margin |
| --- | --- | --- | --- | --- | --- | --- |
| `free` | $0/mo | 100 | 2 | 1 | ~$0.05/mo (free-tier acquisition) | Trial / lead-gen |
| `pro` | $29/mo | 2,500 | 25 | 20 | ~$2.40/mo ($1.14 Stripe + ~$1.26 CF/Neon) | ~91.7% |
| `team` | $99/mo | 15,000 | 200 | 100 | ~$8.50/mo ($3.17 Stripe + ~$5.33 CF/Neon) | ~91.4% |

## Stripe Test-Mode & Billing Security Summary

- **Test Mode Only**: Live Stripe keys (`sk_live_`) are rejected in code; test-mode secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TEAM`) are stored strictly as encrypted Cloudflare Worker secrets (safe test placeholders are active and can be swapped anytime with `wrangler secret put`).
- **Role & Tenant Authority**: `request_plan_upgrade` refuses `member` callers with `403 Forbidden`. Only `owner` or `admin` callers can create a Checkout session, which is recorded in `stripe_checkout_sessions(session_id, org_id, plan_id, created_by_user_id)`.
- **Webhook Hardening (`POST /billing/webhook`)**:
  - Verifies `Stripe-Signature` (`t=...,v1=...`) with HMAC-SHA256 constant-time comparison and a 5-minute replay tolerance window (returns HTTP 400 on failure).
  - Deduplicates every event ID via `stripe_webhook_events` (`ON CONFLICT DO NOTHING`).
  - Resolves `org_id` strictly from Neon's `resolve_billing_org_by_session` / `resolve_billing_org_by_subscription` `SECURITY DEFINER` helpers — never trusting client or Stripe `metadata`.
  - Ignores out-of-order events where `event.created < last_billing_event_created`.
- **Atomic Concurrency & Runtime Cancellation**:
  - `OrgUsage` SQLite DO serializes `checkAndIncrement` inside `transactionSync`, ensuring 20 concurrent calls against a limit of 5 allow exactly 5 and reject 15, with zero cross-company counter leakage.
  - Queued bulk imports (`src/imports.ts`) and Workflow sales reports (`src/reports-workflow.ts`) re-verify active subscription status at runtime and refuse work cleanly if the company's plan was canceled while queued.
- **Elicitation & Checkout Outside Chat**:
  - `request_plan_upgrade` returns `input_required` with URL-mode elicitation (`mode: "url"`) + plain external Checkout link fallback.
  - Heavy-quota `bulk_import_orders`, `start_sales_report`, and `generate_sales_report` calls return `input_required` with form-mode cost confirmation (`mode: "form"`) and Step 16's HMAC-sealed `requestState`.

## Distribution & Directory Submission

- Completed Claude Connectors Directory and ChatGPT Plugin Directory checklists, Privacy Policy draft, Terms of Service draft, Reviewer Test Account plan, screenshot specs, and remaining pre-submission items: [DISTRIBUTION.md](./DISTRIBUTION.md)

## Claude & ChatGPT Billing Verification Prompts

Prompts used to verify billing end-to-end in Claude (`claude.png` committed):

1. **Inspect current plan & usage (`PlanUsage` widget)**:
   `Show my company's current plan and monthly usage limits.`
2. **Test heavy-quota cost confirmation (form-mode elicitation / sealed fallback)**:
   `Start a 12-month sales report for 2025.`
3. **Trigger test-mode upgrade (URL-mode elicitation + external link)**:
   `Upgrade our company plan to Pro.`
4. **Verify post-upgrade state (`PlanUsage` widget)**:
   `Refresh my company plan and confirm our Pro limits are active.`

## Infrastructure & Architecture Notes

- **Shared D1 and Neon connection:** Due to the Cloudflare Free plan's 10-D1 limit and 10-Hyperdrive limit, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets.
- **Module boundaries:** Documented in [ARCHITECTURE.md](./ARCHITECTURE.md) and enforced via `npm run check:architecture` (`bash scripts/check-architecture.sh`).
- **Client status:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Reflection

- **What I learned:** Separating atomic monthly usage enforcement in a per-company Durable Object (`OrgUsage`) from verified, idempotent Stripe webhook state in Neon ensures concurrent calls cannot exceed plan limits and one tenant can never alter another company's subscription.
- **What was hard and how I got past it:** Handling duplicate and out-of-order Stripe webhooks safely without trusting client or Stripe metadata required resolving company ownership strictly from Neon stored session/subscription helpers and proving all seven attack scenarios in `tests/billing/billing-security.spec.ts`.
- **What I will learn next on my own:** Implementing metered usage-based add-ons, invoice reconciliation, and live Connectors Directory submission reviews.
