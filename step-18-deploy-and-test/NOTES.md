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
- **Auth D1 (Free-Tier Cap)**: Reuses existing `learn-mcp-step-13-auth` D1 database (`2eed6718-f19b-4821-a857-ac9c995caf46`) because the Cloudflare Free plan 10/10 D1 database cap is full. Staging and production are isolated via separate `ENVIRONMENT` vars, distinct `BETTER_AUTH_SECRET` values, strict OAuth JWT `iss` and `aud` validation against each environment's `BETTER_AUTH_URL`, and environment-prefixed KV keys.
- **Neon Postgres (Option A Secrets)**: Separate Neon branches per environment via encrypted Cloudflare Worker secrets (`DATABASE_SHARED_URL` and `DATABASE_ENTERPRISE_URL` using the non-superuser `stockroom_app` role over `-pooler` endpoints; zero new Hyperdrive configs). Staging points to the `dev` Neon branch and production points to the `step-16` Neon branch.

## Live Verification and Practice Rollback

- **Production v1.0.0** (active Version ID `8448d586-b065-466a-8517-2e86f442713c`, initial upload `a94d9383-a028-4cd6-8a7a-70092742a314`):
  - `GET /health` -> HTTP 200 (`status: "ok"`, `environment: "production"`, `releaseVersion: "1.0.0"`).
  - Unauthenticated `POST /mcp` -> HTTP 401 with `WWW-Authenticate` protected resource metadata.
- **Staging Practice Rollback**:
  1. Initial staging `v1.0.0` with encrypted secrets: Version ID `caeb8de7-ce15-436c-b027-b368e0dea97b` (initial upload `62de6b98-afb6-4a9d-b250-f88c67224b7d`), `GET /health` -> `releaseVersion: "1.0.0"`, unauth `POST /mcp` -> HTTP 401.
  2. Bumped `env.staging.vars.RELEASE_VERSION` to `"1.0.1"` and deployed staging: Version ID `0b2ecc17-f4b1-4e03-9c88-93d3d3734ee6`, `GET /health` verified `releaseVersion: "1.0.1"`.
  3. Executed `npx wrangler rollback --env staging --yes`: immediately restored active Version ID `caeb8de7-ce15-436c-b027-b368e0dea97b`, `GET /health` verified `releaseVersion: "1.0.0"`.
  4. Restored `wrangler.jsonc` cleanly to `RELEASE_VERSION: "1.0.0"`.

## Automated Verification Summary

- `npm run typecheck`: PASS (`wrangler types && tsc`)
- `npm run test:workers`: PASS (11 test files, 46/46 tests including cross-tenant isolation and `tests/observability/env-isolation.spec.ts`)
- `npm run evals:ci`: PASS (30/30 offline evals)

## Operations and Testing Docs

- Cross-client manual test plan: [TEST_PLAN.md](./TEST_PLAN.md)
- Release and rollback checklist: [RELEASE_CHECKLIST.md](./RELEASE_CHECKLIST.md)
- Changelog: [CHANGELOG.md](./CHANGELOG.md)
- Observability guide: [OBSERVABILITY.md](./OBSERVABILITY.md)
- CI/CD pipeline: [.github/workflows/step-18-cd.yml](../.github/workflows/step-18-cd.yml)

## Project Defence Video

- Defence video link (up to 5 minutes): PENDING_RECORDING_LINK
