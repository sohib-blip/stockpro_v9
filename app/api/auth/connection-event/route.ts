import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import { requireUserFromBearer, takeOverAppSession } from "@/lib/auth";

const takeoverSchema = z.object({
  event_id: z.string().uuid(),
});

// Session takeover after sign-in. The new session is not active yet, so the
// proxy lets this through: the bearer token and the server-recorded
// connection event are checked here instead.
export const PATCH = apiRoute(
  {
    access: "public",
    body: takeoverSchema,
    maxBytes: 4 * 1024,
    invalid: "Invalid connection event",
    failure: "Unable to take over the application session",
  },
  async ({ req, body }) => {
    const session = await requireUserFromBearer(req);
    if (!session.ok) return apiFailure(401, "Authentication required");

    const takenOver = await takeOverAppSession(
      session.user.id,
      session.sessionId,
      body.event_id
    );
    if (!takenOver) {
      return apiFailure(409, "Session takeover request is invalid or expired");
    }

    return { ok: true };
  }
);
