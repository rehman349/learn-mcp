import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ToolValidationError,
  lookupTenantRouting,
  resolveTenantDbConnections,
  resolveTenantRunner,
  type SqlExecutor,
} from "./db";
import { getCurrentTraceId, runWithTraceContext, withTraceSpan } from "./observability";
import {
  createTenantEnvelope,
  lookupActiveMembership,
  validateTenantEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import { getUserStateStub, type UserState } from "./user-state";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const DOMAIN_EVENTS_QUEUE_NAME = "domain-events-step-18-prod";
export const DOMAIN_EVENTS_DLQ_NAME = "domain-events-step-18-prod-dlq";

export function resolveDomainEventsQueueNames(environment?: string): {
  queue: string;
  dlq: string;
} {
  const suffix = environment?.trim().toLowerCase() === "staging" ? "staging" : "prod";
  return {
    queue: `domain-events-step-18-${suffix}`,
    dlq: `domain-events-step-18-${suffix}-dlq`,
  };
}
export const DOMAIN_EVENT_TYPES = [
  "order.created",
  "sales.threshold_reached",
] as const;
export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];

export const EVENT_DELIVERY_MODES = ["poll", "push", "webhook"] as const;
export type EventDeliveryMode = (typeof EVENT_DELIVERY_MODES)[number];

export const DEFAULT_RECENT_EVENTS_LIMIT = 20;
export const MAX_RECENT_EVENTS_LIMIT = 50;
export const MAX_WEBHOOK_URL_LENGTH = 2048;

const EVENT_ID_PATTERN = /^evt_[a-zA-Z0-9_-]{8,80}$/;
const SUBSCRIPTION_ID_PATTERN = /^sub_[a-zA-Z0-9_-]{8,80}$/;
const MONTH_PATTERN = /^\d{4}-\d{2}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export interface OrderCreatedPayload {
  orderId: string;
  total: number;
  currency: string;
  customerName: string;
}

export interface SalesThresholdReachedPayload {
  month: string;
  total: number;
  threshold: number;
  currency: string;
}

export interface OrderCreatedEvent {
  eventId: string;
  eventType: "order.created";
  occurredAt: string;
  payload: OrderCreatedPayload;
}

export interface SalesThresholdReachedEvent {
  eventId: string;
  eventType: "sales.threshold_reached";
  occurredAt: string;
  payload: SalesThresholdReachedPayload;
}

export type DomainEvent = OrderCreatedEvent | SalesThresholdReachedEvent;

export interface DomainEventQueueMessage extends TenantEnvelope {
  eventId: string;
  event: DomainEvent;
}

export interface EventSubscriptionRecord {
  subscriptionId: string;
  eventTypes: DomainEventType[];
  deliveryMode: EventDeliveryMode;
  webhookUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveredEventRecord {
  eventId: string;
  eventType: DomainEventType;
  occurredAt: string;
  payload: OrderCreatedPayload | SalesThresholdReachedPayload;
  deliveredAt: string;
  acknowledgedAt: string | null;
}

export interface ReactiveActionHint {
  toolName: string;
  widgetName: string | null;
  summary: string;
  suggestedArguments: Record<string, string | number>;
}

export interface StoredDomainEvent {
  eventId: string;
  eventType: DomainEventType;
  actorUserId: string;
  occurredAt: string;
  payload: OrderCreatedPayload | SalesThresholdReachedPayload;
  suggestedAction: ReactiveActionHint;
}

export interface EventsBatchProcessSummary {
  acked: number;
  retried: number;
  ignored: number;
  persisted: number;
  delivered: number;
  duplicatesIgnored: number;
  webhooksSent: number;
  webhooksFailed: number;
}

export interface EventsExtensionDependencies {
  authDb: D1Database;
  userState: DurableObjectStub<UserState>;
  tenant: TenantContext;
}

interface DomainEventDbRow extends Record<string, unknown> {
  event_id: string;
  event_type: string;
  actor_user_id: string;
  payload_json: unknown;
  created_at: string | Date;
}

interface MemberUserRow {
  userId: string;
}

const orderCreatedPayloadSchema = z
  .object({
    orderId: z.string().trim().min(1).max(80),
    total: z.number().finite().nonnegative(),
    currency: z.string().regex(CURRENCY_PATTERN),
    customerName: z.string().trim().min(1).max(160),
  })
  .strict();

const salesThresholdPayloadSchema = z
  .object({
    month: z.string().regex(MONTH_PATTERN),
    total: z.number().finite().nonnegative(),
    threshold: z.number().finite().positive(),
    currency: z.string().regex(CURRENCY_PATTERN),
  })
  .strict();

const orderCreatedEventSchema = z
  .object({
    eventId: z.string().regex(EVENT_ID_PATTERN),
    eventType: z.literal("order.created"),
    occurredAt: z.string().min(10).max(64),
    payload: orderCreatedPayloadSchema,
  })
  .strict();

const salesThresholdEventSchema = z
  .object({
    eventId: z.string().regex(EVENT_ID_PATTERN),
    eventType: z.literal("sales.threshold_reached"),
    occurredAt: z.string().min(10).max(64),
    payload: salesThresholdPayloadSchema,
  })
  .strict();

const domainEventSchema = z.discriminatedUnion("eventType", [
  orderCreatedEventSchema,
  salesThresholdEventSchema,
]);

const domainEventTypeSchema = z.enum(DOMAIN_EVENT_TYPES);
const eventDeliveryModeSchema = z.enum(EVENT_DELIVERY_MODES);

const subscribeEventsParamsSchema = z
  .object({
    eventTypes: z.array(domainEventTypeSchema).min(1).max(10),
    deliveryMode: eventDeliveryModeSchema.optional(),
    webhookUrl: z.string().trim().min(1).max(MAX_WEBHOOK_URL_LENGTH).optional(),
  })
  .strict();

const unsubscribeEventsParamsSchema = z
  .object({
    subscriptionId: z.string().trim().regex(SUBSCRIPTION_ID_PATTERN, "Invalid subscriptionId."),
  })
  .strict();

const listEventsParamsSchema = z.object({}).strict().optional();

const pollEventsParamsSchema = z
  .object({
    limit: z.number().int().min(1).max(MAX_RECENT_EVENTS_LIMIT).optional(),
    eventType: domainEventTypeSchema.optional(),
    acknowledge: z.boolean().optional(),
    includeAcknowledged: z.boolean().optional(),
  })
  .strict()
  .optional();

let testDomainEventsQueue: Queue<DomainEventQueueMessage> | null = null;
let testWebhookFetch: typeof fetch | null = null;

export function setTestDomainEventsQueue(
  queue: Queue<DomainEventQueueMessage> | null,
): void {
  testDomainEventsQueue = queue;
}

export function resolveDomainEventsQueue(
  binding: Queue<DomainEventQueueMessage> | undefined,
): Queue<DomainEventQueueMessage> | undefined {
  return testDomainEventsQueue ?? binding;
}

export function setTestWebhookFetch(fetcher: typeof fetch | null): void {
  testWebhookFetch = fetcher;
}

export function generateEventId(): string {
  return `evt_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function generateSubscriptionId(): string {
  return `sub_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function buildThresholdKey(month: string, threshold: number): string {
  return `${month}:${Number(threshold.toFixed(2))}`;
}

function roundMoney(value: number): number {
  return Number(value.toFixed(2));
}

export function buildOrderCreatedEvent(input: {
  orderId: string;
  total: number;
  currency: string;
  customerName: string;
  eventId?: string;
  occurredAt?: string;
}): OrderCreatedEvent {
  return {
    eventId: input.eventId ?? generateEventId(),
    eventType: "order.created",
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    payload: {
      orderId: input.orderId.trim(),
      total: roundMoney(input.total),
      currency: input.currency.trim().toUpperCase(),
      customerName: input.customerName.trim(),
    },
  };
}

export function buildSalesThresholdReachedEvent(input: {
  month: string;
  total: number;
  threshold: number;
  currency: string;
  eventId?: string;
  occurredAt?: string;
}): SalesThresholdReachedEvent {
  return {
    eventId: input.eventId ?? generateEventId(),
    eventType: "sales.threshold_reached",
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    payload: {
      month: input.month.trim(),
      total: roundMoney(input.total),
      threshold: roundMoney(input.threshold),
      currency: input.currency.trim().toUpperCase(),
    },
  };
}

export function buildReactiveActionHint(
  event: Pick<DomainEvent, "eventType" | "payload">,
): ReactiveActionHint {
  if (event.eventType === "sales.threshold_reached") {
    const payload = event.payload as SalesThresholdReachedPayload;
    const year = Number.parseInt(payload.month.slice(0, 4), 10) || 2025;
    return {
      toolName: "generate_sales_report",
      widgetName: "SalesChart",
      summary: `Monthly threshold reached for ${payload.month} (${payload.currency} ${payload.total.toFixed(2)} >= ${payload.currency} ${payload.threshold.toFixed(2)}). Start generate_sales_report for year ${year} or call get_sales_summary with groupBy="month" to render the SalesChart widget.`,
      suggestedArguments: {
        year,
        months: 12,
      },
    };
  }

  const payload = event.payload as OrderCreatedPayload;
  return {
    toolName: "list_orders",
    widgetName: "OrdersTable",
    summary: `New order ${payload.orderId} (${payload.currency} ${payload.total.toFixed(2)} for ${payload.customerName}). Call list_orders to open the OrdersTable widget or get_order for line-item details.`,
    suggestedArguments: {
      limit: 10,
    },
  };
}

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  if (/^\d+$/.test(hostname)) {
    const num = Number(hostname);
    if (!Number.isInteger(num) || num < 0 || num > 0xffffffff) {
      return null;
    }
    return [
      (num >>> 24) & 0xff,
      (num >>> 16) & 0xff,
      (num >>> 8) & 0xff,
      num & 0xff,
    ];
  }

  if (/^0x[0-9a-f]+$/i.test(hostname)) {
    const num = Number.parseInt(hostname, 16);
    if (!Number.isInteger(num) || num < 0 || num > 0xffffffff) {
      return null;
    }
    return [
      (num >>> 24) & 0xff,
      (num >>> 16) & 0xff,
      (num >>> 8) & 0xff,
      num & 0xff,
    ];
  }

  const parts = hostname.split(".");
  if (parts.length !== 4) {
    return null;
  }

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0x[0-9a-f]+|\d+)$/i.test(part)) {
      return null;
    }
    let value: number;
    if (/^0x/i.test(part)) {
      value = Number.parseInt(part, 16);
    } else if (part.length > 1 && part.startsWith("0")) {
      value = Number.parseInt(part, 8);
    } else {
      value = Number.parseInt(part, 10);
    }
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrReservedIpv4(
  octets: [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 0 && (c === 0 || c === 2)) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  if (a === 198 && b === 51 && c === 100) {
    return true;
  }
  if (a === 203 && b === 0 && c === 113) {
    return true;
  }
  if (a >= 224) {
    return true;
  }
  return false;
}

export function validateWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new ToolValidationError(
      `webhookUrl must be a non-empty HTTPS URL up to ${MAX_WEBHOOK_URL_LENGTH} characters.`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ToolValidationError("webhookUrl must be a valid HTTPS URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new ToolValidationError("webhookUrl must use the https:// scheme.");
  }

  if (parsed.username || parsed.password) {
    throw new ToolValidationError(
      "webhookUrl must not include embedded credentials.",
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname) {
    throw new ToolValidationError("webhookUrl must specify a public hostname.");
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa") ||
    hostname === "metadata" ||
    hostname === "metadata.google.internal"
  ) {
    throw new ToolValidationError(
      "webhookUrl must not target localhost, link-local, or internal hostnames.",
    );
  }

  if (hostname.startsWith("[") || hostname.includes(":")) {
    throw new ToolValidationError(
      "webhookUrl must use a public DNS hostname or public IPv4 address (IPv6 literals are not allowed).",
    );
  }

  const ipv4 = parseIpv4Octets(hostname);
  if (ipv4) {
    if (isPrivateOrReservedIpv4(ipv4)) {
      throw new ToolValidationError(
        "webhookUrl must not target private, loopback, link-local, or reserved IP addresses.",
      );
    }
    return parsed.toString();
  }

  if (!hostname.includes(".") || !/^[a-z0-9.-]+$/.test(hostname)) {
    throw new ToolValidationError(
      "webhookUrl must specify a valid public hostname.",
    );
  }

  return parsed.toString();
}

export async function publishOrderDomainEvents(deps: {
  queue: Queue<DomainEventQueueMessage> | undefined;
  userState: DurableObjectStub<UserState>;
  tenant: TenantContext;
  order: {
    orderId: string;
    orderDate: string;
    status: "pending" | "completed";
    orderTotal: number;
    customerName: string;
    monthlyCompletedRevenue: number | null;
  };
  currency: string;
  salesThreshold: number;
}): Promise<{ publishedEventIds: string[]; thresholdEventId: string | null }> {
  const publishedEventIds: string[] = [];
  let thresholdEventId: string | null = null;
  const traceId = getCurrentTraceId();
  const envelope = createTenantEnvelope(deps.tenant, traceId);

  const orderEvent = buildOrderCreatedEvent({
    orderId: deps.order.orderId,
    total: deps.order.orderTotal,
    currency: deps.currency,
    customerName: deps.order.customerName,
  });

  if (deps.queue) {
    await withTraceSpan(
      {
        traceId: envelope.requestId,
        orgId: deps.tenant.orgId,
        userId: deps.tenant.userId,
      },
      "queue.produce",
      {
        queue: DOMAIN_EVENTS_QUEUE_NAME,
        eventId: orderEvent.eventId,
        eventType: orderEvent.eventType,
      },
      () =>
        deps.queue!.send({
          ...envelope,
          eventId: orderEvent.eventId,
          event: orderEvent,
        }),
    );
    publishedEventIds.push(orderEvent.eventId);
  }

  if (
    deps.order.status === "completed" &&
    deps.order.monthlyCompletedRevenue !== null &&
    deps.salesThreshold > 0 &&
    deps.order.monthlyCompletedRevenue >= deps.salesThreshold
  ) {
    const month = deps.order.orderDate.slice(0, 7);
    const candidateEventId = generateEventId();
    const claim = await deps.userState.claimThresholdAlert(
      month,
      deps.salesThreshold,
      deps.order.monthlyCompletedRevenue,
      candidateEventId,
    );

    if (claim.claimed) {
      const thresholdEvent = buildSalesThresholdReachedEvent({
        eventId: candidateEventId,
        month,
        total: deps.order.monthlyCompletedRevenue,
        threshold: deps.salesThreshold,
        currency: deps.currency,
      });
      thresholdEventId = thresholdEvent.eventId;
      if (deps.queue) {
        await withTraceSpan(
          {
            traceId: envelope.requestId,
            orgId: deps.tenant.orgId,
            userId: deps.tenant.userId,
          },
          "queue.produce",
          {
            queue: DOMAIN_EVENTS_QUEUE_NAME,
            eventId: thresholdEvent.eventId,
            eventType: thresholdEvent.eventType,
          },
          () =>
            deps.queue!.send({
              ...envelope,
              eventId: thresholdEvent.eventId,
              event: thresholdEvent,
            }),
        );
        publishedEventIds.push(thresholdEvent.eventId);
      }
    }
  }

  return { publishedEventIds, thresholdEventId };
}

function parseIncomingQueueMessage(
  raw: unknown,
): DomainEventQueueMessage | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  try {
    const envelope = validateTenantEnvelope(candidate);
    const parsedEvent = domainEventSchema.safeParse(candidate.event);
    if (!parsedEvent.success) {
      return null;
    }
    const eventId =
      typeof candidate.eventId === "string" ? candidate.eventId.trim() : "";
    if (!EVENT_ID_PATTERN.test(eventId) || eventId !== parsedEvent.data.eventId) {
      return null;
    }
    return {
      ...envelope,
      eventId,
      event: parsedEvent.data,
    };
  } catch {
    return null;
  }
}

export async function handleDomainEventsQueueBatch(
  batch: MessageBatch<DomainEventQueueMessage>,
  workerEnv: Env,
): Promise<EventsBatchProcessSummary> {
  const summary: EventsBatchProcessSummary = {
    acked: 0,
    retried: 0,
    ignored: 0,
    persisted: 0,
    delivered: 0,
    duplicatesIgnored: 0,
    webhooksSent: 0,
    webhooksFailed: 0,
  };

  const dbConnections = resolveTenantDbConnections(workerEnv);
  const runForTenant = resolveTenantRunner(dbConnections);
  const webhookFetcher = testWebhookFetch ?? fetch;

  for (const message of batch.messages) {
    const parsed = parseIncomingQueueMessage(message.body);
    if (!parsed) {
      message.ack();
      summary.acked += 1;
      summary.ignored += 1;
      continue;
    }

    try {
      await runWithTraceContext(
        {
          traceId: parsed.requestId,
          orgId: parsed.orgId,
          userId: parsed.userId,
        },
        () =>
          withTraceSpan(
            {
              traceId: parsed.requestId,
              orgId: parsed.orgId,
              userId: parsed.userId,
            },
            "queue.consume",
            {
              queue: batch.queue,
              messageId: message.id,
              eventId: parsed.event.eventId,
              eventType: parsed.event.eventType,
            },
            async () => {
              const actorMembership = await lookupActiveMembership(
                workerEnv.AUTH_DB,
                parsed.orgId,
                parsed.userId,
              );
              if (!actorMembership) {
                message.ack();
                summary.acked += 1;
                summary.ignored += 1;
                return;
              }

              const routing = await lookupTenantRouting(
                dbConnections,
                parsed.orgId,
                parsed.userId,
              );

              const tenantCtx: TenantContext = {
                orgId: parsed.orgId,
                userId: parsed.userId,
                role: actorMembership.role,
                tier: routing.tier,
                databaseBindingName: routing.databaseBindingName,
              };

              const inserted = await runForTenant(
                tenantCtx,
                async (tx) => {
                  const res = await tx.query<{ event_id: string }>(
                    `INSERT INTO public.domain_events (
                       org_id,
                       event_id,
                       event_type,
                       actor_user_id,
                       payload_json,
                       created_at
                     )
                     VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
                     ON CONFLICT (org_id, event_id) DO NOTHING
                     RETURNING event_id`,
                    [
                      tenantCtx.orgId,
                      parsed.event.eventId,
                      parsed.event.eventType,
                      tenantCtx.userId,
                      JSON.stringify(parsed.event.payload),
                      parsed.event.occurredAt,
                    ],
                  );
                  return res.rows.length > 0;
                },
                "read_write",
              );

              if (inserted) {
                summary.persisted += 1;
              }

              const membersResult = await workerEnv.AUTH_DB.prepare(
                'SELECT "userId" FROM "member" WHERE "organizationId" = ?',
              )
                .bind(parsed.orgId)
                .all<MemberUserRow>();

              const memberUserIds = Array.from(
                new Set(
                  (membersResult.results ?? [])
                    .map((row) => row.userId)
                    .filter((id) => typeof id === "string" && id.length > 0),
                ),
              );

              for (const subscriberUserId of memberUserIds) {
                const stub = getUserStateStub(workerEnv, {
                  orgId: parsed.orgId,
                  userId: subscriberUserId,
                });
                const delivery = await stub.deliverEvent(parsed.event);
                if (delivery.duplicate) {
                  summary.duplicatesIgnored += 1;
                  continue;
                }
                if (!delivery.delivered) {
                  continue;
                }

                summary.delivered += 1;
                for (const rawWebhookUrl of delivery.webhooks) {
                  try {
                    const safeUrl = validateWebhookUrl(rawWebhookUrl);
                    const resp = await webhookFetcher(safeUrl, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                        "X-Stockroom-Event-Id": parsed.event.eventId,
                        "X-Stockroom-Event-Type": parsed.event.eventType,
                      },
                      body: JSON.stringify({
                        eventId: parsed.event.eventId,
                        eventType: parsed.event.eventType,
                        occurredAt: parsed.event.occurredAt,
                        payload: parsed.event.payload,
                      }),
                    });
                    if (resp.ok) {
                      summary.webhooksSent += 1;
                    } else {
                      summary.webhooksFailed += 1;
                    }
                  } catch {
                    summary.webhooksFailed += 1;
                  }
                }
              }

              message.ack();
              summary.acked += 1;
            },
          ),
      );
    } catch {
      message.retry();
      summary.retried += 1;
    }
  }

  return summary;
}

function parseDbEventRow(row: DomainEventDbRow): StoredDomainEvent | null {
  const rawPayload =
    typeof row.payload_json === "string"
      ? (JSON.parse(row.payload_json) as unknown)
      : row.payload_json;
  const occurredAt =
    row.created_at instanceof Date
      ? row.created_at.toISOString()
      : String(row.created_at);

  if (row.event_type === "order.created") {
    const parsed = orderCreatedPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return null;
    }
    return {
      eventId: row.event_id,
      eventType: "order.created",
      actorUserId: row.actor_user_id,
      occurredAt,
      payload: parsed.data,
      suggestedAction: buildReactiveActionHint({
        eventType: "order.created",
        payload: parsed.data,
      }),
    };
  }

  if (row.event_type === "sales.threshold_reached") {
    const parsed = salesThresholdPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return null;
    }
    return {
      eventId: row.event_id,
      eventType: "sales.threshold_reached",
      actorUserId: row.actor_user_id,
      occurredAt,
      payload: parsed.data,
      suggestedAction: buildReactiveActionHint({
        eventType: "sales.threshold_reached",
        payload: parsed.data,
      }),
    };
  }

  return null;
}

export async function listRecentDomainEvents(
  tx: SqlExecutor,
  ctx: TenantContext,
  input: { eventType?: DomainEventType; limit?: number } = {},
): Promise<StoredDomainEvent[]> {
  const safeLimit = Math.min(
    MAX_RECENT_EVENTS_LIMIT,
    Math.max(1, input.limit ?? DEFAULT_RECENT_EVENTS_LIMIT),
  );

  const sql = input.eventType
    ? `SELECT event_id, event_type, actor_user_id, payload_json, created_at
       FROM public.domain_events
       WHERE org_id = $1 AND event_type = $2
       ORDER BY created_at DESC, event_id DESC
       LIMIT $3`
    : `SELECT event_id, event_type, actor_user_id, payload_json, created_at
       FROM public.domain_events
       WHERE org_id = $1
       ORDER BY created_at DESC, event_id DESC
       LIMIT $2`;

  const params = input.eventType
    ? [ctx.orgId, input.eventType, safeLimit]
    : [ctx.orgId, safeLimit];

  const res = await tx.query<DomainEventDbRow>(sql, params);
  const events: StoredDomainEvent[] = [];
  for (const row of res.rows) {
    const parsed = parseDbEventRow(row);
    if (parsed) {
      events.push(parsed);
    }
  }
  return events;
}

async function assertActiveMemberOrThrow(
  deps: EventsExtensionDependencies,
): Promise<void> {
  const membership = await lookupActiveMembership(
    deps.authDb,
    deps.tenant.orgId,
    deps.tenant.userId,
  );
  if (!membership) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Forbidden (403): You are no longer an active member of this company.",
    );
  }
}

export function attachEventsExtension(
  mcp: McpServer,
  deps: EventsExtensionDependencies,
): void {
  const lowLevel = mcp.server;

  lowLevel.registerCapabilities({
    extensions: {
      [EVENTS_EXTENSION_ID]: {
        subscribe: true,
        unsubscribe: true,
        list: true,
        poll: true,
        deliveryModes: [...EVENT_DELIVERY_MODES],
        eventTypes: [...DOMAIN_EVENT_TYPES],
      },
    },
  });

  lowLevel.setRequestHandler(
    "events/subscribe",
    { params: subscribeEventsParamsSchema },
    async (params): Promise<Record<string, unknown>> => {
      await assertActiveMemberOrThrow(deps);
      const deliveryMode: EventDeliveryMode = params.deliveryMode ?? "poll";
      const uniqueEventTypes = Array.from(new Set(params.eventTypes));

      let validatedWebhookUrl: string | null = null;
      if (deliveryMode === "webhook") {
        if (!params.webhookUrl) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            "webhookUrl is required when deliveryMode is 'webhook'.",
          );
        }
        try {
          validatedWebhookUrl = validateWebhookUrl(params.webhookUrl);
        } catch (error) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            error instanceof Error ? error.message : "Invalid webhookUrl.",
          );
        }
      } else if (params.webhookUrl !== undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "webhookUrl may only be provided when deliveryMode is 'webhook'.",
        );
      }

      const subscription = await deps.userState.subscribeEvents({
        subscriptionId: generateSubscriptionId(),
        eventTypes: uniqueEventTypes,
        deliveryMode,
        webhookUrl: validatedWebhookUrl,
      });

      return {
        subscription,
        cacheScope: "private",
      };
    },
  );

  lowLevel.setRequestHandler(
    "events/unsubscribe",
    { params: unsubscribeEventsParamsSchema },
    async (params): Promise<Record<string, unknown>> => {
      await assertActiveMemberOrThrow(deps);
      const result = await deps.userState.unsubscribeEvents(
        params.subscriptionId,
      );
      return {
        ...result,
        cacheScope: "private",
      };
    },
  );

  lowLevel.setRequestHandler(
    "events/list",
    { params: listEventsParamsSchema },
    async (): Promise<Record<string, unknown>> => {
      await assertActiveMemberOrThrow(deps);
      const subscriptions = await deps.userState.listEventSubscriptions();
      return {
        subscriptions,
        availableEventTypes: [...DOMAIN_EVENT_TYPES],
        supportedDeliveryModes: [...EVENT_DELIVERY_MODES],
        cacheScope: "private",
      };
    },
  );

  lowLevel.setRequestHandler(
    "events/poll",
    { params: pollEventsParamsSchema },
    async (params): Promise<Record<string, unknown>> => {
      await assertActiveMemberOrThrow(deps);
      const result = await deps.userState.pollDeliveredEvents({
        limit: params?.limit,
        eventType: params?.eventType,
        acknowledge: params?.acknowledge,
        includeAcknowledged: params?.includeAcknowledged,
      });
      const eventsWithHints = result.events.map((ev) => ({
        ...ev,
        suggestedAction: buildReactiveActionHint({
          eventType: ev.eventType,
          payload: ev.payload,
        }),
      }));
      return {
        events: eventsWithHints,
        count: eventsWithHints.length,
        hasMore: result.hasMore,
        cacheScope: "private",
      };
    },
  );
}
