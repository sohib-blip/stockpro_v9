import { NextResponse } from "next/server";
import { z } from "zod";
import { getApiIdentity } from "@/lib/api-identity";
import { supabaseService } from "@/lib/auth";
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
import { readJsonBodyWithinLimit } from "@/lib/security/request-budget";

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

export async function POST(req: Request) {
  try {
    const parsed = schema.safeParse(
      await readJsonBodyWithinLimit(req, 1_600_000).catch(() => null)
    );
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: "Invalid dispatch confirmation." },
        { status: 400 }
      );
    }

    let preview;
    try {
      preview = verifyDispatchPreviewToken(parsed.data.preview_token);
    } catch (error) {
      return NextResponse.json(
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

    const identity = getApiIdentity(req);
    const heldBy = await dispatchPlanHeldByOther(supabaseService(), identity);
    if (heldBy) {
      return NextResponse.json(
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
      parsed.data.selections,
      packagingRules
    );
    if (plan.blockers.length > 0) {
      return NextResponse.json(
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
    const { data, error } = await supabaseService().rpc(
      "confirm_dispatch_batch",
      {
        p_operation_id: parsed.data.operation_id,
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
      return NextResponse.json(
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
      await confirmDispatchPlan(supabaseService(), identity, preview.sourceHash).catch(
        (planError) => console.error("DISPATCH PLAN CONFIRM ERROR", planError)
      );
    }
    return NextResponse.json(data);
  } catch (error) {
    console.error("DISPATCH CONFIRM ERROR", error);
    return NextResponse.json(
      { ok: false, error: "Daily dispatch confirmation failed." },
      { status: 500 }
    );
  }
}
