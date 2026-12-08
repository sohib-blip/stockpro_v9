import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  accessoryWriteError,
  parseAccessoryBinInput,
} from "@/lib/accessory-bin-input";
import {
  saveAccessoryStockCount,
  STOCK_COUNT_REASON,
} from "@/lib/accessory-stock-count";
import {
  isMissingDispatchColumns,
  loadDispatchInventoryItems,
} from "@/app/api/dispatch-planning/_server";
import {
  findKinesisNameConflict,
  parseDispatchDimensions,
  parseKinesisNames,
} from "@/lib/dispatch-dimensions-input";

export const runtime = "nodejs";

// Inventory Setup > Accessory Inventory: edit an accessory and count its stock.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    // The fields are checked below with the messages the screen shows.
    body: z.unknown(),
    failure: "The accessory could not be saved",
  },
  async ({ body, identity, db }) => {
    const value = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const id = value.id;
    if (!id || typeof id !== "string") return apiFailure(400, "id required");

    const input = parseAccessoryBinInput(body);
    if (!input.ok) return apiFailure(400, input.error);

    // Dispatch dimensions and Kinesis names are only changed when sent.
    const dimensions = parseDispatchDimensions(value);
    if (!dimensions.ok) return apiFailure(400, dimensions.error);
    const kinesisNames = parseKinesisNames(value.kinesisNames);
    if (!kinesisNames.ok) return apiFailure(400, kinesisNames.error);

    // The stock is saved afterwards with a movement (before -> after).
    const update: Record<string, unknown> = {
      name: input.name,
      minimum_stock: input.minimumStock,
      category: input.category,
    };
    if (dimensions.dimensions !== undefined) {
      update.length_cm = dimensions.dimensions?.lengthCm ?? null;
      update.width_cm = dimensions.dimensions?.widthCm ?? null;
      update.height_cm = dimensions.dimensions?.heightCm ?? null;
    }
    if (kinesisNames.names) {
      const inventory = await loadDispatchInventoryItems().catch(() => null);
      if (inventory?.available) {
        const conflict = findKinesisNameConflict(
          { kind: "accessory", id, kinesisNames: kinesisNames.names },
          inventory.items
        );
        if (conflict) return apiFailure(409, conflict);
      }
      update.kinesis_names = kinesisNames.names;
    }

    const { error } = await db.from("accessory_bins").update(update).eq("id", id);
    if (error) {
      if (isMissingDispatchColumns(error)) {
        return apiFailure(
          503,
          "Dimensions cannot be saved yet. Apply the latest database migration."
        );
      }
      const failure = accessoryWriteError(error, input.name);
      return apiFailure(failure.status, failure.error);
    }

    const { error: stockError } = await saveAccessoryStockCount(db, {
      accessoryBinId: id,
      stock: input.currentStock,
      identity,
      reason: STOCK_COUNT_REASON,
    });
    if (stockError) {
      console.error("ACCESSORY STOCK COUNT ERROR", stockError);
      return apiFailure(
        500,
        "The other changes were saved, but the stock was not. Try again."
      );
    }

    return { ok: true };
  }
);
