import { verifyCompanyActivePlanForBackgroundWork } from "./billing";
import {
  DatabaseConfigError,
  ResourceNotFoundError,
  ToolValidationError,
  lookupTenantRouting,
  resolveTenantDbConnections,
  resolveTenantRunner,
  type SqlExecutor,
  type TenantTransactionRunner,
} from "./db";
import { getCurrentTraceId, runWithTraceContext, withTraceSpan } from "./observability";
import {
  createTenantEnvelope,
  lookupActiveMembership,
  normalizeCompanyRole,
  validateTenantEnvelope,
  type CompanyRole,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const ORDER_IMPORTS_QUEUE_NAME = "order-imports-step-20";
export const ORDER_IMPORTS_DLQ_NAME = "order-imports-step-20-dlq";

export function resolveOrderImportsQueueNames(_environment?: string): {
  queue: string;
  dlq: string;
} {
  return {
    queue: ORDER_IMPORTS_QUEUE_NAME,
    dlq: ORDER_IMPORTS_DLQ_NAME,
  };
}
export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_BYTES = 128 * 1024;
export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_QUANTITY = 10_000;
export const MAX_FAILED_ROW_SAMPLES = 10;

export const REQUIRED_CSV_HEADERS = [
  "customer_id",
  "product_sku",
  "quantity",
] as const;

export const OPTIONAL_CSV_HEADERS = ["status", "order_date"] as const;

export const ALLOWED_IMPORT_ORDER_STATUSES = [
  "pending",
  "completed",
  "cancelled",
] as const;

export type ImportOrderStatus = (typeof ALLOWED_IMPORT_ORDER_STATUSES)[number];

export type ImportJobStatus =
  | "queued"
  | "processing"
  | "completed"
  | "completed_with_errors"
  | "refused"
  | "failed";

export type ImportRowStatus = "succeeded" | "failed" | "refused";

export interface ImportRowMessage {
  rowNumber: number;
  customerId: string;
  productSku: string;
  quantity: number | string;
  status: string;
  orderDate: string;
}

export interface ImportBatchMessage extends TenantEnvelope {
  importId: string;
  batchIndex: number;
  totalBatches: number;
  rows: ImportRowMessage[];
}

export interface EnqueueBulkImportResult {
  importId: string;
  status: "queued";
  totalRows: number;
  totalBatches: number;
  batchSize: number;
  message: string;
}

export interface FailureReasonGroup {
  reason: string;
  count: number;
}

export interface FailedRowSample {
  rowNumber: number;
  errorReason: string;
  rawSummary: string;
}

export interface ImportStatusResult {
  importId: string;
  status: ImportJobStatus;
  finished: boolean;
  totalRows: number;
  totalBatches: number;
  processedRows: number;
  succeededRows: number;
  failedRows: number;
  refusedRows: number;
  refusalReason: string | null;
  failureReasons: FailureReasonGroup[];
  failedRowSamples: FailedRowSample[];
  truncatedFailedRows: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface QueueBatchProcessSummary {
  acked: number;
  retried: number;
  refused: number;
  ignored: number;
}

interface OrderImportHeaderRow extends Record<string, unknown> {
  import_id: string;
  started_by_user_id: string;
  status: string;
  total_rows: number | string;
  total_batches: number | string;
  processed_rows: number | string;
  succeeded_rows: number | string;
  failed_rows: number | string;
  refused_rows: number | string;
  refusal_reason: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  completed_at: string | Date | null;
}

interface AggregateCountsRow extends Record<string, unknown> {
  processed_rows: number | string;
  succeeded_rows: number | string;
  failed_rows: number | string;
  refused_rows: number | string;
}

interface FailureReasonRow extends Record<string, unknown> {
  reason: string;
  count: number | string;
}

interface FailedSampleRow extends Record<string, unknown> {
  row_number: number | string;
  error_reason: string | null;
  raw_summary: string | null;
}

interface ExistingImportRow extends Record<string, unknown> {
  row_number: number | string;
}

interface CustomerExistsRow extends Record<string, unknown> {
  customer_id: string;
}

interface ProductBySkuRow extends Record<string, unknown> {
  product_id: string;
  sku: string;
  catalog_price: string | number;
  is_active: boolean;
}

interface InsertedOrderRow extends Record<string, unknown> {
  order_id: string;
}

class PermanentQueueMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentQueueMessageError";
  }
}

const ALLOWED_HEADER_SET = new Set<string>([
  ...REQUIRED_CSV_HEADERS,
  ...OPTIONAL_CSV_HEADERS,
]);

const SAFE_IMPORT_ID_PATTERN = /^IMP-[A-Z0-9_-]{4,64}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NUMERIC_LITERAL_PATTERN = /^-?\d+(\.\d+)?$/;

const AUTHORIZED_IMPORT_ROLES = new Set<CompanyRole>([
  "owner",
  "admin",
  "member",
]);

const REVOCATION_REFUSAL_REASON =
  "Import refused: initiating user is no longer an authorized member of this company.";

let testQueueProducerOverride: Queue<ImportBatchMessage> | null = null;

export function setTestQueueProducer(
  queue: Queue<ImportBatchMessage> | null,
): void {
  testQueueProducerOverride = queue;
}

export function resolveImportQueue(
  binding: Queue<ImportBatchMessage> | undefined,
): Queue<ImportBatchMessage> | undefined {
  return testQueueProducerOverride ?? binding;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") {
    return value;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toIsoString(value: string | Date): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function isValidCalendarIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const parts = value.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day
  );
}

export function isAuthorizedImportRole(
  role: string | null | undefined,
): role is CompanyRole {
  const normalized = normalizeCompanyRole(role);
  return normalized !== null && AUTHORIZED_IMPORT_ROLES.has(normalized);
}

function parseRawCsvRecords(csvText: string): string[][] {
  const text = csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        const next = text[i + 1];
        if (next === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length > 0) {
        throw new ToolValidationError(
          "Malformed CSV: unexpected quote inside an unquoted field.",
        );
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      field = "";
      records.push(row);
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      records.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new ToolValidationError("Malformed CSV: unclosed quoted field.");
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  return records.filter((cells) =>
    cells.some((cell) => cell.trim().length > 0),
  );
}

export function parseImportCsv(
  csvText: string,
  defaultOrderDate: string = new Date().toISOString().slice(0, 10),
): ImportRowMessage[] {
  const byteSize = new TextEncoder().encode(csvText).byteLength;
  if (byteSize === 0 || csvText.trim().length === 0) {
    throw new ToolValidationError(
      "CSV input is empty. Provide a header row (customer_id,product_sku,quantity,status,order_date) followed by at least one order row.",
    );
  }
  if (byteSize > MAX_IMPORT_CSV_BYTES) {
    throw new ToolValidationError(
      `CSV payload exceeds the ${MAX_IMPORT_CSV_BYTES} byte (128 KB) limit (received ${byteSize} bytes). Split the file into smaller imports.`,
    );
  }

  const records = parseRawCsvRecords(csvText);
  if (records.length === 0) {
    throw new ToolValidationError(
      "CSV input is empty. Provide a header row and at least one data row.",
    );
  }

  const headerRow = records[0]!;
  const headers = headerRow.map((cell) => cell.trim().toLowerCase());
  const headerIndex = new Map<string, number>();

  for (let i = 0; i < headers.length; i += 1) {
    const name = headers[i]!;
    if (name.length === 0) {
      throw new ToolValidationError(
        "CSV header contains an empty column name. Expected columns: customer_id,product_sku,quantity,status,order_date.",
      );
    }
    if (headerIndex.has(name)) {
      throw new ToolValidationError(`CSV header contains duplicate column "${name}".`);
    }
    if (!ALLOWED_HEADER_SET.has(name)) {
      const priceHint =
        name.includes("price") || name.includes("amount") || name.includes("total")
          ? " Unit prices are always taken from the company product catalog and cannot be supplied in CSV."
          : "";
      throw new ToolValidationError(
        `Unexpected CSV column "${name}". Allowed columns are: customer_id, product_sku, quantity, status, order_date.${priceHint}`,
      );
    }
    headerIndex.set(name, i);
  }

  const missingRequired = REQUIRED_CSV_HEADERS.filter(
    (col) => !headerIndex.has(col),
  );
  if (missingRequired.length > 0) {
    throw new ToolValidationError(
      `Missing required CSV header column(s): ${missingRequired.join(", ")}. Required columns are: customer_id, product_sku, quantity (optional: status, order_date).`,
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw new ToolValidationError(
      "CSV contains only a header row and zero order rows. Add at least one data row.",
    );
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new ToolValidationError(
      `CSV has ${dataRecords.length} data rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per import. Split the CSV into smaller imports.`,
    );
  }

  const customerIdx = headerIndex.get("customer_id")!;
  const skuIdx = headerIndex.get("product_sku")!;
  const qtyIdx = headerIndex.get("quantity")!;
  const statusIdx = headerIndex.get("status");
  const dateIdx = headerIndex.get("order_date");

  return dataRecords.map((cells, index) => {
    const customerId = (cells[customerIdx] ?? "").trim();
    const productSku = (cells[skuIdx] ?? "").trim();
    const rawQty = (cells[qtyIdx] ?? "").trim();
    const quantity: number | string = NUMERIC_LITERAL_PATTERN.test(rawQty)
      ? Number(rawQty)
      : rawQty;
    const rawStatus =
      statusIdx !== undefined ? (cells[statusIdx] ?? "").trim().toLowerCase() : "";
    const rawDate =
      dateIdx !== undefined ? (cells[dateIdx] ?? "").trim() : "";

    return {
      rowNumber: index + 1,
      customerId,
      productSku,
      quantity,
      status: rawStatus.length > 0 ? rawStatus : "completed",
      orderDate: rawDate.length > 0 ? rawDate : defaultOrderDate,
    };
  });
}

export function splitImportBatches(
  rows: readonly ImportRowMessage[],
  batchSize: number = IMPORT_BATCH_SIZE,
): ImportRowMessage[][] {
  const chunks: ImportRowMessage[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }
  return chunks;
}

export function summarizeImportRow(row: ImportRowMessage): string {
  const summary = `customer_id=${row.customerId || "(empty)"}, sku=${row.productSku || "(empty)"}, qty=${String(row.quantity)}, status=${row.status || "(empty)"}, date=${row.orderDate || "(empty)"}`;
  return summary.length > 180 ? `${summary.slice(0, 177)}...` : summary;
}

function validateRowForImport(row: ImportRowMessage): {
  ok: true;
  customerId: string;
  productSku: string;
  quantity: number;
  status: ImportOrderStatus;
  orderDate: string;
} | {
  ok: false;
  reason: string;
} {
  const customerId = row.customerId.trim();
  if (customerId.length === 0 || customerId.length > 80) {
    return {
      ok: false,
      reason: "customer_id is required and must be at most 80 characters.",
    };
  }

  const productSku = row.productSku.trim();
  if (productSku.length === 0 || productSku.length > 64) {
    return {
      ok: false,
      reason: "product_sku is required and must be at most 64 characters.",
    };
  }

  const quantity =
    typeof row.quantity === "number"
      ? row.quantity
      : NUMERIC_LITERAL_PATTERN.test(String(row.quantity).trim())
        ? Number(String(row.quantity).trim())
        : Number.NaN;

  if (
    !Number.isFinite(quantity) ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_IMPORT_QUANTITY
  ) {
    return {
      ok: false,
      reason: `quantity must be a whole number between 1 and ${MAX_IMPORT_QUANTITY} (received "${String(row.quantity)}").`,
    };
  }

  const normalizedStatus = row.status.trim().toLowerCase();
  if (
    normalizedStatus !== "pending" &&
    normalizedStatus !== "completed" &&
    normalizedStatus !== "cancelled"
  ) {
    return {
      ok: false,
      reason: `status must be one of pending, completed, or cancelled (received "${row.status}").`,
    };
  }

  const orderDate = row.orderDate.trim();
  if (!isValidCalendarIsoDate(orderDate)) {
    return {
      ok: false,
      reason: `order_date must be a valid YYYY-MM-DD calendar date (received "${row.orderDate}").`,
    };
  }

  return {
    ok: true,
    customerId,
    productSku,
    quantity,
    status: normalizedStatus,
    orderDate,
  };
}

export function validateImportBatchMessage(value: unknown): ImportBatchMessage {
  let envelope: TenantEnvelope;
  try {
    envelope = validateTenantEnvelope(value);
  } catch (error) {
    throw new PermanentQueueMessageError(
      error instanceof Error ? error.message : "Invalid tenant envelope.",
    );
  }

  const record = value as Record<string, unknown>;
  if (
    typeof record.importId !== "string" ||
    !SAFE_IMPORT_ID_PATTERN.test(record.importId)
  ) {
    throw new PermanentQueueMessageError("Queue message has an invalid importId.");
  }

  if (
    typeof record.batchIndex !== "number" ||
    !Number.isInteger(record.batchIndex) ||
    record.batchIndex < 0
  ) {
    throw new PermanentQueueMessageError("Queue message has an invalid batchIndex.");
  }

  if (
    typeof record.totalBatches !== "number" ||
    !Number.isInteger(record.totalBatches) ||
    record.totalBatches < 1 ||
    record.batchIndex >= record.totalBatches
  ) {
    throw new PermanentQueueMessageError(
      "Queue message has an invalid totalBatches value.",
    );
  }

  if (
    !Array.isArray(record.rows) ||
    record.rows.length === 0 ||
    record.rows.length > IMPORT_BATCH_SIZE
  ) {
    throw new PermanentQueueMessageError(
      `Queue message rows must contain between 1 and ${IMPORT_BATCH_SIZE} items.`,
    );
  }

  const validatedRows: ImportRowMessage[] = [];
  for (const rawRow of record.rows) {
    if (typeof rawRow !== "object" || rawRow === null) {
      throw new PermanentQueueMessageError("Queue message row must be an object.");
    }
    const r = rawRow as Record<string, unknown>;
    if (
      typeof r.rowNumber !== "number" ||
      !Number.isInteger(r.rowNumber) ||
      r.rowNumber < 1 ||
      typeof r.customerId !== "string" ||
      typeof r.productSku !== "string" ||
      (typeof r.quantity !== "number" && typeof r.quantity !== "string") ||
      typeof r.status !== "string" ||
      typeof r.orderDate !== "string"
    ) {
      throw new PermanentQueueMessageError(
        "Queue message contains a row with invalid field types.",
      );
    }
    validatedRows.push({
      rowNumber: r.rowNumber,
      customerId: r.customerId,
      productSku: r.productSku,
      quantity: r.quantity,
      status: r.status,
      orderDate: r.orderDate,
    });
  }

  return {
    orgId: envelope.orgId,
    userId: envelope.userId,
    requestId: envelope.requestId,
    importId: record.importId,
    batchIndex: record.batchIndex,
    totalBatches: record.totalBatches,
    rows: validatedRows,
  };
}

export async function enqueueBulkOrderImport(params: {
  authDb: D1Database;
  queue: Queue<ImportBatchMessage> | undefined;
  runForTenant: TenantTransactionRunner;
  tenant: TenantContext;
  csv: string;
}): Promise<EnqueueBulkImportResult> {
  const membership = await lookupActiveMembership(
    params.authDb,
    params.tenant.orgId,
    params.tenant.userId,
  );
  if (!membership || !isAuthorizedImportRole(membership.role)) {
    throw new ToolValidationError(
      "Forbidden (403): You are no longer an authorized member of this company to import orders.",
    );
  }

  if (!params.queue) {
    throw new DatabaseConfigError(
      "ORDER_IMPORTS_QUEUE binding is not configured on this Worker.",
    );
  }

  const parsedRows = parseImportCsv(params.csv);
  const batches = splitImportBatches(parsedRows, IMPORT_BATCH_SIZE);
  const importId = `IMP-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
  const traceId = getCurrentTraceId();
  const envelope = createTenantEnvelope(params.tenant, traceId);

  await params.runForTenant(
    params.tenant,
    async (tx) => {
      await tx.query(
        `INSERT INTO public.tenants (org_id, tier, database_binding_name, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (org_id) DO NOTHING`,
        [
          params.tenant.orgId,
          params.tenant.tier,
          params.tenant.databaseBindingName,
        ],
      );

      await tx.query(
        `INSERT INTO public.order_imports (
           org_id,
           import_id,
           started_by_user_id,
           status,
           total_rows,
           total_batches
         )
         VALUES ($1, $2, $3, 'queued', $4, $5)`,
        [
          params.tenant.orgId,
          importId,
          params.tenant.userId,
          parsedRows.length,
          batches.length,
        ],
      );
    },
    "read_write",
  );

  const queueMessages: MessageSendRequest<ImportBatchMessage>[] = batches.map(
    (rows, batchIndex) => ({
      body: {
        ...envelope,
        importId,
        batchIndex,
        totalBatches: batches.length,
        rows,
      },
    }),
  );

  try {
    await withTraceSpan(
      {
        traceId: envelope.requestId,
        orgId: params.tenant.orgId,
        userId: params.tenant.userId,
      },
      "queue.produce",
      {
        queue: ORDER_IMPORTS_QUEUE_NAME,
        importId,
        batchCount: queueMessages.length,
        totalRows: parsedRows.length,
      },
      () => params.queue!.sendBatch(queueMessages),
    );
  } catch (error) {
    try {
      await params.runForTenant(
        params.tenant,
        async (tx) => {
          await tx.query(
            `UPDATE public.order_imports
             SET status = 'failed',
                 refusal_reason = $3,
                 updated_at = NOW(),
                 completed_at = NOW()
             WHERE org_id = $1 AND import_id = $2`,
            [
              params.tenant.orgId,
              importId,
              "Failed to enqueue import batches onto Cloudflare Queue.",
            ],
          );
        },
        "read_write",
      );
    } catch {
    }
    throw error;
  }

  return {
    importId,
    status: "queued",
    totalRows: parsedRows.length,
    totalBatches: batches.length,
    batchSize: IMPORT_BATCH_SIZE,
    message: `Queued bulk order import ${importId} with ${parsedRows.length} row(s) across ${batches.length} batch(es) of up to ${IMPORT_BATCH_SIZE} rows. Call get_import_status with importId "${importId}" to track progress.`,
  };
}

async function recomputeAndUpdateImportHeader(
  tx: SqlExecutor,
  orgId: string,
  importId: string,
  totalRows: number,
  forcedRefusalReason?: string | null,
): Promise<ImportJobStatus> {
  const aggRes = await tx.query<AggregateCountsRow>(
    `SELECT
       COUNT(*)::int AS processed_rows,
       COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded_rows,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_rows,
       COUNT(*) FILTER (WHERE status = 'refused')::int AS refused_rows
     FROM public.order_import_rows
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );

  const agg = aggRes.rows[0];
  const processedRows = toNumber(agg?.processed_rows ?? 0);
  const succeededRows = toNumber(agg?.succeeded_rows ?? 0);
  const failedRows = toNumber(agg?.failed_rows ?? 0);
  const refusedRows = toNumber(agg?.refused_rows ?? 0);

  let nextStatus: ImportJobStatus;
  if (forcedRefusalReason || refusedRows > 0) {
    nextStatus = "refused";
  } else if (processedRows >= totalRows) {
    nextStatus = failedRows > 0 ? "completed_with_errors" : "completed";
  } else {
    nextStatus = "processing";
  }

  const isTerminal =
    nextStatus === "completed" ||
    nextStatus === "completed_with_errors" ||
    nextStatus === "refused";

  await tx.query(
    `UPDATE public.order_imports
     SET status = $3,
         processed_rows = $4,
         succeeded_rows = $5,
         failed_rows = $6,
         refused_rows = $7,
         refusal_reason = COALESCE($8, refusal_reason),
         updated_at = NOW(),
         completed_at = CASE WHEN $9::boolean THEN COALESCE(completed_at, NOW()) ELSE NULL END
     WHERE org_id = $1 AND import_id = $2`,
    [
      orgId,
      importId,
      nextStatus,
      processedRows,
      succeededRows,
      failedRows,
      refusedRows,
      forcedRefusalReason ?? null,
      isTerminal,
    ],
  );

  return nextStatus;
}

export async function processImportBatchMessage(
  rawBody: unknown,
  workerEnv: Pick<
    Env,
    | "AUTH_DB"
    | "HYPERDRIVE_SHARED"
    | "HYPERDRIVE_ENTERPRISE"
    | "DATABASE_SHARED_URL"
    | "DATABASE_ENTERPRISE_URL"
  >,
): Promise<"processed" | "refused" | "ignored"> {
  const payload = validateImportBatchMessage(rawBody);
  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);

  const membership = await lookupActiveMembership(
    workerEnv.AUTH_DB,
    payload.orgId,
    payload.userId,
  );
  const hasImportAuthority =
    membership !== null && isAuthorizedImportRole(membership.role);

  const routing = await lookupTenantRouting(
    dbConnections,
    payload.orgId,
    payload.userId,
  );

  const verifiedTenant: TenantContext = {
    orgId: payload.orgId,
    userId: payload.userId,
    role: membership?.role ?? "member",
    tier: routing.tier,
    databaseBindingName: routing.databaseBindingName,
  };

  let refusalReason: string | null = hasImportAuthority
    ? null
    : REVOCATION_REFUSAL_REASON;

  if (!refusalReason) {
    const planCheck = await verifyCompanyActivePlanForBackgroundWork(
      runForTenant,
      verifiedTenant,
      "import",
    );
    if (!planCheck.allowed) {
      refusalReason =
        planCheck.reason ??
        "Refused: company subscription is no longer active.";
    }
  }

  if (refusalReason) {
    const appliedReason = refusalReason;
    return runForTenant(
      verifiedTenant,
      async (tx) => {
        const headerRes = await tx.query<OrderImportHeaderRow>(
          `SELECT import_id, started_by_user_id, status, total_rows, total_batches,
                  processed_rows, succeeded_rows, failed_rows, refused_rows,
                  refusal_reason, created_at, updated_at, completed_at
           FROM public.order_imports
           WHERE org_id = $1 AND import_id = $2`,
          [payload.orgId, payload.importId],
        );

        const header = headerRes.rows[0];
        if (!header || header.started_by_user_id !== payload.userId) {
          return "ignored";
        }

        for (const row of payload.rows) {
          await tx.query(
            `INSERT INTO public.order_import_rows (
               org_id,
               import_id,
               row_number,
               status,
               order_id,
               error_reason,
               raw_summary
             )
             VALUES ($1, $2, $3, 'refused', NULL, $4, $5)
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [
              payload.orgId,
              payload.importId,
              row.rowNumber,
              appliedReason,
              summarizeImportRow(row),
            ],
          );
        }

        await recomputeAndUpdateImportHeader(
          tx,
          payload.orgId,
          payload.importId,
          toNumber(header.total_rows),
          appliedReason,
        );
        return "refused";
      },
      "read_write",
    );
  }

  return runForTenant(
    verifiedTenant,
    async (tx) => {
      const headerRes = await tx.query<OrderImportHeaderRow>(
        `SELECT import_id, started_by_user_id, status, total_rows, total_batches,
                processed_rows, succeeded_rows, failed_rows, refused_rows,
                refusal_reason, created_at, updated_at, completed_at
         FROM public.order_imports
         WHERE org_id = $1 AND import_id = $2`,
        [payload.orgId, payload.importId],
      );

      const header = headerRes.rows[0];
      if (!header || header.started_by_user_id !== payload.userId) {
        return "ignored";
      }

      const totalRows = toNumber(header.total_rows);
      if (header.status === "refused") {
        const reason = header.refusal_reason ?? REVOCATION_REFUSAL_REASON;
        for (const row of payload.rows) {
          await tx.query(
            `INSERT INTO public.order_import_rows (
               org_id,
               import_id,
               row_number,
               status,
               order_id,
               error_reason,
               raw_summary
             )
             VALUES ($1, $2, $3, 'refused', NULL, $4, $5)
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [
              payload.orgId,
              payload.importId,
              row.rowNumber,
              reason,
              summarizeImportRow(row),
            ],
          );
        }
        await recomputeAndUpdateImportHeader(
          tx,
          payload.orgId,
          payload.importId,
          totalRows,
          reason,
        );
        return "refused";
      }

      if (header.status === "queued") {
        await tx.query(
          `UPDATE public.order_imports
           SET status = 'processing', updated_at = NOW()
           WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
          [payload.orgId, payload.importId],
        );
      }

      const importSuffix = payload.importId.replace(/^IMP-/, "");

      for (const row of payload.rows) {
        const existingRowRes = await tx.query<ExistingImportRow>(
          `SELECT row_number
           FROM public.order_import_rows
           WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
          [payload.orgId, payload.importId, row.rowNumber],
        );
        if (existingRowRes.rows.length > 0) {
          continue;
        }

        const rawSummary = summarizeImportRow(row);
        const validation = validateRowForImport(row);
        if (!validation.ok) {
          await tx.query(
            `INSERT INTO public.order_import_rows (
               org_id,
               import_id,
               row_number,
               status,
               order_id,
               error_reason,
               raw_summary
             )
             VALUES ($1, $2, $3, 'failed', NULL, $4, $5)
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [
              payload.orgId,
              payload.importId,
              row.rowNumber,
              validation.reason,
              rawSummary,
            ],
          );
          continue;
        }

        const customerRes = await tx.query<CustomerExistsRow>(
          `SELECT customer_id
           FROM public.customers
           WHERE org_id = $1 AND customer_id = $2`,
          [payload.orgId, validation.customerId],
        );
        if (!customerRes.rows[0]) {
          await tx.query(
            `INSERT INTO public.order_import_rows (
               org_id,
               import_id,
               row_number,
               status,
               order_id,
               error_reason,
               raw_summary
             )
             VALUES ($1, $2, $3, 'failed', NULL, $4, $5)
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [
              payload.orgId,
              payload.importId,
              row.rowNumber,
              `Unknown customer_id "${validation.customerId}" for this company.`,
              rawSummary,
            ],
          );
          continue;
        }

        const productRes = await tx.query<ProductBySkuRow>(
          `SELECT product_id, sku, catalog_price::float8 AS catalog_price, is_active
           FROM public.products
           WHERE org_id = $1 AND LOWER(sku) = LOWER($2)`,
          [payload.orgId, validation.productSku],
        );
        const product = productRes.rows[0];
        if (!product) {
          await tx.query(
            `INSERT INTO public.order_import_rows (
               org_id,
               import_id,
               row_number,
               status,
               order_id,
               error_reason,
               raw_summary
             )
             VALUES ($1, $2, $3, 'failed', NULL, $4, $5)
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [
              payload.orgId,
              payload.importId,
              row.rowNumber,
              `Unknown product_sku "${validation.productSku}" for this company.`,
              rawSummary,
            ],
          );
          continue;
        }

        if (!product.is_active) {
          await tx.query(
            `INSERT INTO public.order_import_rows (
               org_id,
               import_id,
               row_number,
               status,
               order_id,
               error_reason,
               raw_summary
             )
             VALUES ($1, $2, $3, 'failed', NULL, $4, $5)
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [
              payload.orgId,
              payload.importId,
              row.rowNumber,
              `Product SKU "${product.sku}" is inactive and cannot be ordered.`,
              rawSummary,
            ],
          );
          continue;
        }

        const deterministicOrderId = `ORD-${importSuffix}-R${String(row.rowNumber).padStart(4, "0")}`;
        const unitPrice = Number(toNumber(product.catalog_price).toFixed(2));

        const insertedOrderRes = await tx.query<InsertedOrderRow>(
          `INSERT INTO public.orders (
             org_id,
             order_id,
             customer_id,
             order_date,
             status,
             import_id,
             import_row_number
           )
           VALUES ($1, $2, $3, $4::date, $5, $6, $7)
           ON CONFLICT (org_id, import_id, import_row_number)
             WHERE import_id IS NOT NULL AND import_row_number IS NOT NULL
           DO NOTHING
           RETURNING order_id`,
          [
            payload.orgId,
            deterministicOrderId,
            validation.customerId,
            validation.orderDate,
            validation.status,
            payload.importId,
            row.rowNumber,
          ],
        );

        let effectiveOrderId = insertedOrderRes.rows[0]?.order_id ?? null;
        if (effectiveOrderId) {
          await tx.query(
            `INSERT INTO public.order_items (
               org_id,
               order_id,
               product_id,
               quantity,
               unit_price
             )
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
            [
              payload.orgId,
              effectiveOrderId,
              product.product_id,
              validation.quantity,
              unitPrice,
            ],
          );
        } else {
          const existingOrderRes = await tx.query<InsertedOrderRow>(
            `SELECT order_id
             FROM public.orders
             WHERE org_id = $1 AND import_id = $2 AND import_row_number = $3`,
            [payload.orgId, payload.importId, row.rowNumber],
          );
          effectiveOrderId =
            existingOrderRes.rows[0]?.order_id ?? deterministicOrderId;
        }

        await tx.query(
          `INSERT INTO public.order_import_rows (
             org_id,
             import_id,
             row_number,
             status,
             order_id,
             error_reason,
             raw_summary
           )
           VALUES ($1, $2, $3, 'succeeded', $4, NULL, $5)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [
            payload.orgId,
            payload.importId,
            row.rowNumber,
            effectiveOrderId,
            rawSummary,
          ],
        );
      }

      await recomputeAndUpdateImportHeader(
        tx,
        payload.orgId,
        payload.importId,
        totalRows,
      );
      return "processed";
    },
    "read_write",
  );
}

export async function handleImportQueueBatch(
  batch: MessageBatch<ImportBatchMessage>,
  workerEnv: Pick<
    Env,
    | "AUTH_DB"
    | "HYPERDRIVE_SHARED"
    | "HYPERDRIVE_ENTERPRISE"
    | "DATABASE_SHARED_URL"
    | "DATABASE_ENTERPRISE_URL"
  >,
): Promise<QueueBatchProcessSummary> {
  const summary: QueueBatchProcessSummary = {
    acked: 0,
    retried: 0,
    refused: 0,
    ignored: 0,
  };

  for (const message of batch.messages) {
    const rawRecord =
      typeof message.body === "object" && message.body !== null
        ? (message.body as unknown as Record<string, unknown>)
        : {};
    const msgTraceId =
      typeof rawRecord.requestId === "string" && rawRecord.requestId.trim().length > 0
        ? rawRecord.requestId.trim()
        : undefined;
    const msgOrgId =
      typeof rawRecord.orgId === "string" ? rawRecord.orgId : undefined;
    const msgUserId =
      typeof rawRecord.userId === "string" ? rawRecord.userId : undefined;

    try {
      const outcome = await runWithTraceContext(
        {
          traceId: msgTraceId ?? getCurrentTraceId(),
          orgId: msgOrgId,
          userId: msgUserId,
        },
        () =>
          withTraceSpan(
            {
              traceId: msgTraceId,
              orgId: msgOrgId,
              userId: msgUserId,
            },
            "queue.consume",
            {
              queue: batch.queue,
              messageId: message.id,
              attempts: message.attempts,
            },
            () => processImportBatchMessage(message.body, workerEnv),
          ),
      );
      message.ack();
      summary.acked += 1;
      if (outcome === "refused") {
        summary.refused += 1;
      } else if (outcome === "ignored") {
        summary.ignored += 1;
      }
    } catch (error) {
      if (error instanceof PermanentQueueMessageError) {
        console.warn(
          JSON.stringify({
            event: "queue_message_permanent_error_acked",
            queue: batch.queue,
            messageId: message.id,
            reason: error.message,
          }),
        );
        message.ack();
        summary.acked += 1;
        summary.ignored += 1;
        continue;
      }

      console.error(
        JSON.stringify({
          event: "queue_message_transient_error_retried",
          queue: batch.queue,
          messageId: message.id,
          attempts: message.attempts,
          errorName: error instanceof Error ? error.name : "UnknownError",
        }),
      );
      message.retry();
      summary.retried += 1;
    }
  }

  return summary;
}

export async function getImportStatus(
  tx: SqlExecutor,
  ctx: TenantContext,
  importId: string,
): Promise<ImportStatusResult> {
  const cleanImportId = importId.trim();
  const headerRes = await tx.query<OrderImportHeaderRow>(
    `SELECT import_id, started_by_user_id, status, total_rows, total_batches,
            processed_rows, succeeded_rows, failed_rows, refused_rows,
            refusal_reason, created_at, updated_at, completed_at
     FROM public.order_imports
     WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3`,
    [ctx.orgId, cleanImportId, ctx.userId],
  );

  const header = headerRes.rows[0];
  if (!header) {
    throw new ResourceNotFoundError("Import not found.");
  }

  const reasonsRes = await tx.query<FailureReasonRow>(
    `SELECT COALESCE(error_reason, 'Unknown error') AS reason,
            COUNT(*)::int AS count
     FROM public.order_import_rows
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     GROUP BY COALESCE(error_reason, 'Unknown error')
     ORDER BY count DESC, reason ASC
     LIMIT 10`,
    [ctx.orgId, cleanImportId],
  );

  const samplesRes = await tx.query<FailedSampleRow>(
    `SELECT row_number, error_reason, raw_summary
     FROM public.order_import_rows
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     ORDER BY row_number ASC
     LIMIT 10`,
    [ctx.orgId, cleanImportId],
  );

  const status = header.status as ImportJobStatus;
  const finished =
    status === "completed" ||
    status === "completed_with_errors" ||
    status === "refused" ||
    status === "failed";
  const failedRows = toNumber(header.failed_rows);
  const failedRowSamples: FailedRowSample[] = samplesRes.rows.map((row) => ({
    rowNumber: toNumber(row.row_number),
    errorReason: row.error_reason ?? "Unknown error",
    rawSummary: row.raw_summary ?? "",
  }));

  return {
    importId: header.import_id,
    status,
    finished,
    totalRows: toNumber(header.total_rows),
    totalBatches: toNumber(header.total_batches),
    processedRows: toNumber(header.processed_rows),
    succeededRows: toNumber(header.succeeded_rows),
    failedRows,
    refusedRows: toNumber(header.refused_rows),
    refusalReason: header.refusal_reason,
    failureReasons: reasonsRes.rows.map((row) => ({
      reason: row.reason,
      count: toNumber(row.count),
    })),
    failedRowSamples,
    truncatedFailedRows: Math.max(0, failedRows - failedRowSamples.length),
    createdAt: toIsoString(header.created_at),
    updatedAt: toIsoString(header.updated_at),
    completedAt: header.completed_at ? toIsoString(header.completed_at) : null,
  };
}
