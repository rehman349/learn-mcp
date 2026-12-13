import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const MAX_READS_PER_MINUTE = 60;
export const MAX_WRITES_PER_MINUTE = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_DRAFT_ITEMS = 25;
export const MAX_DRAFT_QTY = 10_000;

export interface PoDraftItem {
  sku: string;
  quantity: number;
  unitCostCents?: number;
}

export interface PoDraftState {
  supplierId: string | null;
  notes: string;
  items: PoDraftItem[];
  updatedAt: string;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  currentCount: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface ConsumeConfirmationNonceResult {
  consumed: boolean;
}

export function getPoDraftStub(
  workerEnv: Pick<Env, "PO_DRAFT">,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<PurchaseOrderDraft> {
  const id = workerEnv.PO_DRAFT.idFromName(tenantObjectName(ctx));
  return workerEnv.PO_DRAFT.get(id);
}

export class PurchaseOrderDraft extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS po_draft_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          supplier_id TEXT,
          notes TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS po_draft_items (
          sku TEXT PRIMARY KEY,
          quantity INTEGER NOT NULL,
          unit_cost_cents INTEGER
        );
        CREATE TABLE IF NOT EXISTS rate_limit_hits (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          hit_at_ms INTEGER NOT NULL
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

  private readDraftSync(): PoDraftState | null {
    const metaRows = this.sql
      .exec<{ supplier_id: string | null; notes: string; updated_at: string }>(
        "SELECT supplier_id, notes, updated_at FROM po_draft_meta WHERE id = 1",
      )
      .toArray();
    const itemRows = this.sql
      .exec<{
        sku: string;
        quantity: number;
        unit_cost_cents: number | null;
      }>("SELECT sku, quantity, unit_cost_cents FROM po_draft_items ORDER BY sku ASC")
      .toArray();
    if (metaRows.length === 0 && itemRows.length === 0) {
      return null;
    }
    return {
      supplierId: metaRows[0]?.supplier_id ?? null,
      notes: metaRows[0]?.notes ?? "",
      items: itemRows.map((r) => ({
        sku: r.sku,
        quantity: Number(r.quantity),
        ...(r.unit_cost_cents !== null
          ? { unitCostCents: Number(r.unit_cost_cents) }
          : {}),
      })),
      updatedAt: metaRows[0]?.updated_at ?? new Date().toISOString(),
    };
  }

  async getDraft(): Promise<PoDraftState | null> {
    return this.ctx.storage.transactionSync(() => this.readDraftSync());
  }

  async addToDraft(input: {
    supplierId?: string;
    notes?: string;
    items?: PoDraftItem[];
  }): Promise<PoDraftState> {
    return this.ctx.storage.transactionSync(() => {
      const nowIso = new Date().toISOString();
      const existing = this.readDraftSync();
      const nextSupplier =
        input.supplierId !== undefined
          ? input.supplierId
          : (existing?.supplierId ?? null);
      const nextNotes =
        input.notes !== undefined ? input.notes : (existing?.notes ?? "");

      this.sql.exec(
        `INSERT INTO po_draft_meta (id, supplier_id, notes, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           supplier_id = excluded.supplier_id,
           notes = excluded.notes,
           updated_at = excluded.updated_at`,
        nextSupplier,
        nextNotes,
        nowIso,
      );

      for (const item of input.items ?? []) {
        const cur = this.sql
          .exec<{ quantity: number }>(
            "SELECT quantity FROM po_draft_items WHERE sku = ?",
            item.sku,
          )
          .toArray();
        const mergedQty = Math.min(
          MAX_DRAFT_QTY,
          (cur[0]?.quantity ?? 0) + item.quantity,
        );
        this.sql.exec(
          `INSERT INTO po_draft_items (sku, quantity, unit_cost_cents)
           VALUES (?, ?, ?)
           ON CONFLICT(sku) DO UPDATE SET
             quantity = excluded.quantity,
             unit_cost_cents = COALESCE(excluded.unit_cost_cents, po_draft_items.unit_cost_cents)`,
          item.sku,
          mergedQty,
          item.unitCostCents ?? null,
        );
      }

      return this.readDraftSync()!;
    });
  }

  async removeItem(sku: string): Promise<PoDraftState | null> {
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM po_draft_items WHERE sku = ?", sku);
      this.sql.exec(
        "UPDATE po_draft_meta SET updated_at = ? WHERE id = 1",
        new Date().toISOString(),
      );
      return this.readDraftSync();
    });
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM po_draft_items");
      this.sql.exec("DELETE FROM po_draft_meta");
      return { cleared: true };
    });
  }

  private consumeRateLimit(
    kind: "read" | "write",
    limit: number,
  ): RateLimitResult {
    return this.ctx.storage.transactionSync(() => {
      const nowMs = Date.now();
      const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
      this.sql.exec(
        "DELETE FROM rate_limit_hits WHERE kind = ? AND hit_at_ms < ?",
        kind,
        cutoff,
      );
      const rows = this.sql
        .exec<{ hit_at_ms: number }>(
          "SELECT hit_at_ms FROM rate_limit_hits WHERE kind = ? ORDER BY hit_at_ms ASC",
          kind,
        )
        .toArray();

      if (rows.length >= limit) {
        const oldest = Number(rows[0]!.hit_at_ms);
        const resetMs = oldest + RATE_LIMIT_WINDOW_MS;
        return {
          allowed: false,
          limit,
          currentCount: rows.length,
          retryAfterSeconds: Math.max(1, Math.ceil((resetMs - nowMs) / 1000)),
          resetAt: new Date(resetMs).toISOString(),
        };
      }

      this.sql.exec(
        "INSERT INTO rate_limit_hits (kind, hit_at_ms) VALUES (?, ?)",
        kind,
        nowMs,
      );
      return {
        allowed: true,
        limit,
        currentCount: rows.length + 1,
        retryAfterSeconds: 0,
        resetAt: new Date(nowMs + RATE_LIMIT_WINDOW_MS).toISOString(),
      };
    });
  }

  async consumeReadRateLimit(): Promise<RateLimitResult> {
    const limit = Math.max(
      1,
      Number(this.env.READ_RATE_LIMIT_PER_MINUTE) || MAX_READS_PER_MINUTE,
    );
    return this.consumeRateLimit("read", limit);
  }

  async consumeWriteRateLimit(): Promise<RateLimitResult> {
    const limit = Math.max(
      1,
      Number(this.env.WRITE_RATE_LIMIT_PER_MINUTE) || MAX_WRITES_PER_MINUTE,
    );
    return this.consumeRateLimit("write", limit);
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
      this.sql.exec(
        "DELETE FROM consumed_confirmation_nonces WHERE expires_at_ms <= ?",
        nowMs,
      );
      const existing = this.sql
        .exec<{ nonce: string }>(
          "SELECT nonce FROM consumed_confirmation_nonces WHERE nonce = ?",
          trimmed,
        )
        .toArray();
      if (existing.length > 0) {
        return { consumed: false };
      }
      this.sql.exec(
        "INSERT INTO consumed_confirmation_nonces (nonce, expires_at_ms) VALUES (?, ?)",
        trimmed,
        Math.trunc(expiresAtMs),
      );
      return { consumed: true };
    });
  }
}
