import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  createReturnTemplateWorkbook,
  readAllReturnTemplatePages,
  returnTemplateFilename,
  type ReturnTemplateRow,
} from "@/lib/return-template-export";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const operationIdSchema = z.string().uuid();

function workbookResponse(buffer: ArrayBuffer, filename: string, rowCount: number) {
  return new NextResponse(buffer, {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-StockPro-Return-Count": String(rowCount),
    },
  });
}

function brusselsDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Brussels",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Empty operation_id means the new-returns batch.
const querySchema = z.object({
  operation_id: z.preprocess((value) => value || undefined, operationIdSchema.optional()),
});

// Customer Returns: the customer template for one operation, or for every
// return not exported yet (claimed as a batch, released again on failure).
export const GET = apiRoute(
  {
    access: ["can_returns"],
    query: querySchema,
    invalid: "Invalid return operation",
    failure: "New returns export failed",
  },
  async ({ query: { operation_id: operationId }, identity, db }) => {
    if (operationId) {
      try {
        const data = await readAllReturnTemplatePages(async (from, to) => {
          const { data: page, error } = await db
            .from("return_records")
            .select("id,imei,return_status,return_reason,return_ref,created_at")
            .eq("operation_id", operationId)
            .order("created_at", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to);
          if (error) throw error;
          return page;
        });
        if (!data.length) {
          return apiFailure(404, "Return operation not found");
        }

        const buffer = await createReturnTemplateWorkbook(
          data as ReturnTemplateRow[]
        );
        const operationLabel =
          String(data[0].return_ref || "").trim() || operationId.slice(0, 8);
        return workbookResponse(
          buffer,
          returnTemplateFilename(operationLabel),
          data.length
        );
      } catch (error) {
        console.error("RETURN OPERATION TEMPLATE EXPORT ERROR", error);
        return apiFailure(500, "Return operation export failed");
      }
    }

    const batchId = randomUUID();
    let claimed = false;
    try {
      const { data, error } = await db.rpc(
        "claim_return_template_export_batch_v2",
        {
          p_batch_id: batchId,
          p_actor_id: identity.userId,
          p_actor: identity.email,
          p_limit: 50_000,
        }
      );
      if (error) throw error;
      // From here the batch may hold claimed rows: any failure releases it.
      claimed = true;

      // The claim response itself is capped by Supabase (max_rows), so the file
      // is built from the claimed batch read back page by page, and it must hold
      // exactly the number of rows the claim marked as exported.
      const { data: batch, error: batchError } = await db
        .from("return_template_export_batches")
        .select("row_count")
        .eq("id", batchId)
        .maybeSingle();
      if (batchError) throw batchError;

      if (!batch) {
        if ((data || []).length > 0) {
          throw new Error("Return export batch is missing after the claim");
        }
        return apiFailure(409, "No new returns are waiting to be exported.");
      }

      const claimedRows = await readAllReturnTemplatePages(async (from, to) => {
        const { data: page, error: pageError } = await db
          .from("return_records")
          .select("id,imei,return_status,return_reason,created_at")
          .eq("template_export_batch_id", batchId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to);
        if (pageError) throw pageError;
        return page;
      });

      const expectedCount = Number(batch.row_count);
      const uniqueIds = new Set(claimedRows.map((row) => row.id));
      if (
        claimedRows.length !== expectedCount ||
        uniqueIds.size !== claimedRows.length
      ) {
        throw new Error(
          `Return export incomplete: ${claimedRows.length} rows read, ${expectedCount} claimed`
        );
      }
      if (claimedRows.length === 0) {
        return apiFailure(409, "No new returns are waiting to be exported.");
      }

      const rows = claimedRows as ReturnTemplateRow[];

      const buffer = await createReturnTemplateWorkbook(rows);
      return workbookResponse(
        buffer,
        returnTemplateFilename(`${brusselsDate()}-${rows.length}`),
        rows.length
      );
    } catch (error) {
      if (claimed) {
        const { error: releaseError } = await db.rpc(
          "release_return_template_export_batch",
          {
            p_batch_id: batchId,
            p_actor_id: identity.userId,
          }
        );
        if (releaseError) {
          console.error("RETURN TEMPLATE EXPORT RELEASE ERROR", releaseError);
        }
      }
      console.error("RETURN TEMPLATE EXPORT ERROR", error);
      return apiFailure(500, "New returns export failed");
    }
  }
);
