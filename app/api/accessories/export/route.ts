import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import * as XLSX from "xlsx";
import { hiddenErrorMessage } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

// Columns read from accessory_bins.
type AccessoryStockRow = {
  name: string;
  current_stock: number;
  minimum_stock: number;
  active: boolean;
};

export async function GET() {
  try {
    const { data, error } = await supabase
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
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        error: hiddenErrorMessage(
          "API /api/accessories/export failed:",
          e,
          "Export accessories failed"
        ),
      },
      { status: 500 }
    );
  }
}
