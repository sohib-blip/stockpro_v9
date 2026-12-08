import { NextResponse } from "next/server";

export type ApiIdentity = {
  userId: string;
  email: string;
  role: string;
};

export function getApiIdentity(req: Request): ApiIdentity {
  const userId = req.headers.get("x-stockpro-user-id")?.trim() ?? "";
  const email = req.headers.get("x-stockpro-user-email")?.trim() ?? "";
  const role = req.headers.get("x-stockpro-user-role")?.trim() ?? "";

  if (!userId || !email) {
    throw new Error("Authenticated API identity is missing");
  }

  return { userId, email, role };
}

// Per-user routes (NRD) only ever act on the signed-in account. Nobody,
// administrators included, can pass another email: a different
// `requestedEmail` returns null and the route answers foreignEmailResponse().
export function ownApiUserEmail(
  req: Request,
  requestedEmail?: unknown
): string | null {
  return ownUserEmail(getApiIdentity(req).email, requestedEmail);
}

// Same rule from the signed identity of an apiRoute (lib/api/route.ts).
export function ownUserEmail(email: string, requestedEmail?: unknown): string | null {
  if (requestedEmail === undefined || requestedEmail === null) return email;
  if (typeof requestedEmail !== "string") return null;

  const requested = requestedEmail.trim().toLowerCase();
  if (requested && requested !== email.toLowerCase()) return null;
  return email;
}

export function foreignEmailResponse() {
  return NextResponse.json(
    { ok: false, error: "You can only use your own account here." },
    { status: 403 }
  );
}
