import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { isDeviceId } from "@/lib/device-serials";
import { PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";
import QRCode from "qrcode";

export const runtime = "nodejs";

function mmToPt(mm: number) {
  return (mm / 25.4) * 72;
}

async function qrBuffer(text: string): Promise<Uint8Array> {
  const dataUrl = await QRCode.toDataURL(text, {
    errorCorrectionLevel: "M",
    margin: 1,
    scale: 6,
  });

  const base64 = dataUrl.split(",")[1];
  return Uint8Array.from(Buffer.from(base64, "base64"));
}

// The screens send these names for the device and the box; unknown fields
// are ignored.
const text = z.coerce.string().optional();
const labelSchema = z.object({
  imeis: z.array(z.unknown()).max(50_000).optional(),
  device: text,
  device_name: text,
  deviceName: text,
  bin_id: text,
  box_no: text,
  boxNo: text,
  box: text,
});
const generateSchema = z.object({
  labels: z.array(labelSchema).max(1000).optional(),
  w_mm: z.coerce.number().min(20).max(500).default(105),
  h_mm: z.coerce.number().min(20).max(500).default(155),
});

// Label Printing and Inbound: one QR label per box, as a PDF.
export const POST = apiRoute(
  {
    access: ["can_labels"],
    body: generateSchema,
    maxBytes: 4 * 1024 * 1024,
    failure: "Generation failed",
  },
  async ({ body }) => {
    const { labels, w_mm, h_mm } = body;

    if (!labels || labels.length === 0) {
      return Response.json(
        { ok: false, error: "No labels provided" },
        { status: 400 }
      );
    }

    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const PAGE_W = mmToPt(w_mm);
    const PAGE_H = mmToPt(h_mm);

    for (const label of labels) {
      const imeis: string[] = Array.from(
        new Set(
          (label.imeis || [])
            .map((x) => String(x).replace(/\D/g, ""))
            .filter(isDeviceId)
        )
      );

      if (!imeis.length) continue;

      const page = pdfDoc.addPage([PAGE_W, PAGE_H]);

      const qrContent = imeis.join("\n");
      const qrBytes = await qrBuffer(qrContent);
      const qrImage = await pdfDoc.embedPng(qrBytes);

      const margin = mmToPt(5);
      const contentWidth = PAGE_W - margin * 2;

      const qrSize = Math.min(contentWidth, PAGE_H * 0.6);
      const qrX = (PAGE_W - qrSize) / 2;
      const qrY = PAGE_H - qrSize - margin;

      page.drawImage(qrImage, {
        x: qrX,
        y: qrY,
        width: qrSize,
        height: qrSize,
      });

      let y = qrY - 20;

      // Resolve the display name for the selected inventory bin.
      const deviceName =
        label.device ||
        label.device_name ||
        label.deviceName ||
        label.bin_id ||
        "UNKNOWN DEVICE";

      const boxNo =
        label.box_no ||
        label.boxNo ||
        label.box ||
        "";

      const qty = imeis.length;

      // Centered text helper
      function drawCentered(text: string, size: number, usedFont: PDFFont) {
        const textWidth = usedFont.widthOfTextAtSize(text, size);
        const x = (PAGE_W - textWidth) / 2;

        page.drawText(text, {
          x,
          y,
          size,
          font: usedFont,
        });
      }

      drawCentered(deviceName, 12, fontBold);
      y -= 16;

      drawCentered(`BOX: ${boxNo}`, 10, font);
      y -= 14;

      drawCentered(`QTY IMEI: ${qty}`, 10, font);
    }

    const pdfBytes = await pdfDoc.save();
    const pdfBuffer = Buffer.from(pdfBytes);

    return new Response(pdfBuffer, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": "attachment; filename=labels.pdf",
      },
    });
  }
);
