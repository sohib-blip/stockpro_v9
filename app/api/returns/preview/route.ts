import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  RETURN_STATUS_VALUES,
  extractReturnImeis,
  matchReturnDeviceOption,
  mergeReturnDeviceOptions,
  returnRequiresCanonicalItem,
} from "@/lib/returns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// 25,000 characters of pasted IMEIs or 500 lines, plus the return status.
const MAX_BODY_BYTES = 128 * 1024;

const returnPreviewSchema = z
  .object({
    imeisText: z.string().max(25_000).optional().default(""),
    lines: z
      .array(
        z.object({
          imei: z.string().regex(/^\d{15}$/),
          reported_device: z.string().trim().max(200).nullish(),
        })
      )
      .max(500)
      .optional(),
    return_status: z.enum(RETURN_STATUS_VALUES),
    reported_device: z.string().trim().max(200).nullish(),
  })
  .superRefine((command, context) => {
    if (!command.imeisText.trim() && !command.lines?.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["lines"],
        message: "At least one returned IMEI is required",
      });
    }
  });

// Columns read from items with the box and device (bin) they were last in.
type ReturnItemRow = {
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

type ValidReturn = {
  item_id: string | null;
  imei: string;
  device_id?: string | null;
  device: string | null | undefined;
  reported_device: string | null | undefined;
  previous_box: string;
  previous_floor: string;
  return_status: string;
  stock_action: "added_to_stock" | "no_stock_change";
  inventory_match: "known" | "unknown";
};

// Customer Returns: check the returned IMEIs before they are recorded.
export const POST = apiRoute(
  {
    access: ["can_returns"],
    body: returnPreviewSchema,
    maxBytes: MAX_BODY_BYTES,
    invalid: "Invalid return preview",
    failure: "Return preview failed",
  },
  async ({ body, db }) => {
    const submittedLines = body.lines?.length
      ? body.lines.map((line) => ({
          imei: line.imei,
          reported_device: line.reported_device?.trim() || null,
        }))
      : extractReturnImeis(body.imeisText).map((imei) => ({
          imei,
          reported_device: body.reported_device?.trim() || null,
        }));
    const imeis = submittedLines.map((line) => line.imei);

    if (imeis.length === 0) {
      return apiFailure(400, "No valid IMEIs found");
    }

    if (imeis.length > 500) {
      return apiFailure(400, "A maximum of 500 IMEIs can be returned at once");
    }

    if (new Set(imeis).size !== imeis.length) {
      return apiFailure(400, "Each IMEI can appear only once in the same return");
    }

    const reportedDeviceByImei = new Map<string, string>();
    if (body.return_status !== "available") {
      const { data: bins, error: binsError } = await db
        .from("bins")
        .select("name")
        .order("name", { ascending: true });
      if (binsError) throw binsError;

      const options = mergeReturnDeviceOptions(
        (bins || []).map((bin) => String(bin.name || ""))
      );
      for (const line of submittedLines) {
        const reportedDevice = matchReturnDeviceOption(
          line.reported_device || body.reported_device || "",
          options
        );
        if (!reportedDevice) {
          return apiFailure(400, `Select a valid device for IMEI ${line.imei}`);
        }
        reportedDeviceByImei.set(line.imei, reportedDevice);
      }
    }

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
      .overrideTypes<ReturnItemRow[], { merge: false }>();

    if (error) throw error;

    const foundMap = new Map((data || []).map((x) => [String(x.imei), x]));

    const valid_returns: ValidReturn[] = [];
    const already_in_stock: string[] = [];
    const unknown_imeis: string[] = [];

    for (const imei of imeis) {
      const item = foundMap.get(imei);

      if (!item) {
        if (returnRequiresCanonicalItem(body.return_status)) {
          unknown_imeis.push(imei);
          continue;
        }

        valid_returns.push({
          item_id: null,
          imei,
          device: reportedDeviceByImei.get(imei),
          reported_device: reportedDeviceByImei.get(imei),
          previous_box: "",
          previous_floor: "",
          return_status: body.return_status,
          stock_action: "no_stock_change",
          inventory_match: "unknown",
        });
        continue;
      }

      if (String(item.status).toUpperCase() === "IN") {
        already_in_stock.push(imei);
        continue;
      }

      if (String(item.status).toUpperCase() === "OUT") {
        valid_returns.push({
          item_id: item.item_id,
          imei: item.imei,
          device_id: item.device_id,
          device:
            reportedDeviceByImei.get(imei) ||
            item.boxes?.bins?.name ||
            item.device_id,
          reported_device: reportedDeviceByImei.get(imei) || null,
          previous_box: item.boxes?.box_code || "",
          previous_floor: item.boxes?.floor || "",
          return_status: body.return_status,
          stock_action:
            body.return_status === "available"
              ? "added_to_stock"
              : "no_stock_change",
          inventory_match: "known",
        });
      }
    }

    const breakdown: Record<string, number> = {};
    for (const item of valid_returns) {
      // Same key as indexing with the value itself (a missing device counts as "undefined").
      const key = String(item.device);
      breakdown[key] = (breakdown[key] || 0) + 1;
    }

    const reportedDevices = Array.from(
      new Set(reportedDeviceByImei.values())
    );

    return {
      ok: true,
      total_scanned: imeis.length,
      valid_returns,
      already_in_stock,
      unknown_imeis,
      return_status: body.return_status,
      reported_device:
        reportedDevices.length === 1 ? reportedDevices[0] : null,
      device_count: Object.keys(breakdown).length,
      stock_action:
        body.return_status === "available"
          ? "added_to_stock"
          : "no_stock_change",
      breakdown: Object.entries(breakdown).map(([device, qty]) => ({ device, qty })),
    };
  }
);
