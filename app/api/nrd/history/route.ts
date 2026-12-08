import { NextResponse } from "next/server";
import { syncNrdForReader } from "@/lib/nrd-sync";
import { createClient } from "@supabase/supabase-js";
import { foreignEmailResponse, ownApiUserEmail } from "@/lib/api-identity";
import { hiddenErrorMessage } from "@/lib/api-error";
import { nrdMonthRange } from "@/lib/nrd-time";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: { persistSession: false },
  }
);

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);

    const userEmail = ownApiUserEmail(req, url.searchParams.get("user_email"));
    if (!userEmail) return foreignEmailResponse();
    const periodMonth = url.searchParams.get("period_month");

    const range = nrdMonthRange(periodMonth);
    // Forgotten tasks end at 17:00 and scheduled tasks are recorded first.
    await syncNrdForReader(supabase, userEmail);

    const { data, error } = await supabase
      .from("nrd_time_logs")
      .select("*")
      .eq("user_email", userEmail)
      .not("ended_at", "is", null)
      .gte("started_at", range.start)
      .lt("started_at", range.end)
      .order("started_at", { ascending: false })
      .limit(100);

    if (error) throw error;

    return NextResponse.json({
      ok: true,
      rows: data || [],
    });
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        error: hiddenErrorMessage("API /api/nrd/history failed:", e, "History failed"),
      },
      { status: 500 }
    );
  }
}
