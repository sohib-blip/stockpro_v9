import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";

const MAX_PREVIEW_BOXES = 100;
const MAX_TRANSFER_PREVIEW_BYTES = 64 * 1024;

const previewSchema = z.object({
  box_codes: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(MAX_PREVIEW_BOXES),
  source_bin_id: z.string().uuid(),
  target_floor: z.string().trim().min(1).max(50),
});

// Rows returned by preview_box_transfer (bigint arrives as a number).
type TransferPreviewBox = {
  box_id: string;
  box_code: string;
  current_floor: string | null;
  device: string | null;
  imei_count: number | string | null;
};

// Stock Transfers: check the boxes before they move.
export const POST = apiRoute(
  {
    access: ["can_transfer"],
    body: previewSchema,
    maxBytes: MAX_TRANSFER_PREVIEW_BYTES,
    invalid: `Select between 1 and ${MAX_PREVIEW_BOXES} valid boxes.`,
    workload: "transferPreview",
    failure: "Transfer preview failed",
  },
  async ({ body, db }) => {
    const boxCodes = Array.from(new Set(body.box_codes));
    const { data, error } = await db.rpc(
      "preview_box_transfer",
      {
        p_box_codes: boxCodes,
        p_source_bin_id: body.source_bin_id,
        p_target_floor: body.target_floor,
      }
    );

    if (error) throw error;
    const boxes: TransferPreviewBox[] = data || [];

    if (boxes.length !== boxCodes.length) {
      return Response.json(
        {
          ok: false,
          error: "One or more boxes were not found in the selected device.",
        },
        { status: 400 }
      );
    }

    for (const box of boxes) {
      if (box.current_floor === body.target_floor) {
        return Response.json(
          {
            ok: false,
            error: `Box ${box.box_code} is already on floor ${body.target_floor}.`,
          },
          { status: 400 }
        );
      }

      if (Number(box.imei_count || 0) === 0) {
        return Response.json(
          { ok: false, error: `Box ${box.box_code} is empty.` },
          { status: 400 }
        );
      }
    }

    const result = boxes.map((box) => ({
      box_code: box.box_code,
      device: box.device || "Unknown",
      current_floor: box.current_floor,
      imei_count: Number(box.imei_count || 0),
    }));

    return Response.json({
      ok: true,
      preview: true,
      boxes: result,
      total_boxes: result.length,
      total_items: result.reduce(
        (total, box) => total + box.imei_count,
        0
      ),
      target_floor: body.target_floor,
    });
  }
);
