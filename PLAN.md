# Execution Plan: CCDV-F Bootcamp Part I Hackathon

**Window:** 27 Nov 2026 to 13 Dec 2026 (11:59 PM PKT) -- 16-day execution schedule.  
**Strategy:** Two-stage, zero-extra-cost delivery. Stage 1 locks the complete **Professional Track (Steps 00-10)** with Milestone Defences #1-#3 by Day 8. Day 9 acts as a formal Go/No-Go gate to escalate into **Stage 2 (Steps 11-21)** for the full **Advanced Track** and **Stockroom Inventory Capstone**.

---

## 1. Two-Stage 16-Day Schedule

### Stage 1: Lock Professional Track (Days 1-8 | 27 Nov - 04 Dec 2026)

| Day | Date | Target Steps | Key Milestones & Outputs |
| --- | --- | --- | --- |
| Day 1 | Fri 27 Nov 2026 | Step 00, Step 01, Step 02 | Environment verified, `ARCHITECTURE.md`, `PLAN.md`, `step-00-done`; minimal remote MCP server (`learn-mcp-step-01`); Workers KV notes toolset (`learn-mcp-step-02`). |
| Day 2 | Sat 28 Nov 2026 | Step 03, Step 04 | Resources (`note://{id}`) and prompt (`summarize_notes`); Better Auth + D1 + `organization` plugin + admin role check; **Defence Video #1 (Step 04)**; Milestone 1 (Foundation Track) locked. |
| Day 3 | Sun 29 Nov 2026 | Step 05 | Neon Postgres Project 1 (`step-05`), staging flat sales load, 3NF schema with `org_id`, read-only schema/business tools, ER diagram in `NOTES.md`. |
| Day 4 | Mon 30 Nov 2026 | Step 06 | Hyperdrive (query caching OFF), dual DB roles, Forced RLS on all business tables, paginated `list_orders`, `get_sales_summary`, transactional `create_order`, planted-bug RLS test matrix. |
| Day 5 | Tue 01 Dec 2026 | Step 07 | `TENANCY.md`, per-request tenant context module, tenant router (shared RLS + dedicated enterprise Neon DB), tenant helpers (`tenantKey`, `tenantObjectName`, `TenantEnvelope`), company admin tools, `tests/tenancy/` cross-tenant suite. |
| Day 6 | Wed 02 Dec 2026 | Step 08 | `pgvector` on Neon + Workers AI `bge-m3` (1024-dim), `search_sales_policy` (cite or abstain), `find_products`, `add_policy_document`, deterministic CI embedder, `evals/retrieval.json` in CI; **Defence Video #2 (Step 08)**; Milestone 2 locked. |
| Day 7 | Thu 03 Dec 2026 | Step 09 | React MCP Apps widgets (`@modelcontextprotocol/ext-apps`): orders table, sales chart, order-entry form; `build:widgets` script; tenant-verified widget calls in Claude and ChatGPT. |
| Day 8 | Fri 04 Dec 2026 | Step 10 + Buffer | Shared `monthly-sales-review` skill + per-company `company-playbook` skill (`cacheScope: "private"`), `update_company_playbook`; **Defence Video #3 (Step 10)**; update submission form with Step 10 checkpoint; Milestone 3 (Professional Track) locked. |

### Day 9 Go/No-Go Checkpoint (Sat 05 Dec 2026)

Before starting Stage 2, verify all gate criteria:
1. Steps 00 through 10 are committed, tagged (`step-00-done` to `step-10-done`), and pushed to `origin/main`.
2. Every live Worker (`learn-mcp-step-01` to `learn-mcp-step-10`) responds at `/mcp` and matches the URL at the top of its `NOTES.md`.
3. Screenshots (`claude.png` and `chatgpt.png`) are committed for Steps 01-10 with private data cropped out.
4. Defence Videos #1 (Step 04), #2 (Step 08), and #3 (Step 10) are publicly accessible without login and linked in `NOTES.md`.
5. Submission form (`https://forms.gle/u1m8F7UjDJxk3J9M6`) is submitted/updated with Step 10 so the Professional Track is permanently secured.

**Decision Rule:**
- **GO (all 5 checks pass by Day 9 noon):** Immediately proceed to Stage 2 (Steps 11-21).
- **NO-GO (gaps remain in Steps 01-10):** Spend Day 9 closing every Stage 1 gap and re-verifying before starting Step 11.

### Stage 2: Escalate to Advanced Track & Capstone (Days 9-16 | 05 Dec - 13 Dec 2026)

| Day | Date | Target Steps | Key Milestones & Outputs |
| --- | --- | --- | --- |
| Day 9 | Sat 05 Dec 2026 | Go/No-Go + Step 11 | Pass Stage 1 gate; SQLite-backed `UserState` Durable Object (`org:<orgId>:user:<userId>`) for draft orders (24h alarm) and per-user rate limits. |
| Day 10 | Sun 06 Dec 2026 | Step 12, Step 13 | `order-imports` Queue + DLQ for idempotent CSV bulk imports with mid-run user-removal check; start Neon Project 2 at Step 13; `generate_sales_report` Workflow with approval event and runtime demotion check. |
| Day 11 | Mon 07 Dec 2026 | Step 14, Step 15 | MCP Tasks wrapping Step 13 Workflow (`tasks/get`, cancel, `TaskStatus` widget, plain-tool fallback); MCP Events (`order.created`, `sales.threshold_reached`, Queue fan-out, `list_recent_events` fallback); **Defence Video #4 (Step 15)**; Milestone 4 locked. |
| Day 12 | Tue 08 Dec 2026 | Step 16 | `SECURITY.md` threat model, audience validation, prompt-injection tests, HMAC-sealed `requestState` elicitation confirmations + two-call fallback, audit logging. |
| Day 13 | Wed 09 Dec 2026 | Step 17 | Vitest Cloudflare Workers runtime tests, 30-prompt `evals/` suite with zero-cost provider adapter + manual Claude/ChatGPT pass, GitHub Actions CI, structured logs/traces, `OBSERVABILITY.md`. |
| Day 14 | Thu 10 Dec 2026 | Step 18 | Staging + production environments, CI/CD pipeline with pre-deploy isolation gate, rollback checklist, cross-client test plan; **Defence Video #5 (Step 18)**; Milestone 5 locked. |
| Day 15 | Fri 11 Dec 2026 | Step 19, Step 20 | Intent-driven approved-parts generative UI sales dashboard; Stripe test-mode billing (3 plans, URL-mode elicitation checkout, signed webhooks, company DO usage limits, `get_my_plan` widget, `DISTRIBUTION.md`). |
| Day 16 | Sat 12 - Sun 13 Dec 2026 (11:59 PM PKT) | Step 21 + Final QA | **Stockroom Inventory Capstone**: all Core rows + at least 2 justified Extras, `CLIENT.md` (discovery, proposal, pricing, acceptance tests), eval results, 3-minute client demo video, **Defence Video #6 (Step 21)**, full live-URL audit, final submission form update before 11:59 PM PKT. |

---

## 2. Master Tracking Table (Steps 00-21)

| Step | Worker Name | Neon Branch | Deliverables | Required Tests | Defence Video | Tag | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 00 | N/A | N/A | `ARCHITECTURE.md`, `PLAN.md`, `step-00-readiness-check/NOTES.md`, remotes configured | Tool versions (Node >= 24, npm, git, wrangler), 7 readiness checks | None | `step-00-done` | Done |
| 01 | `learn-mcp-step-01` | N/A | Stateless `createMcpHandler` at `/mcp`, `greet` and `get_time` tools, `NOTES.md`, screenshots | `typecheck`, MCP Inspector, Claude + ChatGPT | None | `step-01-done` | Done |
| 02 | `learn-mcp-step-02` | N/A | Workers KV notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`), Zod schemas, annotations, `NOTES.md` | `typecheck`, tool selection comparison, Claude + ChatGPT | None | `step-02-done` | Done |
| 03 | `learn-mcp-step-03` | N/A | `note://{id}` resources, `summarize_notes` prompt, existing notes tools, `NOTES.md` | `typecheck`, MCP Inspector resource/prompt check, Claude + ChatGPT | None | `step-03-done` | Done |
| 04 | `learn-mcp-step-04` | N/A | Better Auth + D1 + `organization` plugin, `org:<orgId>:user:<userId>:note:<noteId>` KV keys, admin-only `list_company_members` | Auth flow, role check, user/org key isolation, Claude + ChatGPT | **Defence #1** (<= 5 min) | `step-04-done` | Built and deployed, awaiting `claude.png` + Defence Video #1 |
| 05 | `learn-mcp-step-05` | P1: `step-05` | Neon migrations (staging + 3NF tables with `org_id`), `describe_schema`, `answer_business_question`, `compare_designs`, ER diagram in `NOTES.md` | Clean migration on fresh branch, parameterized query scoping, Claude + ChatGPT | None | `step-05-done` | Pending |
| 06 | `learn-mcp-step-06` | P1: `step-06` | Hyperdrive (caching OFF), dual DB roles, Forced RLS, `list_orders`, `get_sales_summary`, transactional `create_order` | RLS data matrix catching planted bugs, pagination/tx tests, Claude + ChatGPT | None | `step-06-done` | Pending |
| 07 | `learn-mcp-step-07` | P1: `step-07` (+ dedicated enterprise DB) | `TENANCY.md`, tenant context module, tenant router, helpers, company admin tools, optional OIDC SSO | `tests/tenancy/` cross-tenant suite (shared + dedicated, guessed IDs, removed user) | None | `step-07-done` | Pending |
| 08 | `learn-mcp-step-08` | P1: `step-08` | `pgvector` migration, `bge-m3` embeddings, `search_sales_policy` (cite/abstain), `find_products`, `add_policy_document`, `evals/retrieval.json` | Deterministic CI retrieval eval, cross-tenant search isolation, Claude + ChatGPT | **Defence #2** (<= 5 min) | `step-08-done` | Pending |
| 09 | `learn-mcp-step-09` | P1: `step-09` | React MCP Apps widgets (`@modelcontextprotocol/ext-apps`): orders table, sales chart, order-entry form, `build:widgets` | Widget build, tenant check on widget tool calls, cross-tenant suite, Claude + ChatGPT | None | `step-09-done` | Pending |
| 10 | `learn-mcp-step-10` | P1: `step-10` | Shared `monthly-sales-review` skill + per-company `company-playbook` skill, `update_company_playbook`, `cacheScope: "private"` | Cross-tenant `skills/list`, `skills/get`, `resources/read` tests, client support notes | **Defence #3** (<= 5 min) | `step-10-done` | Pending |
| 11 | `learn-mcp-step-11` | P1: `step-11` | `UserState` SQLite DO (`org:<orgId>:user:<userId>`), `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`, rate limits, 24h alarm | DO naming isolation, rate-limit enforcement, cross-tenant suite, Claude + ChatGPT | None | `step-11-done` | Pending |
| 12 | `learn-mcp-step-12` | P1: `step-12` | `bulk_import_orders`, `get_import_status`, `order-imports` Queue + DLQ, `imports` table, idempotent writes | Cross-tenant queue isolation, mid-import user removal refusal test, Claude + ChatGPT | None | `step-12-done` | Pending |
| 13 | `learn-mcp-step-13` | P2: `step-13` | `generate_sales_report` Workflow, `start_sales_report`, `get_report_status`, `approve_report` | Cross-tenant run refusal, mid-run approver demotion test, Claude + ChatGPT | None | `step-13-done` | Pending |
| 14 | `learn-mcp-step-14` | P2: `step-14` | MCP Tasks over Step 13 Workflow (`tasks/get`, cancel), `TaskStatus` widget, plain-tool fallback | Cross-tenant `tasks/get`/cancel refusal, user removal in `input_required` test | None | `step-14-done` | Pending |
| 15 | `learn-mcp-step-15` | P2: `step-15` | `order.created` and `sales.threshold_reached` events, Queue fan-out, DO subscriptions, dedup IDs, `list_recent_events` fallback | Cross-tenant event/subscription isolation, fallback verification, client support notes | **Defence #4** (<= 5 min) | `step-15-done` | Pending |
| 16 | `learn-mcp-step-16` | P2: `step-16` | `SECURITY.md`, token audience check, HMAC-sealed elicitation + two-call fallback, injection defenses, audit logging | Wrong audience, tampered/expired/cross-org confirmation, prompt injection, secret redaction | None | `step-16-done` | Pending |
| 17 | `learn-mcp-step-17` | P2: `step-17` | Vitest Workers pool suite, 30-prompt `evals/` + zero-cost adapter, structured logs/traces, GitHub Actions CI, `OBSERVABILITY.md` | CI passing (unit, MCP integration, cross-tenant), automated + manual eval tables | None | `step-17-done` | Pending |
| 18 | `learn-mcp-step-18` | P2: `step-18` (+ staging branch) | Staging & production deploys, CI/CD test-then-deploy pipeline, release & rollback checklist, cross-client test plan | Pre-deploy staging cross-tenant gate, environment isolation, full cross-client pass | **Defence #5** (<= 5 min) | `step-18-done` | Pending |
| 19 | `learn-mcp-step-19` | P2: `step-19` | Intent-driven sales dashboard composing server-approved widgets from Neon + pgvector data | Schema validation of composed screens, tenant scoping per intent/widget, Claude + ChatGPT | None | `step-19-done` | Pending |
| 20 | `learn-mcp-step-20` | P2: `step-20` | Stripe test-mode billing (3 plans, URL-mode elicitation checkout, signed webhooks), company DO usage limits, `get_my_plan`, `DISTRIBUTION.md` | Non-admin refusal, cross-org checkout refusal, webhook idempotency/order, concurrency limit, cancel stops jobs | None | `step-20-done` | Pending |
| 21 | `learn-mcp-step-21` | P3: `capstone` | **Stockroom Inventory** Core + >= 2 justified Extras, `CLIENT.md`, `NOTES.md`, eval results, 3-min demo video | Cross-tenant suite (2+ companies), security/injection tests, eval set, >= 3 intent screens in Claude + ChatGPT | **Defence #6** (<= 10 min) | `step-21-done` | Pending |

---

## 3. Standard Autonomous Per-Step Build and Self-Verification Loop

Execute this exact loop for every step from Step 01 to Step 21, following [the Panaversity AI Method](docs/panaversity-ai-method.md):

1. **Sync Fork:** Fetch upstream (`git fetch upstream`) and merge any bootcamp updates (`git merge upstream/main`) cleanly before starting. Verify zero modifications to bootcamp-owned files.
2. **Copy Skeleton and Provision Branch:** Copy only source and config files from `step-(NN-1)` into `step-NN-<name>/`, skipping `README.md`, `NOTES.md`, `node_modules/`, `.wrangler/`, `dist/`, and `.dev.vars`. Rename the Worker to `learn-mcp-step-NN` in Wrangler config. From Step 05 onward, create Neon branch `step-NN` from the previous branch and point local `.dev.vars`, Worker secrets, and Hyperdrive config to it.
3. **Plan and Define "Done When":** Read `step-NN-<name>/README.md`, `AGENTS.md`, and relevant `.claude/skills/` references (`build-mcp-server`, `build-mcp-app`). Write a concise 1-line `"Done when"` statement in `step-NN-<name>/NOTES.md` and define exact files, migrations, schemas, widgets, tenant checks, and tests before writing code.
4. **Build:** Implement tools, resources, prompts, widgets (`npm run build:widgets` from Step 09+), migrations, and automated tests. Provide `.dev.vars.example` with placeholder values only.
5. **Local Self-Verification:**
   - Run `npm run typecheck` (`wrangler types && tsc`) with zero errors.
   - Run `npm test` (unit, Workers runtime, RLS matrix, cross-tenant suite from Step 07+, retrieval eval from Step 08+, security tests from Step 16+).
   - Start `npm run dev` and verify `/mcp` using MCP Inspector (tools, schemas, annotations, errors, widgets, extensions).
6. **Dr. Gilsdorf Self-Grading and Second-AI Review:**
   - Run the Dr. Gilsdorf self-grading pass scoring **Correctness**, **Security & Tenant Isolation**, and **Clarity** out of 10 with concrete file and test evidence, iterating in small rounds toward 9.5/10 (pass-or-fail tests always outrank grades).
   - On milestone steps (**04, 08, 10, 15, 18, 21**), run an independent second-AI review (via Codex review-only on the local folder or a secret-free review zip in ChatGPT without showing prior grades), address valid findings, and re-run `npm run typecheck` and `npm test`.
7. **Deploy and Secret Setup:** Configure production secrets via `wrangler secret put` (never commit values) and deploy via `npm run deploy`.
8. **Live Client Verification and Artifacts:**
   - Smoke-test the deployed `https://learn-mcp-step-NN.<subdomain>.workers.dev/mcp` endpoint.
   - Connect and verify in Claude and ChatGPT (or record verified extension support status + working fallback in `NOTES.md`).
   - Save cropped, PII-free `claude.png` and `chatgpt.png` inside `step-NN-<name>/`.
   - Write `step-NN-<name>/NOTES.md` starting with the live `/mcp` URL, followed by the `"Done when"` statement, architecture notes, decisions, Dr. Gilsdorf review summary, eval results, defence video link on milestone steps, and a brief `"What this step taught me"` reflection.
9. **Secret and Guardrail Scan:** Run `git status` and `git diff --cached`. Confirm zero bootcamp-owned files changed and zero `.dev.vars`, API keys, tokens, passwords, or connection strings appear in staged files.
10. **Commit, Tag, Push, and Track:**
   - Commit with a descriptive message (`step-NN: <concise summary>`).
   - Tag `step-NN-done` (never move or delete a pushed tag; use `step-NN-done-v2` if a post-tag fix is ever needed).
   - Push via `git push origin main --tags`.
   - Update this `PLAN.md` status row and update the submission form at each milestone.

---

## 4. Neon 10-Branch Cleanup Schedule

Neon Free allows **10 branches per project**. To keep every active step live during the 16-day hackathon without hitting the branch cap or deleting ungraded branches prematurely:

| Phase | Neon Project | Active Branches | Branch Count | Action / Guardrail |
| --- | --- | --- | --- | --- |
| Steps 05-12 (Days 3-10) | Project 1 (`stockroom-stage1`) | `main`, `step-05`, `step-06`, `step-07`, `step-08`, `step-09`, `step-10`, `step-11`, `step-12` | 9 / 10 | Within Free limit with 1 spare slot (can hold dedicated enterprise test branch for Step 07, or place enterprise DB in a separate free project). |
| Step 07 Enterprise DB | Project 1b (`stockroom-enterprise-demo`) | `main` (dedicated tenant DB) | 1 / 10 | Isolates the enterprise tenant database cleanly without consuming Project 1's step branch budget. |
| Steps 13-20 (Days 10-15) | Project 2 (`stockroom-stage2`) | `main`, `step-13`, `step-14`, `step-15`, `step-16`, `step-17`, `step-18`, `step-19`, `step-20` | 9 / 10 | Created at Step 13 by replaying migrations 01-12 onto `main`, then branching `step-13`..`step-20`. Keeps Steps 05-12 completely untouched and live. |
| Step 18 Staging | Project 2 (or delete graded early branch) | `staging` (10th branch in Project 2) | 10 / 10 | Fits inside Project 2's 10-branch cap (`main` + 8 step branches + `staging` = 10). |
| Step 21 Capstone (Day 16) | Project 3 (`stockroom-capstone`) | `main`, `staging` | 2 / 10 | Dedicated project for Stockroom Inventory so the portfolio capstone stays live long term. |
| Post-Grading Cleanup | All Projects | Retain latest step + Capstone only | <= 2 | Manually delete graded branches in Neon Console (never delete `main`, active, or ungraded branches). |

---

## 5. Zero-Cost Resource Map

| Resource / Service | Steps | Free Tier / Plan | Cost | Limits & Guardrails |
| --- | --- | --- | --- | --- |
| Cloudflare Workers | 01-21 | Workers Free | $0 | 100k requests/day; over-limit fails cleanly instead of billing. |
| Cloudflare Workers KV | 02-04, 07+ | Workers Free | $0 | Sufficient for notes, company settings, and small caches. |
| Cloudflare D1 | 04+ | Workers Free | $0 | Used strictly for Better Auth identity/org records. |
| Cloudflare Hyperdrive | 06+ | Workers Free | $0 | Query caching OFF; pooled Postgres connections to Neon. |
| Cloudflare Workers AI | 08+ | Workers Free | $0 | Daily free Neuron allowance covers `bge-m3` policy/product embeddings; CI uses deterministic mock embedder. |
| Cloudflare Durable Objects | 11+ | Workers Free (SQLite backend) | $0 | Always configure SQLite-backed DO classes (default for new classes). |
| Cloudflare Queues + DLQ | 12+ | Workers Free | $0 | Covers bulk CSV import batches and event fan-out at bootcamp scale. |
| Cloudflare Workflows | 13-14 | Workers Free | $0 | Free runs retain state for 3 days; backs durable reports and MCP Tasks. |
| Neon Postgres (`pgvector`) | 05-21 | Neon Free | $0 | Scales to zero; 10 branches per project managed via Project 1 / 2 / 3 split above. |
| Stripe | 20, 21 (opt) | Free Account (Test Mode) | $0 | **Test mode keys only**; never enable live mode or live cards. |
| GitHub + GitHub Actions CI | All | GitHub Free (Public Fork) | $0 | Unlimited Actions minutes for public repositories; runs `typecheck`, Vitest, and cross-tenant suite on every push. |
| Eval Runner (Steps 17-18) | 17-18, 21 | Gemini Free Tier / OpenAI existing / Anthropic optional | $0 | Provider-agnostic runner supports Anthropic MCP connector when funded, or free Gemini/OpenAI function-calling adapter against live `/mcp`, plus mandatory manual Claude/ChatGPT pass. |
| AI Clients & Inspector | All | Claude + ChatGPT + MCP Inspector | $0 extra | Use existing accounts + free local `npx @modelcontextprotocol/inspector`; document extension support status and test fallbacks where needed. |
| Defence & Demo Videos | 04, 08, 10, 15, 18, 21 | OBS Studio / Windows Game Bar + Unlisted YouTube / Drive | $0 | Public link requiring no sign-in; recorded live in own words. |
