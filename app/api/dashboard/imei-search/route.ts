import { z } from "zod";
import { isDeviceId } from "@/lib/device-serials";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const MAX_SEARCH_IMEIS = 200;
const MAX_SEARCH_BYTES = 32 * 1024;

function extractImeis(body: unknown) {
  if (!body || typeof body !== "object") return [];

  const value = body as { imeisText?: unknown; imeis?: unknown };
  const inputs = Array.isArray(value.imeis)
    ? value.imeis
    : [value.imeisText ?? value.imeis ?? ""];

  return Array.from(
    new Set(
      inputs
        .flatMap((input) => String(input ?? "").split(/\D+/g))
        .filter(isDeviceId)
    )
  );
}

// Columns read from items with the box and device (bin) they are in.
type SearchItemRow = {
  item_id: string;
  imei: string;
  status: string;
  box_id: string | null;
  device_id: string | null;
  boxes: {
    box_code: string;
    floor: string | null;
    bins: { name: string } | null;
  } | null;
};

// The requested IMEIs, checked before the search counts against the quota.
const searchSchema = z.unknown().transform((body, ctx) => {
  const imeis = extractImeis(body);
  if (imeis.length === 0) {
    ctx.addIssue({
      code: "custom",
      message: "Enter at least one valid 15-digit IMEI or 12-digit MatrixIQ serial number",
    });
    return z.NEVER;
  }
  if (imeis.length > MAX_SEARCH_IMEIS) {
    ctx.addIssue({
      code: "custom",
      message: `Search supports at most ${MAX_SEARCH_IMEIS} unique IMEIs`,
    });
    return z.NEVER;
  }
  return imeis;
});

// Dashboard > IMEI search: where exactly these IMEIs are.
export const POST = apiRoute(
  {
    access: ["can_dashboard"],
    body: searchSchema,
    maxBytes: MAX_SEARCH_BYTES,
    invalid: (issues) => issues[0]?.message ?? "Invalid IMEI search request",
    workload: "imeiSearch",
    failure: "IMEI search failed",
  },
  async ({ body: imeis, db }) => {
    const { data, error } = await db
      .from("items")
      .select(`
        item_id,
        imei,
        status,
        box_id,
        device_id,
        boxes (
          box_code,
          floor,
          bins (
            name
          )
        )
      `)
      .in("imei", imeis)
      // Typing only: boxes and bins are many-to-one, so PostgREST returns objects.
      .overrideTypes<SearchItemRow[], { merge: false }>();

    if (error) throw error;

    const found = new Map(
      (data || []).map((item) => [String(item.imei), item])
    );
    const rows = imeis.map((imei) => {
      const item = found.get(imei);
      const box = item?.boxes;

      return {
        imei,
        found: Boolean(item),
        device: item ? box?.bins?.name || "Unknown" : null,
        box_id: item ? box?.box_code || null : null,
        location: item ? box?.floor || null : null,
        status: item ? String(item.status || "Unknown").toUpperCase() : null,
      };
    });

    return Response.json(
      {
        ok: true,
        total: rows.length,
        found: rows.filter((row) => row.found).length,
        not_found: rows.filter((row) => !row.found).length,
        rows,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);
