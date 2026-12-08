import { apiRoute } from "@/lib/api/route";
import { syncNrdForReader } from "@/lib/nrd-sync";
import { foreignEmailResponse, ownUserEmail } from "@/lib/api-identity";
import { nrdMonthRange } from "@/lib/nrd-time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// NRD: the signed-in user's tasks of a month.
export const GET = apiRoute(
  {
    access: ["can_nrd"],
    failure: "History failed",
  },
  async ({ req, identity, db }) => {
    const url = new URL(req.url);

    const userEmail = ownUserEmail(identity.email, url.searchParams.get("user_email"));
    if (!userEmail) return foreignEmailResponse();
    const periodMonth = url.searchParams.get("period_month");

    const range = nrdMonthRange(periodMonth);
    // Forgotten tasks end at 17:00 and scheduled tasks are recorded first.
    await syncNrdForReader(db, userEmail);

    const { data, error } = await db
      .from("nrd_time_logs")
      .select("*")
      .eq("user_email", userEmail)
      .not("ended_at", "is", null)
      .gte("started_at", range.start)
      .lt("started_at", range.end)
      .order("started_at", { ascending: false })
      .limit(100);

    if (error) throw error;

    return Response.json({
      ok: true,
      rows: data || [],
    });
  }
);
