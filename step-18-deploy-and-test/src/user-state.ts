import { DurableObject } from "cloudflare:workers";
import type {
  DeliveredEventRecord,
  DomainEvent,
  DomainEventType,
  EventDeliveryMode,
  EventSubscriptionRecord,
  OrderCreatedPayload,
  SalesThresholdReachedPayload,
} from "./events";
import { tenantObjectName, type TenantContext } from "./tenant";

export const MAX_READS_PER_MINUTE = 60;
export const MAX_WRITES_PER_MINUTE = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;
export const MAX_DRAFT_ITEM_QUANTITY = 10_000;
export const MAX_DRAFT_NOTES_LENGTH = 500;
export const MAX_SEEN_EVENTS = 1_000;
export const MAX_INBOX_EVENTS = 200;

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

export interface SubscribeEventsInput {
  subscriptionId: string;
  eventTypes: DomainEventType[];
  deliveryMode: EventDeliveryMode;
  webhookUrl: string | null;
}

export interface DeliverEventResult {
  delivered: boolean;
  duplicate: boolean;
  matchedSubscriptions: number;
  webhooks: string[];
}

export interface PollDeliveredEventsInput {
  limit?: number;
  eventType?: DomainEventType;
  acknowledge?: boolean;
  includeAcknowledged?: boolean;
}

export interface PollDeliveredEventsResult {
  events: DeliveredEventRecord[];
  hasMore: boolean;
}

export interface ClaimThresholdAlertResult {
  claimed: boolean;
  thresholdKey: string;
  eventId: string;
}

export interface ThresholdAlertSentEntry {
  eventId: string;
  total: number;
  sentAt: string;
}

export interface ConsumeConfirmationNonceResult {
  consumed: boolean;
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

interface EventSubscriptionRow extends Record<string, SqlStorageValue> {
  subscription_id: string;
  event_types_json: string;
  delivery_mode: string;
  webhook_url: string | null;
  created_at: string;
  updated_at: string;
}

interface SeenEventRow extends Record<string, SqlStorageValue> {
  event_id: string;
}

interface EventInboxRow extends Record<string, SqlStorageValue> {
  event_id: string;
  event_type: string;
  occurred_at: string;
  payload_json: string;
  delivered_at: string;
  acknowledged_at: string | null;
}

interface ThresholdAlertRow extends Record<string, SqlStorageValue> {
  threshold_key: string;
  event_id: string;
  total: number;
  sent_at: string;
}

interface ConsumedConfirmationNonceRow extends Record<string, SqlStorageValue> {
  nonce: string;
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

function parseEventTypes(raw: string): DomainEventType[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is DomainEventType =>
        item === "order.created" || item === "sales.threshold_reached",
    );
  } catch {
    return [];
  }
}

function rowToSubscription(row: EventSubscriptionRow): EventSubscriptionRecord {
  const deliveryMode: EventDeliveryMode =
    row.delivery_mode === "push" || row.delivery_mode === "webhook"
      ? row.delivery_mode
      : "poll";
  return {
    subscriptionId: row.subscription_id,
    eventTypes: parseEventTypes(row.event_types_json),
    deliveryMode,
    webhookUrl: row.webhook_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToDeliveredEvent(row: EventInboxRow): DeliveredEventRecord {
  const eventType: DomainEventType =
    row.event_type === "sales.threshold_reached"
      ? "sales.threshold_reached"
      : "order.created";
  const payload = JSON.parse(row.payload_json) as
    | OrderCreatedPayload
    | SalesThresholdReachedPayload;
  return {
    eventId: row.event_id,
    eventType,
    occurredAt: row.occurred_at,
    payload,
    deliveredAt: row.delivered_at,
    acknowledgedAt: row.acknowledged_at,
  };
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
        CREATE TABLE IF NOT EXISTS read_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tool_name TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_read_events_created_at
          ON read_events (created_at_ms);
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          subscription_id TEXT PRIMARY KEY,
          event_types_json TEXT NOT NULL,
          delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('poll', 'push', 'webhook')),
          webhook_url TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS seen_events (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          seen_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_seen_events_seen_at
          ON seen_events (seen_at);
        CREATE TABLE IF NOT EXISTS event_inbox (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          delivered_at TEXT NOT NULL,
          acknowledged_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_event_inbox_delivered
          ON event_inbox (delivered_at DESC, event_id DESC);
        CREATE TABLE IF NOT EXISTS threshold_alerts_sent (
          threshold_key TEXT PRIMARY KEY,
          event_id TEXT NOT NULL,
          total REAL NOT NULL,
          sent_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS consumed_confirmation_nonces (
          nonce TEXT PRIMARY KEY,
          expires_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_consumed_confirmation_nonces_exp
          ON consumed_confirmation_nonces (expires_at_ms);
      `);
    });
  }

  private resolveReadLimit(): number {
    const raw = this.env.READ_RATE_LIMIT_PER_MINUTE?.trim();
    if (!raw) {
      return MAX_READS_PER_MINUTE;
    }
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 2000) {
      return parsed;
    }
    return MAX_READS_PER_MINUTE;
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
          if (
            !productId ||
            !Number.isInteger(incoming.quantity) ||
            incoming.quantity < 1
          ) {
            return {
              ok: false,
              error:
                "Each draft line item must specify a valid productId and positive integer quantity.",
            };
          }
          const nextQuantity =
            (mergedByProduct.get(productId) ?? 0) + incoming.quantity;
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

  async consumeReadRateLimit(toolName: string): Promise<WriteRateLimitResult> {
    const limit = this.resolveReadLimit();
    const nowMs = Date.now();
    const windowStartMs = nowMs - RATE_LIMIT_WINDOW_MS;
    const windowSeconds = Math.floor(RATE_LIMIT_WINDOW_MS / 1000);

    return this.ctx.storage.transactionSync<WriteRateLimitResult>(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM read_events WHERE created_at_ms <= ?",
        windowStartMs,
      );

      const agg = this.ctx.storage.sql
        .exec<RateLimitAggregateRow>(
          "SELECT COUNT(*) AS count, MIN(created_at_ms) AS oldest_ms FROM read_events",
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
        "INSERT INTO read_events (tool_name, created_at_ms) VALUES (?, ?)",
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

  async subscribeEvents(
    input: SubscribeEventsInput,
  ): Promise<EventSubscriptionRecord> {
    const nowIso = new Date().toISOString();
    const uniqueTypes = Array.from(new Set(input.eventTypes));
    return this.ctx.storage.transactionSync<EventSubscriptionRecord>(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO event_subscriptions (
           subscription_id,
           event_types_json,
           delivery_mode,
           webhook_url,
           created_at,
           updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id) DO UPDATE SET
           event_types_json = excluded.event_types_json,
           delivery_mode = excluded.delivery_mode,
           webhook_url = excluded.webhook_url,
           updated_at = excluded.updated_at`,
        input.subscriptionId,
        JSON.stringify(uniqueTypes),
        input.deliveryMode,
        input.webhookUrl,
        nowIso,
        nowIso,
      );

      return {
        subscriptionId: input.subscriptionId,
        eventTypes: uniqueTypes,
        deliveryMode: input.deliveryMode,
        webhookUrl: input.webhookUrl,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    });
  }

  async unsubscribeEvents(
    subscriptionId: string,
  ): Promise<{ subscriptionId: string; unsubscribed: boolean }> {
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ subscription_id: string }>(
          "SELECT subscription_id FROM event_subscriptions WHERE subscription_id = ?",
          subscriptionId,
        )
        .toArray();
      if (existing.length === 0) {
        return { subscriptionId, unsubscribed: false };
      }
      this.ctx.storage.sql.exec(
        "DELETE FROM event_subscriptions WHERE subscription_id = ?",
        subscriptionId,
      );
      return { subscriptionId, unsubscribed: true };
    });
  }

  async listEventSubscriptions(): Promise<EventSubscriptionRecord[]> {
    const rows = this.ctx.storage.sql
      .exec<EventSubscriptionRow>(
        `SELECT subscription_id, event_types_json, delivery_mode, webhook_url, created_at, updated_at
         FROM event_subscriptions
         ORDER BY created_at DESC, subscription_id DESC`,
      )
      .toArray();
    return rows.map(rowToSubscription);
  }

  async deliverEvent(event: DomainEvent): Promise<DeliverEventResult> {
    const nowIso = new Date().toISOString();
    return this.ctx.storage.transactionSync<DeliverEventResult>(() => {
      const subRows = this.ctx.storage.sql
        .exec<EventSubscriptionRow>(
          `SELECT subscription_id, event_types_json, delivery_mode, webhook_url, created_at, updated_at
           FROM event_subscriptions`,
        )
        .toArray();

      const matching = subRows
        .map(rowToSubscription)
        .filter((sub) => sub.eventTypes.includes(event.eventType));

      if (matching.length === 0) {
        return {
          delivered: false,
          duplicate: false,
          matchedSubscriptions: 0,
          webhooks: [],
        };
      }

      const seen = this.ctx.storage.sql
        .exec<SeenEventRow>(
          "SELECT event_id FROM seen_events WHERE event_id = ?",
          event.eventId,
        )
        .toArray();

      if (seen.length > 0) {
        return {
          delivered: false,
          duplicate: true,
          matchedSubscriptions: matching.length,
          webhooks: [],
        };
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO seen_events (event_id, event_type, seen_at) VALUES (?, ?, ?)",
        event.eventId,
        event.eventType,
        nowIso,
      );

      this.ctx.storage.sql.exec(
        `INSERT INTO event_inbox (
           event_id,
           event_type,
           occurred_at,
           payload_json,
           delivered_at,
           acknowledged_at
         )
         VALUES (?, ?, ?, ?, ?, NULL)`,
        event.eventId,
        event.eventType,
        event.occurredAt,
        JSON.stringify(event.payload),
        nowIso,
      );

      this.ctx.storage.sql.exec(
        `DELETE FROM seen_events
         WHERE event_id NOT IN (
           SELECT event_id FROM seen_events ORDER BY seen_at DESC, event_id DESC LIMIT ?
         )`,
        MAX_SEEN_EVENTS,
      );

      this.ctx.storage.sql.exec(
        `DELETE FROM event_inbox
         WHERE event_id NOT IN (
           SELECT event_id FROM event_inbox ORDER BY delivered_at DESC, event_id DESC LIMIT ?
         )`,
        MAX_INBOX_EVENTS,
      );

      const webhooks = Array.from(
        new Set(
          matching
            .filter((sub) => sub.deliveryMode === "webhook" && sub.webhookUrl)
            .map((sub) => sub.webhookUrl!),
        ),
      );

      return {
        delivered: true,
        duplicate: false,
        matchedSubscriptions: matching.length,
        webhooks,
      };
    });
  }

  async pollDeliveredEvents(
    input: PollDeliveredEventsInput = {},
  ): Promise<PollDeliveredEventsResult> {
    const safeLimit = Math.min(50, Math.max(1, input.limit ?? 20));
    const acknowledge = input.acknowledge !== false;
    const includeAcknowledged = input.includeAcknowledged === true;
    const nowIso = new Date().toISOString();

    return this.ctx.storage.transactionSync<PollDeliveredEventsResult>(() => {
      const conditions: string[] = [];
      const args: Array<string | number> = [];

      if (!includeAcknowledged) {
        conditions.push("acknowledged_at IS NULL");
      }
      if (input.eventType) {
        conditions.push("event_type = ?");
        args.push(input.eventType);
      }

      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      args.push(safeLimit + 1);

      const rows = this.ctx.storage.sql
        .exec<EventInboxRow>(
          `SELECT event_id, event_type, occurred_at, payload_json, delivered_at, acknowledged_at
           FROM event_inbox
           ${whereClause}
           ORDER BY delivered_at DESC, event_id DESC
           LIMIT ?`,
          ...args,
        )
        .toArray();

      const hasMore = rows.length > safeLimit;
      const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;

      if (acknowledge && pageRows.length > 0) {
        for (const row of pageRows) {
          if (row.acknowledged_at === null) {
            this.ctx.storage.sql.exec(
              "UPDATE event_inbox SET acknowledged_at = ? WHERE event_id = ?",
              nowIso,
              row.event_id,
            );
          }
        }
      }

      const events = pageRows.map((row) => ({
        ...rowToDeliveredEvent(row),
        acknowledgedAt:
          row.acknowledged_at ?? (acknowledge ? nowIso : null),
      }));

      return { events, hasMore };
    });
  }

  async claimThresholdAlert(
    month: string,
    threshold: number,
    total: number,
    eventId: string,
  ): Promise<ClaimThresholdAlertResult> {
    const thresholdKey = `${month}:${Number(threshold.toFixed(2))}`;
    const nowIso = new Date().toISOString();

    return this.ctx.storage.transactionSync<ClaimThresholdAlertResult>(() => {
      const existing = this.ctx.storage.sql
        .exec<ThresholdAlertRow>(
          `SELECT threshold_key, event_id, total, sent_at
           FROM threshold_alerts_sent
           WHERE threshold_key = ?`,
          thresholdKey,
        )
        .toArray();

      if (existing.length > 0) {
        return {
          claimed: false,
          thresholdKey,
          eventId: existing[0]!.event_id,
        };
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO threshold_alerts_sent (threshold_key, event_id, total, sent_at)
         VALUES (?, ?, ?, ?)`,
        thresholdKey,
        eventId,
        Number(total.toFixed(2)),
        nowIso,
      );

      return {
        claimed: true,
        thresholdKey,
        eventId,
      };
    });
  }

  async getLastThresholdSent(): Promise<Record<string, ThresholdAlertSentEntry>> {
    const rows = this.ctx.storage.sql
      .exec<ThresholdAlertRow>(
        `SELECT threshold_key, event_id, total, sent_at
         FROM threshold_alerts_sent
         ORDER BY sent_at DESC`,
      )
      .toArray();
    const out: Record<string, ThresholdAlertSentEntry> = {};
    for (const row of rows) {
      out[row.threshold_key] = {
        eventId: row.event_id,
        total: Number(row.total),
        sentAt: row.sent_at,
      };
    }
    return out;
  }

  async consumeConfirmationNonce(
    nonce: string,
    expiresAtMs: number,
  ): Promise<ConsumeConfirmationNonceResult> {
    const trimmed = nonce.trim();
    if (!trimmed || !Number.isFinite(expiresAtMs)) {
      return { consumed: false };
    }
    const nowMs = Date.now();
    return this.ctx.storage.transactionSync<ConsumeConfirmationNonceResult>(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM consumed_confirmation_nonces WHERE expires_at_ms <= ?",
        nowMs,
      );
      const existing = this.ctx.storage.sql
        .exec<ConsumedConfirmationNonceRow>(
          "SELECT nonce FROM consumed_confirmation_nonces WHERE nonce = ?",
          trimmed,
        )
        .toArray();
      if (existing.length > 0) {
        return { consumed: false };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO consumed_confirmation_nonces (nonce, expires_at_ms) VALUES (?, ?)",
        trimmed,
        Math.trunc(expiresAtMs),
      );
      return { consumed: true };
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
