# Architecture: Stockroom MCP Apps (CCDV-F Bootcamp Part I)

This document defines the end-to-end technical architecture for **Build and Sell MCP Apps: The CCDV-F Bootcamp Part I**, grounded in `AGENTS.md`, `docs/agent-factory-stack.md`, `SUBMITTING.md`, and Steps 01 through 21.

---

## 1. System Overview

Every step builds and deploys a self-contained remote MCP server on Cloudflare Workers (`learn-mcp-step-NN`) for one client, **Stockroom**, a startup providing AI-native back-office software to small distributors and retailers. Stockroom's customers are independent companies (tenants) with separate staff, roles, and data.

- **Stockroom Sales Assistant (Steps 01-20):** Starts as a minimal remote MCP server (Step 01), evolves into a Workers KV notes server with resources, prompts, and Better Auth OAuth + company roles (Steps 02-04), migrates business data to Neon Postgres in 3NF with Hyperdrive and forced row-level security (Steps 05-06), adds multi-tenant routing and cross-tenant testing (Step 07), adds `pgvector` + Workers AI `bge-m3` semantic search with citations and abstention (Step 08), adds React MCP Apps widgets and Skills over MCP (Steps 09-10), adds Durable Objects, Queues, Workflows, MCP Tasks, and Events (Steps 11-15), hardens security, testing, evals, observability, and production CI/CD (Steps 16-18), and culminates in an intent-driven generative UI sales dashboard with Stripe test-mode billing and directory distribution (Steps 19-20).
- **Stockroom Inventory Capstone (Step 21):** A new standalone client-ready MCP app for inventory and purchasing (products, stock levels, suppliers, purchase orders) built from the required bootcamp **Core** plus at least two justified **Extras**, accompanied by `CLIENT.md` (discovery notes, proposal, pricing, acceptance tests), evaluation results, a 3-minute client demo video, and a project defence recording.

**Guiding Principle:** Build business capabilities, expose them over standard MCP, let AI clients (Claude and ChatGPT) provide the intelligence, and keep business records in a reliable, tenant-isolated system of record.

**Workflow Standard:** All steps follow the [Panaversity AI Method](docs/panaversity-ai-method.md) (human-directed, AI-executed, evidence-verified, human-approved, and iteratively improved via Dr. Gilsdorf grading rounds toward 9.5/10, with pass-or-fail tests always outranking grades).

---

## 2. Architecture Diagram

```mermaid
flowchart TD
    subgraph Clients["AI Clients (Intelligence Layer)"]
        Claude["Claude (claude.ai / Claude Desktop)"]
        ChatGPT["ChatGPT (Custom MCP Server)"]
        Inspector["MCP Inspector / CI Eval Runner"]
    end

    subgraph Edge["Cloudflare Workers (learn-mcp-step-NN)"]
        Handler["Stateless createMcpHandler (/mcp, Streamable HTTP, Spec 2026-07-28)"]
        Auth["Better Auth (OAuth, organization + optional @better-auth/sso)"]
        TenantCtx["Tenant Module (orgId, userId, role, tier + runtime DB re-check)"]
        Tools["MCP Tools, Resources, Skills (cacheScope: private) & Elicitation"]
        Widgets["MCP Apps React Widgets (@modelcontextprotocol/ext-apps, ui://)"]
        Router["Tenant DB Router (Shared RLS vs Dedicated Enterprise)"]
        DO["Durable Objects SQLite (UserState: drafts/limits; OrgUsage: plans)"]
        Queue["Cloudflare Queues + DLQ (Bulk CSV Imports & Event Fan-out)"]
        Workflow["Cloudflare Workflows (Durable Reports & MCP Tasks Engine)"]
        AI["Workers AI Binding (@cf/baai/bge-m3, 1024-dim embeddings)"]
        Obs["Structured JSON Logs & OpenTelemetry Traces"]
    end

    subgraph Data["Cloudflare Storage & Neon System of Record"]
        D1["Cloudflare D1 (Auth Data Only)"]
        KV["Cloudflare Workers KV (org:<orgId>:... notes, settings, cache)"]
        HDShared["Hyperdrive Shared Pool (Query Caching OFF)"]
        HDEnterprise["Hyperdrive Dedicated Pool (Query Caching OFF)"]
        NeonShared["Neon Postgres Shared DB (3NF + Forced RLS + pgvector)"]
        NeonEnt["Neon Postgres Enterprise DB (Dedicated Tenant DB)"]
        Stripe["Stripe Test Mode (Checkout + Signed Webhooks)"]
    end

    Claude -->|Streamable HTTP + OAuth Bearer| Handler
    ChatGPT -->|Streamable HTTP + OAuth Bearer| Handler
    Inspector -->|Streamable HTTP| Handler

    Handler --> Auth
    Auth --> D1
    Handler --> TenantCtx
    TenantCtx -->|Re-verify membership & role| D1
    TenantCtx --> Tools
    Tools --> Widgets
    Tools --> Router
    Tools --> KV
    Tools --> DO
    Tools --> Queue
    Tools --> Workflow
    Tools --> AI
    Tools --> Stripe
    Tools --> Obs

    Queue -->|TenantEnvelope + runtime role re-check| Router
    Workflow -->|TenantEnvelope + runtime role re-check| Router
    Stripe -->|Signed Webhook| Router

    Router -->|Shared Tier| HDShared --> NeonShared
    Router -->|Enterprise Tier| HDEnterprise --> NeonEnt
```

---

## 3. Agent Factory Stack Architecture

### 3.1 Language and TypeScript Tooling
- **Language:** TypeScript in strict mode with ES modules and `async`/`await` (no `any` without justification).
- **Type-Checking and Bundling:** TypeScript 7 runs for type-checking only (`noEmit: true`) via `npm run typecheck` (`wrangler types && tsc`). Wrangler bundles the Worker using esbuild.
- **Configuration:** `@types/node` installed, `moduleResolution: "bundler"`, `isolatedModules: true`. Each step sets `compatibility_date` to its creation date and omits the `nodejs_compat` flag (Node.js compatibility is enabled by default from `2026-08-04`).
- **Deliberate Omissions:** No ORM (raw parameterized SQL and numbered migrations keep SQL and RLS explicit) and no web framework such as Hono (`createMcpHandler` and Better Auth handle routing directly).

### 3.2 Stateless MCP Server (Cloudflare Workers)
- **Transport and Spec:** Streamable HTTP at `/mcp`, targeting MCP specification **2026-07-28**. (Informational context only: the next MCP specification release is planned for March 2027; when it ships, steps will be reviewed against its changelog without altering current 2026-07-28 production behavior.)
- **Handler:** Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) with MCP SDK v2, instantiated once at module level. Never use the deprecated `McpAgent` class.
- **Zero In-Memory State:** Workers may run fresh isolates per request; no session or business state is stored in memory between calls.
- **Spec Hygiene:** Do not use removed or deprecated features (protocol sessions, `initialize` handshake, Sampling, Roots, Logging feature, HTTP+SSE transport). Prefer Client ID Metadata Documents (CIMD) over Dynamic Client Registration.
- **Tool Contracts:** Every tool validates inputs with tight Zod schemas (required fields, enums, length/size bounds), returns structured content plus a short text summary, sets accurate tool annotations (`readOnlyHint`, `destructiveHint`, etc.), paginates responses to protect model context, and returns clear recoverable errors.

### 3.3 Identity, Auth, and Runtime Authority (Better Auth + D1)
- **Auth Engine:** Better Auth runs inside the Worker with Cloudflare **D1** dedicated exclusively to auth records (users, sessions, OAuth tokens, organizations, memberships, SSO providers).
- **Plugins:** `mcp` plugin (2026-07-28 OAuth authorization profile), `organization` plugin for companies (tenants) and roles (`member`, `admin`), and open-source `@better-auth/sso` for optional per-company OIDC/SAML single sign-on.
- **Per-Request Resolution:** Step 07's tenant module resolves `{ orgId, userId, role, tier }` once per request from the verified OAuth token (audience-checked). There is no switch-company tool, and no tool, resource, or prompt accepts `orgId` or `userId` as input.
- **Runtime Authority Re-Checks:** Membership and role are re-checked against D1 on every request and immediately before every consequential background action (Queue batch write, Workflow publish, Task continuation, billing change). If a user is removed or demoted mid-run, execution halts cleanly without performing the write.
- **Informational Context (Draft Auth Extensions):** MCP maintainers are drafting authorization extensions for client-bound tokens and cloud agent identity. These drafts are tracked as informational context only alongside the March 2027 next-spec horizon and do not change the 2026-07-28 Better Auth implementation.

### 3.4 System of Record: Neon Postgres, Hyperdrive, Dual Roles, and Forced RLS
- **Schema Design (Step 05+):** Normalized to 3NF (`customers`, `categories`, `products`, `orders`, `order_items`, plus `policy_documents`, `policy_passages`, `imports`, and billing tables). Every business row carries `org_id`, and `org_id` participates in every key and index. Each step from Step 05 uses its own Neon branch (`step-NN`) so migrations never break earlier deployed steps.
- **Connectivity (Step 06+):** Cloudflare **Hyperdrive** paired with standard `pg` (node-postgres) for connection pooling near Neon. **Hyperdrive query caching is strictly OFF** so cached answers never cross tenant boundaries. Never route Neon's HTTP/WebSocket serverless driver through Hyperdrive.
- **Dual Database Roles:** Separate owner/migration role (used only for DDL migrations) from a least-privilege runtime connector role without `BYPASSRLS`.
- **Forced Row-Level Security:** Every business table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK` policies tied to `current_setting('app.tenant_id', true)`. A single centralized transaction helper calls `SELECT set_config('app.tenant_id', $1, true)` at the start of every transaction.

### 3.5 Multi-Tenant Router and Scoped Helpers (Step 07+)
- **Hybrid Isolation Model:** Default shared-tier companies use shared tables with Forced RLS through a shared Hyperdrive binding. Enterprise-tier companies route through a dedicated Hyperdrive config to an isolated Neon database. Tools are unaware of the tenant's tier; numbered migrations run across all tenant databases.
- **Tenant Helpers:**
  - `tenantKey(orgId, ...)`: Prefixes all Workers KV keys as `org:<orgId>:...` (e.g., `org:<orgId>:user:<userId>:note:<noteId>` or `org:<orgId>:settings`).
  - `tenantObjectName(orgId, userId?)`: Names Durable Objects deterministically from verified identity (`org:<orgId>:user:<userId>` for per-user state, `org:<orgId>` for company-wide counters), never from tool arguments.
  - `TenantEnvelope`: Standard `{ orgId, userId, requestId }` metadata attached to every Queue message, Workflow run, Task handle, and Event payload.

### 3.6 Search by Meaning: pgvector and Workers AI `bge-m3` (Step 08+)
- **In-Database Vectors:** Embeddings live in Neon Postgres via `pgvector` (`vector(1024)`) inside `policy_passages` and `products` under the exact same Forced RLS policies and backups (no separate vector database).
- **Embeddings:** Generated via Cloudflare Workers AI binding (`AI`) using `@cf/baai/bge-m3` (1,024 dimensions).
- **Cite or Abstain:** `search_sales_policy` returns up to three matching passages with document name, line number, and similarity score, or returns `abstained: true` below the calibrated threshold so the model does not fabricate answers. `find_products` searches product descriptions semantically within the caller's company.
- **Deterministic CI Retrieval Testing:** A deterministic test embedder runs in unit tests and CI with zero network calls; real `bge-m3` embeddings run for measured evaluations against `evals/retrieval.json` (12 questions across two companies: answerable + abstention checks).

### 3.7 Interactive and Generative UI: React MCP Apps (Steps 09 and 19)
- **Standard APIs Only:** Widgets are React applications built exclusively with `@modelcontextprotocol/ext-apps` and bundled (`npm run build:widgets`) into self-contained `ui://` HTML/JS resources. No client-specific APIs (such as `window.openai`) are used without a standard MCP Apps baseline.
- **Sandboxed Rendering:** Hosts render `ui://` resources inside sandboxed iframes respecting host theming, CSP declarations, and `safeAreaInsets`. Every server tool invoked by a widget re-verifies caller auth and tenant scope.
- **Screen Progression:**
  - **Step 09 (Fixed Widgets):** Orders table, sales chart, and order-entry form selected by the model per user request.
  - **Steps 19 & 21 (Approved-Parts Generative UI):** The model composes screens from a library of server-approved widgets; the server validates every part and field before rendering. Open model-generated HTML is never used.

### 3.8 Skills over MCP (Step 10)
- **Shared and Per-Company Skills:** Exposes a shared `monthly-sales-review` skill (contains zero tenant data, invokes company-scoped tools) and a dynamic per-company `company-playbook` skill built from company settings in Neon (updated via admin-only `update_company_playbook`).
- **Private Caching:** Any `skills/list`, `skills/get`, or `resources/read` response that depends on the caller returns `cacheScope: "private"` to prevent cross-tenant cache leaks.

### 3.9 Per-User State, Queues, Workflows, Tasks, and Events (Steps 11-15)
- **Durable Objects (Step 11):** SQLite-backed `UserState` DO (`org:<orgId>:user:<userId>`) stores strongly consistent draft orders (with a 24-hour expiration alarm) and per-user write rate limits. In Step 20, a company-scoped DO (`org:<orgId>`) enforces concurrent monthly usage quotas.
- **Queues and DLQ (Step 12):** `bulk_import_orders` validates CSV headers and enqueues row batches to `order-imports` with a dead-letter queue (DLQ) for repeated failures. Consumer writes are idempotent via `(import_id, row_number)` keys, record progress in Neon's `imports` table, and re-check user membership/role before each batch.
- **Cloudflare Workflows (Step 13):** `generate_sales_report` executes multi-step paged reads from Neon, aggregates summaries, waits for manager approval via `step.waitForEvent`, re-checks approver authority before publishing, and writes the finished report to Neon.
- **MCP Tasks (Step 14):** Wraps the Step 13 Workflow behind standard `tasks/get` and cancellation handlers using the Workflow instance ID (verified against `orgId`), paired with a `TaskStatus` widget, runtime authority re-checks during `input_required`, and plain-tool fallbacks (`start_sales_report`, `get_report_status`).
- **MCP Events (Step 15):** Emits tenant-scoped `order.created` (minimal fields, no full PII) and `sales.threshold_reached` events. Subscriptions live in `UserState` DO; outbound delivery runs via Queue with unique event IDs for client deduplication; `list_recent_events` provides a plain-tool fallback.

### 3.10 Security Hardening and Elicitation (Step 16)
- **Threat Model (`SECURITY.md`):** Documents risks, mitigations, and automated proofs for token audience (`aud`) validation, least-privilege role enforcement, prompt-injection resistance (untrusted text in order/supplier notes cannot trigger writes), strict input bounds, secret redaction in logs/errors, and audit trails.
- **Elicitation Confirmations:** Destructive or costly actions use MCP Elicitation (form mode for confirmations, URL mode for payments/sensitive inputs in Step 20) via the stateless `input_required` pattern with an HMAC-SHA256-sealed `requestState` bound to `(orgId, userId, tool, arguments, expiresAt)`. Tampered, expired, or cross-tenant confirmations are rejected. Clients without elicitation use a plain two-call confirmation fallback.

### 3.11 Testing, Evals, Observability, and CI/CD (Steps 17-18)
- **Workers Runtime Tests:** Vitest with Cloudflare's Workers pool exercises real KV, D1, Durable Objects, and Queues bindings. Unit, MCP integration, and cross-tenant isolation tests run on every push in GitHub Actions CI.
- **Evals:** A 30-prompt eval suite in `evals/` validates expected tool, argument, and widget selection automatically and via manual passes in Claude and ChatGPT.
- **Observability (`OBSERVABILITY.md`):** Structured JSON logs (tool, `orgId`, `userId`, duration, status, error type; zero secrets or full PII), Workers Logs, and OpenTelemetry custom spans tracing calls across Neon, Queues, and Workflows.
- **Release Pipeline (Step 18):** Isolated staging and production environments (separate Neon branches, D1/KV bindings, and secrets), CI test gates before deploy, rollback steps, and a cross-client verification plan.

### 3.12 Billing and Distribution (Step 20)
- **Stripe Test Mode Only:** Three plans stored in Neon; company admins upgrade via URL-mode elicitation opening Stripe Checkout outside the chat (with a direct link fallback).
- **Webhooks and Quotas:** Webhook handler verifies Stripe signatures, handles duplicate and out-of-order events idempotently, cancels queued work on plan cancellation, and prevents one company's checkout session from altering another company's plan. Monthly usage is enforced atomically per company in a Durable Object.
- **Directory Pack (`DISTRIBUTION.md`):** Completed directory submission checklist and assets for Claude and ChatGPT directories (requires OAuth or authless, tool annotations, and screenshots).

---

## 4. Automatic-Fail Guardrails

Derived directly from `SUBMITTING.md` and `AGENTS.md`, any of the following causes an immediate step failure or disqualification:

1. **Cross-Tenant Data or Billing Leak:** Any path allowing Company A to read, infer, cache, or mutate Company B's rows, embeddings, KV keys, Durable Objects, Queue jobs, Workflows, Tasks, Events, Skills, plans, or usage quotas.
2. **Unrotated Committed Secret:** Committing `.dev.vars`, API keys, OAuth secrets, Stripe keys, or Neon connection strings to the public fork without immediate key rotation.
3. **Unreachable Live Server:** Submitting a `/mcp` URL in `NOTES.md` or the submission form that fails to respond or is torn down before grading completes.
4. **Plagiarism:** Submitting code copied from another student.
5. **Missing or Failed Milestone Project Defence:** Steps 04, 08, 10, 15, 18, and 21 require a pass/fail screen recording explaining the working server, one tool end to end, one tenant-isolation decision, and one human engineering change in your own words (reading an AI script fails).
6. **Repository Hygiene Violations:** Opening pull requests against `panaversity/learn-mcp` (all work stays in the personal fork), modifying bootcamp-owned files (`README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/*`, `docs/*`, or `step-NN-*/README.md`), or storing state in Worker memory.

---

## 5. Zero-Extra-Cost Adaptations

All 21 steps are engineered to run at **$0 incremental infrastructure cost** while preserving full protocol fidelity and grading compliance:

### 5.1 Neon Free 10-Branch Budget Management
- Neon's Free plan allows **10 branches per project** (`main` plus 9 working branches), while Steps 05 through 20 require 16 step branches (`step-05` to `step-20`) plus the Step 21 Capstone.
- **Strategy:**
  1. **Project Split (Zero Deletion Risk During Hackathon):** Create **Neon Project 1 (`stockroom-stage1`)** for `main` + `step-05` through `step-12` (9 branches total, under the 10-branch cap). At Step 13, create **Neon Project 2 (`stockroom-stage2`)** seeded from the Step 12 schema for `main` + `step-13` through `step-20` (9 branches total). Use a fresh branch/project (`stockroom-capstone`) for Step 21.
  2. **Post-Grading Cleanup:** Once earlier steps are graded, manually delete retired branches in the Neon Console (never delete `main`, active branches, or ungraded branches).

### 5.2 Provider-Agnostic Eval Runner Adapter (Steps 17-18)
- Step 17 specifies an automated `npm run evals` script calling the Claude API MCP connector (which normally requires a prepaid Anthropic API balance).
- **Zero-Cost Adapter:** Implement a modular `EvalRunner` interface reading the identical 30-prompt `evals/` dataset and producing the exact required Markdown results table:
  - **Primary Driver (`EVAL_PROVIDER=anthropic`):** Uses the Anthropic Claude API MCP connector when `ANTHROPIC_API_KEY` is configured.
  - **Zero-Cost Fallback Drivers (`EVAL_PROVIDER=gemini` or `EVAL_PROVIDER=openai`):** Connects directly to the live `/mcp` server over Streamable HTTP, fetches `tools/list`, maps tool schemas to Gemini (Google AI Studio free tier) or OpenAI function-calling APIs, executes `tools/call` on model selection, and grades tool/argument/widget accuracy identically.
  - **Manual Cross-Client Pass:** Always execute and record the manual pass in both Claude and ChatGPT alongside the automated run so both automated and manual evidence are present in `evals/`.

### 5.3 Client Plan and Extension Fallbacks (Claude Free / ChatGPT)
- **Primary & Secondary Testing:** Test every deployed step in Claude (`claude.ai` / Claude Desktop) and ChatGPT (custom MCP server), plus **MCP Inspector** for deterministic protocol-level inspection of tools, resources, prompts, skills, tasks, events, and widgets.
- **Extension Rollout & Plan Fallbacks:** Where an optional MCP extension (Skills over MCP in Step 10, Tasks in Step 14, Events in Step 15, or Elicitation in Steps 16 and 20) is unavailable in a specific client or account tier, verify the extension via MCP Inspector and automated Workers tests, verify the server's required plain-tool fallback inside Claude and ChatGPT, and record the verified client support status from the MCP Client Support Matrix in `NOTES.md`.
