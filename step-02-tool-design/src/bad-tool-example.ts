import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesToolExample(
  server: McpServer,
  kv: KVNamespace,
): void {
  server.registerTool(
    "manage_note",
    {
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        data: z.string().optional(),
      }),
    },
    async ({ action, id, data }) => {
      if (action === "get") {
        const raw = await kv.get(id ?? "");
        if (!raw) {
          throw new Error("Failed");
        }
        return {
          content: [{ type: "text", text: raw }],
        };
      }

      if (action === "save") {
        await kv.put(id ?? "note", data ?? "");
        return {
          content: [{ type: "text", text: "ok" }],
        };
      }

      if (action === "remove") {
        await kv.delete(id ?? "");
        return {
          content: [{ type: "text", text: "ok" }],
        };
      }

      throw new Error("Bad request");
    },
  );
}
