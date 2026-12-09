import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import { parseMinimumStockUpdate } from "@/lib/minimum-stock";

// Inventory Setup > Device Bins: minimum stock of a device bin.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    // parseMinimumStockUpdate gives the messages the screen shows.
    body: z.unknown(),
    invalid: "A valid JSON body is required",
    failure: "Unable to update minimum stock",
  },
  async ({ body, db }) => {
    const parsed = parseMinimumStockUpdate(body);
    if (!parsed.ok) return apiFailure(400, parsed.error);

    const { data, error } = await db
      .from("bins")
      .update({ min_stock: parsed.minimumStock })
      .eq("id", parsed.deviceId)
      .select("id,min_stock")
      .maybeSingle();
    if (error) throw error;
    if (!data) return apiFailure(404, "Device bin not found");

    return { ok: true, row: data };
  }
);
