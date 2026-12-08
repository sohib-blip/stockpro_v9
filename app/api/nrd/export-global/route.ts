import { apiRoute } from "@/lib/api/route";
import { trySyncNrdForEveryone } from "@/lib/nrd-sync";
import * as XLSX from "xlsx";
import { readAllPages, rowsOrThrow } from "@/lib/supabase/read-all-pages";
import { nrdMonthRange } from "@/lib/nrd-time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

function formatDate(value: string) {
  return new Date(value).toLocaleDateString("en-GB", {
    timeZone: "Europe/Brussels",
  });
}

function formatTime(value: string) {
  return new Date(value).toLocaleTimeString("en-GB", {
    timeZone: "Europe/Brussels",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatDuration(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${String(m).padStart(2, "0")}`;
}

function safeSheetName(name: string) {
  return name
    .split("@")[0]
    .replace(/[\[\]\*\/\\\?\:]/g, "_")
    .slice(0, 31);
}

// Columns of nrd_time_logs this export reads (the query selects them all).
type NrdLogRow = {
  user_email: string;
  task: string;
  started_at: string;
  ended_at: string | null;
  duration_minutes: number | null;
};

// NRD (admin): every user's month as a workbook.
export const GET = apiRoute(
  {
    access: ["can_admin"],
    failure: "Global NRD export failed",
  },
  async ({ req, identity, db }) => {
    const url = new URL(req.url);
    const userEmail = identity.email;
    const periodMonth = url.searchParams.get("period_month");

    const range = nrdMonthRange(periodMonth);
    // Forgotten tasks end at 17:00 and scheduled tasks are recorded first.
    await trySyncNrdForEveryone(db);

    // Read every finished task of the month, page by page.
    const rows = await readAllPages<NrdLogRow>((from, to) =>
      db
        .from("nrd_time_logs")
        .select("*")
        .not("ended_at", "is", null)
        .gte("started_at", range.start)
        .lt("started_at", range.end)
        .order("user_email", { ascending: true })
        .order("started_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
        .then(rowsOrThrow)
    );

    const wb = XLSX.utils.book_new();

    const totalMinutes = rows.reduce(
      (sum, row) => sum + Number(row.duration_minutes || 0),
      0
    );

    const globalSummary = [
      { Metric: "Month", Value: range.period_month },
      { Metric: "Exported by", Value: userEmail },
      { Metric: "Total users", Value: new Set(rows.map((r) => r.user_email)).size },
      { Metric: "Total tasks", Value: rows.length },
      { Metric: "Total minutes", Value: totalMinutes },
      { Metric: "Total time", Value: formatDuration(totalMinutes) },
    ];

    const wsGlobal = XLSX.utils.json_to_sheet(globalSummary);
    wsGlobal["!cols"] = [{ wch: 24 }, { wch: 40 }];
    XLSX.utils.book_append_sheet(wb, wsGlobal, "Summary Global");

    const userMap: Record<string, NrdLogRow[]> = {};

    for (const row of rows) {
      const email = row.user_email || "unknown";
      if (!userMap[email]) userMap[email] = [];
      userMap[email].push(row);
    }

    const summaryByUser = Object.entries(userMap)
      .map(([email, userRows]) => {
        const minutes = userRows.reduce(
          (sum, row) => sum + Number(row.duration_minutes || 0),
          0
        );

        return {
          User: email,
          "Total tasks": userRows.length,
          "Total minutes": minutes,
          "Total time": formatDuration(minutes),
        };
      })
      .sort((a, b) => b["Total minutes"] - a["Total minutes"]);

    const wsByUser = XLSX.utils.json_to_sheet(summaryByUser);
    wsByUser["!cols"] = [
      { wch: 35 },
      { wch: 14 },
      { wch: 16 },
      { wch: 16 },
    ];
    XLSX.utils.book_append_sheet(wb, wsByUser, "Summary By User");

    const allLogs = rows.map((row) => ({
      User: row.user_email || "",
      Date: formatDate(row.started_at),
      "Start Time": formatTime(row.started_at),
      "End Time": row.ended_at ? formatTime(row.ended_at) : "",
      "Task/s": row.task || "",
      "Time Taken": formatDuration(Number(row.duration_minutes || 0)),
      "Time Taken in Minutes": Number(row.duration_minutes || 0),
    }));

    const wsAllLogs = XLSX.utils.json_to_sheet(allLogs);
    wsAllLogs["!cols"] = [
      { wch: 35 },
      { wch: 14 },
      { wch: 14 },
      { wch: 14 },
      { wch: 35 },
      { wch: 16 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsAllLogs, "All Logs");

    for (const [email, userRows] of Object.entries(userMap)) {
      const sheetRows = userRows.map((row) => ({
        Date: formatDate(row.started_at),
        "Start Time": formatTime(row.started_at),
        "End Time": row.ended_at ? formatTime(row.ended_at) : "",
        "Task/s": row.task || "",
        "Time Taken": formatDuration(Number(row.duration_minutes || 0)),
        "Time Taken in Minutes": Number(row.duration_minutes || 0),
      }));

      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws["!cols"] = [
        { wch: 14 },
        { wch: 14 },
        { wch: 14 },
        { wch: 35 },
        { wch: 16 },
        { wch: 22 },
      ];

      XLSX.utils.book_append_sheet(wb, ws, safeSheetName(email));
    }

    const buffer = XLSX.write(wb, {
      type: "buffer",
      bookType: "xlsx",
    });

    return new Response(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename=NRD_GLOBAL_${range.period_month}.xlsx`,
        "Cache-Control": "no-store",
      },
    });
  }
);
