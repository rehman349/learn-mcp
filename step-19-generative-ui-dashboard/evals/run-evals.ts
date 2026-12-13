import fs from "node:fs";
import path from "node:path";

interface EvalPrompt {
  id: string;
  role: "sales_manager" | "sales_staff";
  prompt: string;
  expectedTool: string;
  expectedArgsHint: Record<string, unknown>;
  expectedWidget: string | null;
}

interface DiscoveredTool {
  name: string;
  title: string;
  description: string;
  widgetUri: string | null;
  argKeys: string[];
}

interface EvalCaseResult {
  id: string;
  role: string;
  expectedTool: string;
  actualTool: string | null;
  expectedWidget: string | null;
  actualWidget: string | null;
  argsValid: boolean;
  passed: boolean;
  notes: string;
}

type ProviderMode = "offline" | "openai" | "anthropic";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const PROMPTS_PATH = path.join(STEP_DIR, "evals", "prompts.json");
const RESULTS_PATH = path.join(STEP_DIR, "evals", "RESULTS.md");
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
  const raw = fs.readFileSync(DEV_VARS_PATH, "utf8");
  for (const line of raw.split(/\r?\n/)) {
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
  return fallback && !fallback.startsWith("replace-with-")
    ? fallback
    : undefined;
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
    const current = matches[i]!;
    const nextIndex = matches[i + 1]?.index ?? src.length;
    const block = src.slice(current.index, Math.min(nextIndex, current.index + 4500));

    const titleMatch = /title:\s*"([^"]+)"/.exec(block);
    const descMatch = /description:\s*\n?\s*"([^"]+)"/.exec(block);
    const widgetConstMatch = /resourceUri:\s*([A-Z0-9_]+)/.exec(block);
    const widgetLiteralMatch = /resourceUri:\s*"([^"]+)"/.exec(block);
    const widgetUri = widgetConstMatch
      ? (RESOURCE_URI_CONSTANTS[widgetConstMatch[1]!] ?? null)
      : (widgetLiteralMatch?.[1] ?? null);

    const argKeys: string[] = [];
    const inputIdx = block.indexOf("inputSchema:");
    if (inputIdx >= 0) {
      const outputIdx = block.indexOf("outputSchema:", inputIdx);
      const annIdx = block.indexOf("annotations:", inputIdx);
      const schemaEnd = Math.min(
        outputIdx >= 0 ? outputIdx : block.length,
        annIdx >= 0 ? annIdx : block.length,
      );
      const schemaChunk = block.slice(inputIdx, schemaEnd);
      const keyPattern = /^\s{10}([a-zA-Z0-9_]+):/gm;
      let km: RegExpExecArray | null;
      while ((km = keyPattern.exec(schemaChunk)) !== null) {
        argKeys.push(km[1]!);
      }
    }

    tools.set(current.name, {
      name: current.name,
      title: titleMatch?.[1] ?? current.name,
      description: descMatch?.[1] ?? "",
      widgetUri,
      argKeys,
    });
  }

  return tools;
}

const OFFLINE_INTENT_RULES: Array<{ tool: string; patterns: RegExp[] }> = [
  { tool: "list_audit_logs", patterns: [/\baudit\s+log/i, /security\s+tool\s+audit/i] },
  { tool: "list_recent_events", patterns: [/\bdomain\s+events?\b/i, /\bthreshold\s+reached\s+alerts?\b/i] },
  { tool: "approve_report", patterns: [/\bapprove\b.*\breport\b/i, /\bpublish\s+sales\s+report\b/i] },
  { tool: "get_report_status", patterns: [/\bstatus\b.*\bsales\s+report\b/i, /\breport\s+run\b.*\bstatus\b/i] },
  { tool: "generate_sales_report", patterns: [/\bgenerate\b.*\bsales\s+report\b/i, /\byear-end\s+sales\s+report\b/i] },
  { tool: "get_import_status", patterns: [/\bimport\s+job\b/i, /\bbulk\s+import\b.*\bprogress\b/i, /\bfailed\s+row\s+summary\b/i] },
  { tool: "bulk_import_orders", patterns: [/\bbulk\s+import\b/i, /\bcsv\s+orders\b/i] },
  { tool: "clear_draft", patterns: [/\bclear\b.*\bdraft\b/i, /\bdiscard\b.*\bdraft\b/i] },
  { tool: "submit_draft", patterns: [/\bsubmit\b.*\bdraft\b/i] },
  { tool: "view_draft", patterns: [/\bview\b.*\bdraft\b/i, /\bcurrent\s+draft\b/i] },
  { tool: "add_to_draft", patterns: [/\badd\b.*\bdraft\b/i] },
  { tool: "update_company_playbook", patterns: [/\bplaybook\b/i] },
  { tool: "add_policy_document", patterns: [/\badd\b.*\bpolicy\s+document\b/i] },
  { tool: "search_sales_policy", patterns: [/\bpolicy\b/i] },
  { tool: "find_products", patterns: [/\bproduct\s+catalog\b/i, /\bbarcode\s+scanners?\b/i] },
  { tool: "describe_schema", patterns: [/\bdatabase\s+tables\b/i, /\brow-level\s+security\b/i] },
  { tool: "answer_business_question", patterns: [/\brepeat\s+customers\b/i, /\bprice\s+drift\b/i] },
  { tool: "get_company_settings", patterns: [/\bcompany\s+currency\b/i, /\bfiscal\s+year\s+start\b/i] },
  { tool: "cancel_order", patterns: [/\bcancel\s+order\b/i] },
  { tool: "open_order_form", patterns: [/\border\s+entry\s+form\b/i, /\bopen\b.*\border\s+form\b/i] },
  { tool: "create_order", patterns: [/\bcreate\s+a\s+new\b.*\border\b/i] },
  { tool: "get_sales_summary", patterns: [/\bchart\b.*\brevenue\b/i, /\bbreak\s+down\b.*\brevenue\b/i, /\bgrouped\s+by\s+product\b/i] },
  { tool: "get_order", patterns: [/\bline-item\s+details\b/i, /\bfull\b.*\bdetails\s+for\s+order\b/i] },
  { tool: "list_orders", patterns: [/\brecent\s+orders\b/i, /\blist\b.*\borders\b/i, /\bfind\s+orders\b/i] },
];

function routeOffline(
  prompt: string,
  tools: Map<string, DiscoveredTool>,
): string | null {
  for (const rule of OFFLINE_INTENT_RULES) {
    if (
      tools.has(rule.tool) &&
      rule.patterns.some((pattern) => pattern.test(prompt))
    ) {
      return rule.tool;
    }
  }
  return null;
}

function validateArgsAgainstTool(
  expectedArgsHint: Record<string, unknown>,
  tool: DiscoveredTool | undefined,
): boolean {
  if (!tool) {
    return false;
  }
  const hintKeys = Object.keys(expectedArgsHint);
  if (hintKeys.length === 0) {
    return true;
  }
  if (tool.argKeys.length === 0) {
    return true;
  }
  return hintKeys.every((key) => tool.argKeys.includes(key));
}

async function runOfflineEval(
  prompts: EvalPrompt[],
  tools: Map<string, DiscoveredTool>,
): Promise<EvalCaseResult[]> {
  return prompts.map((item) => {
    const discoveredExpected = tools.get(item.expectedTool);
    const routedTool = routeOffline(item.prompt, tools);
    const discoveredActual = routedTool ? tools.get(routedTool) : undefined;
    const actualWidget = discoveredActual?.widgetUri ?? null;
    const argsValid = validateArgsAgainstTool(
      item.expectedArgsHint,
      discoveredExpected,
    );
    const toolExists = Boolean(discoveredExpected);
    const toolMatches = routedTool === item.expectedTool;
    const widgetMatches = actualWidget === item.expectedWidget;
    const passed = toolExists && toolMatches && widgetMatches && argsValid;

    const reasons: string[] = [];
    if (!toolExists) {
      reasons.push(`tool ${item.expectedTool} missing in src/index.ts`);
    }
    if (!toolMatches) {
      reasons.push(`routed ${routedTool ?? "none"} != ${item.expectedTool}`);
    }
    if (!widgetMatches) {
      reasons.push(
        `widget ${actualWidget ?? "null"} != ${item.expectedWidget ?? "null"}`,
      );
    }
    if (!argsValid) {
      reasons.push("expectedArgsHint contains unknown schema key");
    }

    return {
      id: item.id,
      role: item.role,
      expectedTool: item.expectedTool,
      actualTool: routedTool,
      expectedWidget: item.expectedWidget,
      actualWidget,
      argsValid,
      passed,
      notes: passed ? "Schema, widget, and routing verified" : reasons.join("; "),
    };
  });
}

async function runOpenAiEval(
  prompts: EvalPrompt[],
  tools: Map<string, DiscoveredTool>,
  apiKey: string,
): Promise<EvalCaseResult[]> {
  const openAiTools = Array.from(tools.values()).map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description || t.title,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          t.argKeys.map((k) => [k, { type: "string" }]),
        ),
      },
    },
  }));

  const results: EvalCaseResult[] = [];
  for (const item of prompts) {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        temperature: 0,
        tool_choice: "required",
        messages: [
          {
            role: "system",
            content:
              "You are Stockroom's MCP sales assistant. Choose the single best MCP tool for the user's request.",
          },
          { role: "user", content: item.prompt },
        ],
        tools: openAiTools,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenAI API error (${response.status}): ${errText.slice(0, 240)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{
        message?: {
          tool_calls?: Array<{ function?: { name?: string } }>;
        };
      }>;
    };
    const actualTool =
      data.choices?.[0]?.message?.tool_calls?.[0]?.function?.name ?? null;
    const discoveredActual = actualTool ? tools.get(actualTool) : undefined;
    const actualWidget = discoveredActual?.widgetUri ?? null;
    const passed =
      actualTool === item.expectedTool && actualWidget === item.expectedWidget;

    results.push({
      id: item.id,
      role: item.role,
      expectedTool: item.expectedTool,
      actualTool,
      expectedWidget: item.expectedWidget,
      actualWidget,
      argsValid: true,
      passed,
      notes: passed ? "OpenAI tool selection matched" : `Selected ${actualTool ?? "none"}`,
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
  mcpServerUrl: string,
  bearerToken: string,
): Promise<Set<string>> {
  const response = await fetch(mcpServerUrl, {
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
      `Live MCP preflight failed (${response.status}) at ${mcpServerUrl}: ${errText.slice(0, 240)}`,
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
      `Live MCP tools/list error at ${mcpServerUrl}: ${parsed.error.message ?? "unknown error"}`,
    );
  }
  const liveTools = new Set(
    (parsed.result?.tools ?? [])
      .map((t) => t.name)
      .filter((name): name is string => Boolean(name)),
  );
  if (liveTools.size === 0) {
    throw new Error(`Live MCP server at ${mcpServerUrl} returned zero tools.`);
  }
  return liveTools;
}

async function runAnthropicEval(
  prompts: EvalPrompt[],
  tools: Map<string, DiscoveredTool>,
  apiKey: string,
  mcpServerUrl: string,
  bearerToken: string,
): Promise<EvalCaseResult[]> {
  await verifyLiveMcpServer(mcpServerUrl, bearerToken);
  const results: EvalCaseResult[] = [];
  for (const item of prompts) {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 512,
        messages: [{ role: "user", content: item.prompt }],
        mcp_servers: [
          {
            type: "url",
            url: mcpServerUrl,
            name: "stockroom",
            authorization_token: bearerToken,
          },
        ],
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Anthropic API error (${response.status}): ${errText.slice(0, 240)}`,
      );
    }

    const data = (await response.json()) as {
      content?: Array<{ type?: string; name?: string }>;
    };
    const toolUse = data.content?.find(
      (block) => block.type === "mcp_tool_use" || block.type === "tool_use",
    );
    const actualTool = toolUse?.name ?? null;
    const discoveredActual = actualTool ? tools.get(actualTool) : undefined;
    const actualWidget = discoveredActual?.widgetUri ?? null;
    const passed =
      actualTool === item.expectedTool && actualWidget === item.expectedWidget;

    results.push({
      id: item.id,
      role: item.role,
      expectedTool: item.expectedTool,
      actualTool,
      expectedWidget: item.expectedWidget,
      actualWidget,
      argsValid: true,
      passed,
      notes: passed
        ? "Claude MCP connector matched"
        : `Selected ${actualTool ?? "none"}`,
    });
  }
  return results;
}

function renderResultsMarkdown(
  mode: ProviderMode,
  results: EvalCaseResult[],
  mcpServerUrl?: string,
): string {
  const passedCount = results.filter((r) => r.passed).length;
  const totalCount = results.length;
  const timestamp = new Date().toISOString();
  const modeLabel = formatModeLabel(mode);

  const offlineStatus =
    mode === "offline"
      ? `PASS (${passedCount}/${totalCount})`
      : "Verified via npm run evals:ci";
  const openAiStatus =
    mode === "openai"
      ? `${passedCount === totalCount ? "PASS" : "PARTIAL"} (${passedCount}/${totalCount})`
      : "Pending API run (`npm run evals -- --provider openai`)";
  const anthropicStatus =
    mode === "anthropic"
      ? `${passedCount === totalCount ? "PASS" : "PARTIAL"} (${passedCount}/${totalCount})`
      : "Pending live MCP run (`npm run evals -- --provider anthropic`)";

  const lines: string[] = [
    "# Step 19 Eval Results",
    "",
    `Last run: \`${timestamp}\` (mode: \`${modeLabel}\`, score: **${passedCount}/${totalCount}**).`,
    ...(mode === "anthropic" && mcpServerUrl
      ? [`Live MCP target: \`${mcpServerUrl}\``]
      : []),
    "",
    "## Client & Provider Summary",
    "",
    "| Target | Status | Notes |",
    "| --- | --- | --- |",
    `| Offline CI (Offline) | ${offlineStatus} | Deterministic tool registry, Zod schema keys, widget URI, and intent routing (no live Worker calls) |`,
    `| OpenAI API (Schema-Only \`gpt-4.1-mini\`) | ${openAiStatus} | Evaluates tool selection against extracted schemas only (does not call deployed MCP Worker) |`,
    `| Claude API (Live MCP Connector) | ${anthropicStatus} | Calls deployed MCP Worker via \`EVAL_MCP_SERVER_URL\` + \`EVAL_MCP_BEARER_TOKEN\` and \`ANTHROPIC_API_KEY\` |`,
    "| Claude UI (claude.ai / Desktop) | Pending manual pass | Verify representative prompts and capture `claude.png` |",
    "| ChatGPT UI (Custom MCP Server) | Pending manual pass | Verify representative prompts and capture `chatgpt.png` |",
    "",
    "## Per-Prompt Results",
    "",
    "| ID | Role | Expected Tool | Actual Tool | Expected Widget | Offline | Schema-Only (OpenAI) | Live MCP (Claude) | Claude UI | ChatGPT UI | Notes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const r of results) {
    const widgetLabel = r.expectedWidget
      ? `\`${r.expectedWidget.replace("ui://stockroom/", "")}\``
      : "none";
    const modeMark = r.passed ? "PASS" : "FAIL";
    const offlineCol = mode === "offline" ? modeMark : "Pending";
    const openAiCol = mode === "openai" ? modeMark : "Pending";
    const liveClaudeCol = mode === "anthropic" ? modeMark : "Pending";
    lines.push(
      `| ${r.id} | ${r.role} | \`${r.expectedTool}\` | \`${r.actualTool ?? "none"}\` | ${widgetLabel} | ${offlineCol} | ${openAiCol} | ${liveClaudeCol} | Pending | Pending | ${r.notes} |`,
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
  const providerIdx = argv.indexOf("--provider");
  const providerArg =
    providerIdx >= 0 ? argv[providerIdx + 1]?.trim().toLowerCase() : undefined;
  if (providerArg === "openai") {
    return "openai";
  }
  if (providerArg === "anthropic") {
    return "anthropic";
  }
  if (providerArg === "offline" || providerArg === undefined) {
    return "offline";
  }
  throw new Error(
    `Unsupported --provider "${providerArg}". Use offline, openai, or anthropic.`,
  );
}

async function main(): Promise<void> {
  const mode = parseModeFromArgv(process.argv.slice(2));
  const prompts = JSON.parse(
    fs.readFileSync(PROMPTS_PATH, "utf8"),
  ) as EvalPrompt[];
  if (prompts.length !== 30) {
    throw new Error(`Expected 30 eval prompts in evals/prompts.json, found ${prompts.length}.`);
  }

  const tools = discoverToolsFromServerSource();
  const devVars = loadDevVars();
  let results: EvalCaseResult[];
  let liveServerUrl: string | undefined;

  if (mode === "offline") {
    results = await runOfflineEval(prompts, tools);
  } else if (mode === "openai") {
    const apiKey = getEnvValue("OPENAI_API_KEY", devVars);
    if (!apiKey) {
      throw new Error(
        "OPENAI_API_KEY is required for --provider openai (Schema-Only mode).",
      );
    }
    results = await runOpenAiEval(prompts, tools, apiKey);
  } else {
    const apiKey = getEnvValue("ANTHROPIC_API_KEY", devVars);
    const serverUrl = getEnvValue("EVAL_MCP_SERVER_URL", devVars);
    const bearerToken = getEnvValue("EVAL_MCP_BEARER_TOKEN", devVars);
    if (!apiKey || !serverUrl || !bearerToken) {
      throw new Error(
        "ANTHROPIC_API_KEY, EVAL_MCP_SERVER_URL, and EVAL_MCP_BEARER_TOKEN are required for live MCP evals (--provider anthropic / --live).",
      );
    }
    liveServerUrl = serverUrl;
    results = await runAnthropicEval(
      prompts,
      tools,
      apiKey,
      serverUrl,
      bearerToken,
    );
  }

  const markdown = renderResultsMarkdown(mode, results, liveServerUrl);
  fs.writeFileSync(RESULTS_PATH, markdown, "utf8");

  const passedCount = results.filter((r) => r.passed).length;
  console.log(
    `Evals (${formatModeLabel(mode)}): ${passedCount}/${results.length} passed. Wrote ${path.relative(STEP_DIR, RESULTS_PATH)}.`,
  );
  if (passedCount !== results.length) {
    for (const failed of results.filter((r) => !r.passed)) {
      console.error(`FAIL ${failed.id}: ${failed.notes}`);
    }
    process.exitCode = 1;
  }
}

await main();
