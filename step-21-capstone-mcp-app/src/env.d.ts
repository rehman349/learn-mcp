import type { PurchaseOrderDraft } from "./po-draft-do";
import type { PoWorkflowParams } from "./po-workflow";

declare global {
  namespace Cloudflare {
    interface Env {
      AUTH_DB: D1Database;
      PO_DRAFT: DurableObjectNamespace<PurchaseOrderDraft>;
      PO_APPROVAL_WORKFLOW?: Workflow<PoWorkflowParams>;
      BETTER_AUTH_SECRET: string;
      BETTER_AUTH_URL?: string;
      CONFIRMATION_HMAC_SECRET?: string;
      DATABASE_URL?: string;
      ENVIRONMENT?: string;
      RELEASE_VERSION?: string;
      READ_RATE_LIMIT_PER_MINUTE?: string;
      WRITE_RATE_LIMIT_PER_MINUTE?: string;
    }
  }

  interface Env {
    AUTH_DB: D1Database;
    PO_DRAFT: DurableObjectNamespace<PurchaseOrderDraft>;
    PO_APPROVAL_WORKFLOW?: Workflow<PoWorkflowParams>;
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL?: string;
    CONFIRMATION_HMAC_SECRET?: string;
    DATABASE_URL?: string;
    ENVIRONMENT?: string;
    RELEASE_VERSION?: string;
    READ_RATE_LIMIT_PER_MINUTE?: string;
    WRITE_RATE_LIMIT_PER_MINUTE?: string;
  }
}
