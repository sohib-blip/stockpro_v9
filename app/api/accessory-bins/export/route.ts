import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import {
  buildAccessoryExportSheets,
  buildAccessoryExportWorkbook,
} from "@/lib/accessory-export";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Accessory and packaging stock workbook.
export const GET = apiRoute(
  {
    access: ["can_dashboard", "can_accessories", "can_bins", "can_supply"],
    failure: "Export accessories failed",
  },
  async ({ db }) => {
    const [
      { data: accessories, error: accessoriesError },
      { data: packaging, error: packagingError },
    ] = await Promise.all([
      db
        .from("accessory_bins")
        .select("name, category, current_stock, minimum_stock, active")
        .or("category.is.null,category.neq.Packages")
        .order("name"),
      db
        .from("packaging_types")
        .select(
          "code, name, category, length_cm, width_cm, height_cm, on_hand_stock, reserved_stock, minimum_stock, active"
        )
        .order("sort_order", { ascending: true })
        .order("name", { ascending: true }),
    ]);

    if (accessoriesError) throw accessoriesError;
    if (packagingError) throw packagingError;

    const workbook = buildAccessoryExportWorkbook(
      buildAccessoryExportSheets(accessories || [], packaging || [])
    );

    const buffer = XLSX.write(workbook, {
      type: "buffer",
      bookType: "xlsx",
    });

    return new NextResponse(buffer, {
      status: 200,
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="accessories-stock.xlsx"`,
      },
    });
  }
);
