import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { deviceIdMismatch, isDeviceId, noDeviceIdsMessage } from "@/lib/device-serials";
import { hiddenErrorMessage } from "@/lib/api-error";

export const runtime = "nodejs";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY!;

function sb() {
  return createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false },
  });
}

export async function POST(req: Request) {
  try {
    const { device, box_no, floor, imeis } = await req.json();

    const bin_id = String(device || "").trim();
    const box_code = String(box_no || "").trim();

    if (!bin_id || !box_code || !Array.isArray(imeis)) {
      return NextResponse.json({ ok: false, error: "Missing fields" }, { status: 400 });
    }

    const cleaned: string[] = Array.from(
      new Set(
        imeis
          .map((i: string) => String(i).replace(/\D/g, ""))
          .filter(isDeviceId)
      )
    );

    const supabase = sb();

    // Verify that the selected bin exists.
    const { data: bin, error: binErr } = await supabase
      .from("bins")
      .select("id, name")
      .eq("id", bin_id)
      .maybeSingle();

    if (binErr || !bin?.id) {
      return NextResponse.json({ ok: false, error: "Bin not found" }, { status: 400 });
    }

    // MatrixIQ takes 12-digit serial numbers, every other bin 15-digit IMEIs.
    const mismatch = deviceIdMismatch(bin.name, cleaned);
    if (mismatch) {
      return NextResponse.json({ ok: false, error: mismatch }, { status: 400 });
    }
    if (cleaned.length === 0) {
      return NextResponse.json({ ok: false, error: noDeviceIdsMessage(bin.name) }, { status: 400 });
    }

    const { data: existing } = await supabase
      .from("items")
      .select("imei")
      .in("imei", cleaned);

    const existingSet = new Set((existing || []).map((x: { imei: string }) => String(x.imei)));

    const duplicates = cleaned.filter((i) => existingSet.has(i));
    const newOnes = cleaned.filter((i) => !existingSet.has(i));

    return NextResponse.json({
      ok: true,
      bin_id,
      bin_name: bin.name,
      box_code,
      floor,
      total_scanned: cleaned.length,
      valid_new: newOnes.length,
      duplicates: duplicates.length,
      duplicate_list: duplicates,
      preview_imeis: newOnes,
    });
  } catch (e) {
    return NextResponse.json({
      ok: false,
      error: hiddenErrorMessage(
        "API /api/inbound/manual-preview failed:",
        e,
        "Preview failed"
      ),
    }, { status: 500 });
  }
}
