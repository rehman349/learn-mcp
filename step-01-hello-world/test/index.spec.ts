import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MODERN_PROTOCOL_VERSION = "2026-07-28";

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string;
  result?: T;
  error?: {
    code: number;
    message: string;
  };
}

interface CallToolPayload {
  isError?: boolean;
  content: Array<{
    type: string;
    text?: string;
  }>;
  structuredContent?: Record<string, unknown>;
}

interface ListToolsPayload {
  tools: Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
}

async function callMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ status: number; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }

  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest-client",
            version: "0.1.0",
          },
        },
      },
    }),
  });

  const body = (await response.json()) as JsonRpcResponse<T>;
  return { status: response.status, body };
}

describe("learn-mcp-step-01 stateless MCP server", () => {
  it("lists both greet and get_time tools", async () => {
    const { status, body } = await callMcp<ListToolsPayload>(1, "tools/list");

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
    const names = body.result?.tools.map((tool) => tool.name) ?? [];
    expect(names).toEqual(["greet", "get_time"]);
  });

  it("handles 20 concurrent greet requests without cross-request leakage", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `StockroomClient-${String(index + 1).padStart(2, "0")}`,
    );

    const responses = await Promise.all(
      names.map((name, index) =>
        callMcp<CallToolPayload>(100 + index, "tools/call", {
          name: "greet",
          arguments: { name },
        }),
      ),
    );

    responses.forEach(({ status, body }, index) => {
      const expectedName = names[index];
      expect(status).toBe(200);
      expect(body.id).toBe(100 + index);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBeFalsy();

      const text = body.result?.content[0]?.text ?? "";
      expect(text).toBe(`Hello, ${expectedName}! Welcome to Stockroom.`);
      expect(body.result?.structuredContent).toEqual({
        greeting: `Hello, ${expectedName}! Welcome to Stockroom.`,
        name: expectedName,
      });

      names.forEach((otherName, otherIndex) => {
        if (otherIndex !== index) {
          expect(text).not.toContain(otherName);
        }
      });
    });
  });

  it("returns current time in UTC by default and for valid IANA timezones", async () => {
    const defaultCall = await callMcp<CallToolPayload>(201, "tools/call", {
      name: "get_time",
      arguments: {},
    });

    expect(defaultCall.status).toBe(200);
    expect(defaultCall.body.result?.isError).toBeFalsy();
    expect(defaultCall.body.result?.structuredContent?.timezone).toBe("UTC");
    expect(defaultCall.body.result?.content[0]?.text).toContain(
      "Current time in UTC:",
    );

    const karachiCall = await callMcp<CallToolPayload>(202, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });

    expect(karachiCall.status).toBe(200);
    expect(karachiCall.body.result?.isError).toBeFalsy();
    expect(karachiCall.body.result?.structuredContent?.timezone).toBe(
      "Asia/Karachi",
    );
    expect(karachiCall.body.result?.content[0]?.text).toContain(
      "Current time in Asia/Karachi:",
    );
  });

  it("returns a recoverable tool error for an invalid timezone", async () => {
    const invalidCall = await callMcp<CallToolPayload>(203, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus_Mons" },
    });

    expect(invalidCall.status).toBe(200);
    expect(invalidCall.body.error).toBeUndefined();
    expect(invalidCall.body.result?.isError).toBe(true);
    expect(invalidCall.body.result?.content[0]?.text).toContain(
      'Invalid IANA timezone "Mars/Olympus_Mons"',
    );
  });

  it("returns 200 on /health and 404 for unknown routes", async () => {
    const health = await exports.default.fetch("http://localhost/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: "ok",
      service: "learn-mcp-step-01",
    });

    const response = await exports.default.fetch("http://localhost/unknown");
    expect(response.status).toBe(404);
  });
});
