# Step 20 Distribution & Directory Submission Package

Production MCP endpoint: `https://learn-mcp-step-20.ikhansahab23.workers.dev/mcp`

## 1. Public Directory vs. Custom Connector Guidance

- **Public Directory Listing (Claude Connectors Directory & ChatGPT Plugin Directory)**: Best for Stockroom's self-serve SaaS growth across hundreds of small distributors and retailers. Provides discovery, directory verification badges, and guided OAuth onboarding, but requires strict compliance with review criteria, public Privacy Policy / Terms of Service URLs, reviewer sandbox credentials, and curated screenshots.
- **Custom Connector URL**: Best when deploying an enterprise dedicated-database instance or private internal connector for a single paying client (no public listing review delay, custom SSO domain restriction, private SLA).

## 2. Claude Connectors Directory Checklist

Aligned with `.claude/skills/build-mcp-app/references/directory-checklist.md` and Anthropic's Connectors Directory review criteria:

| Area | Requirement | Stockroom Status | Evidence / Implementation |
| --- | --- | --- | --- |
| Auth | OAuth 2.1 with PKCE (DCR / CIMD); zero static bearer tokens | PASS | Better Auth OAuth + CIMD on `/api/auth/oauth2/*`, protected resource metadata at `/.well-known/oauth-protected-resource/mcp` |
| Tool annotations | Every tool sets `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` | PASS | All tools in `src/index.ts` declare explicit titles and hints |
| Tool names | `<= 64` chars, lowercase `snake_case` | PASS | All registered tool names are `<= 28` chars in `snake_case` |
| Widget layout | Inline height compact (`<= 500px` typical), no nested scroll traps, accessible contrast in Light and Dark themes | PASS | Shared `WidgetShell.tsx` and `theme.css` with WCAG-AA contrast tokens |
| Theming | Light/Dark adaptive color scheme adopting host CSS variables | PASS | `<meta name="color-scheme" content="light dark">`, `useHostStyles` + `useDocumentTheme` |
| External links | Use `app.openLink` and declare allowed link origins; no checkout/card forms inside widgets | PASS | `PlanUsage.tsx` uses `app.openLink` to external Stripe Checkout / upgrade URL; `checkoutInWidget: false` |
| Helper tools | Widget-only helper tools marked `_meta.ui.visibility: ["app"]` where applicable | PASS | All exposed tools are user/model-callable; no stray internal helpers leaked |
| Billing & governance | Paid-plan checks enforced on the server; URL-mode elicitation for payment; form-mode confirmation for costly/destructive actions | PASS | Atomic `OrgUsage` DO + Neon `company_subscriptions` + signed `/billing/webhook` |
| Screenshots | 3 to 5 PNGs, `>= 1000px` wide, cropped to app response without prompt text | PENDING | To be captured after live Claude + ChatGPT end-to-end walkthrough |

**Allowed Link URIs to Declare in Connector Submission:**
- `https://checkout.stripe.com`
- `https://learn-mcp-step-20.ikhansahab23.workers.dev`

## 3. ChatGPT Plugin Directory Submission Checklist

Aligned with OpenAI's Plugin / Custom MCP Server submission requirements:

- [x] Streamable HTTP MCP endpoint over HTTPS (`/mcp`) with stateless request handling (`createMcpHandler`).
- [x] OAuth 2.1 authorization code + PKCE discovery endpoints (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`).
- [x] Standard MCP Apps (`@modelcontextprotocol/ext-apps`) widgets only; zero `window.openai` lock-in.
- [x] Strict Zod input schemas (`.strict()`), concise model-facing descriptions, and clear recoverable errors.
- [x] Plain external upgrade URL fallback for hosts without URL-mode elicitation and two-call sealed token fallback for hosts without form-mode elicitation.
- [x] Read/write rate limits (`UserState` DO) and monthly company usage caps (`OrgUsage` DO).
- [ ] Host Privacy Policy and Terms of Service at permanent public HTTPS URLs on a production domain.
- [ ] Capture and attach ChatGPT desktop/web screenshots (`>= 1000px` wide) plus reviewer demo video.

## 4. Privacy Policy Draft (Stockroom Sales Assistant)

**Effective Date:** December 2026

1. **Data Collected**: Account profile details (name, email, organization membership and role stored in Cloudflare D1), company business records (customers, products, orders, sales policies, and import/report jobs stored in Neon Postgres under Forced Row-Level Security), temporary per-user draft orders (24-hour TTL in Cloudflare Durable Objects), monthly company usage counters, and Stripe subscription status identifiers (`stripe_customer_id`, `stripe_subscription_id`). Stockroom never collects, sees, or stores credit card numbers; all payment details are processed exclusively by Stripe on Stripe Checkout pages.
2. **How Data Is Used**: Strictly to execute authenticated MCP tool calls for the signed-in user's active company, render interactive MCP App widgets, enforce per-company plan quotas, and maintain tenant-scoped audit logs.
3. **Tenant Isolation & Security**: Every database row carries `org_id` with Postgres Forced RLS (`app.tenant_id`). Access tokens are bound to a single company and re-verified against D1 membership on every request and before every background Queue or Workflow action. Secrets, tokens, and PII are automatically redacted from operational logs.
4. **Subprocessors**: Cloudflare (Workers, D1, KV, Durable Objects, Queues, Workflows, Workers AI), Neon (Serverless Postgres), and Stripe (Billing & Subscriptions).
5. **Data Retention & Deletion**: Draft orders expire automatically after 24 hours. Company administrators may request full account and tenant data export or deletion by emailing `privacy@stockroom-example.com`.

## 5. Terms of Service Draft (Stockroom Sales Assistant)

1. **Service Description**: Stockroom provides a multi-tenant remote MCP server and interactive widget suite for sales operations, forecasting, bulk order imports, and durable reporting inside compatible AI hosts (Claude and ChatGPT).
2. **Subscription Plans & Quotas**: Usage is metered per company per UTC calendar month across three tiers: Free ($0/mo: 100 tool calls, 2 reports, 1 import), Pro ($29/mo: 2,500 tool calls, 25 reports, 20 imports), and Team ($99/mo: 15,000 tool calls, 200 reports, 100 imports). Only company owners or admins may initiate paid plan upgrades.
3. **Billing & Cancellations**: Paid subscriptions are billed monthly via Stripe. Plan changes take effect only upon verified Stripe webhook confirmation. If a subscription is canceled or becomes past due, queued background jobs stop at their next runtime verification step.
4. **Acceptable Use**: Customers may not attempt cross-tenant data access, bypass usage limits, or inject untrusted instructions into order or customer records.
5. **Limitation of Liability**: Provided "as is" during test-mode evaluation; production SLAs are governed by enterprise order forms.

## 6. Reviewer Test Account Plan

Provide reviewers with two isolated sandbox accounts in two separate companies so they can verify normal flows, role enforcement, billing upgrades, and tenant isolation:

| Account | Email | Role | Company | Seeded Plan | Purpose |
| --- | --- | --- | --- | --- | --- |
| Reviewer Admin (Company A) | `reviewer-admin@oasis-demo.stockroom.test` | `owner` | Oasis Grocers Demo | `free` (upgradable via Stripe test card `4242...`) | Test dashboard widgets, hit Free limit, trigger `request_plan_upgrade`, test cost confirmation, verify `get_my_plan` |
| Reviewer Staff (Company A) | `reviewer-staff@oasis-demo.stockroom.test` | `member` | Oasis Grocers Demo | `free` | Verify non-admin `request_plan_upgrade` and `approve_report` return `403 Forbidden` |
| Reviewer Isolation (Company B) | `reviewer-b@boreal-demo.stockroom.test` | `owner` | Boreal Pharmacy Demo | `pro` | Verify zero data or usage leakage from Company A |

## 7. Required Screenshots Inventory

Capture 4 high-resolution PNG screenshots (`>= 1000px` wide, cropped strictly to the assistant response & widget frame, no personal credentials or prompt bar visible):

1. `kpi-and-forecast.png`: `KpiCard` + `SalesChart` (forecast mode) showing live company revenue and 3-month projection.
2. `orders-table.png`: `DataTable` widget displaying sortable company orders with status pills.
3. `limit-and-upgrade.png`: Usage limit reached error + `request_plan_upgrade` external Stripe Checkout URL-mode elicitation.
4. `plan-usage-upgraded.png`: `get_my_plan` (`PlanUsage` widget) showing upgraded Pro/Team tier and monthly meters.

## 8. What Is Still Missing Before Submitting Publicly

1. **Custom Production Domain**: Attach a verified custom domain (e.g., `mcp.stockroom.app`) in Cloudflare DNS and update `BETTER_AUTH_URL` and Allowed Link URIs.
2. **Live Stripe Keys & Live Webhook Endpoint**: Swap test-mode `sk_test_` / `whsec_` secrets for Stripe Live Mode keys and configure the live Stripe webhook pointing to `/billing/webhook`.
3. **Hosted Legal Pages**: Publish the Privacy Policy and Terms of Service drafts at public `/privacy` and `/terms` URLs on the custom domain.
4. **Provisioned Reviewer Accounts**: Seed the 3 reviewer accounts above in the production D1 + Neon database with non-expired demo credentials before submitting the review form.
5. **Directory Screenshots & Demo Video**: Capture the 4 cropped `>= 1000px` PNG screenshots and a 2-minute walkthrough video in both Claude and ChatGPT.
