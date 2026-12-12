import fs from "node:fs/promises";
import path from "node:path";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const SKILLS_ROOT = path.join(STEP_DIR, "skills");
const OUTPUT_FILE = path.join(STEP_DIR, "src", "generated", "skills.ts");

async function collectFiles(
  baseDir: string,
  currentDir: string,
  out: Record<string, string>,
): Promise<void> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(baseDir, fullPath, out);
    } else if (entry.isFile()) {
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");
      const content = await fs.readFile(fullPath, "utf8");
      out[relPath] = content.replace(/\r\n/g, "\n");
    }
  }
}

async function main(): Promise<void> {
  const dirEntries = await fs.readdir(SKILLS_ROOT, { withFileTypes: true });
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  const bundles: Record<string, Record<string, string>> = {};
  for (const entry of dirEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const skillDir = path.join(SKILLS_ROOT, entry.name);
    const files: Record<string, string> = {};
    await collectFiles(skillDir, skillDir, files);
    if (!files["SKILL.md"]) {
      throw new Error(`Shared skill folder "${entry.name}" is missing SKILL.md.`);
    }
    bundles[entry.name] = files;
  }

  await fs.mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
  const moduleSource = `export const SHARED_SKILL_FILES: Readonly<Record<string, Readonly<Record<string, string>>>> = ${JSON.stringify(bundles, null, 2)} as const;\n`;
  await fs.writeFile(OUTPUT_FILE, moduleSource, "utf8");
  console.log(
    `Built ${Object.keys(bundles).length} shared skill bundle(s) -> ${path.relative(STEP_DIR, OUTPUT_FILE)}`,
  );
}

await main();
