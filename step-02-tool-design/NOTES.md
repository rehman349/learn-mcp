https://learn-mcp-step-02.ikhansahab23.workers.dev/mcp

# Step 02 Notes: Designing Good MCP Tools with Workers KV

## What Was Built

Refactored the Step 01 server into a four-tool Stockroom sales account-notes MCP server (`learn-mcp-step-02`) running on Cloudflare Workers over Streamable HTTP at `/mcp` (MCP specification `2026-07-28`, stateless `createMcpHandler` from `agents/mcp/server` with a per-request `McpServer` factory using `@modelcontextprotocol/server` v2 and TypeScript `7.0.2`).

- **Storage binding:** Cloudflare Workers KV namespace bound as `NOTES` (`env.NOTES` accessed via `import { env } from "cloudflare:workers"` with zero request state in module scope).
- **Registered tools:**
  - `list_notes`: read-only filtered listing by optional `tag` enum, `account` substring, and bounded `limit` (1 to 50, default 20), returning summaries from KV key metadata.
  - `get_note`: read-only lookup of full note details by `id`, returning a recoverable `isError: true` response pointing to `list_notes` when the ID does not exist.
  - `create_note`: validated creation of a new note (`account`, `title`, `body`, optional `tag` enum defaulting to `"general"`) stored under `note:<id>` in KV.
  - `delete_note`: verifies the note exists before permanently deleting it from KV and confirming deletion with the deleted note metadata.

## Why Workers KV Instead of Worker Memory

Cloudflare Workers run stateless isolates that may be recycled or served by different copies across requests and regions. Any `Map` or array kept in module memory vanishes on isolate recycle and diverges across concurrent copies. Storing notes in Workers KV keeps them durable and readable from every Worker isolate. KV is eventually consistent (writes can take up to a minute to propagate globally), which fits account notes in Steps 02 to 04 before structured business records move to Neon Postgres in Step 05.

## How Tool Design Helps Claude and ChatGPT Call Tools Safely

- **Zod input schemas as guardrails:** Required fields, `.trim().min().max()` length caps, integer bounds (`limit` 1..50), and the closed `tag` enum (`follow-up`, `pricing`, `order`, `support`, `general`) catch malformed calls before tool logic executes and document valid inputs directly in JSON Schema.
- **Structured output alongside text summaries:** Every tool defines an `outputSchema` and returns both a short human-readable `content` text summary and typed `structuredContent` containing IDs and fields needed for follow-up turns.
- **MCP annotations for host permission UX:** `list_notes` and `get_note` set `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false` so hosts can safely auto-approve lookups; `create_note` sets `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false`; `delete_note` sets `readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false` so hosts can prompt for confirmation before permanent deletion.
- **Recoverable errors:** Missing IDs return `{ isError: true }` with clear guidance telling the model to call `list_notes` rather than throwing uncaught transport errors.

## Bad vs. Good Tool Design Comparison

See `TOOL-DESIGN-COMPARISON.md` and the unregistered example in `src/bad-tool-example.ts`. The bad example (`manage_note`) combines reads, writes, and deletes behind an undocumented `action` string with loose schemas, no descriptions, no annotations, bare `"ok"` replies, and opaque thrown exceptions. Splitting the surface into four single-purpose tools with tight schemas, explicit descriptions, annotations, structured outputs, and recoverable errors eliminates guesswork and improves model reliability.

## Commands

Run all commands from inside `step-02-tool-design/`:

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

Select **Streamable HTTP**, enter `http://localhost:8787/mcp`, and click **Connect**.

CLI smoke checks:

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name list_notes
```

## Verification Results

- **Typecheck (`npm run typecheck`):** Passed with 0 errors (`wrangler types && tsc`, TypeScript `7.0.2`).
- **Workers runtime tests (`npm test`):** Passed 4/4 tests in Vitest `4.1.12` with `@cloudflare/vitest-pool-workers` `0.23.0`, verifying `tools/list` schemas and annotations, stateless CRUD persistence across separate HTTP requests through Workers KV, `structuredContent` parity with text summaries, recoverable missing-ID and invalid-input errors, and HTTP 404 on non-`/mcp` routes.
- **Live `/mcp` smoke test (`https://learn-mcp-step-02.ikhansahab23.workers.dev/mcp`):** Confirmed HTTP 200 valid JSON-RPC 2.0 responses for `tools/list`, `create_note`, `get_note`, `list_notes`, `delete_note` (temporary test note removed afterward), and `get_note` with a missing ID returning `isError: true`.

## Client Testing Status

- **Claude (claude.ai / Claude Desktop):** Verified and screenshots committed (`step-02-tool-design/claude.png` and `step-02-tool-design/claude-2.png`) showing tool selection across `create_note`, `list_notes`, `get_note`, and `delete_note`.
- **ChatGPT (custom MCP server):** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).

## Reflection

- **What I learned:** Specific Zod input/output schemas, explicit `readOnlyHint`/`destructiveHint` annotations, and matching `structuredContent` payloads let the model pick the right CRUD tool without extra clarifying turns.
- **What was hard and how I got past it:** Designing missing-note and invalid-input errors so the model recovers instead of retrying blindly took testing exact `isError: true` responses over Workers KV in Vitest and live smoke calls.
- **What I will learn next on my own:** Designing pagination and projection patterns that keep tool outputs under tight context budgets as datasets grow.
