import fs from "node:fs";
import path from "node:path";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const SKILLS_DIR = path.join(STEP_DIR, "skills");
const OUT_FILE = path.join(STEP_DIR, "src", "generated", "skills.ts");

function readSkillBundle(dir: string): Record<string, Record<string, string>> {
  const bundles: Record<string, Record<string, string>> = {};
  if (!fs.existsSync(dir)) {
    return bundles;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const skillDir = path.join(dir, entry.name);
    const files: Record<string, string> = {};
    const stack = [""];
    while (stack.length > 0) {
      const rel = stack.pop()!;
      const cur = path.join(skillDir, rel);
      for (const child of fs.readdirSync(cur, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${child.name}` : child.name;
        if (child.isDirectory()) {
          stack.push(childRel);
        } else if (child.isFile()) {
          files[childRel] = fs.readFileSync(path.join(skillDir, childRel), "utf8");
        }
      }
    }
    if (files["SKILL.md"]) {
      bundles[entry.name] = files;
    }
  }
  return bundles;
}

const bundles = readSkillBundle(SKILLS_DIR);
fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(
  OUT_FILE,
  `export const SHARED_SKILL_FILES: Record<string, Record<string, string>> = ${JSON.stringify(bundles, null, 2)};\n`,
  "utf8",
);
console.log(
  `Built ${Object.keys(bundles).length} shared skill bundle(s) -> src/generated/skills.ts`,
);
