import fs from "node:fs";
import path from "node:path";

interface EvalCase {
  id: string;
  role: "manager" | "staff";
  category: string;
  prompt: string;
  expectedTools: string[];
  expectedWidgets: string[];
}

interface EvalOutcome {
  id: string;
  category: string;
  role: string;
  passed: boolean;
  reason: string;
  expectedTools: string[];
  expectedWidgets: string[];
}

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const PROMPTS_PATH = path.join(STEP_DIR, "evals", "inventory-prompts.json");
const RESULTS_PATH = path.join(STEP_DIR, "evals", "RESULTS.md");
const SERVER_INDEX_PATH = path.join(STEP_DIR, "src", "index.ts");

function extractRegisteredTools(source: string): Set<string> {
  const names = new Set<string>();
  const appToolRegex = /registerAppTool\(\s*server,\s*"([a-z0-9_]+)"/g;
  const plainToolRegex = /server\.registerTool\(\s*"([a-z0-9_]+)"/g;
  for (const m of source.matchAll(appToolRegex)) {
    if (m[1]) names.add(m[1]);
  }
  for (const m of source.matchAll(plainToolRegex)) {
    if (m[1]) names.add(m[1]);
  }
  return names;
}

function extractRegisteredWidgets(source: string): Set<string> {
  const uris = new Set<string>();
  const uriRegex = /"ui:\/\/stockroom-inv\/[a-z0-9-]+\.html"/g;
  for (const m of source.matchAll(uriRegex)) {
    uris.add(m[0].slice(1, -1));
  }
  return uris;
}

function extractToolWidgetMap(source: string): Map<string, string> {
  const map = new Map<string, string>();
  const constMap = new Map<string, string>();
  for (const m of source.matchAll(
    /export const ([A-Z0-9_]+_RESOURCE_URI)\s*=\s*"(ui:\/\/[^"]+)"/g,
  )) {
    if (m[1] && m[2]) constMap.set(m[1], m[2]);
  }
  const chunks = source.split("registerAppTool(");
  for (let i = 1; i < chunks.length; i++) {
    const block = chunks[i]!.slice(0, 1800);
    const nameMatch = block.match(/server,\s*"([a-z0-9_]+)"/);
    const uriConstMatch = block.match(/resourceUri:\s*([A-Z0-9_]+_RESOURCE_URI)/);
    if (nameMatch?.[1] && uriConstMatch?.[1]) {
      const resolved = constMap.get(uriConstMatch[1]);
      if (resolved) {
        map.set(nameMatch[1], resolved);
      }
    }
  }
  return map;
}

const MCP_PROTOCOL_VERSION = "2026-07-28";

async function verifyLiveMcpServer(
  serverUrl: string,
  bearerToken: string,
): Promise<Set<string>> {
  const response = await fetch(serverUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${bearerToken}`,
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(
      `Live MCP preflight failed (${response.status}) at ${serverUrl}: ${errText.slice(0, 240)}`,
    );
  }
  const raw = await response.text();
  const jsonText = raw.includes("data: ")
    ? (raw
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6) ?? "{}")
    : raw;
  const parsed = JSON.parse(jsonText) as {
    result?: { tools?: Array<{ name?: string }> };
    error?: { message?: string };
  };
  if (parsed.error) {
    throw new Error(
      `Live MCP tools/list error at ${serverUrl}: ${parsed.error.message ?? "unknown error"}`,
    );
  }
  const liveTools = new Set(
    (parsed.result?.tools ?? [])
      .map((t) => t.name)
      .filter((name): name is string => Boolean(name)),
  );
  if (liveTools.size === 0) {
    throw new Error(`Live MCP server at ${serverUrl} returned zero tools.`);
  }
  return liveTools;
}

async function runLiveAnthropicEval(
  cases: EvalCase[],
  serverUrl: string,
  bearerToken: string,
): Promise<EvalOutcome[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY is required for live MCP evals (--provider anthropic / --live).",
    );
  }
  await verifyLiveMcpServer(serverUrl, bearerToken);
  const outcomes: EvalOutcome[] = [];
  for (const c of cases) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-5",
        max_tokens: 512,
        mcp_servers: [
          {
            type: "url",
            url: serverUrl,
            name: "stockroom-inventory",
            authorization_token: bearerToken,
          },
        ],
        messages: [{ role: "user", content: c.prompt }],
      }),
    });
    if (!res.ok) {
      outcomes.push({
        id: c.id,
        category: c.category,
        role: c.role,
        passed: false,
        reason: `Anthropic API returned ${res.status}`,
        expectedTools: c.expectedTools,
        expectedWidgets: c.expectedWidgets,
      });
      continue;
    }
    const data = (await res.json()) as {
      content?: Array<{ type: string; name?: string }>;
    };
    const called = new Set(
      (data.content ?? [])
        .filter((b) => b.type === "mcp_tool_use" && b.name)
        .map((b) => b.name!),
    );
    const missing = c.expectedTools.filter((t) => !called.has(t));
    outcomes.push({
      id: c.id,
      category: c.category,
      role: c.role,
      passed: missing.length === 0,
      reason:
        missing.length === 0
          ? `Called ${c.expectedTools.join(", ")}`
          : `Missing tool calls: ${missing.join(", ")}`,
      expectedTools: c.expectedTools,
      expectedWidgets: c.expectedWidgets,
    });
  }
  return outcomes;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const providerIdx = args.indexOf("--provider");
  const providerArg =
    providerIdx >= 0 ? args[providerIdx + 1]?.trim().toLowerCase() : undefined;
  const isOffline = args.includes("--offline");
  const isLiveFlag = args.includes("--live");

  let mode: "offline" | "anthropic";
  if (isOffline) {
    mode = "offline";
  } else if (isLiveFlag || providerArg === "anthropic") {
    mode = "anthropic";
  } else if (providerArg === undefined || providerArg === "offline") {
    mode = "offline";
  } else {
    throw new Error(
      `Unsupported --provider "${providerArg}". Use offline or anthropic (--live).`,
    );
  }

  const cases = JSON.parse(fs.readFileSync(PROMPTS_PATH, "utf8")) as EvalCase[];
  const serverSrc = fs.readFileSync(SERVER_INDEX_PATH, "utf8");
  const registeredTools = extractRegisteredTools(serverSrc);
  const registeredWidgets = extractRegisteredWidgets(serverSrc);
  const toolWidgetMap = extractToolWidgetMap(serverSrc);

  const ranLiveMcp = mode === "anthropic";
  let liveServerUrl: string | undefined;
  let outcomes: EvalOutcome[];
  if (ranLiveMcp) {
    const serverUrl = process.env.EVAL_MCP_SERVER_URL?.trim();
    const bearerToken = process.env.EVAL_MCP_BEARER_TOKEN?.trim();
    if (!serverUrl || !bearerToken) {
      throw new Error(
        "EVAL_MCP_SERVER_URL and EVAL_MCP_BEARER_TOKEN are required for live MCP evals.",
      );
    }
    liveServerUrl = serverUrl;
    outcomes = await runLiveAnthropicEval(cases, serverUrl, bearerToken);
  } else {
    outcomes = cases.map((c) => {
      const missingTools = c.expectedTools.filter((t) => !registeredTools.has(t));
      const missingWidgets = c.expectedWidgets.filter(
        (w) => !registeredWidgets.has(w),
      );
      const mappedWidgets = new Set(
        c.expectedTools
          .map((t) => toolWidgetMap.get(t))
          .filter((u): u is string => Boolean(u)),
      );
      const unmappedWidgets = c.expectedWidgets.filter(
        (w) => !mappedWidgets.has(w),
      );
      const ok =
        missingTools.length === 0 &&
        missingWidgets.length === 0 &&
        unmappedWidgets.length === 0;
      const reason = ok
        ? `Verified tools [${c.expectedTools.join(", ")}]${c.expectedWidgets.length > 0 ? ` -> widgets [${c.expectedWidgets.join(", ")}]` : ""}`
        : [
            missingTools.length ? `missing tools: ${missingTools.join(", ")}` : "",
            missingWidgets.length
              ? `missing widgets: ${missingWidgets.join(", ")}`
              : "",
            unmappedWidgets.length
              ? `unmapped widgets: ${unmappedWidgets.join(", ")}`
              : "",
          ]
            .filter(Boolean)
            .join("; ");
      return {
        id: c.id,
        category: c.category,
        role: c.role,
        passed: ok,
        reason,
        expectedTools: c.expectedTools,
        expectedWidgets: c.expectedWidgets,
      };
    });
  }

  const passedCount = outcomes.filter((o) => o.passed).length;
  const totalCount = outcomes.length;
  const modeLabel = ranLiveMcp
    ? "Live MCP (anthropic)"
    : "Offline (Schema-Only Static Contract Check)";
  const liveStatusLine = ranLiveMcp
    ? `- Live MCP Eval Status: Executed live against deployed MCP server (${liveServerUrl}) via anthropic`
    : "- Live MCP Eval Status: Pending live Claude API MCP-connector run (requires ANTHROPIC_API_KEY, EVAL_MCP_SERVER_URL, and EVAL_MCP_BEARER_TOKEN)";

  const lines = [
    "# Stockroom Inventory — 25-Prompt Evaluation Results",
    "",
    `- Mode: ${modeLabel}`,
    `- Score: ${passedCount}/${totalCount} (${Math.round((passedCount / totalCount) * 100)}%)`,
    liveStatusLine,
    `- Registered MCP tools verified: ${registeredTools.size}`,
    `- Registered MCP App widgets verified: ${registeredWidgets.size}`,
    `- Last run: ${new Date().toISOString()}`,
    "",
    "| ID | Category | Role | Expected Tools | Expected Widgets | Status | Details |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...outcomes.map(
      (o) =>
        `| ${o.id} | ${o.category} | ${o.role} | ${o.expectedTools.join(", ")} | ${o.expectedWidgets.length > 0 ? o.expectedWidgets.join(", ") : "none"} | ${o.passed ? "PASS" : "FAIL"} | ${o.reason} |`,
    ),
    "",
  ];
  fs.writeFileSync(RESULTS_PATH, lines.join("\n"), "utf8");
  console.log(
    `[evals] (${modeLabel}) ${passedCount}/${totalCount} passed -> evals/RESULTS.md`,
  );
  if (passedCount !== totalCount) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
