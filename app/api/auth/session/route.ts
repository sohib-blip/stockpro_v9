import { PERMISSION_KEYS } from "@/lib/access-control";
import { apiFailure, apiRoute } from "@/lib/api/route";
import { endAppSession } from "@/lib/auth";
import { sessionIdFromAccessToken } from "@/lib/security/app-session";

// The proxy has just checked that this application session is still the
// active one (any permission opens it); the signed identity carries that.
const checkSession = apiRoute(
  { access: PERMISSION_KEYS, failure: "Unable to verify the application session" },
  async () =>
    Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } })
);

export const GET = checkSession;
export const PATCH = checkSession;

// Sign out: ends this application session (the one of the bearer token the
// proxy verified for this request).
export const DELETE = apiRoute(
  { access: PERMISSION_KEYS, failure: "Unable to end application session" },
  async ({ req, identity }) => {
    const token = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    const sessionId = token ? sessionIdFromAccessToken(token) : null;
    if (!sessionId) return apiFailure(401, "Authentication required");

    await endAppSession(identity.userId, sessionId);
    return { ok: true };
  }
);
