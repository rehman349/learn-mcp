# Tool Design Comparison: Bad vs. Good MCP Tools

This comparison contrasts the deliberately flawed, unregistered `manage_note` tool in `src/bad-tool-example.ts` against the four well-designed Stockroom notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) registered in `src/index.ts`.

## Side-by-Side Comparison

| Dimension | Bad Design (`manage_note`) | Good Design (`list_notes`, `get_note`, `create_note`, `delete_note`) |
| --- | --- | --- |
| **Tool naming and granularity** | One overloaded tool (`manage_note`) mixing reads, writes, and deletes behind an undocumented `action` string. | Four single-purpose tools with clear verb-noun names separating reads from writes and destructive deletes. |
| **Descriptions** | Omitted completely. The model must guess valid `action` strings (`get`, `save`, `remove`) and payload formats. | Explicit descriptions explain what each tool does, what it returns, what it does not do, and when to call sibling tools (for example, calling `list_notes` before `get_note` or `delete_note`). |
| **Input schema** | Loose `z.string()` fields with no enums, no length bounds, and optional `id`/`data` even when required by an action. | Strict Zod schemas with `.trim().min().max()`, integer bounds (`limit` 1..50), and a closed `tag` enum (`follow-up`, `pricing`, `order`, `support`, `general`), with `.describe()` on every field. |
| **Annotations** | None set. Hosts must assume worst-case side effects for every read and write, and Anthropic Directory review rejects combined read/write tools. | Accurate annotations on every tool: `readOnlyHint: true` on `list_notes` and `get_note`; `destructiveHint: true` on `delete_note`; `readOnlyHint: false, destructiveHint: false` on `create_note`. |
| **Return format** | Returns bare `"ok"` on save/remove (hiding the generated ID and saved fields) and unformatted raw strings on get. | Returns both a concise human-readable `content` text summary and typed `structuredContent` validated against an explicit `outputSchema`. |
| **Error handling** | Throws opaque `Error("Failed")` and `Error("Bad request")`, causing transport-level failures with zero recovery hint. | Checks existence before reading or deleting and returns `{ isError: true }` with actionable recovery guidance naming `list_notes`. |
| **Data safety** | Defaults missing IDs to `"note"` or `""`, silently overwriting previous notes or deleting empty keys. | Generates collision-resistant unique IDs (`note_<12 hex>`) under the `note:` KV prefix and refuses missing/empty IDs. |

## Why Models Call the Good Version Reliably

1. **Zero guesswork on tool selection:** Because the model never sees server source code, tool names, descriptions, and schemas are the entire interface. Separate tools (`list_notes`, `get_note`, `create_note`, `delete_note`) map directly to user intents without guessing undocumented action strings.
2. **Schema validation catches bad arguments early:** Bounded strings, required fields, and the `tag` enum constrain arguments before tool logic executes, preventing invalid tags or unbounded payloads.
3. **Safer host permission prompts:** Splitting read tools (`readOnlyHint: true`) from destructive deletes (`destructiveHint: true`) lets Claude and ChatGPT auto-approve safe lookups while prompting the user to confirm permanent deletions.
4. **Follow-up turns work without extra lookups:** Returning the generated `id`, `account`, `title`, `tag`, and `createdAt` in both text and `structuredContent` lets the model reference newly created notes immediately in follow-up calls.
5. **Self-healing error recovery:** When a user asks for a note ID that does not exist, an `{ isError: true }` message telling the model to call `list_notes` turns a dead end into an automatic recovery step instead of a failed conversation turn.
