import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { isDispatchPlanLocking } from "@/lib/dispatch-assignments";
import {
  dispatchToday,
  loadDispatchPlanById,
} from "@/app/api/dispatch-planning/plan/_plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  plan_id: z.string().uuid(),
  order_ids: z.array(z.string().trim().min(1).max(500)).min(1).max(5000),
  // null removes the assignment.
  assignee_id: z.string().uuid().nullable(),
});

// Only today's planner assigns, while the plan is open.
export const POST = apiRoute(
  {
    access: ["can_outbound"],
    body: schema,
    maxBytes: 400_000,
    invalid: "Invalid order assignment.",
    failure: "The orders could not be assigned.",
  },
  async ({ body, identity, db }) => {
    const plan = await loadDispatchPlanById(db, body.plan_id);
    if (!plan || !isDispatchPlanLocking(plan, dispatchToday())) {
      return Response.json(
        {
          ok: false,
          error:
            "This dispatch planning is closed. Orders can only be assigned before the deduction is confirmed.",
        },
        { status: 409 }
      );
    }
    if (plan.planner_id !== identity.userId) {
      return Response.json(
        {
          ok: false,
          error: `${plan.planner_email} is doing today's dispatch planning. Only that person can assign orders.`,
        },
        { status: 409 }
      );
    }

    const planOrderIds = new Set((plan.orders || []).map((order) => order.orderId));
    const orderIds = Array.from(new Set(body.order_ids));
    if (orderIds.some((orderId) => !planOrderIds.has(orderId))) {
      return Response.json(
        { ok: false, error: "One or more orders are not part of today's workbook." },
        { status: 400 }
      );
    }

    if (body.assignee_id === null) {
      const { error } = await db
        .from("dispatch_plan_assignments")
        .delete()
        .eq("plan_id", plan.id)
        .in("order_id", orderIds);
      if (error) throw error;
      return Response.json({ ok: true, assigned: 0, removed: orderIds.length });
    }

    const { data: assignee, error: assigneeError } =
      await db.auth.admin.getUserById(body.assignee_id);
    if (assigneeError || !assignee?.user?.email) {
      return Response.json(
        { ok: false, error: "This user no longer exists." },
        { status: 400 }
      );
    }

    const assignedAt = new Date().toISOString();
    const { error } = await db.from("dispatch_plan_assignments").upsert(
      orderIds.map((orderId) => ({
        plan_id: plan.id,
        order_id: orderId,
        assignee_id: assignee.user.id,
        assignee_email: assignee.user.email,
        assigned_by_email: identity.email,
        assigned_at: assignedAt,
      })),
      { onConflict: "plan_id,order_id" }
    );
    if (error) throw error;
    return Response.json({ ok: true, assigned: orderIds.length, removed: 0 });
  }
);
