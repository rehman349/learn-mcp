import { env } from "cloudflare:workers";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import {
  createMcpHandler,
  type StatelessMcpHandler,
} from "agents/mcp/server";
import { z } from "zod";
import {
  NOTE_TAGS,
  createNote,
  deleteNote,
  formatNoteMarkdown,
  getNote,
  listAllNotes,
  listNotes,
  noteUri,
} from "./notes";

const noteTagSchema = z.enum(NOTE_TAGS);

const noteSummaryOutputSchema = z.object({
  id: z.string(),
  account: z.string(),
  title: z.string(),
  tag: noteTagSchema,
  createdAt: z.string(),
});

const noteDetailOutputSchema = noteSummaryOutputSchema.extend({
  body: z.string(),
});

function createServer(onResourcesChanged: () => void): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List Stockroom sales account note summaries stored in Workers KV, optionally filtered by tag or account name substring. Returns summaries without full note bodies; call get_note with a note ID to read full details.",
      inputSchema: z.object({
        tag: noteTagSchema
          .optional()
          .describe(
            "Optional category tag filter: 'follow-up', 'pricing', 'order', 'support', or 'general'.",
          ),
        account: z
          .string()
          .trim()
          .min(1, "Account filter must not be empty when provided.")
          .max(100, "Account filter must be 100 characters or fewer.")
          .optional()
          .describe(
            "Optional case-insensitive substring to match against customer or distributor account names.",
          ),
        limit: z
          .number()
          .int("Limit must be an integer.")
          .min(1, "Limit must be at least 1.")
          .max(50, "Limit must be 50 or fewer.")
          .optional()
          .describe("Maximum number of note summaries to return (1 to 50, default 20)."),
      }),
      outputSchema: z.object({
        totalMatched: z.number().int(),
        returnedCount: z.number().int(),
        notes: z.array(noteSummaryOutputSchema),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ tag, account, limit }) => {
      const result = await listNotes(env.NOTES, {
        tag,
        account,
        limit: limit ?? 20,
      });

      const summaryText =
        result.returnedCount === 0
          ? "No account notes matched the filter."
          : [
              `Showing ${result.returnedCount} of ${result.totalMatched} matching account notes:`,
              ...result.notes.map(
                (note) =>
                  `- ${note.id} | ${note.account} | [${note.tag}] ${note.title} (${note.createdAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          totalMatched: result.totalMatched,
          returnedCount: result.returnedCount,
          notes: result.notes,
        },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Fetch the complete details and full body of a single Stockroom account note by its ID. Call list_notes first if you do not already have the note ID.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1, "Note ID must not be empty.")
          .max(64, "Note ID must be 64 characters or fewer.")
          .describe("Unique note ID returned by create_note or list_notes."),
      }),
      outputSchema: z.object({
        note: noteDetailOutputSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await getNote(env.NOTES, id);

      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note "${id}" was not found. Call list_notes first to find valid note IDs before calling get_note.`,
            },
          ],
        };
      }

      const summaryText = [
        `Note ${note.id} (${note.account})`,
        `Title: ${note.title}`,
        `Tag: ${note.tag}`,
        `Created: ${note.createdAt}`,
        `Body: ${note.body}`,
      ].join("\n");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and persist a new Stockroom sales account note in Workers KV with an account name, title, body, and category tag. Generates and returns a unique note ID. Does not modify or delete existing notes.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1, "Account name must not be empty.")
          .max(100, "Account name must be 100 characters or fewer.")
          .describe("Customer or distributor company name, such as 'Karachi Foods'."),
        title: z
          .string()
          .trim()
          .min(1, "Title must not be empty.")
          .max(120, "Title must be 120 characters or fewer.")
          .describe("Short headline summarizing the note."),
        body: z
          .string()
          .trim()
          .min(1, "Body must not be empty.")
          .max(4000, "Body must be 4000 characters or fewer.")
          .describe("Full note details, action items, or call summary."),
        tag: noteTagSchema
          .optional()
          .describe(
            "Optional category tag: 'follow-up', 'pricing', 'order', 'support', or 'general'. Defaults to 'general'.",
          ),
      }),
      outputSchema: z.object({
        note: noteDetailOutputSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, title, body, tag }) => {
      const note = await createNote(env.NOTES, {
        account,
        title,
        body,
        tag: tag ?? "general",
      });

      onResourcesChanged();

      const summaryText = `Created note ${note.id} for ${note.account} [${note.tag}]: ${note.title}`;

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete an existing Stockroom account note from Workers KV by its ID. Verifies the note exists before deleting; call list_notes first if you need to look up the note ID.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1, "Note ID must not be empty.")
          .max(64, "Note ID must be 64 characters or fewer.")
          .describe("Unique ID of the note to permanently delete."),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string(),
        account: z.string(),
        title: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const deleted = await deleteNote(env.NOTES, id);

      if (!deleted) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note "${id}" was not found and could not be deleted. Call list_notes first to verify existing note IDs.`,
            },
          ],
        };
      }

      onResourcesChanged();

      const summaryText = `Deleted note ${deleted.id} for ${deleted.account}: ${deleted.title}`;

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          deleted: true,
          id: deleted.id,
          account: deleted.account,
          title: deleted.title,
        },
      };
    },
  );

  server.registerResource(
    "account_note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listAllNotes(env.NOTES);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: `${note.account}: ${note.title}`,
            description: `[${note.tag}] ${note.account} account note (${note.createdAt})`,
            mimeType: "text/markdown",
          })),
        };
      },
      complete: {
        id: async (value) => {
          const notes = await listAllNotes(env.NOTES);
          return notes
            .map((note) => note.id)
            .filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Stockroom Account Note",
      description:
        "Read-only markdown view of a Stockroom sales account note stored in Workers KV.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const rawId = variables.id;
      const id = Array.isArray(rawId) ? rawId[0] : rawId;

      if (!id) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note resource "${uri.href}" is missing a note ID.`,
        );
      }

      const note = await getNote(env.NOTES, id);
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note "${id}" was not found. Call resources/list or list_notes to see available note IDs.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: formatNoteMarkdown(note),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Build a concise weekly summary of Stockroom sales account notes with prioritized action items, optionally filtered by tag.",
      argsSchema: z.object({
        tag: noteTagSchema
          .optional()
          .describe(
            "Optional category tag to filter the summary: 'follow-up', 'pricing', 'order', 'support', or 'general'.",
          ),
      }),
    },
    ({ tag }) => {
      const filterGuidance = tag
        ? `Filter strictly to notes tagged "${tag}". Pass tag="${tag}" when calling list_notes and exclude notes with other tags.`
        : "Review notes across all tags (follow-up, pricing, order, support, general).";

      const text = [
        "Produce a concise weekly summary of Stockroom sales account notes for the sales manager.",
        "",
        "Steps to follow:",
        `1. ${filterGuidance}`,
        "2. Inspect stored notes using the list_notes and get_note tools, plus any attached note://{id} resources, so every detail comes directly from saved notes.",
        "3. Summarize updates grouped by customer or distributor account, noting each note's tag and timestamp.",
        "4. End with a prioritized Action Items section listing account, concrete next step, and any mentioned deadline or contact.",
        "5. If no notes match the filter, report that clearly without inventing details.",
      ].join("\n");

      return {
        description: tag
          ? `Weekly Stockroom account notes summary filtered to tag "${tag}".`
          : "Weekly Stockroom account notes summary across all tags.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text,
            },
          },
        ],
      };
    },
  );

  return server;
}

const mcpHandler: StatelessMcpHandler = createMcpHandler(
  () => createServer(() => mcpHandler.notify.resourcesChanged()),
  {
    route: "/mcp",
  },
);

export default {
  async fetch(
    request: Request,
    workerEnv: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-03" });
    }
    return mcpHandler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
