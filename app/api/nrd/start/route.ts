import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  foreignEmailResponse,
  getApiIdentity,
  ownApiUserEmail,
} from "@/lib/api-identity";
import { trySyncNrdForUser } from "@/lib/nrd-sync";
import { brusselsMonth, isAfterNrdDayEnd } from "@/lib/nrd-time";
import { hiddenErrorMessage } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY!;

function sb() {
  return createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false },
  });
}

export async function POST(req: Request) {
  try {
    const supabase = sb();
    const { user_email: requestedEmail, task } = await req.json();
    const identity = getApiIdentity(req);
    const userEmail = ownApiUserEmail(req, requestedEmail);
    if (!userEmail) return foreignEmailResponse();

    if (!task) {
      return NextResponse.json(
        { ok: false, error: "Missing task" },
        { status: 400 }
      );
    }

    await trySyncNrdForUser(supabase, userEmail);

    if (isAfterNrdDayEnd(new Date())) {
      return NextResponse.json(
        {
          ok: false,
          error: "NRD tasks stop at 17:00 (Belgian time). A task cannot be started after 17:00.",
        },
        { status: 400 }
      );
    }

    const { data: active, error: activeErr } = await supabase
      .from("nrd_time_logs")
      .select("*")
      .eq("user_email", userEmail)
      .is("ended_at", null)
      .limit(1);

    if (activeErr) throw activeErr;

    if (active && active.length > 0) {
      return NextResponse.json(
        {
          ok: false,
          error: "You already have an active NRD task running.",
          active: active[0],
        },
        { status: 400 }
      );
    }

    const startedAt = new Date();

    const { data, error } = await supabase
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

    if (error) throw error;

    return NextResponse.json({
      ok: true,
      row: data,
    });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: hiddenErrorMessage("API /api/nrd/start failed:", e, "Start NRD failed") },
      { status: 500 }
    );
  }
}
