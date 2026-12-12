import { AsyncLocalStorage } from "node:async_hooks";
import { redactSecrets, type AuditOutcome } from "./security";

export interface ActiveTraceContext {
  traceId: string;
  orgId?: string;
  userId?: string;
  environment?: string;
  releaseVersion?: string;
  knownSecrets?: readonly string[];
}

export interface TraceSpanContext {
  traceId?: string;
  orgId?: string;
  userId?: string;
  environment?: string;
  releaseVersion?: string;
  knownSecrets?: readonly string[];
}

export interface RuntimeMetadata {
  environment: string;
  releaseVersion: string;
}

export function resolveRuntimeMetadata(envLike?: {
  ENVIRONMENT?: string;
  RELEASE_VERSION?: string;
}): RuntimeMetadata {
  const environment = envLike?.ENVIRONMENT?.trim().toLowerCase() || "production";
  const releaseVersion = envLike?.RELEASE_VERSION?.trim() || "1.0.0";
  return { environment, releaseVersion };
}

export type RedactedAttributeValue = string | number | boolean | null;

export interface StructuredSpanLog {
  level: "info" | "error";
  event: "mcp.trace.span";
  environment: string;
  releaseVersion: string;
  traceId: string;
  span: string;
  orgId: string | null;
  userId: string | null;
  durationMs: number;
  status: "ok" | "error";
  attributes: Record<string, RedactedAttributeValue>;
  errorCode: string | null;
  timestamp: string;
}

export interface StructuredToolCallLog {
  level: "info" | "warn" | "error";
  event: "mcp.tool.call";
  environment: string;
  releaseVersion: string;
  traceId: string;
  tool: string;
  orgId: string;
  userId: string;
  durationMs: number;
  outcome: AuditOutcome;
  errorCode: string | null;
  timestamp: string;
}

export type ObservabilityEvent = StructuredSpanLog | StructuredToolCallLog;

const SAFE_TRACE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,96}$/;
const SENSITIVE_ATTR_KEY_PATTERN =
  /secret|token|password|passwd|auth|cookie|credential|api[_-]?key|email|phone|ssn|credit|card|csv|connection|database[_-]?url|customer[_-]?name|address|webhook[_-]?url/i;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_PATTERN = /\b(?:\+?\d{1,3}[\s.-])?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g;

const traceStorage = new AsyncLocalStorage<ActiveTraceContext>();
let observabilitySink: ((entry: ObservabilityEvent) => void) | null = null;

export function setObservabilitySink(
  sink: ((entry: ObservabilityEvent) => void) | null,
): void {
  observabilitySink = sink;
}

export function generateTraceId(): string {
  return `trc_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function resolveTraceId(request?: Request): string {
  const headerTrace = request?.headers.get("x-trace-id")?.trim();
  if (headerTrace && SAFE_TRACE_ID_PATTERN.test(headerTrace)) {
    return headerTrace;
  }
  const cfRay = request?.headers.get("cf-ray")?.trim();
  if (cfRay && SAFE_TRACE_ID_PATTERN.test(cfRay)) {
    return `ray_${cfRay}`;
  }
  return generateTraceId();
}

export function getCurrentTraceContext(): ActiveTraceContext | undefined {
  return traceStorage.getStore();
}

export function getCurrentTraceId(): string {
  return traceStorage.getStore()?.traceId ?? generateTraceId();
}

export function runWithTraceContext<T>(
  ctx: ActiveTraceContext,
  fn: () => Promise<T>,
): Promise<T> {
  return traceStorage.run(ctx, fn);
}

export function redactPiiAndSecrets(
  value: string,
  knownSecrets: readonly (string | undefined)[] = [],
): string {
  let out = redactSecrets(value, knownSecrets);
  out = out.replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");
  out = out.replace(PHONE_PATTERN, "[REDACTED_PHONE]");
  return out;
}

export function redactAttributes(
  attrs: Record<string, unknown>,
  knownSecrets: readonly (string | undefined)[] = [],
): Record<string, RedactedAttributeValue> {
  const out: Record<string, RedactedAttributeValue> = {};
  for (const [key, rawValue] of Object.entries(attrs)) {
    if (rawValue === undefined) {
      continue;
    }
    if (SENSITIVE_ATTR_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    if (rawValue === null) {
      out[key] = null;
      continue;
    }
    if (typeof rawValue === "boolean") {
      out[key] = rawValue;
      continue;
    }
    if (typeof rawValue === "number") {
      out[key] = Number.isFinite(rawValue) ? rawValue : null;
      continue;
    }
    const asString =
      typeof rawValue === "string" ? rawValue : JSON.stringify(rawValue);
    const cleaned = redactPiiAndSecrets(asString, knownSecrets);
    out[key] = cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
  }
  return out;
}

export function extractSqlOperation(sql: string): string {
  const trimmed = sql.trimStart();
  const match = /^([A-Za-z]+)/.exec(trimmed);
  const op = match?.[1]?.toUpperCase() ?? "OTHER";
  if (
    op === "SELECT" ||
    op === "INSERT" ||
    op === "UPDATE" ||
    op === "DELETE" ||
    op === "WITH" ||
    op === "BEGIN" ||
    op === "COMMIT" ||
    op === "ROLLBACK" ||
    op === "SET"
  ) {
    return op;
  }
  return "OTHER";
}

function classifySpanErrorCode(error: unknown): string {
  if (error instanceof Error && error.name) {
    return error.name.slice(0, 64);
  }
  return "UNKNOWN_ERROR";
}

function emitObservabilityEvent(entry: ObservabilityEvent): void {
  const serialized = JSON.stringify(entry);
  if (entry.level === "error") {
    console.error(serialized);
  } else if (entry.level === "warn") {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
  if (observabilitySink) {
    observabilitySink(entry);
  }
}

export async function withTraceSpan<T>(
  ctx: TraceSpanContext | undefined,
  spanName: string,
  attrs: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const ambient = traceStorage.getStore();
  const traceId = ctx?.traceId?.trim() || ambient?.traceId || generateTraceId();
  const orgId = ctx?.orgId ?? ambient?.orgId ?? null;
  const userId = ctx?.userId ?? ambient?.userId ?? null;
  const environment =
    ctx?.environment?.trim() || ambient?.environment || "production";
  const releaseVersion =
    ctx?.releaseVersion?.trim() || ambient?.releaseVersion || "1.0.0";
  const knownSecrets = ctx?.knownSecrets ?? ambient?.knownSecrets ?? [];
  const startMs = Date.now();
  const safeAttrs = redactAttributes(attrs, knownSecrets);

  try {
    const result = await fn();
    const durationMs = Math.max(0, Date.now() - startMs);
    emitObservabilityEvent({
      level: "info",
      event: "mcp.trace.span",
      environment,
      releaseVersion,
      traceId,
      span: spanName,
      orgId,
      userId,
      durationMs,
      status: "ok",
      attributes: safeAttrs,
      errorCode: null,
      timestamp: new Date().toISOString(),
    });
    return result;
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startMs);
    emitObservabilityEvent({
      level: "error",
      event: "mcp.trace.span",
      environment,
      releaseVersion,
      traceId,
      span: spanName,
      orgId,
      userId,
      durationMs,
      status: "error",
      attributes: safeAttrs,
      errorCode: classifySpanErrorCode(error),
      timestamp: new Date().toISOString(),
    });
    throw error;
  }
}

export function logToolCall(entry: {
  traceId?: string;
  environment?: string;
  releaseVersion?: string;
  tool: string;
  orgId: string;
  userId: string;
  durationMs: number;
  outcome: AuditOutcome;
  errorCode: string | null;
  knownSecrets?: readonly string[];
}): StructuredToolCallLog {
  const ambient = traceStorage.getStore();
  const traceId = entry.traceId?.trim() || ambient?.traceId || generateTraceId();
  const environment =
    entry.environment?.trim() || ambient?.environment || "production";
  const releaseVersion =
    entry.releaseVersion?.trim() || ambient?.releaseVersion || "1.0.0";
  const knownSecrets = entry.knownSecrets ?? ambient?.knownSecrets ?? [];
  const safeErrorCode = entry.errorCode
    ? redactPiiAndSecrets(entry.errorCode, knownSecrets).slice(0, 80)
    : null;
  const level: "info" | "warn" | "error" =
    entry.outcome === "error"
      ? "error"
      : entry.outcome === "denied"
        ? "warn"
        : "info";

  const record: StructuredToolCallLog = {
    level,
    event: "mcp.tool.call",
    environment,
    releaseVersion,
    traceId,
    tool: entry.tool.slice(0, 80),
    orgId: entry.orgId,
    userId: entry.userId,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
    outcome: entry.outcome,
    errorCode: safeErrorCode,
    timestamp: new Date().toISOString(),
  };

  emitObservabilityEvent(record);
  return record;
}
