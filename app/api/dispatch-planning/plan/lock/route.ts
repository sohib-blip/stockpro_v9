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
  // release: the planner (or an admin) ends the planning without a deduction.
  // takeover: an admin becomes today's planner, assignments are kept.
  action: z.enum(["release", "takeover"]),
});

// Today's planner releases the planning, or an admin takes it over.
export const POST = apiRoute(
  {
    access: ["can_outbound"],
    body: schema,
    maxBytes: 10_000,
    invalid: "Invalid dispatch planning action.",
    failure: "The dispatch planning could not be updated.",
  },
  async ({ body, identity, db }) => {
    const isAdmin = identity.role === "admin";
    const plan = await loadDispatchPlanById(db, body.plan_id);
    if (!plan || !isDispatchPlanLocking(plan, dispatchToday())) {
      return Response.json(
        { ok: false, error: "This dispatch planning is already closed." },
        { status: 409 }
      );
    }

    const isPlanner = plan.planner_id === identity.userId;
    if (body.action === "takeover" ? !isAdmin || isPlanner : !isAdmin && !isPlanner) {
      return Response.json(
        {
          ok: false,
          error:
            body.action === "takeover"
              ? "Only an admin can take over another person's dispatch planning."
              : `${plan.planner_email} is doing today's dispatch planning.`,
        },
        { status: 403 }
      );
    }

    const update =
      body.action === "takeover"
        ? { planner_id: identity.userId, planner_email: identity.email }
        : {
            status: "RELEASED",
            closed_at: new Date().toISOString(),
            closed_by_email: identity.email,
          };
    const { data, error } = await db
      .from("dispatch_plans")
      .update(update)
      .eq("id", plan.id)
      .eq("status", "OPEN")
      .select("id");
    if (error) throw error;
    if (!data?.length) {
      return Response.json(
        { ok: false, error: "This dispatch planning is already closed." },
        { status: 409 }
      );
    }
    return Response.json({ ok: true });
  }
);
