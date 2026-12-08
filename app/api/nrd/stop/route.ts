import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { foreignEmailResponse, ownUserEmail } from "@/lib/api-identity";
import { trySyncNrdForUser } from "@/lib/nrd-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// user_email may only name the signed-in account (403 otherwise).
const stopSchema = z.object({
  user_email: z.unknown().optional(),
  ended_at: z.string().max(100).nullish(),
});

// NRD: stop the signed-in user's running task.
export const POST = apiRoute(
  {
    access: ["can_nrd"],
    body: stopSchema,
    maxBytes: 8 * 1024,
    failure: "Stop NRD failed",
  },
  async ({ body, identity, db }) => {
    const { user_email: requestedEmail, ended_at } = body;
    const userEmail = ownUserEmail(identity.email, requestedEmail);
    if (!userEmail) return foreignEmailResponse();

    // A task already stopped at 17:00 or at its scheduled end is no longer active.
    await trySyncNrdForUser(db, userEmail);

    /*
     * Recherche du NRD actuellement actif.
     */
    const { data: active, error: activeError } = await db
      .from("nrd_time_logs")
      .select("*")
      .eq("user_email", userEmail)
      .is("ended_at", null)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (activeError) {
      console.error("NRD ACTIVE READ ERROR:", activeError);
      throw activeError;
    }

    if (!active) {
      return Response.json(
        {
          ok: false,
          error: "No active NRD found",
        },
        {
          status: 404,
        }
      );
    }

    const startedAt = new Date(active.started_at);

    // Use the corrected end time when supplied; otherwise use the current time.
    const selectedEndDate = ended_at
      ? new Date(ended_at)
      : new Date();

    if (Number.isNaN(selectedEndDate.getTime())) {
      return Response.json(
        {
          ok: false,
          error: "Invalid end date",
        },
        {
          status: 400,
        }
      );
    }

    // The task cannot end before it started.
    if (selectedEndDate.getTime() < startedAt.getTime()) {
      return Response.json(
        {
          ok: false,
          error: "End time cannot be before start time",
        },
        {
          status: 400,
        }
      );
    }

    // Reject future end times, allowing 60 seconds for minor clock differences.
    if (selectedEndDate.getTime() > Date.now() + 60_000) {
      return Response.json(
        {
          ok: false,
          error: "End time cannot be in the future",
        },
        {
          status: 400,
        }
      );
    }

    const durationMinutes = Math.max(
      1,
      Math.round(
        (selectedEndDate.getTime() - startedAt.getTime()) / 60_000
      )
    );

    const { data: updatedLog, error: updateError } = await db
      .from("nrd_time_logs")
      .update({
        ended_at: selectedEndDate.toISOString(),
        duration_minutes: durationMinutes,
      })
      .eq("id", active.id)
      .is("ended_at", null)
      .select("*")
      .single();

    if (updateError) {
      console.error("NRD STOP UPDATE ERROR:", updateError);
      throw updateError;
    }

    return Response.json({
      ok: true,
      row: updatedLog,
    });
  }
);
