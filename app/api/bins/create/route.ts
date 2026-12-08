import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_DEVICE_BIN_NAME_LENGTH = 120;

const UNIQUE_VIOLATION = "23505";

const createSchema = z.object({
  name: z.string().trim().min(1).max(MAX_DEVICE_BIN_NAME_LENGTH),
});

// ilike treats % and _ as wildcards: match the typed name literally.
function literalPattern(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function duplicateMessage(name: string) {
  return `A device bin named ${name} already exists`;
}

// Inventory Setup > Device Bins: add a device bin.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: createSchema,
    invalid: (issues) =>
      issues.some((issue) => issue.code === "too_big")
        ? `Device bin name must be at most ${MAX_DEVICE_BIN_NAME_LENGTH} characters`
        : "Device bin name is required",
    failure: "The device bin could not be created",
  },
  async ({ body: { name }, db }) => {
    // The database only refuses exact duplicates; FMB140 and fmb140 would
    // look like the same device everywhere else in the app.
    const { data: existing, error: lookupError } = await db
      .from("bins")
      .select("name")
      .ilike("name", literalPattern(name))
      .limit(1);
    if (lookupError) throw lookupError;
    if (existing && existing.length > 0) {
      return apiFailure(409, duplicateMessage(existing[0].name));
    }

    const { error } = await db.from("bins").insert({ name });
    if (error?.code === UNIQUE_VIOLATION) return apiFailure(409, duplicateMessage(name));
    if (error) throw error;
    return { ok: true };
  }
);
