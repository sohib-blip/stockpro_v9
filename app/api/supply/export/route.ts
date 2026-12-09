import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { loadSupplyOrdersWithItems } from "@/lib/supply-orders";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Supply: every order as a workbook.
export const GET = apiRoute(
  { access: ["can_supply"], failure: "Supply export failed" },
  async ({ db }) => {
    const supplies = await loadSupplyOrdersWithItems(db);

    const rows = supplies.flatMap((s): Record<string, unknown>[] => {
      const supplyItems = s.supply_items;

      if (!supplyItems.length) {
        return [
          {
            Order: s.order_number,
            "Created by": s.created_by,
            Route: `${s.from_office} → ${s.to_office}`,
            Item: "",
            Quantity: "",
            Tracking: s.tracking_number || "",
            Status: s.status,
            Imported: s.imported ? "Yes" : "No",
            "Imported at": s.imported_date || "",
            Created: s.created_at,
          },
        ];
      }

      return supplyItems.map((i) => ({
        Order: s.order_number,
        "Created by": s.created_by,
        Route: `${s.from_office} → ${s.to_office}`,
        Item: i.product_name,
        Quantity: i.qty,
        Tracking: s.tracking_number || "",
        Status: s.status,
        Imported: s.imported ? "Yes" : "No",
        "Imported at": s.imported_date || "",
        Created: s.created_at,
      }));
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);

    XLSX.utils.book_append_sheet(wb, ws, "Supply");

    const buffer = XLSX.write(wb, {
      type: "buffer",
      bookType: "xlsx",
    });

    return new NextResponse(buffer, {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="supply-export-${Date.now()}.xlsx"`,
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
    },
  });
  }
);
