# Changelog

All notable changes to `learn-mcp-step-18` are documented in this file.

## [1.0.1] - 2026-12-03

### Changed
- Staging practice release used to verify Cloudflare Workers versioned deploys and one-step rollback back to `1.0.0`.
- Reverted `env.staging.vars.RELEASE_VERSION` to `1.0.0` after confirming `/health` reflected `1.0.1` on deploy and `1.0.0` after `wrangler rollback --env staging --yes`.

## [1.0.0] - 2026-12-03

### Added
- Multi-environment Wrangler configuration (`learn-mcp-step-18` production default and `learn-mcp-step-18-staging`) with dedicated KV namespaces, Queues + DLQs, and Workflows per environment.
- Environment-prefixed KV tenant settings keys (`${ENVIRONMENT}:org:<orgId>:settings`) to guarantee zero cross-environment settings sharing.
- `environment` and `releaseVersion` fields on `GET /health` and structured JSON observability logs (`mcp.tool.call` and `mcp.trace.span`).
- GitHub Actions CD pipeline (`.github/workflows/step-18-cd.yml`) with test, staging deploy + eval gate, and manual-approval production deploy jobs.
- Cross-client manual test plan (`TEST_PLAN.md`) and operational release/rollback guide (`RELEASE_CHECKLIST.md`).
- Environment isolation test suite (`tests/observability/env-isolation.spec.ts`).
