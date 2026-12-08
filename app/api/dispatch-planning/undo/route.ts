import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  operation_id: z.string().uuid(),
  batch_id: z.string().uuid(),
});

// Dispatch Planning > History: undo a confirmed dispatch batch.
export const POST = apiRoute(
  {
    access: ["can_outbound"],
    body: schema,
    maxBytes: 16 * 1024,
    invalid: "Invalid dispatch undo request.",
    failure: "Dispatch batch could not be undone.",
  },
  async ({ body, identity, db }) => {
    const { data, error } = await db.rpc("undo_dispatch_batch", {
      p_operation_id: body.operation_id,
      p_actor_id: identity.userId,
      p_actor: identity.email,
      p_batch_id: body.batch_id,
    });
    if (error) {
      return Response.json(
        {
          ok: false,
          error: inventoryCommandErrorMessage(
            error,
            "Dispatch batch could not be undone."
          ),
        },
        { status: inventoryCommandErrorStatus(error) }
      );
    }
    return Response.json(data);
  }
);
