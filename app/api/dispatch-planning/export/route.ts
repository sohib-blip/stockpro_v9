import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import * as XLSX from "xlsx";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

function safeCell(value: unknown) {
  const text = String(value ?? "");
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

// Shapes stored in dispatch_batches.orders and package_usage (jsonb) by the
// confirm and manual dispatch routes. Fields are read as stored, without
// assuming their type.
type StoredPackaging = { name?: unknown; quantity?: unknown };

type StoredDispatchItem = {
  sourceItem?: unknown;
  name?: unknown;
  quantity?: unknown;
  workbookQuantity?: unknown;
  automaticQuantity?: unknown;
  unitVolumeCm3?: unknown;
  totalVolumeCm3?: unknown;
};

type StoredDispatchOrder = {
  orderId?: unknown;
  destinationCountry?: unknown;
  companyName?: unknown;
  items?: unknown;
  packages?: StoredPackaging[];
  extras?: StoredPackaging[];
};

type StoredPackageUsage = {
  code?: unknown;
  name?: unknown;
  quantity?: unknown;
  onHandStock?: unknown;
  stockAfter?: unknown;
};

// Dispatch Planning > History: one confirmed batch as a workbook.
export const GET = apiRoute(
  {
    access: ["can_outbound"],
    query: z.object({ id: z.string().uuid() }),
    invalid: "Invalid dispatch batch.",
    failure: "Dispatch batch export failed.",
  },
  async ({ query, db }) => {
    const { data: batch, error } = await db
      .from("dispatch_batches")
      .select("*")
      .eq("id", query.id)
      .maybeSingle();
    if (error) throw error;
    if (!batch) {
      return Response.json(
        { ok: false, error: "Dispatch batch not found." },
        { status: 404 }
      );
    }

    const orders: StoredDispatchOrder[] = Array.isArray(batch.orders)
      ? batch.orders
      : [];
    const rows = orders.flatMap((order) =>
      (Array.isArray(order.items) ? order.items : []).map((item: StoredDispatchItem) => ({
        "Order ID": safeCell(order.orderId),
        Country: safeCell(order.destinationCountry),
        Customer: safeCell(order.companyName),
        "Source item": safeCell(item.sourceItem),
        "Mapped item": safeCell(item.name),
        Quantity: Number(item.quantity || 0),
        "Workbook quantity": Number(
          item.workbookQuantity ?? item.quantity ?? 0
        ),
        "Automatic rule quantity": Number(item.automaticQuantity || 0),
        Source: Number(item.automaticQuantity || 0) > 0
          ? Number(item.workbookQuantity || 0) > 0
            ? "Workbook + automatic rule"
            : "Automatic rule"
          : "Workbook",
        "Unit volume (cm3)": Number(item.unitVolumeCm3 || 0),
        "Total volume (cm3)": Number(item.totalVolumeCm3 || 0),
        Packaging: safeCell(
          [...(order.packages || []), ...(order.extras || [])]
            .map((packaging) => `${packaging.quantity} × ${packaging.name}`)
            .join(", ")
        ),
        Status: safeCell(batch.status),
        "Confirmed at": safeCell(batch.confirmed_at),
      }))
    );
    const packageUsage: StoredPackageUsage[] = batch.package_usage || [];
    const summaryRows = packageUsage.map((usage) => ({
      Code: safeCell(usage.code),
      Packaging: safeCell(usage.name),
      "Quantity deducted": Number(usage.quantity || 0),
      "Stock before": Number(usage.onHandStock || 0),
      "Stock after": Number(usage.stockAfter || 0),
      Status: safeCell(batch.status),
    }));

    const workbook = XLSX.utils.book_new();
    const ordersSheet = XLSX.utils.json_to_sheet(rows);
    ordersSheet["!cols"] = [
      { wch: 16 }, { wch: 12 }, { wch: 28 }, { wch: 30 }, { wch: 28 },
      { wch: 10 }, { wch: 18 }, { wch: 24 }, { wch: 28 }, { wch: 20 },
      { wch: 20 }, { wch: 32 }, { wch: 14 }, { wch: 22 },
    ];
    const packagesSheet = XLSX.utils.json_to_sheet(summaryRows);
    packagesSheet["!cols"] = [
      { wch: 16 }, { wch: 28 }, { wch: 20 }, { wch: 16 }, { wch: 16 }, { wch: 14 },
    ];
    XLSX.utils.book_append_sheet(workbook, ordersSheet, "Orders");
    XLSX.utils.book_append_sheet(workbook, packagesSheet, "Packaging Summary");
    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
    const filename = `dispatch-${String(batch.source_filename)
      .replace(/\.xlsx?$/i, "")
      .replace(/[^a-z0-9_-]+/gi, "-")}.xlsx`;

    return new Response(buffer, {
      headers: {
        "Content-Type":
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  }
);
