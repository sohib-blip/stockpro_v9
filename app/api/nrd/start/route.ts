import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  foreignEmailResponse,
  ownUserEmail,
} from "@/lib/api-identity";
import { trySyncNrdForUser } from "@/lib/nrd-sync";
import { brusselsMonth, isAfterNrdDayEnd } from "@/lib/nrd-time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// user_email may only name the signed-in account (403 otherwise).
const startSchema = z.object({
  user_email: z.unknown().optional(),
  task: z.string().trim().max(500).optional(),
});

// NRD: start a task for the signed-in user.
export const POST = apiRoute(
  {
    access: ["can_nrd"],
    body: startSchema,
    maxBytes: 8 * 1024,
    failure: "Start NRD failed",
  },
  async ({ body, identity, db }) => {
    const { user_email: requestedEmail, task } = body;
    const userEmail = ownUserEmail(identity.email, requestedEmail);
    if (!userEmail) return foreignEmailResponse();

    if (!task) {
      return Response.json(
        { ok: false, error: "Missing task" },
        { status: 400 }
      );
    }

    await trySyncNrdForUser(db, userEmail);

    if (isAfterNrdDayEnd(new Date())) {
      return Response.json(
        {
          ok: false,
          error: "NRD tasks stop at 17:00 (Belgian time). A task cannot be started after 17:00.",
        },
        { status: 400 }
      );
    }

    async function readActive() {
      const { data, error } = await db
        .from("nrd_time_logs")
        .select("*")
        .eq("user_email", userEmail)
        .is("ended_at", null)
        .limit(1);
      if (error) throw error;
      return data?.[0] ?? null;
    }

    function alreadyActive(active: unknown) {
      return Response.json(
        {
          ok: false,
          error: "You already have an active NRD task running.",
          active,
        },
        { status: 400 }
      );
    }

    const active = await readActive();
    if (active) return alreadyActive(active);

    const startedAt = new Date();

    const { data, error } = await db
      .from("nrd_time_logs")
      .insert({
        user_id: identity.userId,
        user_email: userEmail,
        task,
        started_at: startedAt.toISOString(),
        period_month: brusselsMonth(startedAt),
      })
      .select("*")
      .single();

    // nrd_time_logs_one_active_per_user: a start sent at the same moment
    // (double click, second tab) already created the running task.
    if (error?.code === "23505") return alreadyActive(await readActive());
    if (error) throw error;

    return Response.json({
      ok: true,
      row: data,
    });
  }
);
