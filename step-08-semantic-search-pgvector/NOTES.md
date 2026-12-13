https://learn-mcp-step-08.ikhansahab23.workers.dev/mcp

**Done when:** `search_sales_policy`, `find_products`, and admin-only `add_policy_document` run over `pgvector` (`vector(1024)`) with Workers AI `@cf/baai/bge-m3` under Forced RLS across both shared (`neondb`) and enterprise (`stockroom_enterprise`) databases, cite document and line or abstain below the calibrated threshold, pass `npm run typecheck`, `npm test`, and `npm run eval:retrieval`, and pass live edge smoke tests on `https://learn-mcp-step-08.ikhansahab23.workers.dev/mcp`.

## Plain-English Retrieval Concepts

- **Passages:** Each policy document is split into one short row per numbered rule (`document_id` + `line = 1..N`). Splitting by rule lets every tool response cite an exact rule such as `[discounts:1]` that a human can verify in seconds, rather than dumping a whole document into the prompt.
- **Embeddings:** An embeddings model (`@cf/baai/bge-m3` on Cloudflare Workers AI) turns a piece of text into a fixed-length list of 1,024 floating-point numbers (a `vector(1024)`). Texts with similar meaning land close together in this 1,024-dimensional space even when the user phrases a question differently from the document ("markdown" vs "discount", "send back" vs "return").
- **Cosine distance (`<=>`):** pgvector measures the angle between two vectors using `a <=> b = 1 - cosine_similarity(a, b)`. Smaller distance means closer meaning, so similarity is `1 - (embedding <=> query_vector)`.
- **Threshold and abstention:** Nearest-neighbor search always returns the closest row even when a question is completely off-topic (for example parental leave or home-office desk expenses). Enforcing a calibrated similarity threshold (`0.56` for real `bge-m3`, `0.25` for the deterministic test embedder) makes `search_sales_policy` return `passages: []` and `abstained: true` below the cutoff so the model states plainly that company policies do not cover the question instead of citing an unrelated rule.
- **Why queries and passages MUST use the exact same model:** Every embedding model learns its own private coordinate system. A 1,024-dimensional vector produced by Model A has no geometric relationship to a 1,024-dimensional vector produced by Model B; comparing them with `<=>` yields meaningless scores even when dimensions match. Therefore `npm run embed`, `add_policy_document`, `search_sales_policy`, and `find_products` all call the same Worker binding (`@cf/baai/bge-m3`) in production, and both `npm run embed` and `eval:retrieval:ci` use the same deterministic embedder in offline test mode.

## Multi-Tenant Schema and Security Design

- **Migrations `0008` and `0009`:** Applied across all four Neon databases (`dev:neondb`, `dev:stockroom_enterprise`, `prod:neondb`, `prod:stockroom_enterprise`).
  - Enabled `CREATE EXTENSION IF NOT EXISTS vector`.
  - Created `public.policy_documents` (`PRIMARY KEY (org_id, document_id)`) and `public.policy_passages` (`PRIMARY KEY (org_id, document_id, line)`, `FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents ON DELETE CASCADE`, `embedding vector(1024)`).
  - Added `description TEXT` and `description_embedding vector(1024)` to `public.products`.
  - Enabled and forced Row-Level Security (`ENABLE` + `FORCE ROW LEVEL SECURITY`) on both policy tables with identical fail-closed `USING` and `WITH CHECK` predicates on `current_setting('app.tenant_id', true)`.
  - Granted `SELECT, INSERT, UPDATE, DELETE` to least-privilege `stockroom_app` (`NOSUPERUSER`, `NOBYPASSRLS`) and revoked `TRUNCATE` on all nine public tables from both `stockroom_app` and `neondb_owner`.
- **Tool Contracts (`src/index.ts`, `src/retrieval.ts`, `src/embeddings.ts`):**
  - Every tool resolves `{ orgId, userId, role, tier }` from the verified OAuth JWT plus live D1 membership check and runs inside `forTenant` with `set_config('app.tenant_id', $1, true)`. No tool accepts `orgId`, `org_id`, `userId`, or `user_id`.
  - `embed()` validates that every returned vector has exact length 1,024 of finite numbers and throws `EmbeddingError` otherwise.
  - `add_policy_document` enforces live admin/owner role check (403 for members), enforces size/rule limits (max 32 KB, max 50 rules, max 1,500 chars per rule), embeds passages via `env.AI` before opening the database transaction, and atomically replaces the prior document version inside one `read_write` transaction.

## Retrieval Evaluation Results (`evals/retrieval.json`)

The 12-question evaluation suite tests two companies with distinct policies (Company A shared: 5% rep discount, Net 15 terms, 14-day returns; Company B enterprise: 15% rep discount, Net 45 terms, 30-day returns), with 5 answerable questions and 1 off-topic abstention question per company.

| Mode | Embedder | Threshold | `found_in_top_3` | `abstention_accuracy` | Min Answerable Top-1 | Max Off-Topic Top-1 | Gate Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Production Measured (`eval:retrieval:real`) | Workers AI `@cf/baai/bge-m3` | `0.56` | `10/10` (`100.0%`, all 10 at Rank 1) | `2/2` (`100.0%`) | `0.6874` (`a3`) | `0.4396` (`a6`) | PASS |
| Offline CI (`eval:retrieval:ci`) | Deterministic 1,024-dim token/concept hash | `0.25` | `10/10` (`100.0%`) | `2/2` (`100.0%`) | `0.3202` (`a3`) | `0.2121` (`b6`) | PASS |

- **Chosen Production Threshold (`0.56`):** Centered between the highest off-topic real `bge-m3` cosine similarity (`0.4396` on `a6`, `0.4116` on `b6`) and the lowest answerable real `bge-m3` cosine similarity (`0.6874` on `a3`), providing a `> 0.12` safety margin on both sides and trimming noisy secondary passages while keeping `100%` recall.
- **CI Integration:** `npm test` runs `vitest run && vitest run --config vitest.tenancy.config.ts && npm run eval:retrieval:ci`. Any regression below `90%` `found_in_top_3` or `100%` `abstention_accuracy` exits non-zero and fails the build offline without network calls.

## 3-SKU Hybrid Search Experiment (`find_products`)

Tested three exact product codes (`SKU-VAX-208`, `SKU-LOG-905`, `SKU-SAFFRON-50G`) plus one natural-language query (`"something for keeping vaccines cold"`) against live Neon `step-08-dev` using real `@cf/baai/bge-m3` embeddings:

| Query | Expected SKU | Pure Vector Top-1 (Margin vs Rank 2) | Hybrid Top-1 (Margin vs Rank 2) | Winner |
| --- | --- | --- | --- | --- |
| `SKU-VAX-208` | `SKU-VAX-208` | `0.5553` (`+0.1041` over `SKU-MILK-12` at `0.4512`) | `0.8149` (`sku_exact`, `+0.3637` margin) | Hybrid (`3.5x` margin) |
| `SKU-LOG-905` | `SKU-LOG-905` | `0.6182` (`+0.1577` over `SKU-COLD-410` at `0.4605`) | `0.8432` (`sku_exact`, `+0.3827` margin) | Hybrid (`2.4x` margin) |
| `SKU-SAFFRON-50G` | `SKU-SAFFRON-50G` | `0.6083` (`+0.1791` over `SKU-COLD-410` at `0.4292`) | `0.8387` (`sku_exact`, `+0.4095` margin) | Hybrid (`2.3x` margin) |
| `something for keeping vaccines cold` | `SKU-VAX-208` | `0.7138` (`+0.1278` over `SKU-LOG-905` at `0.5860`) | `0.7138` (`hybrid`, `+0.1278` margin) | Tie (zero semantic regression) |

- **Decision:** Keep hybrid search (pgvector cosine similarity + exact/prefix SKU boost + additive Postgres `simple` full-text `ts_rank_cd` boost) in `find_products`. Pure vector search placed `SKU-VAX-208` at only `0.5553` with a thin `0.1041` margin over an unrelated milk pack, whereas hybrid search boosted exact SKU top-1 confidence by `+0.225` to `+0.260` (2.3x to 3.5x margin) while preserving exact `0.7138` semantic scoring on natural-language queries.

## `EXPLAIN (ANALYZE, BUFFERS)` Before and After HNSW Index

Captured on `step-08-dev` (`org_demo_company_a`: 16 policy passages, 14 embedded products) using real 1,024-dim `bge-m3` query vectors as `stockroom_app` inside `forTenant`:

### Before HNSW Index (Migration `0008` Only)

```text
policy_passages (16 rows):
Limit (cost=11.33..11.34 rows=3) (actual time=0.215..0.216 rows=3.00 loops=1)
  Buffers: shared hit=104
  -> Sort (Sort Method: top-N heapsort Memory: 26kB)
     -> Result (One-Time Filter: current_setting('app.tenant_id', true) = 'org_demo_company_a')
        -> Bitmap Heap Scan on policy_passages (Heap Blocks: exact=1, rows=16.00)
           -> Bitmap Index Scan on idx_policy_passages_org_doc (Index Cond: org_id = 'org_demo_company_a')
Planning Time: 0.373 ms | Execution Time: 0.275 ms

products (14 rows):
Limit (cost=9.53..9.53 rows=1) (actual time=0.181..0.183 rows=5.00 loops=1)
  Buffers: shared hit=90
  -> Sort (Sort Method: top-N heapsort Memory: 26kB)
     -> Result (One-Time Filter: current_setting('app.tenant_id', true) = 'org_demo_company_a')
        -> Bitmap Heap Scan on products (Heap Blocks: exact=2, rows=14.00)
           -> Bitmap Index Scan on idx_products_org_category (Index Cond: org_id = 'org_demo_company_a')
Planning Time: 0.207 ms | Execution Time: 0.216 ms
```

### After HNSW Cosine Index (Migration `0009`: `hnsw (vector_cosine_ops) WITH (m = 16, ef_construction = 64)`)

```text
policy_passages (default planner):
Limit (cost=1.22..1.23 rows=1) (actual time=0.192..0.193 rows=3.00 loops=1)
  Buffers: shared hit=103
  -> Sort (Sort Method: top-N heapsort Memory: 26kB)
     -> Result (One-Time Filter: current_setting('app.tenant_id', true) = 'org_demo_company_a')
        -> Seq Scan on policy_passages (Filter: org_id = 'org_demo_company_a', rows=16.00)
Planning Time: 0.440 ms | Execution Time: 0.237 ms

policy_passages (enable_seqscan = off):
Limit (cost=8.17..8.18 rows=1) (actual time=0.157..0.158 rows=3.00 loops=1)
  -> Sort (Sort Method: top-N heapsort Memory: 26kB)
     -> Result (One-Time Filter: current_setting('app.tenant_id', true) = 'org_demo_company_a')
        -> Index Scan using idx_policy_passages_org_doc (Index Cond: org_id = 'org_demo_company_a', rows=16.00)
Planning Time: 0.105 ms | Execution Time: 0.189 ms

products (default planner):
Limit (cost=2.70..2.70 rows=1) (actual time=0.299..0.300 rows=5.00 loops=1)
  -> Sort (Sort Method: top-N heapsort Memory: 26kB)
     -> Result (One-Time Filter: current_setting('app.tenant_id', true) = 'org_demo_company_a')
        -> Seq Scan on products (Filter: description_embedding IS NOT NULL AND org_id = 'org_demo_company_a', rows=14.00)
Planning Time: 0.315 ms | Execution Time: 0.332 ms
```

- **Why Postgres skips HNSW at this table size and when HNSW starts to matter:** With 16 passages and 14 products (1 to 2 heap pages), an exact scan plus `top-N heapsort` finishes in `0.2–0.3 ms` with 100% exact recall and zero ANN graph traversal overhead. Notice also that Postgres evaluates the Forced RLS `One-Time Filter` and can use the tenant B-tree index (`idx_policy_passages_org_doc`) to isolate one company's rows immediately. An HNSW index starts to matter once a tenant's searchable corpus grows past roughly **5,000 to 10,000+ vectors per tenant** (or tens of thousands of vectors in a dedicated enterprise database), where exact linear distance computation crosses tens of milliseconds and HNSW cuts latency to single-digit milliseconds at a small approximate-recall tradeoff (paired with `hnsw.iterative_scan` on pgvector 0.8+ when filtering by `org_id`).

## Storage and Workers AI Cost Estimate per 1,000 Passages

- **Postgres (`pgvector` `vector(1024)`) storage per 1,000 passages:**
  - Raw vector payload: `1,024 * 4 bytes + 8-byte header = 4,104 bytes` per row, or `4.10 MB` per 1,000 passages.
  - Row text, keys, and heap/TOAST overhead: `~0.3 MB` per 1,000 passages (`~4.4 MB` table total).
  - HNSW index (`m = 16`, `ef_construction = 64`): `~6–8 MB` per 1,000 passages.
  - **Combined Postgres footprint:** `~11–13 MB` per 1,000 passages (`< 2.6%` of Neon's 0.5 GB free tier).
- **Cloudflare Workers AI (`@cf/baai/bge-m3`) cost per 1,000 passages:**
  - At `~35` tokens per policy rule, 1,000 passages require `~35,000` input tokens (`0.035M` tokens).
  - Workers AI `@cf/baai/bge-m3` uses `~1.09` Neurons per 1,000 tokens (`$0.012` per 1M input tokens) with a **10,000 Neurons/day free allowance** (`~9.1M` tokens/day free).
  - Embedding 1,000 passages uses `~38` Neurons (`0.38%` of the daily free tier -> `$0.00`; beyond free tier, `~$0.00042`). Querying 1,000 user questions (~20 tokens each) uses `~22` Neurons (`$0.00` under free tier, or `~$0.00024` paid).

## Verification and Live Deploy Evidence

- **Typecheck (`npm run typecheck`):** 0 TypeScript errors (`wrangler types && tsc`).
- **Automated Test & Eval Suite (`npm test`):**
  - `tests/tenancy/helpers.spec.ts`: 6/6 passed (`tenantKey`, `tenantObjectName`, `TenantEnvelope`, `embed()` 1,024-dim enforcement + fail-loud dimension/NaN/count errors, `splitPolicyRules` size/rule caps).
  - `tests/tenancy/mcp-isolation.spec.ts`: 2/2 passed covering `/health`, strict rejection of tenant/user ID inputs, `search_sales_policy` cross-tenant isolation and abstention, `find_products` cross-tenant isolation, `add_policy_document` member 403 refusal, oversized document error, and atomic admin replacement (v1 -> v2), plus all Step 07 isolation checks.
  - `tests/tenancy/live-neon-tenancy.spec.ts`: 2/2 passed against live `step-08-dev` (`neondb` + `stockroom_enterprise`) proving Forced RLS, revoked `TRUNCATE` on all 9 public tables for both roles, raw queries without `WHERE org_id` blocked on `policy_documents` and `policy_passages`, shared-vs-shared and shared-vs-enterprise semantic search isolation, and atomic policy replacement.
  - `npm run eval:retrieval:ci`: 10/10 `found_in_top_3` (`100.0%`), 2/2 `abstention_accuracy` (`100.0%`).
- **Live Production Deployment (`learn-mcp-step-08`, Version ID `a93b78bb-e36d-466f-8b5f-eea3b5ad25b2`):**
  - `GET /health`: HTTP `200` (`{"status":"ok","service":"learn-mcp-step-08","sharedDbTransport":"hyperdrive","enterpriseDbTransport":"hyperdrive","queryCaching":"disabled","settingsCache":"kv","embeddingsModel":"@cf/baai/bge-m3","aiBinding":true}`).
  - Unauthenticated `POST /mcp`: HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-08.ikhansahab23.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-authorization-server`: HTTP `200`, `client_id_metadata_document_supported: true`.
  - Live authenticated edge smoke test over Workers AI `@cf/baai/bge-m3` + Hyperdrive verified `search_sales_policy` cited match (`[discounts:3]`, `similarity=0.7002`), `search_sales_policy` abstention (`topSimilarity=0.4396 < 0.56`, `abstained=true`, `passages=[]`), `find_products` (`SKU-VAX-208` at Rank 1, `similarity=0.7138`), and `add_policy_document` atomic replacement (`version 1` -> `version 2`, `replacedPrevious=true`); temporary smoke user and org cleaned from remote D1 and prod Neon.

## Dr. Gilsdorf Self-Grade

- **Round 1 Refinements:**
  1. Calibrated `DEFAULT_POLICY_SIMILARITY_THRESHOLD` from initial `0.50` to `0.56` based on measured real `@cf/baai/bge-m3` score distribution (`min_answerable=0.6874`, `max_off_topic=0.4396`), eliminating noisy secondary passages while keeping 100% top-1 accuracy.
  2. Refined `find_products` hybrid formula from `0.80 * vector_score + 0.20 * fts_score` to additive `LEAST(1.0, vector_score + 0.20 * fts_score)` for non-SKU natural-language queries after the experiment showed the weighted formula unnecessarily damped `"something for keeping vaccines cold"` from `0.7138` to `0.5710`.
  3. Set `remoteBindings: false` in `vitest.config.ts` so local and CI Workers tests never attempt remote AI proxy connections or hang on teardown.
  4. Verified 0 inline comments, 0 emojis, 0 committed secrets, and 0 modifications to bootcamp-owned files.
- **Final Grades:**
  - **Correctness: 9.7/10** (0 typecheck errors, 10/10 unit/Workers/live-Neon tests passing, 10/10 real `bge-m3` and CI retrieval evals passing, empirical hybrid search and `EXPLAIN` evidence, and verified live deployment).
  - **Security and Tenant Isolation: 9.8/10** (Forced RLS with `USING` + `WITH CHECK` on `policy_documents` and `policy_passages` across both shared and dedicated databases, revoked `TRUNCATE` on all 9 public tables from both roles, `embed()` runs before transactions with strict 1,024-dim validation, live D1 role checks returning 403 for members on `add_policy_document`, strict Zod schemas blocking `orgId`/`userId` inputs, and constant-time Bearer token protection on `/api/internal/embed`).
  - **Clarity: 9.6/10** (Clean modular split across `src/embeddings.ts`, `src/retrieval.ts`, `src/sales.ts`, `src/index.ts`, `scripts/embed-documents.ts`, and `scripts/eval-retrieval.ts`, strict TypeScript with zero `any`, zero inline comments, and clear plain-English documentation).

## What This Step Taught Me

- Keeping embeddings in Postgres with `pgvector` inside the same tables and Forced RLS policies as transactional sales data avoids standing up a second vector database that could drift out of sync or leak rows across tenants.
- Measuring retrieval on a fixed question set before tuning reveals the real cosine similarity gap (`0.4396` off-topic vs `0.6874+` answerable on `bge-m3`), turning threshold selection and hybrid search from guesswork into repeatable engineering decisions.
- Running `EXPLAIN (ANALYZE, BUFFERS)` proves why small multi-tenant tables stay on exact scans and tenant B-tree indexes at `< 0.3 ms` even after adding an HNSW index, clarifying when approximate vector indexing pays off at scale.

## Milestone 2 Project Defence Video

- **Defence Video Link:** https://drive.google.com/file/d/1MINY2MdJTCqB7qjY28FKpDnE93-6KvH7/view?usp=sharing
- **Cross-Client Screenshots:** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Reflection

- **What I learned:** Storing 1,024-dim `bge-m3` vectors in Neon `pgvector` under the same Forced RLS policies as transactional tables gives tenant-scoped semantic search with citations and abstention without syncing a separate vector store.
- **What was hard and how I got past it:** Setting a defensible abstention threshold instead of guessing required measuring cosine similarity across a fixed 12-question eval set (`0.4396` off-topic vs `0.6874+` answerable) and running `embed()` before opening DB transactions.
- **What I will learn next on my own:** Combining reciprocal rank fusion (`pgvector` + `tsvector`) with automated retrieval regressions on larger multi-document corpora.
