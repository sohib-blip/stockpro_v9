import { NextResponse } from "next/server";
import { z } from "zod";
import { supabaseService } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_DEVICE_BIN_NAME_LENGTH = 120;

const UNIQUE_VIOLATION = "23505";

const createSchema = z.object({
  name: z.string().trim().min(1).max(MAX_DEVICE_BIN_NAME_LENGTH),
});

function failure(message: string, status: number) {
  return NextResponse.json({ ok: false, error: message }, { status });
}

// ilike treats % and _ as wildcards: match the typed name literally.
function literalPattern(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function duplicateMessage(name: string) {
  return `A device bin named ${name} already exists`;
}

// Inventory Setup > Device Bins: add a device bin.
export async function POST(req: Request) {
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const tooLong = parsed.error.issues.some((issue) => issue.code === "too_big");
    return failure(
      tooLong
        ? `Device bin name must be at most ${MAX_DEVICE_BIN_NAME_LENGTH} characters`
        : "Device bin name is required",
      400
    );
  }
  const { name } = parsed.data;

  try {
    const supabase = supabaseService();
    // The database only refuses exact duplicates; FMB140 and fmb140 would
    // look like the same device everywhere else in the app.
    const { data: existing, error: lookupError } = await supabase
      .from("bins")
      .select("name")
      .ilike("name", literalPattern(name))
      .limit(1);
    if (lookupError) throw lookupError;
    if (existing && existing.length > 0) {
      return failure(duplicateMessage(existing[0].name), 409);
    }

    const { error } = await supabase.from("bins").insert({ name });
    if (error?.code === UNIQUE_VIOLATION) return failure(duplicateMessage(name), 409);
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("DEVICE BIN CREATE ERROR", error);
    return failure("The device bin could not be created", 500);
  }
}
