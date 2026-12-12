import type { DomainEventQueueMessage } from "./events";
import type { ImportBatchMessage } from "./imports";
import type { OrgUsage } from "./org-usage";
import type { SalesReportWorkflowParams } from "./reports-workflow";
import type { UserState } from "./user-state";

declare global {
  namespace Cloudflare {
    interface Env {
      AUTH_DB: D1Database;
      TENANT_SETTINGS: KVNamespace;
      USER_STATE: DurableObjectNamespace<UserState>;
      ORG_USAGE: DurableObjectNamespace<OrgUsage>;
      ORDER_IMPORTS_QUEUE?: Queue<ImportBatchMessage>;
      DOMAIN_EVENTS_QUEUE?: Queue<DomainEventQueueMessage>;
      SALES_REPORT_WORKFLOW?: Workflow<SalesReportWorkflowParams>;
      AI?: Ai;
      HYPERDRIVE_SHARED?: Hyperdrive;
      HYPERDRIVE_ENTERPRISE?: Hyperdrive;
      BETTER_AUTH_SECRET: string;
      BETTER_AUTH_URL?: string;
      CONFIRMATION_HMAC_SECRET?: string;
      EMBEDDER_MODE?: string;
      EMBED_ADMIN_TOKEN?: string;
      DATABASE_SHARED_URL?: string;
      DATABASE_ENTERPRISE_URL?: string;
      READ_RATE_LIMIT_PER_MINUTE?: string;
      WRITE_RATE_LIMIT_PER_MINUTE?: string;
      DRAFT_TTL_MS?: string;
      ENVIRONMENT?: string;
      RELEASE_VERSION?: string;
      STRIPE_SECRET_KEY?: string;
      STRIPE_WEBHOOK_SECRET?: string;
      STRIPE_PRICE_PRO?: string;
      STRIPE_PRICE_TEAM?: string;
    }
  }

  interface Env {
    AUTH_DB: D1Database;
    TENANT_SETTINGS: KVNamespace;
    USER_STATE: DurableObjectNamespace<UserState>;
    ORG_USAGE: DurableObjectNamespace<OrgUsage>;
    ORDER_IMPORTS_QUEUE?: Queue<ImportBatchMessage>;
    DOMAIN_EVENTS_QUEUE?: Queue<DomainEventQueueMessage>;
    SALES_REPORT_WORKFLOW?: Workflow<SalesReportWorkflowParams>;
    AI?: Ai;
    HYPERDRIVE_SHARED?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL?: string;
    CONFIRMATION_HMAC_SECRET?: string;
    EMBEDDER_MODE?: string;
    EMBED_ADMIN_TOKEN?: string;
    DATABASE_SHARED_URL?: string;
    DATABASE_ENTERPRISE_URL?: string;
    READ_RATE_LIMIT_PER_MINUTE?: string;
    WRITE_RATE_LIMIT_PER_MINUTE?: string;
    DRAFT_TTL_MS?: string;
    ENVIRONMENT?: string;
    RELEASE_VERSION?: string;
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    STRIPE_PRICE_PRO?: string;
    STRIPE_PRICE_TEAM?: string;
  }
}
