import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { hiddenErrorMessage } from "@/lib/api-error";

export const runtime = "nodejs";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function POST(req: Request) {
  try {
    const { id } = await req.json();

    if (!id) {
      return NextResponse.json({ ok: false, error: "id required" }, { status: 400 });
    }

    const { error } = await supabase
      .from("accessory_bins")
      .delete()
      .eq("id", id);

    if (error) throw error;

    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        error: hiddenErrorMessage(
          "API /api/accessory-bins/delete failed:",
          e,
          "Delete failed"
        ),
      },
      { status: 500 }
    );
  }
}