import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const MAX_EXPORT_ROWS = 50_000;
const MAX_EXPORT_BYTES = 32 * 1024 * 1024;

// Columns read from stock_export_view (items left-joined to boxes and bins).
type StockExportRow = {
  item_id: string;
  floor: string | null;
  device: string | null;
  box_code: string | null;
  imei: string | null;
};

// Dashboard > Export Stock: every IMEI with its floor, device and box.
// The route's own permission check (capability inventory.export.raw) is the
// envelope's signed check now: no second session lookup per export.
export const GET = apiRoute(
  { access: ["can_inventory_export"], workload: "dashboardExport", failure: "Export failed" },
  async ({ db }) => {
    const allRows: StockExportRow[] = [];
    const pageSize = 1000;
    const requestedRows = MAX_EXPORT_ROWS + 1;

    while (allRows.length < requestedRows) {
      const from = allRows.length;
      const to =
        from + Math.min(pageSize, requestedRows - allRows.length) - 1;

      const { data, error } = await db
        .from("stock_export_view")
        .select("item_id,floor,device,box_code,imei")
        .order("item_id", { ascending: true })
        .range(from, to);

      if (error) throw error;

      if (!data || data.length === 0) break;

      allRows.push(...data);

      if (data.length < to - from + 1) break;
    }

    if (allRows.length > MAX_EXPORT_ROWS) {
      return NextResponse.json(
        {
          ok: false,
          error: `Stock export exceeds the ${MAX_EXPORT_ROWS}-row synchronous limit.`,
        },
        { status: 413 }
      );
    }

    const rows = allRows.map((r) => ({
      floor: r.floor || "",
      device: r.device || "",
      box_code: r.box_code || "",
      imei: r.imei || "",
    }));

    rows.sort((a, b) => {
      if (String(a.floor) !== String(b.floor)) {
        return String(a.floor).localeCompare(String(b.floor));
      }

      if (a.device !== b.device) {
        return a.device.localeCompare(b.device);
      }

      if (a.box_code !== b.box_code) {
        return a.box_code.localeCompare(b.box_code, undefined, {
          numeric: true,
        });
      }

      return a.imei.localeCompare(b.imei);
    });

    const ws = XLSX.utils.json_to_sheet(rows);

    ws["!cols"] = [
      { wch: 10 },
      { wch: 20 },
      { wch: 12 },
      { wch: 22 },
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Stock");

    const buffer = XLSX.write(wb, {
      type: "buffer",
      bookType: "xlsx",
    });

    if (buffer.length > MAX_EXPORT_BYTES) {
      return NextResponse.json(
        { ok: false, error: "Generated stock export is too large." },
        { status: 413 }
      );
    }

    return new NextResponse(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename=stock_export.xlsx`,
        "Cache-Control": "no-store",
      },
    });
  }
);
