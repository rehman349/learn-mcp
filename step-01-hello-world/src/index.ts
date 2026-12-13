import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function formatCurrentTime(timezone: string): {
  timezone: string;
  isoUtc: string;
  formattedTime: string;
} | null {
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "long",
    });
    return {
      timezone,
      isoUtc: now.toISOString(),
      formattedTime: formatter.format(now),
    };
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet Person",
      description:
        "Return a friendly greeting for a named person. Use this when asked to greet, welcome, or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "Name must not be empty.")
          .max(100, "Name must be 100 characters or fewer.")
          .describe("Name of the person to greet."),
      }),
      outputSchema: z.object({
        greeting: z.string(),
        name: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      const output = { greeting, name };
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time formatted in a specified IANA timezone, defaulting to UTC when omitted. Does not convert historical dates.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1, "Timezone must not be empty when provided.")
          .max(64, "Timezone must be 64 characters or fewer.")
          .optional()
          .describe(
            "Optional IANA timezone identifier such as 'UTC', 'America/New_York', 'Europe/London', or 'Asia/Karachi'. Defaults to 'UTC'.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        isoUtc: z.string(),
        formattedTime: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const resolvedTimezone = timezone ?? "UTC";
      const result = formatCurrentTime(resolvedTimezone);

      if (!result) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${resolvedTimezone}". Provide a valid IANA timezone identifier such as "UTC", "America/New_York", "Europe/London", or "Asia/Karachi".`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${result.timezone}: ${result.formattedTime} (UTC: ${result.isoUtc})`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ status: "ok", service: "learn-mcp-step-01" });
    }
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
