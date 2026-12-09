import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import {
  readAllPages,
  readInChunks,
  rowsOrThrow,
} from "@/lib/supabase/read-all-pages";
import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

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

// Device Outbound history: the IMEIs of one outbound, as a workbook.
export const GET = apiRoute(
  {
    access: ["can_outbound"],
    query: z.object({ operation_id: z.string().min(1) }),
    invalid: "operation_id required",
    failure: "Export failed",
  },
  async ({ query: { operation_id: operationId }, db }) => {
    // An End-of-Day outbound can hold thousands of IMEIs: read every page.
    const movements = await readAllPages<OutboundMovementRow>((from, to) =>
      db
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
      return Response.json(
        { ok: false, error: "No data for this operation" },
        { status: 404 }
      );
    }

    const [boxes, devices] = await Promise.all([
      readInChunks<string, BoxRow>(
        movements.map((m) => m.box_id).filter(Boolean),
        (ids) =>
          db
            .from("boxes")
            .select("id, box_code, floor")
            .in("id", ids)
            .then(rowsOrThrow)
      ),
      readInChunks<string, BinRow>(
        movements.map((m) => m.device_id).filter(Boolean),
        (ids) =>
          db.from("bins").select("id, name").in("id", ids).then(rowsOrThrow)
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
  }
);
