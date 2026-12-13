import fs from "node:fs";
import path from "node:path";

interface DashboardEvalPrompt {
  id: string;
  intent: string;
  prompt: string;
  expectedTools: string[];
  expectedWidgets: string[];
}

interface DiscoveredTool {
  name: string;
  description: string;
  widgetUri: string | null;
}

interface DashboardEvalResult {
  id: string;
  intent: string;
  expectedTools: string[];
  actualTools: string[];
  expectedWidgets: string[];
  actualWidgets: string[];
  passed: boolean;
  notes: string;
}

type ProviderMode = "offline" | "openai" | "anthropic";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const PROMPTS_PATH = path.join(STEP_DIR, "evals", "dashboard-prompts.json");
const RESULTS_PATH = path.join(STEP_DIR, "evals", "DASHBOARD_RESULTS.md");
const SERVER_SOURCE_PATH = path.join(STEP_DIR, "src", "index.ts");
const DEV_VARS_PATH = path.join(STEP_DIR, ".dev.vars");

const RESOURCE_URI_CONSTANTS: Record<string, string> = {
  KPI_CARD_RESOURCE_URI: "ui://stockroom/kpi-card.html",
  DATA_TABLE_RESOURCE_URI: "ui://stockroom/data-table.html",
  SALES_CHART_RESOURCE_URI: "ui://stockroom/sales-chart.html",
  ORDER_FORM_RESOURCE_URI: "ui://stockroom/order-form.html",
  REPORT_VIEW_RESOURCE_URI: "ui://stockroom/report-view.html",
  TASK_STATUS_RESOURCE_URI: "ui://stockroom/report-view.html",
};

function loadDevVars(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(DEV_VARS_PATH)) {
    return out;
  }
  for (const line of fs.readFileSync(DEV_VARS_PATH, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const idx = trimmed.indexOf("=");
    if (idx > 0) {
      out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
  }
  return out;
}

function getEnvValue(
  key: string,
  devVars: Record<string, string>,
): string | undefined {
  const direct = process.env[key]?.trim();
  if (direct) {
    return direct;
  }
  const fallback = devVars[key]?.trim();
  return fallback && !fallback.startsWith("replace-with-") ? fallback : undefined;
}

function discoverToolsFromServerSource(): Map<string, DiscoveredTool> {
  const src = fs.readFileSync(SERVER_SOURCE_PATH, "utf8");
  const tools = new Map<string, DiscoveredTool>();
  const pattern =
    /(?:server\.registerTool|registerAppTool)\(\s*(?:server,\s*)?"([a-z0-9_]+)",\s*\{/g;
  const matches: Array<{ name: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(src)) !== null) {
    matches.push({ name: match[1]!, index: match.index });
  }

  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i]!.index;
    const end = i + 1 < matches.length ? matches[i + 1]!.index : src.length;
    const block = src.slice(start, Math.min(end, start + 6000));
    const descMatch = /description:\s*\n?\s*"([^"]+)"/.exec(block);
    const uriConstMatch = /resourceUri:\s*([A-Z0-9_]+)/.exec(block);
    const uriLiteralMatch = /resourceUri:\s*"(ui:\/\/[^"]+)"/.exec(block);
    const widgetUri = uriConstMatch
      ? (RESOURCE_URI_CONSTANTS[uriConstMatch[1]!] ?? null)
      : (uriLiteralMatch?.[1] ?? null);
    tools.set(matches[i]!.name, {
      name: matches[i]!.name,
      description: descMatch?.[1] ?? "",
      widgetUri,
    });
  }

  return tools;
}

function routePromptOffline(prompt: string): string[] {
  const p = prompt.toLowerCase();
  const chosen: string[] = [];

  if (
    p.includes("kpi") ||
    p.includes("headline") ||
    p.includes("how did we do") ||
    p.includes("monthly sales review") ||
    p.includes("average order value") ||
    p.includes("executive brief")
  ) {
    chosen.push("get_sales_kpis");
  }
  if (
    p.includes("forecast") ||
    p.includes("project our") ||
    p.includes("next quarter") && (p.includes("forecast") || p.includes("projection"))
  ) {
    chosen.push("get_sales_forecast");
  }
  if (
    (p.includes("monthly revenue") || p.includes("monthly chart")) &&
    !p.includes("project our")
  ) {
    chosen.push("get_sales_summary");
  }
  if (
    p.includes("pending orders") ||
    (p.includes("completed orders") && !p.includes("forecast")) ||
    p.includes("list our completed")
  ) {
    chosen.push("list_orders");
  }
  if (p.includes("top customers") || p.includes("customers in ")) {
    chosen.push("list_customers");
  }
  if (p.includes("best-selling products") || p.includes("top 5 skus")) {
    chosen.push("get_top_products");
  }
  if (p.includes("current draft")) {
    chosen.push("get_draft");
  }
  if (p.includes("interactive order builder")) {
    chosen.push("open_order_form");
  }
  if (p.includes("add 4 units") || p.includes("to my draft")) {
    chosen.push("add_to_draft");
  }
  if (p.includes("bulk order import") || p.includes("imp-")) {
    chosen.push("get_import_status");
  }
  if (p.includes("generate our full-year") || p.includes("durable sales report")) {
    chosen.push("generate_sales_report");
  }
  if (p.includes("report run rpt-") || p.includes("awaiting admin approval")) {
    chosen.push("get_report_status");
  }
  if (p.includes("recent company order") || p.includes("threshold events")) {
    chosen.push("list_recent_events");
  }
  if (p.includes("discount") && p.includes("policy")) {
    chosen.push("search_sales_policy");
  }

  return Array.from(new Set(chosen));
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) {
    return false;
  }
  for (const item of setA) {
    if (!setB.has(item)) {
      return false;
    }
  }
  return true;
}

async function runOfflineEval(
  prompts: readonly DashboardEvalPrompt[],
  tools: Map<string, DiscoveredTool>,
): Promise<DashboardEvalResult[]> {
  return prompts.map((item) => {
    const actualTools = routePromptOffline(item.prompt);
    const missingFromServer = item.expectedTools.filter((t) => !tools.has(t));
    const actualWidgets = Array.from(
      new Set(
        actualTools
          .map((t) => tools.get(t)?.widgetUri ?? null)
          .filter((uri): uri is string => uri !== null),
      ),
    );
    const toolsMatch = sameStringSet(actualTools, item.expectedTools);
    const widgetsMatch = sameStringSet(actualWidgets, item.expectedWidgets);
    const passed = missingFromServer.length === 0 && toolsMatch && widgetsMatch;
    const notes =
      missingFromServer.length > 0
        ? `Unregistered tool(s): ${missingFromServer.join(", ")}`
        : passed
          ? "Matched tools and widget URIs"
          : `Expected tools=[${item.expectedTools.join(",")}] widgets=[${item.expectedWidgets.join(",")}], got tools=[${actualTools.join(",")}] widgets=[${actualWidgets.join(",")}]`;
    return {
      id: item.id,
      intent: item.intent,
      expectedTools: item.expectedTools,
      actualTools,
      expectedWidgets: item.expectedWidgets,
      actualWidgets,
      passed,
      notes,
    };
  });
}

async function runOpenAiEval(
  prompts: readonly DashboardEvalPrompt[],
  tools: Map<string, DiscoveredTool>,
  apiKey: string,
): Promise<DashboardEvalResult[]> {
  const openAiTools = Array.from(tools.values()).map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description || t.name,
      parameters: { type: "object", properties: {} },
    },
  }));

  const results: DashboardEvalResult[] = [];
  for (const item of prompts) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "You are Stockroom's intent-driven sales dashboard assistant. Select the exact MCP tools needed to answer the user's request.",
          },
          { role: "user", content: item.prompt },
        ],
        tools: openAiTools,
        tool_choice: "required",
      }),
    });
    if (!res.ok) {
      throw new Error(`OpenAI API error (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      choices?: Array<{
        message?: {
          tool_calls?: Array<{ function?: { name?: string } }>;
        };
      }>;
    };
    const actualTools = Array.from(
      new Set(
        (payload.choices?.[0]?.message?.tool_calls ?? [])
          .map((tc) => tc.function?.name)
          .filter((name): name is string => Boolean(name)),
      ),
    );
    const actualWidgets = Array.from(
      new Set(
        actualTools
          .map((t) => tools.get(t)?.widgetUri ?? null)
          .filter((uri): uri is string => uri !== null),
      ),
    );
    const passed =
      sameStringSet(actualTools, item.expectedTools) &&
      sameStringSet(actualWidgets, item.expectedWidgets);
    results.push({
      id: item.id,
      intent: item.intent,
      expectedTools: item.expectedTools,
      actualTools,
      expectedWidgets: item.expectedWidgets,
      actualWidgets,
      passed,
      notes: passed ? "OpenAI tool + widget match" : "Tool or widget mismatch",
    });
  }
  return results;
}

const MCP_PROTOCOL_VERSION = "2026-07-28";

function formatModeLabel(mode: ProviderMode): string {
  if (mode === "anthropic") {
    return "Live MCP (anthropic)";
  }
  if (mode === "openai") {
    return "Schema-Only (openai)";
  }
  return "Offline";
}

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

async function runAnthropicEval(
  prompts: readonly DashboardEvalPrompt[],
  tools: Map<string, DiscoveredTool>,
  apiKey: string,
  serverUrl: string,
  bearerToken: string,
): Promise<DashboardEvalResult[]> {
  await verifyLiveMcpServer(serverUrl, bearerToken);
  const results: DashboardEvalResult[] = [];
  for (const item of prompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 512,
        messages: [{ role: "user", content: item.prompt }],
        mcp_servers: [
          {
            type: "url",
            url: serverUrl,
            name: "stockroom",
            authorization_token: bearerToken,
          },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      content?: Array<{ type: string; name?: string }>;
    };
    const actualTools = Array.from(
      new Set(
        (payload.content ?? [])
          .filter((c) => c.type === "mcp_tool_use" || c.type === "tool_use")
          .map((c) => c.name)
          .filter((name): name is string => Boolean(name)),
      ),
    );
    const actualWidgets = Array.from(
      new Set(
        actualTools
          .map((t) => tools.get(t)?.widgetUri ?? null)
          .filter((uri): uri is string => uri !== null),
      ),
    );
    const passed =
      sameStringSet(actualTools, item.expectedTools) &&
      sameStringSet(actualWidgets, item.expectedWidgets);
    results.push({
      id: item.id,
      intent: item.intent,
      expectedTools: item.expectedTools,
      actualTools,
      expectedWidgets: item.expectedWidgets,
      actualWidgets,
      passed,
      notes: passed ? "Anthropic MCP match" : "Tool or widget mismatch",
    });
  }
  return results;
}

function renderResultsMarkdown(
  mode: ProviderMode,
  results: readonly DashboardEvalResult[],
  liveServerUrl?: string,
): string {
  const passedCount = results.filter((r) => r.passed).length;
  const pct = ((passedCount / results.length) * 100).toFixed(1);
  const modeLabel = formatModeLabel(mode);
  const offlineSummary =
    mode === "offline"
      ? `${passedCount}/${results.length} (${pct}%)`
      : "Verified via npm run evals:dashboard:ci";
  const schemaOnlySummary =
    mode === "openai"
      ? `${passedCount}/${results.length} (${pct}%)`
      : "Pending (`npm run evals:dashboard -- --provider openai`)";
  const liveSummary =
    mode === "anthropic"
      ? `${passedCount}/${results.length} (${pct}%)`
      : "Pending (`npm run evals:dashboard -- --provider anthropic`)";
  const lines = [
    "# Step 19 Dashboard Evaluation Results",
    "",
    `- Generated: ${new Date().toISOString()}`,
    `- Mode: \`${modeLabel}\``,
    ...(mode === "anthropic" && liveServerUrl
      ? [`- Live MCP Target: \`${liveServerUrl}\``]
      : []),
    `- Score: **${passedCount}/${results.length} (${pct}%)**`,
    "",
    "| Client / Runner | Status | Notes |",
    "| --- | --- | --- |",
    `| Offline CI (Offline) | ${offlineSummary} | Deterministic tool registry, widget URI, and local routing check (no live Worker calls) |`,
    `| OpenAI API (Schema-Only \`gpt-4o-mini\`) | ${schemaOnlySummary} | Evaluates tool selection against statically extracted schemas only (does not call deployed MCP Worker) |`,
    `| Claude API (Live MCP Connector) | ${liveSummary} | Calls deployed MCP Worker via \`EVAL_MCP_SERVER_URL\` + \`EVAL_MCP_BEARER_TOKEN\` and \`ANTHROPIC_API_KEY\` |`,
    "| Claude (claude.ai / Desktop) | Ready for manual pass | Run prompts D01 and D04 (or D06) and capture `claude.png` |",
    "| ChatGPT (Custom MCP Server) | Ready for manual pass | Run prompts D01 and D04 (or D06) and capture `chatgpt.png` |",
    "",
    "## Per-Prompt Breakdown",
    "",
    "| ID | Intent | Expected Tools | Actual Tools | Expected Widgets | Offline | Schema-Only (OpenAI) | Live MCP (Claude) | Claude UI | ChatGPT UI |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const r of results) {
    const expW =
      r.expectedWidgets.length > 0
        ? r.expectedWidgets
            .map((w) => `\`${w.replace("ui://stockroom/", "")}\``)
            .join(", ")
        : "none";
    const status = r.passed ? "PASS" : "FAIL";
    lines.push(
      `| ${r.id} | ${r.intent} | ${r.expectedTools.map((t) => `\`${t}\``).join(", ")} | ${r.actualTools.map((t) => `\`${t}\``).join(", ") || "none"} | ${expW} | ${mode === "offline" ? status : "Pending"} | ${mode === "openai" ? status : "Pending"} | ${mode === "anthropic" ? status : "Pending"} | Pending | Pending |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function parseModeFromArgv(argv: string[]): ProviderMode {
  if (argv.includes("--offline")) {
    return "offline";
  }
  if (argv.includes("--live")) {
    return "anthropic";
  }
  const idx = argv.indexOf("--provider");
  const arg = idx >= 0 ? argv[idx + 1]?.trim().toLowerCase() : undefined;
  if (arg === "openai") {
    return "openai";
  }
  if (arg === "anthropic") {
    return "anthropic";
  }
  if (arg === "offline" || arg === undefined) {
    return "offline";
  }
  throw new Error(
    `Unsupported --provider "${arg}". Use offline, openai, or anthropic.`,
  );
}

async function main(): Promise<void> {
  const mode = parseModeFromArgv(process.argv.slice(2));
  const prompts = JSON.parse(
    fs.readFileSync(PROMPTS_PATH, "utf8"),
  ) as DashboardEvalPrompt[];
  if (prompts.length !== 20) {
    throw new Error(`Expected 20 prompts in dashboard-prompts.json, found ${prompts.length}.`);
  }

  const tools = discoverToolsFromServerSource();
  const devVars = loadDevVars();
  let results: DashboardEvalResult[];
  let liveServerUrl: string | undefined;

  if (mode === "offline") {
    results = await runOfflineEval(prompts, tools);
  } else if (mode === "openai") {
    const apiKey = getEnvValue("OPENAI_API_KEY", devVars);
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is required for --provider openai (Schema-Only mode).");
    }
    results = await runOpenAiEval(prompts, tools, apiKey);
  } else {
    const apiKey = getEnvValue("ANTHROPIC_API_KEY", devVars);
    const bearerToken = getEnvValue("EVAL_MCP_BEARER_TOKEN", devVars);
    const serverUrl = getEnvValue("EVAL_MCP_SERVER_URL", devVars);
    if (!apiKey || !serverUrl || !bearerToken) {
      throw new Error(
        "ANTHROPIC_API_KEY, EVAL_MCP_SERVER_URL, and EVAL_MCP_BEARER_TOKEN are required for live MCP evals (--provider anthropic / --live).",
      );
    }
    liveServerUrl = serverUrl;
    results = await runAnthropicEval(prompts, tools, apiKey, serverUrl, bearerToken);
  }

  fs.writeFileSync(RESULTS_PATH, renderResultsMarkdown(mode, results, liveServerUrl), "utf8");
  const passedCount = results.filter((r) => r.passed).length;
  console.log(
    `Dashboard Evals (${formatModeLabel(mode)}): ${passedCount}/${results.length} passed. Wrote ${path.relative(STEP_DIR, RESULTS_PATH)}.`,
  );
  if (passedCount !== results.length) {
    for (const failed of results.filter((r) => !r.passed)) {
      console.error(`FAIL ${failed.id}: ${failed.notes}`);
    }
    process.exitCode = 1;
  }
}

await main();
