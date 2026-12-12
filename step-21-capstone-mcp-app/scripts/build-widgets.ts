import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const WIDGETS_DIR = path.join(STEP_DIR, "widgets");
const DIST_DIR = path.join(STEP_DIR, "dist", "widgets");
const GENERATED_DIR = path.join(STEP_DIR, "src", "generated");

interface WidgetSpec {
  id: string;
  exportKey: "kpiDashboard" | "stockTable" | "reorderForm" | "poCard";
  entryHtml: string;
  outFileName: string;
}

const SPECS: readonly WidgetSpec[] = [
  {
    id: "kpi-dashboard",
    exportKey: "kpiDashboard",
    entryHtml: path.join(WIDGETS_DIR, "kpi-dashboard", "index.html"),
    outFileName: "kpi-dashboard.html",
  },
  {
    id: "stock-table",
    exportKey: "stockTable",
    entryHtml: path.join(WIDGETS_DIR, "stock-table", "index.html"),
    outFileName: "stock-table.html",
  },
  {
    id: "reorder-form",
    exportKey: "reorderForm",
    entryHtml: path.join(WIDGETS_DIR, "reorder-form", "index.html"),
    outFileName: "reorder-form.html",
  },
  {
    id: "po-card",
    exportKey: "poCard",
    entryHtml: path.join(WIDGETS_DIR, "po-card", "index.html"),
    outFileName: "po-card.html",
  },
];

const EXTERNAL_TAG_PATTERN =
  /<(?:script|link|img|iframe)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i;

function assertSafeSources(): void {
  const srcRoot = path.join(WIDGETS_DIR, "src");
  const stack = [srcRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (text.includes("dangerouslySetInnerHTML")) {
          throw new Error(`Forbidden dangerouslySetInnerHTML in ${full}`);
        }
      }
    }
  }
}

async function main(): Promise<void> {
  assertSafeSources();
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.mkdirSync(GENERATED_DIR, { recursive: true });

  const outputs: Record<string, string> = {};
  for (const spec of SPECS) {
    const tmp = path.join(DIST_DIR, ".tmp", spec.id);
    await build({
      root: path.dirname(spec.entryHtml),
      logLevel: "silent",
      plugins: [react(), viteSingleFile()],
      build: {
        outDir: tmp,
        emptyOutDir: true,
        minify: "esbuild",
        cssCodeSplit: false,
        assetsInlineLimit: 100_000_000,
        rollupOptions: { input: spec.entryHtml },
      },
    });
    const html = fs.readFileSync(path.join(tmp, "index.html"), "utf8");
    if (EXTERNAL_TAG_PATTERN.test(html) || html.includes("window.openai")) {
      throw new Error(`Widget ${spec.id} failed self-contained HTML check.`);
    }
    fs.writeFileSync(path.join(DIST_DIR, spec.outFileName), html, "utf8");
    fs.rmSync(tmp, { recursive: true, force: true });
    outputs[spec.exportKey] = html;
    console.log(
      `[widgets] Built ${spec.outFileName}: ${(Buffer.byteLength(html, "utf8") / 1024).toFixed(2)} KB`,
    );
  }
  fs.rmSync(path.join(DIST_DIR, ".tmp"), { recursive: true, force: true });
  fs.writeFileSync(
    path.join(GENERATED_DIR, "widgets.ts"),
    [
      "export const WIDGET_HTML = {",
      `  kpiDashboard: ${JSON.stringify(outputs.kpiDashboard)},`,
      `  stockTable: ${JSON.stringify(outputs.stockTable)},`,
      `  reorderForm: ${JSON.stringify(outputs.reorderForm)},`,
      `  poCard: ${JSON.stringify(outputs.poCard)},`,
      "} as const;",
      "",
    ].join("\n"),
    "utf8",
  );
}

await main();
