import { NextResponse } from "next/server";
import { hiddenErrorMessage } from "@/lib/api-error";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function GET() {
  const { data, error } = await supabase
    .from("dashboard_device_flow")
    .select("device,total_in,total_out")
    .order("device");

  if (error) {
    return NextResponse.json({
      ok: false,
      error: hiddenErrorMessage(
        "API /api/dashboard/device-flow failed:",
        error,
        "Device flow could not be loaded"
      ),
    });
  }

  return NextResponse.json({
    ok: true,
    rows: data ?? [],
  });
}