import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { NextResponse } from "next/server";
import {
  loadDispatchInventoryItems,
  type DispatchInventoryItem,
} from "@/app/api/dispatch-planning/_server";
import { dispatchItemKey, inventoryBaseName } from "@/lib/dispatch-planning";
import {
  findKinesisNameConflict,
  parseDispatchDimensions,
  parseKinesisNames,
  recordAnswersToLabel,
} from "@/lib/dispatch-dimensions-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const MAX_BODY_BYTES = 8 * 1024;
const NOT_INSTALLED =
  "Dimensions cannot be saved yet. Apply the latest database migration.";

function reply(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

function toView(item: DispatchInventoryItem) {
  return {
    kind: item.kind,
    id: item.id,
    name: item.name,
    label: inventoryBaseName(item.name) || item.name,
    active: item.active,
    category: item.category,
    lengthCm: item.lengthCm,
    widthCm: item.widthCm,
    heightCm: item.heightCm,
    kinesisNames: item.kinesisNames,
  };
}

// Device Bins and Accessory Inventory records that can carry dimensions.
export const GET = apiRoute(
  {
    access: ["can_outbound", "can_bins"],
    failure: "Device and accessory records could not be loaded",
  },
  async () => {
    const inventory = await loadDispatchInventoryItems();
    if (!inventory.available) return reply(503, NOT_INSTALLED);
    return Response.json(
      { ok: true, items: inventory.items.map(toView) },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);

// Resolves an unknown Kinesis label from Dispatch Planning: stores dimensions
// on an existing device or accessory (remembering the label as one of its
// Kinesis names) or creates a hidden accessory for it.
export const POST = apiRoute(
  {
    access: ["can_outbound", "can_bins"],
    // The fields are checked below with the messages Dispatch Planning shows.
    body: z.unknown(),
    maxBytes: MAX_BODY_BYTES,
    invalid: "Invalid dimension request",
    failure: "The dimensions could not be saved",
  },
  async ({ body: parsed, identity, db }) => {
    const body = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;

    const label = String(body.label ?? "").replace(/\s+/g, " ").trim();
    if (!label || label.length > 200 || !dispatchItemKey(label)) {
      return reply(400, "The Kinesis label is missing");
    }
    const labelCheck = parseKinesisNames([label]);
    if (!labelCheck.ok) return reply(400, labelCheck.error);

    const dimensions = parseDispatchDimensions(body);
    if (!dimensions.ok) return reply(400, dimensions.error);
    if (!dimensions.dimensions) return reply(400, "Enter the length, width and height");
    const { lengthCm, widthCm, heightCm } = dimensions.dimensions;

    const target = (body.target && typeof body.target === "object" ? body.target : {}) as {
      kind?: unknown;
      id?: unknown;
      category?: unknown;
    };

    const inventory = await loadDispatchInventoryItems();
    if (!inventory.available) return reply(503, NOT_INSTALLED);
    const updatedBy = identity.email;

    if (target.kind === "new_accessory") {
      const existing = inventory.items.find(
        (item) =>
          item.kind === "accessory" &&
          dispatchItemKey(item.name) === dispatchItemKey(label)
      );
      if (existing) {
        return reply(409, `An accessory named "${existing.name}" already exists. Select it instead.`);
      }
      const conflict = findKinesisNameConflict(
        { kind: "accessory", kinesisNames: [label] },
        inventory.items
      );
      if (conflict) return reply(409, conflict);

      const category = ["Consumables", "Harness", "Vision", "Items"].includes(String(target.category))
        ? String(target.category)
        : "Items";
      const { error } = await db.from("accessory_bins").insert({
        name: label,
        category,
        current_stock: 0,
        minimum_stock: 0,
        active: false,
        length_cm: lengthCm,
        width_cm: widthCm,
        height_cm: heightCm,
        kinesis_names: [label],
      });
      if (error) throw error;
      console.info("DISPATCH DIMENSIONS ADDED", { label, kind: "new_accessory", updatedBy });
      return Response.json({
        ok: true,
        message: `${label} was added as a hidden accessory with its dimensions.`,
      });
    }

    if (target.kind !== "device" && target.kind !== "accessory") {
      return reply(400, "Choose the device or accessory this label refers to");
    }
    const record = inventory.items.find(
      (item) => item.kind === target.kind && item.id === String(target.id ?? "")
    );
    if (!record) return reply(404, "This device or accessory no longer exists");

    const kinesisNames = recordAnswersToLabel(record, label)
      ? record.kinesisNames
      : [...record.kinesisNames, label];
    const conflict = findKinesisNameConflict(
      { kind: record.kind, id: record.id, kinesisNames },
      inventory.items
    );
    if (conflict) return reply(409, conflict);

    const { error } = await db
      .from(record.kind === "device" ? "bins" : "accessory_bins")
      .update({
        length_cm: lengthCm,
        width_cm: widthCm,
        height_cm: heightCm,
        kinesis_names: kinesisNames,
      })
      .eq("id", record.id);
    if (error) throw error;

    console.info("DISPATCH DIMENSIONS ADDED", { label, kind: record.kind, id: record.id, updatedBy });
    const recordLabel = inventoryBaseName(record.name) || record.name;
    return Response.json({
      ok: true,
      message: `${recordLabel} now has dimensions and is recognised as "${label}".`,
    });
  }
);
