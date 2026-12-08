import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  accessoryWriteError,
  parseAccessoryBinInput,
} from "@/lib/accessory-bin-input";
import {
  INITIAL_STOCK_REASON,
  saveAccessoryStockCount,
} from "@/lib/accessory-stock-count";

export const runtime = "nodejs";

// Inventory Setup > Accessory Inventory: add an accessory.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    // parseAccessoryBinInput gives the messages the screen shows.
    body: z.unknown(),
    failure: "The accessory could not be created. Try again.",
  },
  async ({ body, identity, db }) => {
    const input = parseAccessoryBinInput(body);
    if (!input.ok) return apiFailure(400, input.error);

    // Created at 0, then the initial stock is set with a movement (0 -> stock).
    const { data: created, error } = await db
      .from("accessory_bins")
      .insert({
        name: input.name,
        current_stock: 0,
        minimum_stock: input.minimumStock,
        category: input.category,
        active: true,
      })
      .select("id")
      .single();

    if (error || !created) {
      const failure = accessoryWriteError(error, input.name);
      return apiFailure(failure.status, failure.error);
    }

    if (input.currentStock > 0) {
      const { error: stockError } = await saveAccessoryStockCount(db, {
        accessoryBinId: created.id,
        stock: input.currentStock,
        identity,
        reason: INITIAL_STOCK_REASON,
      });

      if (stockError) {
        console.error("ACCESSORY INITIAL STOCK ERROR", stockError);
        // Nothing half-created: the new accessory is removed again.
        await db.from("accessory_bins").delete().eq("id", created.id);
        return apiFailure(500, "The accessory could not be created. Try again.");
      }
    }

    return { ok: true };
  }
);
