import { NextResponse } from "next/server";

// Who acts, as handed to route helpers (lib/api/route.ts gives a superset).
export type ApiIdentity = {
  userId: string;
  email: string;
  role: string;
};

// Per-user routes (NRD) only ever act on the signed-in account (`email`, from
// the signed identity of lib/api/route.ts). Nobody, administrators included,
// can pass another email: a different `requestedEmail` returns null and the
// route answers foreignEmailResponse().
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
