https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp

# Step 03 Notes: Resources and Prompts: The Other Two MCP Primitives

## What Was Built

Extended the Stockroom account-notes MCP server into `learn-mcp-step-03` on Cloudflare Workers over Streamable HTTP at `/mcp` (MCP specification `2026-07-28`, stateless `createMcpHandler` from `agents/mcp/server`, `@modelcontextprotocol/server` v2.4.0, TypeScript 7.0.2) backed by an isolated Workers KV namespace (`NOTES_STEP_03`, bound as `NOTES`):

- **Tools (kept from Step 02):** `list_notes`, `get_note`, `create_note`, and `delete_note`.
- **Resources (`note://{id}`):** Registered a dynamic `ResourceTemplate` for `note://{id}` (`text/markdown`) backed by `env.NOTES`. `resources/list` enumerates all stored notes with URI `note://<id>`, name, title, and tagged description; `resources/read` returns a markdown document containing account, ID, tag, timestamp, and body, or throws `ResourceNotFoundError` (mapped to JSON-RPC `-32602` with `data.uri`) when the note does not exist.
- **List-changed notifications:** Successful `create_note` and `delete_note` calls trigger `mcpHandler.notify.resourcesChanged()`.
- **Prompt (`summarize_notes`):** Registered one user-selectable prompt accepting an optional `tag` argument (`follow-up`, `pricing`, `order`, `support`, or `general`) that instructs the model to inspect notes via the notes tools and `note://{id}` resources and produce a concise weekly summary with prioritized action items.

## The Three MCP Primitives and Who Controls Each

| Primitive | Wire Methods | Controlled By | Role in Stockroom Notes |
| --- | --- | --- | --- |
| **Tools** | `tools/list`, `tools/call` | **Model** | The model decides when to search, read, create, or delete notes during a conversation based on descriptions and schemas. |
| **Resources** | `resources/list`, `resources/templates/list`, `resources/read` | **Host application or user** | Read-only data at a stable URI (`note://{id}`) that the user or host explicitly attaches to conversation context before or during a chat. |
| **Prompts** | `prompts/list`, `prompts/get` | **User** | Named message templates with string arguments that a person explicitly selects from a menu or slash picker to kick off a recurring task. |

## Why Resource List-Changed Notifications Only Reach Open `subscriptions/listen` Streams on the Same Handler

`createMcpHandler` creates an in-process `InMemoryServerEventBus` by default, and `mcpHandler.notify.resourcesChanged()` publishes a `resources_list_changed` event onto that local bus. Two architectural properties limit its reach:

1. **Active stream required:** Under MCP `2026-07-28`, server-initiated change notifications are delivered only over an open `subscriptions/listen` SSE stream where the client opted in to resource list changes. Standard stateless `POST` request-response calls do not keep a push channel open.
2. **Same-isolate in-memory bus:** Cloudflare Workers run across many stateless isolates worldwide. Because the default `InMemoryServerEventBus` lives only in the memory of the single Worker isolate handling the `create_note` or `delete_note` request, a client holding a `subscriptions/listen` stream on a different isolate will not see the event.

**Why this is fine for Step 03:** This step teaches the notification API (`handler.notify.resourcesChanged()`) without introducing cross-isolate coordination infrastructure yet. Even without real-time push across isolates, any client calling `resources/list` reads directly from Workers KV and gets the current notes list. Cross-isolate fan-out and durable subscriptions belong in later steps once Durable Objects (Step 11) and Events (Step 15) are added.

## Why MCP Prompts Are Rarely Used Today and How Skills over MCP (Step 10) Differ

MCP prompts remain in the `2026-07-28` specification, but in practice few production servers rely on them and client UI support is uneven across hosts. Instead, modern MCP servers ship reusable domain procedures as **Skills over MCP** (built on `skill://` resources in Step 10).

| Dimension | MCP Prompts (Step 03) | Skills over MCP (Step 10) |
| --- | --- | --- |
| **Who picks it** | The **user** must know the prompt exists and manually trigger it from a slash menu or picker. | The **model** discovers relevant skills from concise metadata and loads the matching skill automatically when user intent fits. |
| **When it loads** | Only at the start of a turn when a person explicitly invokes `prompts/get` and fills out string arguments. | Dynamically on demand during reasoning (`resources/read` on `skill://...`), keeping the base prompt lean until a specific workflow is needed. |
| **Why it works better across clients** | Prompt pickers differ across Claude, ChatGPT, and custom hosts (and some clients omit prompt menus entirely), and prompt arguments are flat strings only. | Skills ride on standard MCP resources and descriptions, work seamlessly even in hosts with no slash-command UI, support multi-file procedures and per-tenant company skills, and let users speak naturally instead of memorizing commands. |

## Full Server Review: Tool, Resource, or Prompt?

| Feature | Current Primitive | Why This Primitive Fits | Should Anything Move? |
| --- | --- | --- | --- |
| `list_notes` | **Tool** | Takes structured filter parameters (`tag`, `account`, bounded `limit`) that the model chooses dynamically during conversation and returns structured JSON summaries. | **Keep as a tool.** Resource listing does not accept arbitrary model-driven filters like account substring or tag. |
| `get_note` | **Tool** | Allows the model to pull full note details by ID on demand during a multi-step task when the user did not manually attach the note resource first. | **Keep as a tool.** Works everywhere alongside `note://{id}` because not all hosts let users attach resources and the model still needs autonomous lookups. |
| `create_note` | **Tool** | Mutates external state (writes to Workers KV) with validated fields and triggers `resourcesChanged()`. Resources and prompts must be side-effect free. | **Keep as a tool.** |
| `delete_note` | **Tool** | Permanently removes a record from KV (`destructiveHint: true`). Must be a tool (and gains confirmation via elicitation in Step 16). | **Keep as a tool.** |
| `note://{id}` | **Resource template** | Read-only account record with a stable URI (`note://<id>`) that a sales rep can intentionally browse and attach directly to a chat as grounding context. | **Keep as a resource.** Complements `get_note` by giving the user explicit control over which account note enters context. |
| `summarize_notes` | **Prompt** | Canned weekly summary request a sales manager can trigger explicitly with an optional `tag`. | **Move to a Skill over MCP in Step 10** for production use, so asking "summarize this week's pricing notes" in natural language loads the exact Stockroom summary format automatically across every client without requiring a prompt menu. |

## Commands

Run all commands from inside `step-03-resources-and-prompts/`:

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

Select **Streamable HTTP**, enter `http://localhost:8787/mcp` (or `https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp` for the live deployment), and click **Connect**.

CLI smoke checks against the live server:

```bash
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp --transport http --method resources/templates/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp --transport http --method resources/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp --transport http --method prompts/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp --transport http --method prompts/get --prompt-name summarize_notes
```

## Verification Results

- **Typecheck (`npm run typecheck`):** Passed with 0 errors (`wrangler types && tsc`, TypeScript `7.0.2`).
- **Workers runtime tests (`npm test`):** Passed 7/7 tests in Vitest `4.1.12` with `@cloudflare/vitest-pool-workers` `0.23.0`, covering all four tools and annotations, KV persistence across stateless requests, `resources/templates/list` exposing `note://{id}`, `resources/list` and `resources/read` reflecting creates and deletes, clean `-32602` error on `note://missing`, `prompts/list` and `prompts/get` with and without `tag` (plus invalid tag rejection), recoverable tool errors, and HTTP 404 on non-`/mcp` routes.
- **Live `/mcp` verification (`https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp`):** Confirmed HTTP 200 responses for `tools/list`, `resources/templates/list`, `prompts/list`, `prompts/get` (default and `tag="pricing"`), and `resources/read` on `note://missing` returning `-32602` with `data.uri`.
- **Seeded Stockroom sample notes in `NOTES_STEP_03` KV:**
  - `note://note_187ef07fcfec` (`Karachi Foods`: Q4 bulk rice pricing follow-up, tag `pricing`)
  - `note://note_60b8a3f9146e` (`Lahore Traders`: December bulk cooking oil order, tag `order`)
  - Verified both appear in live `resources/list` and return formatted markdown via `resources/read`.

## Client Testing Status

- **Claude (claude.ai / Claude Desktop):** Verified and screenshots committed (`step-03-resources-and-prompts/claude.png`, `claude-2.png`, and `claude-3.png`) showing a `note://{id}` resource attached and `summarize_notes` executed.
- **ChatGPT (custom MCP server):** `chatgpt.png` omitted: ChatGPT custom MCP connectors require a paid Plus/Pro subscription. As a university student, I could not afford the subscription, so I was unable to test it in ChatGPT; the live deployment is verified end-to-end on Claude.ai (`claude*.png`).
- **MCP Inspector:** Verified via live JSON-RPC calls against `https://learn-mcp-step-03.ikhansahab23.workers.dev/mcp` and documented CLI commands above.

## Reflection

- **What I learned:** Tools, `note://{id}` resource templates, and parameterized prompts serve distinct control planes—tools act on behalf of the model, while resources and prompts give the user direct selection over attached context and workflows.
- **What was hard and how I got past it:** Returning a clean JSON-RPC `-32602` error with `data.uri` on missing resource reads while keeping dynamic `resources/list` synced with Workers KV creates and deletes required dedicated Vitest coverage and live Inspector verification.
- **What I will learn next on my own:** Using resource subscriptions and argument completions across different MCP clients as resource UI support matures.
