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
    data?: unknown;
  };
}

interface ToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

interface ListToolsPayload {
  tools: ToolDefinition[];
}

interface CallToolPayload {
  isError?: boolean;
  content: Array<{
    type: string;
    text?: string;
  }>;
  structuredContent?: Record<string, unknown>;
}

interface ResourceDefinition {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

interface ResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

interface ListResourcesPayload {
  resources: ResourceDefinition[];
}

interface ListResourceTemplatesPayload {
  resourceTemplates: ResourceTemplateDefinition[];
}

interface ReadResourcePayload {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
  }>;
}

interface PromptArgumentDefinition {
  name: string;
  description?: string;
  required?: boolean;
}

interface PromptDefinition {
  name: string;
  title?: string;
  description?: string;
  arguments?: PromptArgumentDefinition[];
}

interface ListPromptsPayload {
  prompts: PromptDefinition[];
}

interface GetPromptPayload {
  description?: string;
  messages: Array<{
    role: string;
    content: {
      type: string;
      text?: string;
    };
  }>;
}

interface NoteDetail {
  id: string;
  account: string;
  title: string;
  body: string;
  tag: string;
  createdAt: string;
}

interface NoteSummary {
  id: string;
  account: string;
  title: string;
  tag: string;
  createdAt: string;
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
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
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

describe("learn-mcp-step-03 notes MCP server", () => {
  it("exposes all four notes tools with accurate annotations and schemas", async () => {
    const { status, body } = await callMcp<ListToolsPayload>(1, "tools/list");

    expect(status).toBe(200);
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
    ]);

    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(byName.get("list_notes")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("get_note")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("create_note")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("delete_note")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

    for (const tool of tools) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeDefined();
      expect(tool.outputSchema).toBeDefined();
    }
  });

  it("persists create, list, get, and delete operations through Workers KV across stateless requests", async () => {
    const createFirst = await callMcp<CallToolPayload>(10, "tools/call", {
      name: "create_note",
      arguments: {
        account: "Karachi Foods",
        title: "Send updated Q4 price list",
        body: "Called Ali at Karachi Foods; requested bulk rice pricing on Friday.",
        tag: "pricing",
      },
    });

    expect(createFirst.status).toBe(200);
    expect(createFirst.body.result?.isError).toBeFalsy();

    const createdNote = (
      createFirst.body.result?.structuredContent as { note: NoteDetail }
    ).note;
    expect(createdNote.id).toMatch(/^note_[a-f0-9]{12}$/);
    expect(createdNote.account).toBe("Karachi Foods");
    expect(createdNote.tag).toBe("pricing");

    const createSecond = await callMcp<CallToolPayload>(11, "tools/call", {
      name: "create_note",
      arguments: {
        account: "Lahore Mart",
        title: "Confirm delivery slot",
        body: "Warehouse receiving dock opens at 08:00.",
      },
    });
    expect(createSecond.status).toBe(200);
    const secondNote = (
      createSecond.body.result?.structuredContent as { note: NoteDetail }
    ).note;
    expect(secondNote.tag).toBe("general");

    const listFiltered = await callMcp<CallToolPayload>(12, "tools/call", {
      name: "list_notes",
      arguments: {
        tag: "pricing",
        account: "karachi",
        limit: 10,
      },
    });

    expect(listFiltered.status).toBe(200);
    expect(listFiltered.body.result?.isError).toBeFalsy();
    const listData = listFiltered.body.result?.structuredContent as {
      totalMatched: number;
      returnedCount: number;
      notes: NoteSummary[];
    };
    expect(listData.totalMatched).toBe(1);
    expect(listData.returnedCount).toBe(1);
    expect(listData.notes[0]?.id).toBe(createdNote.id);

    const getCall = await callMcp<CallToolPayload>(13, "tools/call", {
      name: "get_note",
      arguments: { id: createdNote.id },
    });

    expect(getCall.status).toBe(200);
    expect(getCall.body.result?.isError).toBeFalsy();
    const fetchedNote = (
      getCall.body.result?.structuredContent as { note: NoteDetail }
    ).note;
    expect(fetchedNote).toEqual(createdNote);

    const deleteCall = await callMcp<CallToolPayload>(14, "tools/call", {
      name: "delete_note",
      arguments: { id: createdNote.id },
    });

    expect(deleteCall.status).toBe(200);
    expect(deleteCall.body.result?.isError).toBeFalsy();
    expect(deleteCall.body.result?.structuredContent).toEqual({
      deleted: true,
      id: createdNote.id,
      account: "Karachi Foods",
      title: "Send updated Q4 price list",
    });

    const getAfterDelete = await callMcp<CallToolPayload>(15, "tools/call", {
      name: "get_note",
      arguments: { id: createdNote.id },
    });
    expect(getAfterDelete.status).toBe(200);
    expect(getAfterDelete.body.result?.isError).toBe(true);
    expect(getAfterDelete.body.result?.content[0]?.text).toContain("list_notes");
  });

  it("exposes the note://{id} resource template and reflects creates and deletes in resources/list and resources/read", async () => {
    const templatesResponse = await callMcp<ListResourceTemplatesPayload>(
      30,
      "resources/templates/list",
    );

    expect(templatesResponse.status).toBe(200);
    expect(templatesResponse.body.error).toBeUndefined();
    const templates = templatesResponse.body.result?.resourceTemplates ?? [];
    expect(templates).toHaveLength(1);
    expect(templates[0]?.uriTemplate).toBe("note://{id}");
    expect(templates[0]?.mimeType).toBe("text/markdown");

    const created = await callMcp<CallToolPayload>(31, "tools/call", {
      name: "create_note",
      arguments: {
        account: "Indus Wholesale",
        title: "Confirm credit terms",
        body: "Finance requested net-30 terms before placing the seasonal order.",
        tag: "follow-up",
      },
    });
    expect(created.status).toBe(200);
    const note = (
      created.body.result?.structuredContent as { note: NoteDetail }
    ).note;
    const expectedUri = `note://${note.id}`;

    const listedAfterCreate = await callMcp<ListResourcesPayload>(
      32,
      "resources/list",
    );
    expect(listedAfterCreate.status).toBe(200);
    expect(listedAfterCreate.body.error).toBeUndefined();
    const matchedResource = listedAfterCreate.body.result?.resources.find(
      (resource) => resource.uri === expectedUri,
    );
    expect(matchedResource).toBeDefined();
    expect(matchedResource?.name).toBe("Confirm credit terms");
    expect(matchedResource?.title).toBe("Indus Wholesale: Confirm credit terms");
    expect(matchedResource?.description).toContain("follow-up");
    expect(matchedResource?.description).toContain("Indus Wholesale");
    expect(matchedResource?.mimeType).toBe("text/markdown");

    const readResponse = await callMcp<ReadResourcePayload>(
      33,
      "resources/read",
      { uri: expectedUri },
    );
    expect(readResponse.status).toBe(200);
    expect(readResponse.body.error).toBeUndefined();
    const content = readResponse.body.result?.contents[0];
    expect(content?.uri).toBe(expectedUri);
    expect(content?.mimeType).toBe("text/markdown");
    expect(content?.text).toContain("Indus Wholesale");
    expect(content?.text).toContain("Confirm credit terms");
    expect(content?.text).toContain("follow-up");
    expect(content?.text).toContain(note.createdAt);
    expect(content?.text).toContain(note.body);

    const deleted = await callMcp<CallToolPayload>(34, "tools/call", {
      name: "delete_note",
      arguments: { id: note.id },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.result?.isError).toBeFalsy();

    const listedAfterDelete = await callMcp<ListResourcesPayload>(
      35,
      "resources/list",
    );
    expect(listedAfterDelete.status).toBe(200);
    expect(
      listedAfterDelete.body.result?.resources.some(
        (resource) => resource.uri === expectedUri,
      ),
    ).toBe(false);

    const readAfterDelete = await callMcp<ReadResourcePayload>(
      36,
      "resources/read",
      { uri: expectedUri },
    );
    expect(readAfterDelete.status).toBe(200);
    expect(readAfterDelete.body.error).toBeDefined();
    expect(readAfterDelete.body.error?.code).toBe(-32602);
  });

  it("returns a clean error when reading note://missing", async () => {
    const missingRead = await callMcp<ReadResourcePayload>(
      40,
      "resources/read",
      { uri: "note://missing" },
    );

    expect(missingRead.status).toBe(200);
    expect(missingRead.body.result).toBeUndefined();
    expect(missingRead.body.error).toBeDefined();
    expect(missingRead.body.error?.code).toBe(-32602);
    expect(missingRead.body.error?.message).toContain("missing");
    expect(missingRead.body.error?.data).toEqual({ uri: "note://missing" });
  });

  it("exposes summarize_notes in prompts/list and resolves prompts/get with and without tag", async () => {
    const promptsResponse = await callMcp<ListPromptsPayload>(
      50,
      "prompts/list",
    );

    expect(promptsResponse.status).toBe(200);
    expect(promptsResponse.body.error).toBeUndefined();
    const prompts = promptsResponse.body.result?.prompts ?? [];
    expect(prompts.map((prompt) => prompt.name)).toEqual(["summarize_notes"]);
    const tagArg = prompts[0]?.arguments?.find((arg) => arg.name === "tag");
    expect(tagArg).toBeDefined();
    expect(tagArg?.required).toBeFalsy();

    const withoutTag = await callMcp<GetPromptPayload>(51, "prompts/get", {
      name: "summarize_notes",
    });
    expect(withoutTag.status).toBe(200);
    expect(withoutTag.body.error).toBeUndefined();
    const defaultMessage = withoutTag.body.result?.messages[0];
    expect(defaultMessage?.role).toBe("user");
    expect(defaultMessage?.content.type).toBe("text");
    expect(defaultMessage?.content.text).toContain("list_notes");
    expect(defaultMessage?.content.text).toContain("note://{id}");
    expect(defaultMessage?.content.text).toContain("Action Items");

    const withTag = await callMcp<GetPromptPayload>(52, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "pricing" },
    });
    expect(withTag.status).toBe(200);
    expect(withTag.body.error).toBeUndefined();
    const filteredMessage = withTag.body.result?.messages[0];
    expect(filteredMessage?.role).toBe("user");
    expect(filteredMessage?.content.text).toContain('tag="pricing"');
    expect(filteredMessage?.content.text).toContain("note://{id}");
    expect(filteredMessage?.content.text).toContain("Action Items");

    const withInvalidTag = await callMcp<GetPromptPayload>(53, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "not-a-valid-tag" },
    });
    expect(withInvalidTag.status).toBe(200);
    expect(withInvalidTag.body.error).toBeDefined();
  });

  it("returns recoverable errors for missing note IDs and invalid inputs", async () => {
    const missingGet = await callMcp<CallToolPayload>(20, "tools/call", {
      name: "get_note",
      arguments: { id: "note_000000000000" },
    });

    expect(missingGet.status).toBe(200);
    expect(missingGet.body.error).toBeUndefined();
    expect(missingGet.body.result?.isError).toBe(true);
    expect(missingGet.body.result?.content[0]?.text).toContain("list_notes");

    const missingDelete = await callMcp<CallToolPayload>(21, "tools/call", {
      name: "delete_note",
      arguments: { id: "note_000000000000" },
    });

    expect(missingDelete.status).toBe(200);
    expect(missingDelete.body.error).toBeUndefined();
    expect(missingDelete.body.result?.isError).toBe(true);
    expect(missingDelete.body.result?.content[0]?.text).toContain("list_notes");

    const invalidTag = await callMcp<CallToolPayload>(22, "tools/call", {
      name: "create_note",
      arguments: {
        account: "Indus Traders",
        title: "Check invoice",
        body: "Follow up on invoice #442.",
        tag: "urgent-invalid-tag",
      },
    });

    expect(invalidTag.status).toBe(200);
    expect(
      invalidTag.body.error !== undefined ||
        invalidTag.body.result?.isError === true,
    ).toBe(true);
  });

  it("returns 200 on /health and 404 for unknown routes", async () => {
    const health = await exports.default.fetch("http://localhost/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: "ok",
      service: "learn-mcp-step-03",
    });

    const response = await exports.default.fetch("http://localhost/unknown");
    expect(response.status).toBe(404);
  });
});
