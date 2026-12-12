import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const MAX_WRITES_PER_MINUTE = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;
export const MAX_DRAFT_ITEM_QUANTITY = 10_000;
export const MAX_DRAFT_NOTES_LENGTH = 500;

export interface DraftOrderItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  customerId?: string;
  notes?: string;
  items: DraftOrderItem[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AddToDraftInput {
  customerId?: string;
  notes?: string;
  items?: DraftOrderItem[];
}

export type AddToDraftResult =
  | { ok: true; draft: DraftOrder }
  | { ok: false; error: string };

export interface ClearDraftResult {
  cleared: boolean;
}

export interface WriteRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  currentCount: number;
  retryAfterSeconds: number;
  resetAt: string;
  windowSeconds: number;
}

interface DraftOrderRow extends Record<string, SqlStorageValue> {
  customer_id: string | null;
  notes: string | null;
  items_json: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

interface RateLimitAggregateRow extends Record<string, SqlStorageValue> {
  count: number;
  oldest_ms: number | null;
}

export function getUserStateObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
): string {
  return tenantObjectName(tenant);
}

export function getUserStateStub(
  workerEnv: Pick<Env, "USER_STATE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const objectName = getUserStateObjectName(tenant);
  const id = workerEnv.USER_STATE.idFromName(objectName);
  return workerEnv.USER_STATE.get(id);
}

function parseStoredItems(raw: string): DraftOrderItem[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const items: DraftOrderItem[] = [];
    for (const entry of parsed) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).productId === "string" &&
        typeof (entry as Record<string, unknown>).quantity === "number" &&
        Number.isInteger((entry as Record<string, unknown>).quantity) &&
        ((entry as Record<string, unknown>).quantity as number) > 0
      ) {
        items.push({
          productId: (entry as Record<string, string>).productId,
          quantity: (entry as Record<string, number>).quantity,
        });
      }
    }
    return items;
  } catch {
    return [];
  }
}

function rowToDraft(row: DraftOrderRow): DraftOrder {
  const draft: DraftOrder = {
    items: parseStoredItems(row.items_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
  if (row.customer_id !== null && row.customer_id.length > 0) {
    draft.customerId = row.customer_id;
  }
  if (row.notes !== null && row.notes.length > 0) {
    draft.notes = row.notes;
  }
  return draft;
}

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft_order (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          customer_id TEXT,
          notes TEXT,
          items_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS write_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tool_name TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_write_events_created_at
          ON write_events (created_at_ms);
      `);
    });
  }

  private resolveWriteLimit(): number {
    const raw = this.env.WRITE_RATE_LIMIT_PER_MINUTE?.trim();
    if (!raw) {
      return MAX_WRITES_PER_MINUTE;
    }
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000) {
      return parsed;
    }
    return MAX_WRITES_PER_MINUTE;
  }

  private resolveDraftTtlMs(): number {
    const raw = this.env.DRAFT_TTL_MS?.trim();
    if (!raw) {
      return DRAFT_TTL_MS;
    }
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1000 && parsed <= DRAFT_TTL_MS) {
      return parsed;
    }
    return DRAFT_TTL_MS;
  }

  private readDraftRow(): DraftOrderRow | null {
    const rows = this.ctx.storage.sql
      .exec<DraftOrderRow>(
        `SELECT customer_id, notes, items_json, created_at, updated_at, expires_at
         FROM draft_order
         WHERE id = 1`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  async getDraft(): Promise<DraftOrder | null> {
    const nowMs = Date.now();
    let expired = false;
    const draft = this.ctx.storage.transactionSync<DraftOrder | null>(() => {
      const row = this.readDraftRow();
      if (!row) {
        return null;
      }
      const expiresAtMs = Date.parse(row.expires_at);
      if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
        this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
        expired = true;
        return null;
      }
      return rowToDraft(row);
    });

    if (expired) {
      await this.ctx.storage.deleteAlarm();
    }
    return draft;
  }

  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    const nowMs = Date.now();
    const ttlMs = this.resolveDraftTtlMs();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();

    const result = this.ctx.storage.transactionSync<AddToDraftResult>(() => {
      const existingRow = this.readDraftRow();
      const existingValid =
        existingRow !== null &&
        Number.isFinite(Date.parse(existingRow.expires_at)) &&
        nowMs < Date.parse(existingRow.expires_at);

      const baseDraft: DraftOrder | null = existingValid
        ? rowToDraft(existingRow)
        : null;

      const mergedByProduct = new Map<string, number>();
      if (baseDraft) {
        for (const item of baseDraft.items) {
          mergedByProduct.set(item.productId, item.quantity);
        }
      }

      if (input.items) {
        for (const incoming of input.items) {
          const productId = incoming.productId.trim();
          if (!productId || !Number.isInteger(incoming.quantity) || incoming.quantity < 1) {
            return {
              ok: false,
              error: "Each draft line item must specify a valid productId and positive integer quantity.",
            };
          }
          const nextQuantity = (mergedByProduct.get(productId) ?? 0) + incoming.quantity;
          if (nextQuantity > MAX_DRAFT_ITEM_QUANTITY) {
            return {
              ok: false,
              error: `Total quantity for product "${productId}" cannot exceed ${MAX_DRAFT_ITEM_QUANTITY}.`,
            };
          }
          mergedByProduct.set(productId, nextQuantity);
        }
      }

      if (mergedByProduct.size > MAX_DRAFT_ITEMS) {
        return {
          ok: false,
          error: `A draft order can contain at most ${MAX_DRAFT_ITEMS} distinct products.`,
        };
      }

      const nextCustomerId =
        input.customerId !== undefined
          ? input.customerId.trim()
          : (baseDraft?.customerId ?? null);

      const nextNotes =
        input.notes !== undefined
          ? input.notes.trim()
          : (baseDraft?.notes ?? null);

      if (nextNotes !== null && nextNotes.length > MAX_DRAFT_NOTES_LENGTH) {
        return {
          ok: false,
          error: `Draft notes must be at most ${MAX_DRAFT_NOTES_LENGTH} characters.`,
        };
      }

      const items: DraftOrderItem[] = Array.from(mergedByProduct.entries()).map(
        ([productId, quantity]) => ({ productId, quantity }),
      );

      const createdAt = baseDraft?.createdAt ?? nowIso;

      this.ctx.storage.sql.exec(
        `INSERT INTO draft_order (id, customer_id, notes, items_json, created_at, updated_at, expires_at)
         VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           customer_id = excluded.customer_id,
           notes = excluded.notes,
           items_json = excluded.items_json,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
        nextCustomerId && nextCustomerId.length > 0 ? nextCustomerId : null,
        nextNotes && nextNotes.length > 0 ? nextNotes : null,
        JSON.stringify(items),
        createdAt,
        nowIso,
        expiresAtIso,
      );

      const draft: DraftOrder = {
        items,
        createdAt,
        updatedAt: nowIso,
        expiresAt: expiresAtIso,
      };
      if (nextCustomerId && nextCustomerId.length > 0) {
        draft.customerId = nextCustomerId;
      }
      if (nextNotes && nextNotes.length > 0) {
        draft.notes = nextNotes;
      }

      return { ok: true, draft };
    });

    if (result.ok) {
      await this.ctx.storage.setAlarm(expiresAtMs);
    }

    return result;
  }

  async clearDraft(): Promise<ClearDraftResult> {
    const cleared = this.ctx.storage.transactionSync<boolean>(() => {
      const existing = this.readDraftRow();
      if (!existing) {
        return false;
      }
      this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
      return true;
    });

    await this.ctx.storage.deleteAlarm();
    return { cleared };
  }

  async consumeWriteRateLimit(toolName: string): Promise<WriteRateLimitResult> {
    const limit = this.resolveWriteLimit();
    const nowMs = Date.now();
    const windowStartMs = nowMs - RATE_LIMIT_WINDOW_MS;
    const windowSeconds = Math.floor(RATE_LIMIT_WINDOW_MS / 1000);

    return this.ctx.storage.transactionSync<WriteRateLimitResult>(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM write_events WHERE created_at_ms <= ?",
        windowStartMs,
      );

      const agg = this.ctx.storage.sql
        .exec<RateLimitAggregateRow>(
          "SELECT COUNT(*) AS count, MIN(created_at_ms) AS oldest_ms FROM write_events",
        )
        .one();

      const count = Number(agg.count ?? 0);
      const oldestMs =
        typeof agg.oldest_ms === "number" ? agg.oldest_ms : null;

      if (count >= limit) {
        const resetAtMs = (oldestMs ?? nowMs) + RATE_LIMIT_WINDOW_MS;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((resetAtMs - nowMs) / 1000),
        );
        return {
          allowed: false,
          limit,
          remaining: 0,
          currentCount: count,
          retryAfterSeconds,
          resetAt: new Date(resetAtMs).toISOString(),
          windowSeconds,
        };
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO write_events (tool_name, created_at_ms) VALUES (?, ?)",
        toolName,
        nowMs,
      );

      const newCount = count + 1;
      const oldestAfterMs = oldestMs ?? nowMs;
      const resetAtMs = oldestAfterMs + RATE_LIMIT_WINDOW_MS;

      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - newCount),
        currentCount: newCount,
        retryAfterSeconds: 0,
        resetAt: new Date(resetAtMs).toISOString(),
        windowSeconds,
      };
    });
  }

  async alarm(): Promise<void> {
    const nowMs = Date.now();
    const ttlMs = this.resolveDraftTtlMs();

    const rescheduleMs = this.ctx.storage.transactionSync<number | null>(() => {
      const row = this.readDraftRow();
      if (!row) {
        return null;
      }
      const updatedAtMs = Date.parse(row.updated_at);
      const expiresAtMs = Date.parse(row.expires_at);
      const targetExpiryMs = Number.isFinite(expiresAtMs)
        ? expiresAtMs
        : Number.isFinite(updatedAtMs)
          ? updatedAtMs + ttlMs
          : 0;

      if (nowMs >= targetExpiryMs) {
        this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
        return null;
      }
      return targetExpiryMs;
    });

    if (rescheduleMs !== null) {
      await this.ctx.storage.setAlarm(rescheduleMs);
    }
  }
}
