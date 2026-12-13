import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { resolveTenantRunner } from "./db";
import { getPurchaseOrder } from "./inventory";
import { withTraceSpan } from "./observability";
import { isManagerRole, lookupActiveMembership, type TenantContext } from "./tenant";

export const PO_APPROVAL_EVENT_TYPE = "po-approval";
export const PO_DELIVERY_EVENT_TYPE = "delivery-confirmation";

export function resolvePoWorkflowName(environment?: string): string {
  const suffix =
    environment?.trim().toLowerCase() === "staging" ? "staging" : "prod";
  return `po-approval-step-21-${suffix}`;
}

export interface PoWorkflowParams {
  orgId: string;
  poId: string;
  createdByUserId: string;
  requestId: string;
}

export interface PoApprovalEventPayload {
  approved: boolean;
  approverUserId: string;
  approverOrgId: string;
  note?: string;
}

export interface PoDeliveryEventPayload {
  confirmedByUserId: string;
  confirmedByOrgId: string;
  warehouseBin: string;
  expiresInDays: number;
  note?: string;
}

export interface PoWorkflowStepAdapter {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  waitForEvent<T>(
    name: string,
    options: { type: string; timeout?: string },
  ): Promise<{ payload: T }>;
}

let testWorkflowOverride: Workflow<PoWorkflowParams> | null = null;

export function setTestPoWorkflow(
  wf: Workflow<PoWorkflowParams> | null,
): void {
  testWorkflowOverride = wf;
}

export function resolvePoWorkflow(
  binding: Workflow<PoWorkflowParams> | undefined,
): Workflow<PoWorkflowParams> | undefined {
  return testWorkflowOverride ?? binding;
}

export async function executePoApprovalWorkflow(
  event: Pick<WorkflowEvent<PoWorkflowParams>, "payload">,
  step: PoWorkflowStepAdapter,
  workerEnv: Env,
): Promise<{ status: "delivered" | "refused" | "cancelled"; poId: string; reason?: string }> {
  const params = event.payload;
  const runForTenant = resolveTenantRunner(workerEnv);

  const approvalEvent = await step.waitForEvent<PoApprovalEventPayload>(
    "wait-for-manager-approval",
    { type: PO_APPROVAL_EVENT_TYPE, timeout: "7 days" },
  );

  const approvalOutcome = await step.do("verify-manager-and-send-po", async () => {
    return withTraceSpan(
      {
        traceId: params.requestId,
        orgId: params.orgId,
        userId: approvalEvent.payload.approverUserId,
      },
      "workflow.po.approval",
      { poId: params.poId },
      async () => {
        const approver = approvalEvent.payload;
        let refusalReason: string | null = null;

        if (!approver.approved) {
          refusalReason = approver.note?.trim() || "Rejected by manager.";
        } else if (approver.approverOrgId !== params.orgId) {
          refusalReason =
            "Refused: approver organization does not match PO company.";
        } else {
          const liveMembership = await lookupActiveMembership(
            workerEnv.AUTH_DB,
            params.orgId,
            approver.approverUserId,
          );
          if (!liveMembership) {
            refusalReason =
              "Refused: approving user is no longer an active member of this company.";
          } else if (!isManagerRole(liveMembership.role)) {
            refusalReason = `Refused: approving user was demoted to "${liveMembership.role}" and no longer holds manager approval authority.`;
          }
        }

        const tenantCtx: TenantContext = {
          orgId: params.orgId,
          userId: approver.approverUserId,
          orgRole: "admin",
          role: "manager",
        };

        if (refusalReason) {
          await runForTenant(
            tenantCtx,
            async (tx) => {
              await tx.query(
                `UPDATE public.purchase_orders
                 SET status = 'refused', notes = $3
                 WHERE org_id = $1 AND po_id = $2`,
                [params.orgId, params.poId, refusalReason],
              );
            },
            "read_write",
          );
          return { ok: false as const, reason: refusalReason };
        }

        await runForTenant(
          tenantCtx,
          async (tx) => {
            await tx.query(
              `UPDATE public.purchase_orders
               SET status = 'sent', approved_by_user_id = $3
               WHERE org_id = $1 AND po_id = $2 AND status = 'pending_approval'`,
              [params.orgId, params.poId, approver.approverUserId],
            );
          },
          "read_write",
        );
        return { ok: true as const };
      },
    );
  });

  if (!approvalOutcome.ok) {
    return {
      status: "refused",
      poId: params.poId,
      reason: approvalOutcome.reason,
    };
  }

  const deliveryEvent = await step.waitForEvent<PoDeliveryEventPayload>(
    "wait-for-delivery-confirmation",
    { type: PO_DELIVERY_EVENT_TYPE, timeout: "30 days" },
  );

  const deliveryOutcome = await step.do("record-delivered-stock-batches", async () => {
    return withTraceSpan(
      {
        traceId: params.requestId,
        orgId: params.orgId,
        userId: deliveryEvent.payload.confirmedByUserId,
      },
      "workflow.po.delivery",
      { poId: params.poId },
      async () => {
        const deliv = deliveryEvent.payload;
        if (deliv.confirmedByOrgId !== params.orgId) {
          return {
            ok: false as const,
            reason: "Refused: delivery confirmer belongs to another company.",
          };
        }
        const liveMember = await lookupActiveMembership(
          workerEnv.AUTH_DB,
          params.orgId,
          deliv.confirmedByUserId,
        );
        if (!liveMember) {
          return {
            ok: false as const,
            reason:
              "Refused: user confirming delivery is no longer an active member of this company.",
          };
        }

        const tenantCtx: TenantContext = {
          orgId: params.orgId,
          userId: deliv.confirmedByUserId,
          orgRole: liveMember.orgRole,
          role: liveMember.role,
        };

        const expiresOn = new Date(
          Date.now() + Math.max(1, deliv.expiresInDays) * 86_400_000,
        )
          .toISOString()
          .slice(0, 10);

        let deliveryRefusal: string | null = null;
        await runForTenant(
          tenantCtx,
          async (tx) => {
            const currentPo = await getPurchaseOrder(tx, tenantCtx, params.poId);
            if (currentPo.status === "delivered") {
              return;
            }
            if (
              currentPo.status === "cancelled" ||
              currentPo.status === "refused"
            ) {
              deliveryRefusal = `Refused: PO ${params.poId} is "${currentPo.status}" and cannot be received.`;
              return;
            }
            const itemsRes = await tx.query<{
              sku: string;
              quantity: number;
            }>(
              `SELECT sku, quantity FROM public.purchase_order_items WHERE org_id = $1 AND po_id = $2`,
              [params.orgId, params.poId],
            );
            for (const item of itemsRes.rows) {
              const batchId = `BAT-${params.poId.slice(-6)}-${item.sku.replace(/[^A-Z0-9]/gi, "").slice(0, 8)}`;
              const movementId = `MOV-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
              await tx.query(
                `INSERT INTO public.stock_batches (org_id, batch_id, sku, quantity_on_hand, expires_on, warehouse_bin)
                 VALUES ($1, $2, $3, $4, $5::date, $6)
                 ON CONFLICT (org_id, batch_id) DO UPDATE SET
                   quantity_on_hand = public.stock_batches.quantity_on_hand + EXCLUDED.quantity_on_hand`,
                [
                  params.orgId,
                  batchId,
                  item.sku,
                  Number(item.quantity),
                  expiresOn,
                  deliv.warehouseBin,
                ],
              );
              await tx.query(
                `INSERT INTO public.stock_movements (org_id, movement_id, sku, batch_id, movement_type, quantity_delta, actor_user_id, note)
                 VALUES ($1, $2, $3, $4, 'receipt', $5, $6, $7)`,
                [
                  params.orgId,
                  movementId,
                  item.sku,
                  batchId,
                  Number(item.quantity),
                  deliv.confirmedByUserId,
                  deliv.note?.trim() || `Received from ${params.poId}`,
                ],
              );
            }
            await tx.query(
              `UPDATE public.purchase_orders
               SET status = 'delivered', delivered_at = NOW()
               WHERE org_id = $1 AND po_id = $2`,
              [params.orgId, params.poId],
            );
          },
          "read_write",
        );

        if (deliveryRefusal) {
          return { ok: false as const, reason: deliveryRefusal };
        }
        return { ok: true as const };
      },
    );
  });

  if (!deliveryOutcome.ok) {
    return {
      status: "refused",
      poId: params.poId,
      reason: deliveryOutcome.reason,
    };
  }
  return { status: "delivered", poId: params.poId };
}

export class PoApprovalWorkflow extends WorkflowEntrypoint<
  Env,
  PoWorkflowParams
> {
  async run(
    event: WorkflowEvent<PoWorkflowParams>,
    step: WorkflowStep,
  ): Promise<{ status: "delivered" | "refused" | "cancelled"; poId: string; reason?: string }> {
    return executePoApprovalWorkflow(
      event,
      step as unknown as PoWorkflowStepAdapter,
      this.env,
    );
  }
}
