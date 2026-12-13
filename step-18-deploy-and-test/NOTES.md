https://learn-mcp-step-18.ikhansahab23.workers.dev/mcp

## Live Endpoints

- Production MCP: `https://learn-mcp-step-18.ikhansahab23.workers.dev/mcp`
- Production Health: `https://learn-mcp-step-18.ikhansahab23.workers.dev/health`
- Staging MCP: `https://learn-mcp-step-18-staging.ikhansahab23.workers.dev/mcp`
- Staging Health: `https://learn-mcp-step-18-staging.ikhansahab23.workers.dev/health`

## Environment Isolation and Free-Tier Notes

- **Cloudflare Workers**: Separate Worker deployments for production (`learn-mcp-step-18`, `ENVIRONMENT=production`) and staging (`learn-mcp-step-18-staging`, `ENVIRONMENT=staging`), both hosted on `workers.dev` (optional custom-domain `routes` snippet documented in [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md)).
- **KV Namespaces**: Dedicated namespaces per environment (`TENANT_SETTINGS_STEP_18_PROD` id `8cb751a31d4e4f3b8b4932335b852b22` and `TENANT_SETTINGS_STEP_18_STAGING` id `e2efcf7d210745ab9c5eaa919a4d6a69`), plus `${ENVIRONMENT}:org:<orgId>:settings` key prefixing via `tenantKvKey`.
- **Queues and Workflows**: Dedicated Queues and DLQs (`order-imports-step-18-prod`/`-dlq`, `domain-events-step-18-prod`/`-dlq`, `order-imports-step-18-staging`/`-dlq`, `domain-events-step-18-staging`/`-dlq`) and Workflows (`generate-sales-report-step-18-prod` and `generate-sales-report-step-18-staging`).
- **Durable Objects**: `UserState` SQLite Durable Object (`new_sqlite_classes`) isolated per Worker script and named via `org:<orgId>:user:<userId>`.
- **Auth D1 (Free-Tier Cap):** Steps 13–21 share the `learn-mcp-step-13-auth` D1 database (`2eed6718-f19b-4821-a857-ac9c995caf46`) because the Cloudflare Free plan's 10-D1 database limit is full. Staging and production are isolated via separate `ENVIRONMENT` vars, distinct `BETTER_AUTH_SECRET` values, strict OAuth JWT `iss` and `aud` validation against each environment's `BETTER_AUTH_URL`, and environment-prefixed KV keys.
- **Neon Postgres (Worker Secrets):** Steps 12–21 connect to Neon via encrypted Cloudflare Worker secrets (`DATABASE_SHARED_URL` and `DATABASE_ENTERPRISE_URL` using the non-superuser `stockroom_app` role over `-pooler` endpoints) because the Cloudflare Free plan's 10-Hyperdrive limit is full. Staging points to the `dev` Neon branch and production points to the `step-16` Neon branch.

## Live Verification and Staging Release Status

- **Production v1.0.0** (`https://learn-mcp-step-18.ikhansahab23.workers.dev`):
  - `GET /health` -> HTTP 200 (`status: "ok"`, `environment: "production"`, `releaseVersion: "1.0.0"`).
  - Unauthenticated `POST /mcp` -> HTTP 401 with `WWW-Authenticate` protected resource metadata.
- **Staging v1.0.1** (`https://learn-mcp-step-18-staging.ikhansahab23.workers.dev`):
  - Practiced the staging release and rollback command flow (`wrangler rollback --env staging`), then verified live staging serving `releaseVersion: "1.0.1"` on `GET /health` (`HTTP 200 OK`, `environment: "staging"`) alongside unauthenticated `POST /mcp` returning `HTTP 401`.
- **Client Verification Status:** Production and staging HTTP/OAuth health gates are verified live; `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Automated Verification Summary

- `npm run typecheck`: PASS (`wrangler types && tsc`)
- `npm run check:architecture`: PASS (`bash scripts/check-architecture.sh`)
- `npm run test:workers`: PASS (11 test files, 46/46 tests including cross-tenant isolation and `tests/observability/env-isolation.spec.ts`)
- `npm run evals:ci`: PASS (30/30 offline evals)

## Operations and Testing Docs

- Module boundaries: [ARCHITECTURE.md](./ARCHITECTURE.md)
- Cross-client manual test plan: [TEST_PLAN.md](./TEST_PLAN.md)
- Release and rollback checklist: [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md)
- Changelog: [CHANGELOG.md](./CHANGELOG.md)
- Observability guide: [OBSERVABILITY.md](./OBSERVABILITY.md)
- CI/CD pipeline: [.github/workflows/step-18-cd.yml](../.github/workflows/step-18-cd.yml)

## Project Defence Video

- Defence video link (up to 5 minutes): https://drive.google.com/file/d/1BdMv9v8VTlLO5pI5LyhSQKd2BEuXrSO_/view?usp=sharing

## Reflection

- **What I learned:** Splitting staging and production into separate Workers with distinct KV namespaces, Queues, Workflows, and `RELEASE_VERSION` health checks lets me rehearse deployments and rollbacks without touching production traffic.
- **What was hard and how I got past it:** Keeping staging and production isolated while sharing the Free-tier D1 auth database required strict JWT `iss`/`aud` validation per environment URL, distinct `BETTER_AUTH_SECRET` values, and environment-prefixed KV keys verified in `tests/observability/env-isolation.spec.ts`.
- **What I will learn next on my own:** Automating canary traffic splits with `wrangler versions deploy` and wiring live MCP-connector eval gates into staging promotions.
