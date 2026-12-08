import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import * as XLSX from "xlsx";
import {
  readAllPages,
  readInChunks,
  rowsOrThrow,
} from "@/lib/supabase/read-all-pages";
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

type OutboundMovementRow = {
  created_at: string;
  actor: string | null;
  shipment_ref: string | null;
  source: string | null;
  operation_id: string | null;
  imei: string | null;
  box_id: string;
  device_id: string;
};
type BoxRow = { id: string; box_code: string; floor: string | null };
type BinRow = { id: string; name: string };

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const operationId = url.searchParams.get("operation_id");

    if (!operationId) {
      return NextResponse.json(
        { ok: false, error: "operation_id required" },
        { status: 400 }
      );
    }

    const supabase = sb();

    // An End-of-Day outbound can hold thousands of IMEIs: read every page.
    const movements = await readAllPages<OutboundMovementRow>((from, to) =>
      supabase
        .from("movements")
        .select(`
          created_at,
          actor,
          shipment_ref,
          source,
          operation_id,
          imei,
          box_id,
          device_id
        `)
        .eq("operation_id", operationId)
        .eq("type", "OUT")
        .order("created_at", { ascending: false })
        .order("movement_id", { ascending: false })
        .range(from, to)
        .then(rowsOrThrow)
    );

    if (movements.length === 0) {
      return NextResponse.json(
        { ok: false, error: "No data for this operation" },
        { status: 404 }
      );
    }

    const [boxes, devices] = await Promise.all([
      readInChunks<string, BoxRow>(
        movements.map((m) => m.box_id).filter(Boolean),
        (ids) =>
          supabase
            .from("boxes")
            .select("id, box_code, floor")
            .in("id", ids)
            .then(rowsOrThrow)
      ),
      readInChunks<string, BinRow>(
        movements.map((m) => m.device_id).filter(Boolean),
        (ids) =>
          supabase.from("bins").select("id, name").in("id", ids).then(rowsOrThrow)
      ),
    ]);

    const boxMap = Object.fromEntries(
      boxes.map((b) => [b.id, b])
    );

    const deviceMap = Object.fromEntries(
      devices.map((d) => [d.id, d])
    );

    const rows = movements.map((m) => ({
      "Date / Time": new Date(m.created_at).toLocaleString(),
      User: m.actor || "",
      "Shipment Ref": m.shipment_ref || "",
      Source: m.source || "",
      Device: deviceMap[m.device_id]?.name || "",
      "Box ID": boxMap[m.box_id]?.box_code || "",
      Floor: boxMap[m.box_id]?.floor || "",
      IMEI: m.imei || "",
      "Operation ID": m.operation_id || "",
    }));

    const worksheet = XLSX.utils.json_to_sheet(rows);

    worksheet["!cols"] = [
      { wch: 22 },
      { wch: 28 },
      { wch: 18 },
      { wch: 12 },
      { wch: 20 },
      { wch: 16 },
      { wch: 12 },
      { wch: 24 },
      { wch: 40 },
    ];

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Outbound");

    const buffer = XLSX.write(workbook, {
      type: "buffer",
      bookType: "xlsx",
    });

    return new NextResponse(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename=outbound_${operationId}.xlsx`,
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        error: hiddenErrorMessage(
          "API /api/outbound/export failed:",
          e,
          "Export failed"
        ),
      },
      { status: 500 }
    );
  }
}