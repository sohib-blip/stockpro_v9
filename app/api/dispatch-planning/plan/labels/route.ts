import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  dispatchLabelsForAssignee,
  vehicleLabelsFilename,
} from "@/lib/dispatch-assignments";
import { createDispatchVehicleLabelsDocx } from "@/lib/dispatch-vehicle-labels";
import {
  loadDispatchPlanAssignments,
  loadDispatchPlanById,
} from "@/app/api/dispatch-planning/plan/_plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const MAX_DOCX_BYTES = 8 * 1024 * 1024;

// Word vehicle registration labels (L4731 sheet) for the orders assigned to
// one person, by default the signed-in person, or for every order of the
// planning with scope=all.
// No assignee means the signed-in user's own orders.
const labelsQuerySchema = z.object({
  plan_id: z.string().uuid(),
  scope: z.string().optional(),
  assignee_id: z.preprocess((value) => value || undefined, z.string().uuid().optional()),
});

// Dispatch Planning: vehicle labels of the orders assigned to someone (or all).
export const GET = apiRoute(
  {
    access: ["can_outbound"],
    query: labelsQuerySchema,
    invalid: "Invalid vehicle label request.",
    workload: "dispatchLabels",
    failure: "Vehicle label generation failed.",
  },
  async ({ query, identity, db }) => {
    const allOrders = query.scope === "all";
    const assigneeId = query.assignee_id ?? identity.userId;
    const plan = await loadDispatchPlanById(db, query.plan_id);
    if (!plan || plan.status === "REPLACED") {
      return Response.json(
        { ok: false, error: "This dispatch planning no longer exists." },
        { status: 404 }
      );
    }
    const assignments = await loadDispatchPlanAssignments(db, plan.id);
    const labels = allOrders
      ? plan.labels || []
      : dispatchLabelsForAssignee(plan.labels || [], assignments, assigneeId);
    if (labels.length === 0) {
      return Response.json(
        {
          ok: false,
          error: allOrders
            ? "No vehicle labels: this planning has no device order."
            : "No vehicle labels: no device order is assigned to this person.",
        },
        { status: 404 }
      );
    }

    const docx = await createDispatchVehicleLabelsDocx(
      labels.map((label, index) => ({ ...label, sheet: "", row: index + 1 }))
    );
    if (docx.length > MAX_DOCX_BYTES) {
      return Response.json(
        { ok: false, error: "Generated label Word document is too large." },
        { status: 413 }
      );
    }
    const email =
      assignments.find((assignment) => assignment.assigneeId === assigneeId)
        ?.assigneeEmail || identity.email;
    const filename = allOrders
      ? "vehicle-registration-labels-L4731.docx"
      : vehicleLabelsFilename(email);

    return new Response(new Uint8Array(docx), {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-StockPro-Label-Count": String(labels.length),
      },
    });
  }
);
