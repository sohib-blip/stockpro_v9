import { apiRoute } from "@/lib/api/route";
import { syncNrdForReader } from "@/lib/nrd-sync";
import { foreignEmailResponse, ownUserEmail } from "@/lib/api-identity";
import { nrdMonthRange } from "@/lib/nrd-time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Columns of nrd_time_logs these stats read (the query selects them all).
type NrdLogRow = {
  task: string;
  duration_minutes: number | null;
};

// NRD: the signed-in user's totals of a month.
export const GET = apiRoute(
  {
    access: ["can_nrd"],
    failure: "NRD stats failed",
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
      .order("started_at", { ascending: false });

    if (error) throw error;

    const rows: NrdLogRow[] = data || [];

    const totalMinutes = rows.reduce(
      (sum, row) => sum + Number(row.duration_minutes || 0),
      0
    );

    const taskMap: Record<string, number> = {};

    for (const row of rows) {
      const task = row.task || "Unknown";
      taskMap[task] = (taskMap[task] || 0) + Number(row.duration_minutes || 0);
    }

    const byTask = Object.entries(taskMap)
      .map(([task, minutes]) => ({
        task,
        minutes,
      }))
      .sort((a, b) => b.minutes - a.minutes);

    return Response.json({
      ok: true,
      period_month: range.period_month,
      total_minutes: totalMinutes,
      total_hours: Math.round((totalMinutes / 60) * 100) / 100,
      tasks_count: rows.length,
      by_task: byTask,
    });
  }
);
