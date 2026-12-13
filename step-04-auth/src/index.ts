import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import {
  createMcpHandler,
  type StatelessMcpHandler,
} from "agents/mcp/server";
import { z } from "zod";
import { createAuth, resolveOrigin } from "./auth";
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
import { htmlResponse, renderConsentPage, renderLoginPage } from "./pages";
import {
  ensurePersonalOrganization,
  isAdminRole,
  listCompanyMembers,
  lookupActiveMembership,
  type VerifiedCaller,
} from "./tenant";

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

const companyMemberOutputSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["owner", "admin", "member"]),
  joinedAt: z.string(),
});

const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate, mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

const OAUTH_PUBLIC_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization",
  "Access-Control-Max-Age": "86400",
};

function withHeaders(
  response: Response,
  extra: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isPublicOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    pathname === "/api/auth/jwks" ||
    pathname === "/api/auth/oauth2/token" ||
    pathname === "/api/auth/oauth2/register" ||
    pathname === "/api/auth/oauth2/introspect" ||
    pathname === "/api/auth/oauth2/revoke" ||
    pathname === "/api/auth/oauth2/userinfo"
  );
}

function requireVerifiedCaller(authInfo: AuthInfo | undefined): VerifiedCaller {
  const candidate = authInfo?.extra?.caller;
  if (typeof candidate !== "object" || candidate === null) {
    throw new Error("Missing verified caller context on authenticated request.");
  }
  const record = candidate as Record<string, unknown>;
  if (
    typeof record.userId !== "string" ||
    typeof record.orgId !== "string" ||
    (record.role !== "owner" &&
      record.role !== "admin" &&
      record.role !== "member")
  ) {
    throw new Error("Invalid verified caller context on authenticated request.");
  }
  return {
    userId: record.userId,
    orgId: record.orgId,
    role: record.role,
  };
}

function createServer(
  caller: VerifiedCaller,
  onResourcesChanged: () => void,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  const scope = { orgId: caller.orgId, userId: caller.userId };

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List the signed-in user's Stockroom sales account note summaries stored in Workers KV, optionally filtered by tag or account name substring. Returns summaries without full note bodies; call get_note with a note ID to read full details.",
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
          .describe(
            "Maximum number of note summaries to return (1 to 50, default 20).",
          ),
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
      const result = await listNotes(env.NOTES, scope, {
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
        "Fetch the complete details and full body of one of the signed-in user's Stockroom account notes by its ID. Call list_notes first if you do not already have the note ID.",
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
      const note = await getNote(env.NOTES, scope, id);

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
        "Create and persist a new Stockroom sales account note in Workers KV for the signed-in user with an account name, title, body, and category tag. Generates and returns a unique note ID. Does not modify or delete existing notes.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1, "Account name must not be empty.")
          .max(100, "Account name must be 100 characters or fewer.")
          .describe(
            "Customer or distributor company name, such as 'Karachi Foods'.",
          ),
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
      const note = await createNote(env.NOTES, scope, {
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
        "Permanently delete one of the signed-in user's Stockroom account notes from Workers KV by its ID. Verifies the note exists before deleting; call list_notes first if you need to look up the note ID.",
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
      const deleted = await deleteNote(env.NOTES, scope, id);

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

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool that lists all members belonging to the signed-in caller's active company from D1. Returns a 403-style forbidden error if the caller's current company role is not admin or owner.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        memberCount: z.number().int(),
        members: z.array(companyMemberOutputSchema),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!isAdminRole(caller.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Only company admins or owners can call list_company_members. Your current role is "${caller.role}".`,
            },
          ],
        };
      }

      const members = await listCompanyMembers(env.AUTH_DB, caller.orgId);

      const summaryText =
        members.length === 0
          ? "No members found in your company."
          : [
              `Found ${members.length} member(s) in your company:`,
              ...members.map(
                (member) =>
                  `- ${member.name} <${member.email}> [${member.role}] (joined ${member.joinedAt})`,
              ),
            ].join("\n");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent: {
          orgId: caller.orgId,
          memberCount: members.length,
          members,
        },
      };
    },
  );

  server.registerResource(
    "account_note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listAllNotes(env.NOTES, scope);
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
          const notes = await listAllNotes(env.NOTES, scope);
          return notes
            .map((note) => note.id)
            .filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Stockroom Account Note",
      description:
        "Read-only markdown view of a signed-in user's Stockroom sales account note stored in Workers KV.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const rawId = variables.id;
      const id = Array.isArray(rawId) ? rawId[0] : rawId;

      if (!id || id.length > 64) {
        throw new ResourceNotFoundError(
          uri.href,
          `Note resource "${uri.href}" is missing a valid note ID.`,
        );
      }

      const note = await getNote(env.NOTES, scope, id);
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
        "Build a concise weekly summary of the signed-in user's Stockroom sales account notes with prioritized action items, optionally filtered by tag.",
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
  ({ authInfo }) =>
    createServer(requireVerifiedCaller(authInfo), () =>
      mcpHandler.notify.resourcesChanged(),
    ),
  {
    route: "/mcp",
    corsOptions: {
      origin: "*",
      headers: MCP_CORS_HEADERS["Access-Control-Allow-Headers"],
      methods: MCP_CORS_HEADERS["Access-Control-Allow-Methods"],
      exposeHeaders: MCP_CORS_HEADERS["Access-Control-Expose-Headers"],
    },
  },
);

function jsonRpcErrorResponse(
  status: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message,
      },
      id: null,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        ...extraHeaders,
      },
    },
  );
}

function buildSignedQueryFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("sig")) {
    return null;
  }
  const names = params.getAll("ba_param");
  if (names.length === 0) {
    return null;
  }
  const allowed = new Set(names);
  const out = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || allowed.has(key)) {
      out.append(key, value);
    }
  }
  return out.toString();
}

async function handleConsentPage(
  request: Request,
  workerEnv: Env,
  auth: ReturnType<typeof createAuth>,
): Promise<Response> {
  const url = new URL(request.url);
  const sessionResult = await auth.api.getSession({ headers: request.headers });
  if (!sessionResult?.user || !sessionResult.session) {
    return Response.redirect(new URL(`/login${url.search}`, url.origin), 302);
  }

  const signedQuery = buildSignedQueryFromSearch(url.search);
  if (
    !signedQuery ||
    !(await verifyOAuthQueryParams(signedQuery, workerEnv.BETTER_AUTH_SECRET))
  ) {
    return htmlResponse(
      "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Invalid Authorization Request</title></head><body><h1>Invalid or expired authorization request</h1><p>Please restart sign-in from your MCP client.</p></body></html>",
      400,
    );
  }

  let activeOrgId =
    typeof sessionResult.session.activeOrganizationId === "string" &&
    sessionResult.session.activeOrganizationId.length > 0
      ? sessionResult.session.activeOrganizationId
      : await ensurePersonalOrganization(workerEnv.AUTH_DB, {
          id: sessionResult.user.id,
          name: sessionResult.user.name,
          email: sessionResult.user.email,
        });

  let membership = await lookupActiveMembership(
    workerEnv.AUTH_DB,
    activeOrgId,
    sessionResult.user.id,
  );

  if (!membership) {
    activeOrgId = await ensurePersonalOrganization(workerEnv.AUTH_DB, {
      id: sessionResult.user.id,
      name: sessionResult.user.name,
      email: sessionResult.user.email,
    });
    membership = await lookupActiveMembership(
      workerEnv.AUTH_DB,
      activeOrgId,
      sessionResult.user.id,
    );
  }

  if (!membership) {
    return htmlResponse(
      "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Company Membership Required</title></head><body><h1>No active company membership found</h1><p>Please contact your company admin or restart sign-in.</p></body></html>",
      403,
    );
  }

  const clientId = url.searchParams.get("client_id") ?? "Unknown client";
  const rawScopes = url.searchParams.get("scope") ?? "";
  const scopes = rawScopes
    .split(" ")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  return htmlResponse(
    renderConsentPage({
      clientId,
      scopes,
      companyName: membership.organizationName,
      companyRole: membership.role,
      userEmail: sessionResult.user.email,
    }),
  );
}

export default {
  async fetch(
    request: Request,
    workerEnv: Env,
    _ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "OPTIONS") {
      if (pathname === "/mcp") {
        return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
      }
      if (isPublicOAuthPath(pathname)) {
        return new Response(null, {
          status: 204,
          headers: OAUTH_PUBLIC_CORS_HEADERS,
        });
      }
    }

    if (request.method === "GET" && pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-04" });
    }

    if (request.method === "GET" && pathname === "/login") {
      return htmlResponse(renderLoginPage());
    }

    const origin = resolveOrigin(request, workerEnv.BETTER_AUTH_URL);
    const auth = createAuth(workerEnv, origin);

    if (request.method === "GET" && pathname === "/consent") {
      return handleConsentPage(request, workerEnv, auth);
    }

    if (pathname.startsWith("/.well-known/") || pathname.startsWith("/api/auth")) {
      const response = await auth.handler(request);
      if (isPublicOAuthPath(pathname)) {
        return withHeaders(response, OAUTH_PUBLIC_CORS_HEADERS);
      }
      return response;
    }

    if (pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        auth,
        async (authedRequest, claims) => {
          const userId =
            typeof claims.sub === "string" && claims.sub.length > 0
              ? claims.sub
              : null;
          const orgId =
            typeof claims.org_id === "string" && claims.org_id.length > 0
              ? claims.org_id
              : null;

          if (!userId || !orgId) {
            return jsonRpcErrorResponse(
              403,
              "Forbidden: Access token is missing verified user or company identity.",
              MCP_CORS_HEADERS,
            );
          }

          const membership = await lookupActiveMembership(
            workerEnv.AUTH_DB,
            orgId,
            userId,
          );
          if (!membership) {
            return jsonRpcErrorResponse(
              403,
              "Forbidden: Caller is no longer an active member of the authorized company.",
              MCP_CORS_HEADERS,
            );
          }

          const bearerHeader = authedRequest.headers.get("authorization") ?? "";
          const token = bearerHeader.replace(/^Bearer\s+/i, "").trim();
          const clientId =
            typeof claims.azp === "string"
              ? claims.azp
              : typeof claims.client_id === "string"
                ? claims.client_id
                : "unknown-client";
          const scopes =
            typeof claims.scope === "string"
              ? claims.scope.split(" ").filter((item) => item.length > 0)
              : [];

          const caller: VerifiedCaller = {
            userId,
            orgId,
            role: membership.role,
          };

          const authInfo: AuthInfo = {
            token,
            clientId,
            scopes,
            expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
            resource: new URL(`${origin}/mcp`),
            extra: { caller },
          };

          return mcpHandler.fetch(authedRequest, { authInfo });
        },
        {
          issuer: origin,
          resource: `${origin}/mcp`,
        },
      );

      const response = await protectedMcp(request);
      return withHeaders(response, MCP_CORS_HEADERS);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
