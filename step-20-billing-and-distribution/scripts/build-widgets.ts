import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const WIDGETS_SRC_DIR = path.join(STEP_DIR, "widgets");
const DIST_WIDGETS_DIR = path.join(STEP_DIR, "dist", "widgets");
const GENERATED_DIR = path.join(STEP_DIR, "src", "generated");

interface WidgetSpec {
  id: string;
  exportKey:
    | "kpiCard"
    | "dataTable"
    | "salesChart"
    | "orderForm"
    | "reportView"
    | "planUsage";
  entryHtml: string;
  outFileName: string;
}

const WIDGET_SPECS: readonly WidgetSpec[] = [
  {
    id: "kpi-card",
    exportKey: "kpiCard",
    entryHtml: path.join(WIDGETS_SRC_DIR, "kpi-card", "index.html"),
    outFileName: "kpi-card.html",
  },
  {
    id: "data-table",
    exportKey: "dataTable",
    entryHtml: path.join(WIDGETS_SRC_DIR, "data-table", "index.html"),
    outFileName: "data-table.html",
  },
  {
    id: "sales-chart",
    exportKey: "salesChart",
    entryHtml: path.join(WIDGETS_SRC_DIR, "sales-chart", "index.html"),
    outFileName: "sales-chart.html",
  },
  {
    id: "order-form",
    exportKey: "orderForm",
    entryHtml: path.join(WIDGETS_SRC_DIR, "order-form", "index.html"),
    outFileName: "order-form.html",
  },
  {
    id: "report-view",
    exportKey: "reportView",
    entryHtml: path.join(WIDGETS_SRC_DIR, "report-view", "index.html"),
    outFileName: "report-view.html",
  },
  {
    id: "plan-usage",
    exportKey: "planUsage",
    entryHtml: path.join(WIDGETS_SRC_DIR, "plan-usage", "index.html"),
    outFileName: "plan-usage.html",
  },
];

const EXTERNAL_TAG_PATTERN =
  /<(?:script|link|img|iframe)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i;

function assertSafeWidgetSources(): void {
  const srcRoot = path.join(WIDGETS_SRC_DIR, "src");
  if (!fs.existsSync(srcRoot)) {
    return;
  }
  const stack = [srcRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && /\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        const content = fs.readFileSync(fullPath, "utf8");
        if (content.includes("dangerouslySetInnerHTML")) {
          throw new Error(
            `Forbidden dangerouslySetInnerHTML found in ${path.relative(STEP_DIR, fullPath)}`,
          );
        }
      }
    }
  }
}

function assertSelfContainedHtml(html: string, widgetId: string): void {
  if (!html.includes("<html") && !html.includes("<!doctype")) {
    throw new Error(`Compiled widget ${widgetId} is missing HTML root.`);
  }
  if (EXTERNAL_TAG_PATTERN.test(html)) {
    throw new Error(
      `Compiled widget ${widgetId} contains an external HTTP/HTTPS asset reference.`,
    );
  }
  if (html.includes("esm.sh") || html.includes("fonts.googleapis.com")) {
    throw new Error(
      `Compiled widget ${widgetId} contains a forbidden external CDN reference.`,
    );
  }
  if (html.includes("window.openai")) {
    throw new Error(
      `Compiled widget ${widgetId} contains forbidden client-specific window.openai usage.`,
    );
  }
}

async function buildSingleWidget(spec: WidgetSpec): Promise<{
  html: string;
  bytes: number;
}> {
  const widgetRoot = path.dirname(spec.entryHtml);
  const tempOutDir = path.join(DIST_WIDGETS_DIR, ".tmp", spec.id);
  fs.rmSync(tempOutDir, { recursive: true, force: true });

  await build({
    root: widgetRoot,
    logLevel: "silent",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir: tempOutDir,
      emptyOutDir: true,
      minify: "esbuild",
      cssCodeSplit: false,
      assetsInlineLimit: 100_000_000,
      rollupOptions: {
        input: spec.entryHtml,
      },
    },
  });

  const builtPath = path.join(tempOutDir, "index.html");
  if (!fs.existsSync(builtPath)) {
    throw new Error(`Vite did not produce ${builtPath}`);
  }

  const html = fs.readFileSync(builtPath, "utf8");
  assertSelfContainedHtml(html, spec.id);

  const finalPath = path.join(DIST_WIDGETS_DIR, spec.outFileName);
  fs.mkdirSync(DIST_WIDGETS_DIR, { recursive: true });
  fs.writeFileSync(finalPath, html, "utf8");
  fs.rmSync(tempOutDir, { recursive: true, force: true });

  return {
    html,
    bytes: Buffer.byteLength(html, "utf8"),
  };
}

async function main(): Promise<void> {
  assertSafeWidgetSources();
  fs.rmSync(DIST_WIDGETS_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_WIDGETS_DIR, { recursive: true });
  fs.mkdirSync(GENERATED_DIR, { recursive: true });

  const outputs: Record<string, string> = {};
  const sizes: Record<string, number> = {};

  for (const spec of WIDGET_SPECS) {
    const built = await buildSingleWidget(spec);
    outputs[spec.exportKey] = built.html;
    sizes[spec.exportKey] = built.bytes;
    console.log(
      `[widgets] Built ${spec.outFileName}: ${built.bytes} bytes (${(built.bytes / 1024).toFixed(2)} KB)`,
    );
  }

  const tmpDir = path.join(DIST_WIDGETS_DIR, ".tmp");
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const generatedSource = [
    "export const WIDGET_HTML = {",
    `  kpiCard: ${JSON.stringify(outputs.kpiCard)},`,
    `  dataTable: ${JSON.stringify(outputs.dataTable)},`,
    `  salesChart: ${JSON.stringify(outputs.salesChart)},`,
    `  orderForm: ${JSON.stringify(outputs.orderForm)},`,
    `  reportView: ${JSON.stringify(outputs.reportView)},`,
    `  planUsage: ${JSON.stringify(outputs.planUsage)},`,
    "} as const;",
    "",
    "export const WIDGET_BYTE_SIZES = {",
    `  kpiCard: ${sizes.kpiCard},`,
    `  dataTable: ${sizes.dataTable},`,
    `  salesChart: ${sizes.salesChart},`,
    `  orderForm: ${sizes.orderForm},`,
    `  reportView: ${sizes.reportView},`,
    `  planUsage: ${sizes.planUsage},`,
    "} as const;",
    "",
  ].join("\n");

  fs.writeFileSync(
    path.join(GENERATED_DIR, "widgets.ts"),
    generatedSource,
    "utf8",
  );
}

await main();
