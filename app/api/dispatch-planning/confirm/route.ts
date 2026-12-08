import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { applyDispatchPackagingSelections } from "@/lib/dispatch-planning";
import { dispatchCompositionKey } from "@/lib/dispatch-learning";
import { hiddenErrorMessage } from "@/lib/api-error";
import {
  DispatchPreviewError,
  verifyDispatchPreviewToken,
} from "@/lib/dispatch-preview-token";
import {
  loadDispatchPackagingOptions,
  loadDispatchPackagingRules,
} from "@/app/api/dispatch-planning/_server";
import {
  confirmDispatchPlan,
  dispatchPlanHeldByOther,
} from "@/app/api/dispatch-planning/plan/_plan";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  operation_id: z.string().uuid(),
  preview_token: z.string().min(50).max(1_500_000),
  selections: z
    .array(
      z.object({
        orderId: z.string().trim().min(1).max(500),
        packagingTypeId: z.string().uuid(),
        quantity: z.number().int().min(1).max(1_000_000),
        source: z.enum(["calculated", "learned", "manual"]).optional(),
        learningCount: z.number().int().min(1).max(1_000_000).optional(),
      })
    )
    // Several entries for one order = several packages for that order.
    .max(10000)
    .default([]),
});

// Dispatch Planning: deduct the previewed packaging (signed preview token).
export const POST = apiRoute(
  {
    access: ["can_outbound"],
    body: schema,
    maxBytes: 1_600_000,
    invalid: "Invalid dispatch confirmation.",
    failure: "Daily dispatch confirmation failed.",
  },
  async ({ body, identity, db }) => {
    let preview;
    try {
      preview = verifyDispatchPreviewToken(body.preview_token);
    } catch (error) {
      return Response.json(
        {
          ok: false,
          error:
            error instanceof DispatchPreviewError
              ? error.message
              : hiddenErrorMessage(
                "DISPATCH PREVIEW TOKEN ERROR",
                error,
                "Invalid dispatch preview."
              ),
        },
        { status: 400 }
      );
    }

    const heldBy = await dispatchPlanHeldByOther(db, identity);
    if (heldBy) {
      return Response.json(
        {
          ok: false,
          code: "DISPATCH_PLAN_LOCKED",
          error: `${heldBy.plannerEmail} is doing today's dispatch planning. Only that person can confirm the deduction.`,
        },
        { status: 409 }
      );
    }

    const [packages, packagingRules] = await Promise.all([
      loadDispatchPackagingOptions(),
      loadDispatchPackagingRules(),
    ]);
    const plan = applyDispatchPackagingSelections(
      preview.orders,
      packages,
      body.selections,
      packagingRules
    );
    if (plan.blockers.length > 0) {
      return Response.json(
        {
          ok: false,
          error: "Packaging stock changed or a recommendation is no longer valid. Preview again.",
          blockers: plan.blockers,
        },
        { status: 409 }
      );
    }

    const ordersWithComposition = plan.orders.map((order) => ({
      ...order,
      compositionKey: dispatchCompositionKey(order),
    }));
    const { data, error } = await db.rpc(
      "confirm_dispatch_batch",
      {
        p_operation_id: body.operation_id,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_source_sha256: preview.sourceHash,
        p_source_filename: preview.sourceFilename,
        p_source_generated_at: preview.sourceGeneratedAt,
        p_orders: ordersWithComposition,
        p_package_usage: plan.packageUsage,
      }
    );

    if (error) {
      return Response.json(
        {
          ok: false,
          error: inventoryCommandErrorMessage(
            error,
            "Daily dispatch confirmation failed."
          ),
        },
        { status: inventoryCommandErrorStatus(error) }
      );
    }
    if ((data as { ok?: boolean } | null)?.ok) {
      // The deduction is done: today's planner lock ends, the assignments
      // stay so everyone can still print their vehicle labels today.
      await confirmDispatchPlan(db, identity, preview.sourceHash).catch(
        (planError) => console.error("DISPATCH PLAN CONFIRM ERROR", planError)
      );
    }
    return Response.json(data);
  }
);
