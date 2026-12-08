import { NextResponse } from "next/server";
import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { activateAppSession, supabaseAnon } from "@/lib/auth";
import {
  connectionMetadata,
  recordConnectionEvent,
} from "@/lib/security/connection-events";
import {
  acquireWorkloadLease,
  loginQuotaPrincipal,
  releaseWorkloadLease,
  workloadRejectionResponse,
} from "@/lib/security/workload-budget";
import { sessionIdFromAccessToken } from "@/lib/security/app-session";
import { clientQuotaKey } from "@/lib/security/client-ip";

export const dynamic = "force-dynamic";

const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(4096),
});

function noStoreJson(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function safeFailureReason(error: { code?: string; status?: number }) {
  if (error.status === 429 || error.code?.includes("rate_limit")) {
    return "rate_limited";
  }
  if (error.code === "email_not_confirmed") return "email_not_confirmed";
  return "invalid_credentials";
}

// Sign-in: the only public application API. Supabase Auth checks the
// password; attempts are rate-limited per email + address and per address.
export const POST = apiRoute(
  {
    access: "public",
    body: loginSchema,
    maxBytes: 8 * 1024,
    invalid: "Please enter a valid email and password",
    failure: "Unable to sign in",
  },
  async ({ req, body }) => {
    const email = body.email.toLowerCase();
    const metadata = connectionMetadata(req);
    // Sign-in attempts count per email + address and, more widely, per address:
    // wrong passwords typed elsewhere cannot lock someone out of their account.
    const source = clientQuotaKey(req);
    const admission = await acquireWorkloadLease(req, "login", {
      principal: loginQuotaPrincipal(email, source),
      source,
    });
    if (!admission.ok) return workloadRejectionResponse(admission);

    try {
      const supabase = supabaseAnon();
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password: body.password,
      });

      if (error || !data.session || !data.user) {
        const reason = safeFailureReason(error || {});
        await recordConnectionEvent({
          ...metadata,
          user_id: null,
          email,
          successful: false,
          failure_reason: reason,
        });

        return noStoreJson(
          {
            ok: false,
            error:
              reason === "rate_limited"
                ? "Too many login attempts. Please try again later."
                : "Incorrect email or password",
          },
          reason === "rate_limited" ? 429 : 401
        );
      }

      const sessionId = sessionIdFromAccessToken(data.session.access_token);
      if (!sessionId) {
        await supabase.auth.signOut({ scope: "local" });
        return noStoreJson(
          { ok: false, error: "Unable to establish a secure session" },
          503
        );
      }

      let activation: "activated" | "conflict";
      try {
        activation = await activateAppSession(
          data.user.id,
          sessionId,
          data.user.email || email
        );
      } catch {
        await supabase.auth.signOut({ scope: "local" });
        return noStoreJson(
          { ok: false, error: "Unable to establish a secure session" },
          503
        );
      }

      const eventId = await recordConnectionEvent({
        ...metadata,
        user_id: data.user.id,
        email: data.user.email || email,
        successful: true,
        auth_session_id: sessionId,
      });

      if (activation === "conflict" && !eventId) {
        await supabase.auth.signOut({ scope: "local" });
        return noStoreJson(
          { ok: false, error: "Unable to authorize session takeover" },
          503
        );
      }

      return noStoreJson({
        ok: true,
        event_id: eventId,
        stockpro_session_id: sessionId,
        requires_takeover: activation === "conflict",
        session: {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
        },
      });
    } finally {
      await releaseWorkloadLease(admission.leaseId);
    }
  }
);
