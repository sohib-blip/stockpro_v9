import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  buildBoxSearchRows,
  extractBoxCodes,
  MAX_BOX_CODE_LENGTH,
  MAX_SEARCH_BOXES,
} from "@/lib/box-search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const MAX_SEARCH_BYTES = 32 * 1024;

// Columns read from boxes with the device (bin) they hold.
type SearchBoxRow = {
  id: string;
  box_code: string;
  floor: string | null;
  bins: { name: string } | null;
};

// The requested box IDs, checked before the search counts against the quota.
const searchSchema = z.unknown().transform((body, ctx) => {
  const boxCodes = extractBoxCodes(body);
  const problem =
    boxCodes.length === 0
      ? "Enter at least one box ID"
      : boxCodes.length > MAX_SEARCH_BOXES
        ? `Search supports at most ${MAX_SEARCH_BOXES} unique box IDs`
        : boxCodes.some((code) => code.length > MAX_BOX_CODE_LENGTH)
          ? `Box IDs must be at most ${MAX_BOX_CODE_LENGTH} characters`
          : null;
  if (problem) {
    ctx.addIssue({ code: "custom", message: problem });
    return z.NEVER;
  }
  return boxCodes;
});

// Dashboard > Box search: where exactly these boxes are.
export const POST = apiRoute(
  {
    access: ["can_dashboard"],
    body: searchSchema,
    maxBytes: MAX_SEARCH_BYTES,
    invalid: (issues) => issues[0]?.message ?? "Invalid box search request",
    workload: "boxSearch",
    failure: "Box search failed",
  },
  async ({ body: boxCodes, db }) => {
    // Exact matches only: the entered spelling plus its upper-case form, so a
    // box typed in lower case is still found without a pattern search.
    const lookupCodes = Array.from(
      new Set(boxCodes.flatMap((code) => [code, code.toUpperCase()]))
    );

    const { data, error } = await db
      .from("boxes")
      .select(`
        id,
        box_code,
        floor,
        bins (
          name
        )
      `)
      .in("box_code", lookupCodes)
      // Typing only: bins is many-to-one, so PostgREST returns an object.
      .overrideTypes<SearchBoxRow[], { merge: false }>();

    if (error) throw error;

    const boxes = (data || []).map((box) => ({
      id: String(box.id),
      box_code: String(box.box_code),
      floor: box.floor ? String(box.floor) : null,
      device: box.bins?.name ? String(box.bins.name) : null,
    }));

    const stockCounts = new Map<string, number>();
    if (boxes.length > 0) {
      const { data: counts, error: countError } = await db.rpc(
        "get_outbound_box_stock_counts",
        { p_box_ids: boxes.map((box) => box.id) }
      );
      if (countError) throw countError;

      for (const row of counts || []) {
        stockCounts.set(String(row.box_id), Number(row.stock_count || 0));
      }
    }

    const rows = buildBoxSearchRows(boxCodes, boxes, stockCounts);
    const foundQueries = new Set(
      rows.filter((row) => row.found).map((row) => row.query)
    );

    return Response.json(
      {
        ok: true,
        total: boxCodes.length,
        found: foundQueries.size,
        not_found: boxCodes.length - foundQueries.size,
        rows,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);
