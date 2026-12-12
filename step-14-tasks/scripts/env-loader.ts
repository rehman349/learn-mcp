import fs from "node:fs";
import path from "node:path";

export function loadDevVars(baseDir: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const devVarsPath = path.join(baseDir, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) {
    return vars;
  }
  const raw = fs.readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0) {
      vars[key] = value;
    }
  }
  return vars;
}

export function resolveEnvVar(
  name: string,
  baseDir: string,
): string | undefined {
  const direct = process.env[name];
  if (direct && direct.trim().length > 0) {
    return direct.trim();
  }
  const fromFile = loadDevVars(baseDir)[name];
  return fromFile && fromFile.trim().length > 0 ? fromFile.trim() : undefined;
}

export function normalizePostgresUrl(
  rawUrl: string,
  options: { direct?: boolean } = {},
): string {
  const parsed = new URL(rawUrl);
  if (options.direct && parsed.hostname.includes("-pooler.")) {
    parsed.hostname = parsed.hostname.replace("-pooler.", ".");
  }
  parsed.searchParams.delete("channel_binding");
  const sslmode = parsed.searchParams.get("sslmode");
  if (!sslmode || sslmode === "require") {
    parsed.searchParams.set("sslmode", "verify-full");
  }
  return parsed.toString();
}
