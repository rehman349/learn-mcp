import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  isPublicRoutableHostname,
  resolveOrigin,
  workerFetchClientMetadataResource,
} from "../src/auth";
import { tenantNoteKey } from "../src/tenant";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost";
const MCP_RESOURCE = `${BASE_URL}/mcp`;
const REDIRECT_URI = "http://127.0.0.1:4321/callback";

interface TestEnv extends Env {
  TEST_MIGRATIONS: D1Migration[];
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface ToolDefinition {
  name: string;
  inputSchema: {
    properties?: Record<string, unknown>;
  };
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
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface ListResourcesPayload {
  resources: Array<{ uri: string; name: string }>;
}

interface ReadResourcePayload {
  contents: Array<{ uri: string; mimeType?: string; text?: string }>;
}

interface GetPromptPayload {
  description?: string;
  messages: Array<{
    role: string;
    content: { type: string; text?: string };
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

interface RegisteredClient {
  client_id: string;
}

interface TokenBundle {
  accessToken: string;
  userId: string;
  orgId: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function createPkcePair(): Promise<{
  verifier: string;
  challenge: string;
}> {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  const verifier = toBase64Url(random);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: toBase64Url(new Uint8Array(digest)),
  };
}

function extractSignedOAuthQuery(urlString: string): string {
  const parsed = new URL(urlString, BASE_URL);
  const params = parsed.searchParams;
  const names = params.getAll("ba_param");
  const allowed = new Set(names);
  const out = new URLSearchParams();
  for (const [key, value] of params.entries()) {
    if (key === "sig" || key === "ba_param" || allowed.has(key)) {
      out.append(key, value);
    }
  }
  return out.toString();
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie();
  return setCookies
    .map((entry) => entry.split(";")[0]?.trim())
    .filter((entry): entry is string => Boolean(entry))
    .join("; ");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  const payload = parts[1] ?? "";
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "=",
  );
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function registerPublicClient(name: string): Promise<string> {
  const res = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as RegisteredClient;
  expect(body.client_id).toBeTruthy();
  return body.client_id;
}

async function completeOAuthForNewUser(input: {
  clientId: string;
  name: string;
  email: string;
  password: string;
  existingOrgId?: string;
  existingRole?: "admin" | "member";
}): Promise<TokenBundle> {
  const { verifier, challenge } = await createPkcePair();
  const state = `st_${crypto.randomUUID()}`;

  const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", input.clientId);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set("scope", "openid profile email notes:read notes:write");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", MCP_RESOURCE);

  const authzRes = await exports.default.fetch(authorizeUrl.toString(), {
    method: "GET",
    redirect: "manual",
  });
  expect(authzRes.status).toBe(302);
  const loginLocation = authzRes.headers.get("location");
  expect(loginLocation).toBeTruthy();
  expect(loginLocation).toContain("/login?");

  const loginQuery = extractSignedOAuthQuery(loginLocation!);

  const signUpRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
      },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        password: input.password,
        oauth_query: loginQuery,
      }),
    },
  );
  expect(signUpRes.status).toBe(200);
  const cookieHeader = extractCookieHeader(signUpRes);
  expect(cookieHeader).toBeTruthy();
  const signUpBody = (await signUpRes.json()) as { url?: string };
  expect(signUpBody.url).toBeTruthy();
  expect(signUpBody.url).toContain("/consent?");

  const userRow = await env.AUTH_DB.prepare(
    'SELECT "id" FROM "user" WHERE "email" = ? LIMIT 1',
  )
    .bind(input.email)
    .first<{ id: string }>();
  expect(userRow?.id).toBeTruthy();

  if (input.existingOrgId && input.existingRole) {
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind(
        `mem_${crypto.randomUUID().replace(/-/g, "")}`,
        input.existingOrgId,
        userRow!.id,
        input.existingRole,
        new Date().toISOString(),
      )
      .run();

    await env.AUTH_DB.prepare(
      'UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?',
    )
      .bind(input.existingOrgId, userRow!.id)
      .run();
  }

  const consentPageRes = await exports.default.fetch(
    new URL(signUpBody.url!, BASE_URL).toString(),
    {
      method: "GET",
      headers: { Cookie: cookieHeader },
    },
  );
  expect(consentPageRes.status).toBe(200);
  const consentHtml = await consentPageRes.text();
  expect(consentHtml).toContain("Authorize MCP Client");
  expect(consentHtml).toContain(input.email);

  const consentQuery = extractSignedOAuthQuery(signUpBody.url!);
  const consentRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/consent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: BASE_URL,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentQuery,
      }),
    },
  );
  expect(consentRes.status).toBe(200);
  const consentBody = (await consentRes.json()) as { url?: string };
  expect(consentBody.url).toBeTruthy();
  const callbackUrl = new URL(consentBody.url!);
  expect(callbackUrl.origin + callbackUrl.pathname).toBe(REDIRECT_URI);
  expect(callbackUrl.searchParams.get("state")).toBe(state);
  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenParams = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: REDIRECT_URI,
    client_id: input.clientId,
    code_verifier: verifier,
    resource: MCP_RESOURCE,
  });

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: tokenParams.toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as { access_token?: string };
  expect(tokenBody.access_token).toBeTruthy();

  const claims = decodeJwtPayload(tokenBody.access_token!);
  expect(typeof claims.sub).toBe("string");
  expect(typeof claims.org_id).toBe("string");

  return {
    accessToken: tokenBody.access_token!,
    userId: claims.sub as string,
    orgId: claims.org_id as string,
  };
}

async function callMcp<T>(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
): Promise<{ status: number; headers: Headers; body: JsonRpcResponse<T> }> {
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  } else if (typeof params.uri === "string") {
    headers["Mcp-Name"] = params.uri;
  }

  const response = await exports.default.fetch(MCP_RESOURCE, {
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
  return { status: response.status, headers: response.headers, body };
}

beforeAll(async () => {
  const testEnv = env as TestEnv;
  await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
});

describe("learn-mcp-step-04 OAuth, tenancy, and role enforcement", () => {
  it("returns 401 with RFC 9728 discovery metadata when /mcp is called without a valid token", async () => {
    const unauth = await callMcp(1, "tools/list");
    expect(unauth.status).toBe(401);
    const challenge = unauth.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(unauth.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );

    const invalidToken = await callMcp(2, "tools/list", {}, "not-a-valid-jwt");
    expect(invalidToken.status).toBe(401);
    expect(invalidToken.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );
  });

  it("serves valid OAuth discovery metadata and hardened sign-in page", async () => {
    const prmRes = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    expect(prm.resource).toBe(MCP_RESOURCE);
    expect(prm.authorization_servers).toEqual([BASE_URL]);
    expect(prm.bearer_methods_supported).toContain("header");

    const asRes = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server`,
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      jwks_uri: string;
      client_id_metadata_document_supported: boolean;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.issuer).toBe(BASE_URL);
    expect(asMeta.authorization_endpoint).toBe(
      `${BASE_URL}/api/auth/oauth2/authorize`,
    );
    expect(asMeta.token_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/token`);
    expect(asMeta.registration_endpoint).toBe(
      `${BASE_URL}/api/auth/oauth2/register`,
    );
    expect(asMeta.jwks_uri).toBe(`${BASE_URL}/api/auth/jwks`);
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.code_challenge_methods_supported).toContain("S256");

    const loginRes = await exports.default.fetch(`${BASE_URL}/login`);
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("x-frame-options")).toBe("DENY");
    expect(loginRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain("Stockroom Sales Notes");
  });

  it("isolates notes and resources per company and user, and enforces admin-only list_company_members with live D1 role checks", async () => {
    const clientId = await registerPublicClient("Vitest MCP Client");

    const userA = await completeOAuthForNewUser({
      clientId,
      name: "Amina Admin",
      email: "amina@company-a.example",
      password: "Password123!",
    });

    const userB = await completeOAuthForNewUser({
      clientId,
      name: "Bilal Owner",
      email: "bilal@company-b.example",
      password: "Password123!",
    });

    const userCMember = await completeOAuthForNewUser({
      clientId,
      name: "Cyrus Member",
      email: "cyrus@company-a.example",
      password: "Password123!",
      existingOrgId: userA.orgId,
      existingRole: "member",
    });

    expect(userA.orgId).not.toBe(userB.orgId);
    expect(userCMember.orgId).toBe(userA.orgId);

    const toolsRes = await callMcp<ListToolsPayload>(
      10,
      "tools/list",
      {},
      userA.accessToken,
    );
    expect(toolsRes.status).toBe(200);
    const tools = toolsRes.body.result?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
      "list_company_members",
    ]);
    for (const tool of tools) {
      const propNames = Object.keys(tool.inputSchema.properties ?? {});
      expect(propNames).not.toContain("orgId");
      expect(propNames).not.toContain("userId");
    }

    const createRes = await callMcp<CallToolPayload>(
      11,
      "tools/call",
      {
        name: "create_note",
        arguments: {
          account: "Karachi Foods",
          title: "Confidential pricing memo",
          body: "Approved 8% volume discount for Q4 rice shipments.",
          tag: "pricing",
        },
      },
      userA.accessToken,
    );
    expect(createRes.status).toBe(200);
    expect(createRes.body.result?.isError).toBeFalsy();
    const noteA = (
      createRes.body.result?.structuredContent as { note: NoteDetail }
    ).note;

    const storedUnderTenantKey = await env.NOTES.get(
      tenantNoteKey(userA.orgId, userA.userId, noteA.id),
    );
    expect(storedUnderTenantKey).toBeTruthy();

    const userAList = await callMcp<CallToolPayload>(
      12,
      "tools/call",
      { name: "list_notes", arguments: {} },
      userA.accessToken,
    );
    expect(
      (userAList.body.result?.structuredContent as { returnedCount: number })
        .returnedCount,
    ).toBe(1);

    const userBList = await callMcp<CallToolPayload>(
      13,
      "tools/call",
      { name: "list_notes", arguments: {} },
      userB.accessToken,
    );
    expect(
      (userBList.body.result?.structuredContent as { returnedCount: number })
        .returnedCount,
    ).toBe(0);

    const userBGet = await callMcp<CallToolPayload>(
      14,
      "tools/call",
      { name: "get_note", arguments: { id: noteA.id } },
      userB.accessToken,
    );
    expect(userBGet.status).toBe(200);
    expect(userBGet.body.result?.isError).toBe(true);

    const userBResources = await callMcp<ListResourcesPayload>(
      15,
      "resources/list",
      {},
      userB.accessToken,
    );
    expect(userBResources.body.result?.resources ?? []).toHaveLength(0);

    const userBRead = await callMcp<ReadResourcePayload>(
      16,
      "resources/read",
      { uri: `note://${noteA.id}` },
      userB.accessToken,
    );
    expect(userBRead.body.error?.code).toBe(-32602);

    const userBDelete = await callMcp<CallToolPayload>(
      17,
      "tools/call",
      { name: "delete_note", arguments: { id: noteA.id } },
      userB.accessToken,
    );
    expect(userBDelete.body.result?.isError).toBe(true);

    const sameOrgMemberGet = await callMcp<CallToolPayload>(
      18,
      "tools/call",
      { name: "get_note", arguments: { id: noteA.id } },
      userCMember.accessToken,
    );
    expect(sameOrgMemberGet.body.result?.isError).toBe(true);

    const sameOrgMemberList = await callMcp<CallToolPayload>(
      181,
      "tools/call",
      { name: "list_notes", arguments: {} },
      userCMember.accessToken,
    );
    expect(
      (sameOrgMemberList.body.result?.structuredContent as { returnedCount: number })
        .returnedCount,
    ).toBe(0);

    const sameOrgMemberDelete = await callMcp<CallToolPayload>(
      182,
      "tools/call",
      { name: "delete_note", arguments: { id: noteA.id } },
      userCMember.accessToken,
    );
    expect(sameOrgMemberDelete.body.result?.isError).toBe(true);

    const sameOrgMemberResources = await callMcp<ListResourcesPayload>(
      183,
      "resources/list",
      {},
      userCMember.accessToken,
    );
    expect(sameOrgMemberResources.body.result?.resources ?? []).toHaveLength(0);

    const sameOrgMemberRead = await callMcp<ReadResourcePayload>(
      184,
      "resources/read",
      { uri: `note://${noteA.id}` },
      userCMember.accessToken,
    );
    expect(sameOrgMemberRead.body.error?.code).toBe(-32602);

    const sameOrgMemberComplete = await callMcp<{
      completion: { values: string[] };
    }>(
      185,
      "completion/complete",
      {
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: "note_" },
      },
      userCMember.accessToken,
    );
    expect(sameOrgMemberComplete.body.result?.completion.values ?? []).toEqual(
      [],
    );

    const userAComplete = await callMcp<{
      completion: { values: string[] };
    }>(
      186,
      "completion/complete",
      {
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: noteA.id.slice(0, 8) },
      },
      userA.accessToken,
    );
    expect(userAComplete.body.result?.completion.values).toContain(noteA.id);

    const userAStillReads = await callMcp<ReadResourcePayload>(
      19,
      "resources/read",
      { uri: `note://${noteA.id}` },
      userA.accessToken,
    );
    expect(userAStillReads.body.error).toBeUndefined();
    expect(userAStillReads.body.result?.contents[0]?.text).toContain(
      "Confidential pricing memo",
    );

    const promptRes = await callMcp<GetPromptPayload>(
      20,
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "pricing" } },
      userA.accessToken,
    );
    expect(promptRes.status).toBe(200);
    expect(promptRes.body.result?.messages[0]?.content.text).toContain(
      'tag="pricing"',
    );

    const memberForbidden = await callMcp<CallToolPayload>(
      21,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      userCMember.accessToken,
    );
    expect(memberForbidden.status).toBe(200);
    expect(memberForbidden.body.result?.isError).toBe(true);
    expect(memberForbidden.body.result?.content[0]?.text).toContain("403");

    const adminMembers = await callMcp<CallToolPayload>(
      22,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      userA.accessToken,
    );
    expect(adminMembers.status).toBe(200);
    expect(adminMembers.body.result?.isError).toBeFalsy();
    const membersPayload = adminMembers.body.result?.structuredContent as {
      orgId: string;
      memberCount: number;
      members: Array<{ email: string; role: string }>;
    };
    expect(membersPayload.orgId).toBe(userA.orgId);
    expect(membersPayload.memberCount).toBe(2);
    const emails = membersPayload.members.map((item) => item.email);
    expect(emails).toContain("amina@company-a.example");
    expect(emails).toContain("cyrus@company-a.example");
    expect(emails).not.toContain("bilal@company-b.example");

    await env.AUTH_DB.prepare(
      'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("member", userA.orgId, userA.userId)
      .run();

    const demotedAdminCall = await callMcp<CallToolPayload>(
      23,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      userA.accessToken,
    );
    expect(demotedAdminCall.body.result?.isError).toBe(true);
    expect(demotedAdminCall.body.result?.content[0]?.text).toContain("403");

    await env.AUTH_DB.prepare(
      'DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind(userCMember.orgId, userCMember.userId)
      .run();

    const removedMemberCall = await callMcp(
      24,
      "tools/list",
      {},
      userCMember.accessToken,
    );
    expect(removedMemberCall.status).toBe(403);
  });

  it("blocks SSRF and non-HTTPS targets in the CIMD metadata transport and rejects mismatched redirect URIs and forged consent queries", async () => {
    expect(isPublicRoutableHostname("claude.ai")).toBe(true);
    expect(isPublicRoutableHostname("localhost")).toBe(false);
    expect(isPublicRoutableHostname("127.0.0.1")).toBe(false);
    expect(isPublicRoutableHostname("169.254.169.254")).toBe(false);
    expect(isPublicRoutableHostname("10.0.0.1")).toBe(false);
    expect(isPublicRoutableHostname("[::1]")).toBe(false);

    await expect(
      workerFetchClientMetadataResource("http://claude.ai/client.json"),
    ).rejects.toThrow(/HTTPS/);
    await expect(
      workerFetchClientMetadataResource("https://169.254.169.254/latest/meta-data"),
    ).rejects.toThrow(/public routable/);

    const badRedirectRegister = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/register`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_name: "Insecure Redirect Client",
          redirect_uris: ["http://evil.example.com/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      },
    );
    expect(badRedirectRegister.status).toBeGreaterThanOrEqual(400);

    const forgedConsent = await exports.default.fetch(
      `${BASE_URL}/consent?client_id=forged&scope=openid&sig=invalid`,
      { method: "GET", redirect: "manual" },
    );
    expect(forgedConsent.status).toBe(302);

    const spoofedRequest = new Request("https://evil.example.com/mcp", {
      headers: { Host: "evil.example.com" },
    });
    expect(
      resolveOrigin(
        spoofedRequest,
        "https://learn-mcp-step-04.ikhansahab23.workers.dev",
      ),
    ).toBe("https://learn-mcp-step-04.ikhansahab23.workers.dev");

    const authClientId = await registerPublicClient("Consent Tamper Test Client");
    const authzUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    const { challenge } = await createPkcePair();
    authzUrl.searchParams.set("response_type", "code");
    authzUrl.searchParams.set("client_id", authClientId);
    authzUrl.searchParams.set("redirect_uri", REDIRECT_URI);
    authzUrl.searchParams.set("scope", "openid");
    authzUrl.searchParams.set("state", "tamper_state");
    authzUrl.searchParams.set("code_challenge", challenge);
    authzUrl.searchParams.set("code_challenge_method", "S256");
    authzUrl.searchParams.set("resource", MCP_RESOURCE);

    const authzRedirect = await exports.default.fetch(authzUrl.toString(), {
      method: "GET",
      redirect: "manual",
    });
    const loginLocation = authzRedirect.headers.get("location")!;
    const signUpRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/sign-up/email`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: BASE_URL,
        },
        body: JSON.stringify({
          name: "Tamper Test User",
          email: "tamper@company-c.example",
          password: "Password123!",
          oauth_query: extractSignedOAuthQuery(loginLocation),
        }),
      },
    );
    expect(signUpRes.status).toBe(200);
    const cookieHeader = extractCookieHeader(signUpRes);

    const authedForgedConsent = await exports.default.fetch(
      `${BASE_URL}/consent?client_id=forged&scope=openid&ba_param=client_id&ba_param=scope&sig=invalid`,
      {
        method: "GET",
        headers: { Cookie: cookieHeader },
        redirect: "manual",
      },
    );
    expect(authedForgedConsent.status).toBe(400);
    expect(await authedForgedConsent.text()).toContain(
      "Invalid or expired authorization request",
    );

    const wrongAudiencePayload = toBase64Url(
      new TextEncoder().encode(
        JSON.stringify({
          iss: BASE_URL,
          aud: "https://wrong-server.example/mcp",
          sub: "user_1",
          org_id: "org_1",
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      ),
    );
    const wrongAudienceToken = `${toBase64Url(new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT" })))}.${wrongAudiencePayload}.${toBase64Url(new Uint8Array(64))}`;
    const wrongAudRes = await callMcp(
      99,
      "tools/list",
      {},
      wrongAudienceToken,
    );
    expect(wrongAudRes.status).toBe(401);
  });
});
