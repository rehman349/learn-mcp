# Step 18 Release Checklist

## 1. Versioning and Changelog

- [ ] Bump `version` in `step-18-deploy-and-test/package.json` using SemVer (`MAJOR.MINOR.PATCH`).
- [ ] Update `vars.RELEASE_VERSION` in `step-18-deploy-and-test/wrangler.jsonc` (staging first, then top-level production when promoting).
- [ ] Add an entry to `step-18-deploy-and-test/CHANGELOG.md` listing added features, fixes, migrations, and breaking changes.
- [ ] Confirm `git status` and `git diff` contain zero secrets (`.dev.vars` remains gitignored; only `.dev.vars.example` is tracked).

## 2. Pre-Release Automated Verification

- [ ] Run `npm run typecheck` inside `step-18-deploy-and-test/`.
- [ ] Run `npm run test:workers` and confirm all unit, integration, security, observability, and cross-tenant isolation tests pass.
- [ ] Run `npm run evals:ci` and confirm 100% pass rate (30/30).
- [ ] Confirm staging secrets are set (`DATABASE_SHARED_URL`, `DATABASE_ENTERPRISE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `EMBED_ADMIN_TOKEN`, `CONFIRMATION_HMAC_SECRET`) pointing to the `dev` Neon branch and staging Worker URL.

## 3. Staging Deploy and Gate

- [ ] Deploy staging: `npm run deploy:staging`.
- [ ] Verify staging health:
  ```bash
  curl -fsS https://learn-mcp-step-18-staging.ikhansahab23.workers.dev/health
  ```
  Confirm `status: "ok"`, `environment: "staging"`, and expected `releaseVersion`.
- [ ] Verify unauthenticated staging `/mcp` returns HTTP 401.
- [ ] Run automated evals against staging (CI `deploy-staging` job runs offline evals and live LLM evals when `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` secret is set).
- [ ] Run targeted manual smoke checks from `TEST_PLAN.md` against staging.

## 4. Production Release and Gradual Rollout

### Standard Direct Release (via GitHub Actions `deploy-production` manual approval or CLI)

- [ ] Approve the `production` environment gate in GitHub Actions, or run `npm run deploy:prod`.
- [ ] Verify production health:
  ```bash
  curl -fsS https://learn-mcp-step-18.ikhansahab23.workers.dev/health
  ```
  Confirm `status: "ok"`, `environment: "production"`, and expected `releaseVersion`.
- [ ] Verify unauthenticated production `/mcp` returns HTTP 401.

### Gradual Rollout (Canary Traffic Split)

1. Upload the new Worker version without shifting 100% traffic immediately:
   ```bash
   npm run gradual:prod
   ```
   Copy the returned `<NEW_VERSION_ID>` and check the current active version with:
   ```bash
   npm run versions:list
   ```
2. Route 10% of production traffic to the new version while keeping 90% on the current version:
   ```bash
   npx wrangler versions deploy <CURRENT_VERSION_ID>@90 <NEW_VERSION_ID>@10 --message "Canary 10% rollout" --yes
   ```
3. Monitor Workers Logs and Traces for 10 to 15 minutes (error rate, auth 401/403 spikes, p95 latency, DLQ messages).
4. Ramp to 50%, then 100%:
   ```bash
   npx wrangler versions deploy <CURRENT_VERSION_ID>@50 <NEW_VERSION_ID>@50 --message "Ramp 50% rollout" --yes
   npx wrangler versions deploy <NEW_VERSION_ID>@100 --message "Promote 100% rollout" --yes
   ```

## 5. One-Step Rollback Procedure

If error rate spikes, auth breaks, or cross-tenant / schema regressions appear:

- Roll back staging immediately:
  ```bash
  npx wrangler rollback --env staging --yes
  ```
- Roll back production immediately to the previous stable version:
  ```bash
  npx wrangler rollback --yes
  ```
- Or target a specific known-good version ID:
  ```bash
  npx wrangler rollback <PREVIOUS_VERSION_ID> --yes
  ```
- Re-verify `GET /health` reports the previous `releaseVersion` and inspect Workers Logs to confirm errors dropped back to baseline.
- Revert the bad commit or fix forward on a new branch before re-deploying.

## 6. Optional Custom Domain Configuration

This deployment runs on `workers.dev` without purchasing a custom domain. To attach a custom domain owned in Cloudflare DNS later, add the `routes` block to `step-18-deploy-and-test/wrangler.jsonc` and update `BETTER_AUTH_URL` secrets accordingly:

```jsonc
{
  "routes": [
    {
      "pattern": "mcp.stockroom.example.com",
      "custom_domain": true
    }
  ],
  "env": {
    "staging": {
      "routes": [
        {
          "pattern": "mcp-staging.stockroom.example.com",
          "custom_domain": true
        }
      ]
    }
  }
}
```

## 7. Post-Release Monitoring (Workers Logs and Traces)

Check Cloudflare Dashboard -> Workers & Pages -> `learn-mcp-step-18` -> Observability right after rollout and again 30 minutes later:

- [ ] **Structured Tool Call Logs (`event: "mcp.tool.call"`)**: filter by `environment == "production"` and `releaseVersion == "<version>"`. Confirm `outcome: "error"` count stays at 0 (or baseline) and `errorCode` shows no `UNHANDLED_ERROR` or `DATABASE_CONFIG` spikes.
- [ ] **Distributed Spans (`event: "mcp.trace.span"`)**: filter by `traceId` on slow requests (`durationMs > 1000`) to isolate Neon query time, KV reads, DO calls, or Workers AI embedding latency.
- [ ] **Workers Metrics**: inspect 5xx error rate, CPU time p95, and invocation count.
- [ ] **Queues and DLQs**: verify `order-imports-step-18-prod-dlq` and `domain-events-step-18-prod-dlq` message depth stays at 0.
- [ ] **Workflows**: verify `generate-sales-report-step-18-prod` has no unexpected failed instances.
