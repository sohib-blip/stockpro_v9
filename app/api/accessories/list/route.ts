import { NextResponse } from "next/server";
import { hiddenErrorMessage } from "@/lib/api-error";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function GET() {
  const { data, error } = await supabase
    .from("accessory_bins")
    .select("*")
    .eq("active", true)
    .or("category.is.null,category.neq.Packages")
    .order("name");

  if (error) {
    return NextResponse.json(
      {
        ok: false,
        error: hiddenErrorMessage(
          "API /api/accessories/list failed:",
          error,
          "Accessories could not be loaded"
        ),
      },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    rows: data || [],
  });
}
