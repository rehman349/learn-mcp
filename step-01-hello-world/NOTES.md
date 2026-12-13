https://learn-mcp-step-01.ikhansahab23.workers.dev/mcp

# Step 01 Notes: Minimal Remote MCP Server on Cloudflare

## What Was Built

Built and deployed a stateless remote Model Context Protocol (MCP) server (`learn-mcp-step-01`) on Cloudflare Workers using TypeScript 7 (`noEmit: true`, strict mode, `wrangler types && tsc`), Cloudflare's stateless `createMcpHandler` from `agents/mcp/server`, MCP SDK v2 (`@modelcontextprotocol/server`), and Zod v4.

- Endpoint: `/mcp` over Streamable HTTP (MCP specification `2026-07-28`, unauthenticated for Step 01, with HTTP 404 returned for all other routes).
- Worker configuration: `compatibility_date` set to `2026-11-27` with no `nodejs_compat` flag (Node.js compatibility is enabled by default from `2026-08-04`), and no `account_id` or secrets stored in `wrangler.jsonc`.
- Secret hygiene: `.dev.vars.example` added as a placeholder template; `.dev.vars` is excluded by `.gitignore`.
- Registered tools:
  - `greet`: accepts a required trimmed non-empty `name` string (1 to 100 characters) and returns both a text greeting and typed `structuredContent`.
  - `get_time`: accepts an optional IANA `timezone` string (defaults to `UTC`), validates it via `Intl.DateTimeFormat`, returns the formatted current time with `structuredContent`, and returns a recoverable MCP tool error (`isError: true`) with valid timezone examples when given an invalid timezone.

## Why a Per-Request McpServer Factory Is Required

`createMcpHandler(createServer, { route: "/mcp" })` is constructed once at module scope, while `createServer()` builds a fresh `McpServer` instance and registers tools for every incoming HTTP request. No request data is stored at module scope.

What breaks if a single `McpServer` instance is created once at module level instead of inside the factory:

1. **Concurrent request collisions:** Each HTTP request attaches a single-use per-request transport (`server.connect(transport)`). An `McpServer` tracks one active transport at a time, so overlapping concurrent requests either fail with an error (`The factory returned an instance that is still serving another request. Return a new instance for each request.`) returning HTTP 500 JSON-RPC `-32603`, or overwrite each other's transport binding.
2. **Premature teardown:** When one HTTP exchange completes, the handler closes that server and transport. Sharing one `McpServer` causes one finished request to tear down the transport of another request still in flight.
3. **Cross-request state leakage:** Any per-request closures, auth context, or tool state captured on a shared `McpServer` could bleed between concurrent users or tenants.

## Commands

Run all commands from inside `step-01-hello-world/`:

```bash
npm install
npm run typecheck
npm test
npm run dev
npm run deploy
```

Inspect locally with the MCP Inspector while `npm run dev` is running:

```bash
npx @modelcontextprotocol/inspector
```

In the Inspector UI, select **Streamable HTTP**, enter `http://localhost:8787/mcp`, and click **Connect**.

CLI smoke checks with MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Stockroom
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name get_time --tool-arg timezone=Asia/Karachi
```

## Verification Results

- **Typecheck (`npm run typecheck`):** Passed with 0 errors (`wrangler types && tsc`, TypeScript `7.0.2`).
- **Automated Workers runtime tests (`npm test`):** Passed 5/5 tests in Vitest `4.1.12` with `@cloudflare/vitest-pool-workers` `0.23.0` (`vitest.config.ts` sets `miniflare.compatibilityDate: "2026-08-22"` to match the bundled test workerd binary while keeping `wrangler.jsonc` at `2026-11-27`):
  - `tools/list` returns both `greet` and `get_time`.
  - 20 concurrent `tools/call` requests to `greet` with 20 distinct names all returned HTTP 200 with exact matching names and zero cross-request leakage.
  - `get_time` returns valid formatted output for omitted timezone (default `UTC`) and `Asia/Karachi`.
  - `get_time` with invalid timezone `Mars/Olympus_Mons` returns HTTP 200 with `isError: true` and recoverable guidance.
  - Requests to `/health` return HTTP 404.
- **Live `/mcp` endpoint smoke test (`https://learn-mcp-step-01.ikhansahab23.workers.dev/mcp`):** Confirmed HTTP 200 valid JSON-RPC 2.0 responses for `tools/list`, `greet` (`name: "Stockroom"`), `get_time` (default `UTC` and `Asia/Karachi`), and `get_time` with an invalid timezone returning `isError: true`.

## Client Testing Status

- **Claude (claude.ai / Claude Desktop):** Verified and screenshot committed (`step-01-hello-world/claude.png`) showing `greet` and `get_time` called on `https://learn-mcp-step-01.ikhansahab23.workers.dev/mcp`.
- **ChatGPT (custom MCP server):** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Reflection

- **What I learned:** Creating one stateless `McpServer` at module level behind `createMcpHandler` on Cloudflare Workers keeps concurrent Streamable HTTP calls isolated without holding request state in memory.
- **What was hard and how I got past it:** Aligning `vitest.config.ts` Miniflare compatibility dates with the local workerd runtime while keeping `wrangler.jsonc` on UTC required separating test runtime config and verifying 20 parallel `greet` calls in `npm test`.
- **What I will learn next on my own:** Inspecting raw Streamable HTTP headers and MCP protocol version negotiation with the MCP Inspector CLI.
