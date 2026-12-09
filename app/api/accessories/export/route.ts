import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Columns read from accessory_bins.
type AccessoryStockRow = {
  name: string;
  current_stock: number;
  minimum_stock: number;
  active: boolean;
};

// Accessory Outbound: accessory stock as a workbook.
export const GET = apiRoute(
  { access: ["can_accessories"], failure: "Export accessories failed" },
  async ({ db }) => {
    const { data, error } = await db
      .from("accessory_bins")
      .select("name, current_stock, minimum_stock, active")
      .or("category.is.null,category.neq.Packages")
      .order("name");

    if (error) throw error;

    const rows = (data || []).map((a: AccessoryStockRow) => ({
      Accessory: a.name,
      Stock: Number(a.current_stock || 0),
      "Minimum stock": Number(a.minimum_stock || 0),
      Status: a.active === false ? "HIDE" : "SHOW",
    }));

    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();

    XLSX.utils.book_append_sheet(workbook, worksheet, "Accessories Stock");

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
