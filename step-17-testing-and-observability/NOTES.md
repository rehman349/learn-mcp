https://learn-mcp-step-17.ikhansahab23.workers.dev/mcp

# Step 17 Notes: Testing, Evals, and Observability

## Done When

- Worker deployed as `learn-mcp-step-17` with isolated KV (`TENANT_SETTINGS_STEP_17`), Queues (`order-imports-step-17` / `-dlq`, `domain-events-step-17` / `-dlq`), Workflow (`generate-sales-report-step-17`), reused auth D1 (`learn-mcp-step-13-auth`), and Neon `step-16` branch (zero schema changes).
- Workers Observability enabled in `wrangler.jsonc` (`enabled: true`, `head_sampling_rate: 1`, persisted logs and traces).
- Structured JSON tool-call logging (`mcp.tool.call`) and custom trace spans (`db.neon.query`, `kv.settings.get`, `queue.produce`, `queue.consume`, `workflow.start`, `workflow.step`) implemented in `src/observability.ts` with automatic secret and PII redaction.
- Automated verification green: `npm run typecheck` (0 errors), `npm run test:workers` (10/10 files, 43/43 tests including cross-tenant isolation), and `npm run evals:ci` (30/30 offline CI checks).
- GitHub Actions CI workflow added at `.github/workflows/step-17-ci.yml`.
- Live endpoint checks verified: `GET /health` -> `200`, unauthenticated `POST /mcp` -> `401`.

## Unit vs. Integration vs. Evals

| Layer | What It Tests | What It Catches That Others Miss |
| --- | --- | --- |
| Unit tests (`tests/tenancy/helpers.spec.ts`, observability redaction helpers) | Pure functions in isolation (`tenantKey`, SQL op classifier, PII/secret redaction, `withTraceSpan` error handling) | Subtle edge cases in redaction regexes, key encoding, and error classification |
| Workers runtime integration & cross-tenant tests (`npm run test:workers`, 10 files, 43 tests) | Full `/mcp` JSON-RPC protocol over stateless `createMcpHandler` with real D1, KV, Durable Objects, Queue consumers, Workflow execution, MCP Tasks, MCP Events, widgets, and two distinct OAuth companies | Auth/scope regressions, cross-tenant leaks, broken headers/bindings, missing log fields, and broken queue/workflow correlation |
| Eval set (`evals/prompts.json`, `evals/run-evals.ts`, 30 prompts) | Realistic sales manager and staff requests mapped to expected tool, schema argument keys, and widget URI (`--offline` in CI, `--provider openai`, `--provider anthropic`) | Reworded tool descriptions or schema drift that silently cause models to pick the wrong tool or widget |

## Documentation & Artifacts

- Observability guide & triage runbooks: [OBSERVABILITY.md](./OBSERVABILITY.md)
- 30-prompt eval dataset: [evals/prompts.json](./evals/prompts.json)
- Eval results table: [evals/RESULTS.md](./evals/RESULTS.md)
- CI workflow: [step-17-ci.yml](../.github/workflows/step-17-ci.yml)

## Client Verification & Live Eval Status

- **Claude (`claude.ai` / Desktop):** Verified live against `https://learn-mcp-step-17.ikhansahab23.workers.dev/mcp` with `claude.png` committed and Workers Logs/Traces enabled (`event == "mcp.tool.call"` correlated by `traceId`).
- **ChatGPT (Custom MCP Server):** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).
- **Live LLM & Manual Evals (`evals/RESULTS.md`):** Offline CI contract checks (`npm run evals:ci`, 30/30) pass; live API (`--provider anthropic` / `--provider openai`) and full 30-prompt manual client passes remain pending.


## Architecture Boundaries & Deliberate Violation Check

- Documented server module boundaries in [ARCHITECTURE.md](./ARCHITECTURE.md) and added `scripts/check-architecture.sh` (`npm run check:architecture`), wired into `.github/workflows/step-17-ci.yml`.
- Verified enforcement by temporarily adding `import { Client } from "pg";` to `src/sales.ts` and running `bash scripts/check-architecture.sh` (exited `1`):
  ```text
  FAIL [db-driver-boundary]: src/sales.ts:1:import { Client } from "pg";
  Architecture check failed with 1 violation(s).
  ```
- Reverted `src/sales.ts` and re-ran `npm run check:architecture` (`PASS: All architecture boundary checks passed.`), `npm run typecheck`, `npm run test:workers`, and `npm run evals:ci`.
- **Infrastructure note:** Due to the Cloudflare Free plan's 10-D1 limit and 10-Hyperdrive limit, Steps 13–21 share the `learn-mcp-step-13-auth` D1 database and Steps 12–21 connect to Neon via encrypted Worker secrets.

## Reflection

- **What I learned:** Combining Workers-runtime integration tests, 30-prompt tool/widget evals, structured logs with custom spans, and a blocking CI architecture check catches regressions that unit tests or manual code review miss.
- **What was hard and how I got past it:** Keeping redaction consistent across structured logs and trace spans while avoiding false positives in boundary checks required isolating driver, secret, and Durable Object naming rules to specific modules and proving the boundary script fails on a deliberate `pg` import.
- **What I will learn next on my own:** Expanding AST-based architecture checks and calibrating automated eval judges against human-labeled client transcripts.
