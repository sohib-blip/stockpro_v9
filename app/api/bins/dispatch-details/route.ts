import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import { loadDispatchInventoryItems } from "@/app/api/dispatch-planning/_server";
import {
  findKinesisNameConflict,
  parseDispatchDimensions,
  parseKinesisNames,
} from "@/lib/dispatch-dimensions-input";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 8 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Dispatch dimensions and Kinesis names of a device bin.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    // The fields are checked below with the messages Inventory Setup shows.
    body: z.unknown(),
    maxBytes: MAX_BODY_BYTES,
    invalid: "Invalid device bin request",
    failure: "The device bin could not be saved",
  },
  async ({ body: parsed, db }) => {
    const body = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;

    const id = typeof body.id === "string" ? body.id : "";
    if (!UUID_PATTERN.test(id)) return apiFailure(400, "A valid device bin is required");

    const dimensions = parseDispatchDimensions(body);
    if (!dimensions.ok) return apiFailure(400, dimensions.error);
    const kinesisNames = parseKinesisNames(body.kinesisNames);
    if (!kinesisNames.ok) return apiFailure(400, kinesisNames.error);

    const inventory = await loadDispatchInventoryItems();
    if (!inventory.available) {
      return apiFailure(503, "Dimensions cannot be saved yet. Apply the latest database migration.");
    }
    const device = inventory.items.find((item) => item.kind === "device" && item.id === id);
    if (!device) return apiFailure(404, "This device bin no longer exists");

    if (kinesisNames.names) {
      const conflict = findKinesisNameConflict(
        { kind: "device", id, kinesisNames: kinesisNames.names },
        inventory.items
      );
      if (conflict) return apiFailure(409, conflict);
    }

    const update: Record<string, unknown> = {};
    if (dimensions.dimensions !== undefined) {
      update.length_cm = dimensions.dimensions?.lengthCm ?? null;
      update.width_cm = dimensions.dimensions?.widthCm ?? null;
      update.height_cm = dimensions.dimensions?.heightCm ?? null;
    }
    if (kinesisNames.names) update.kinesis_names = kinesisNames.names;
    if (Object.keys(update).length === 0) return { ok: true };

    const { error } = await db.from("bins").update(update).eq("id", id);
    if (error) throw error;
    return { ok: true };
  }
);
