import { createHmac, timingSafeEqual } from "node:crypto";
import type { DispatchOrder } from "@/lib/dispatch-planning";

export type DispatchPreviewTokenPayload = {
  version: 1;
  expiresAt: number;
  sourceHash: string;
  sourceFilename: string;
  sourceGeneratedAt: string | null;
  orders: DispatchOrder[];
};

// A preview the user must refresh: its message is meant for the screen,
// unlike a missing secret or an unreadable token.
export class DispatchPreviewError extends Error {}

// Dedicated signing secret, different in each environment. There is no
// fallback: without it, previews cannot be signed or checked.
function secret() {
  const dedicated = process.env.DISPATCH_PREVIEW_SECRET;
  if (!dedicated) {
    throw new Error(
      "DISPATCH_PREVIEW_SECRET is not set: dispatch previews cannot be signed"
    );
  }
  return dedicated;
}

export function createDispatchPreviewToken(
  payload: Omit<DispatchPreviewTokenPayload, "version" | "expiresAt">
) {
  const complete: DispatchPreviewTokenPayload = {
    ...payload,
    version: 1,
    expiresAt: Date.now() + 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(complete)).toString("base64url");
  const signature = createHmac("sha256", secret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
}

export function verifyDispatchPreviewToken(token: string) {
  const [encoded, signature, extra] = token.split(".");
  if (!encoded || !signature || extra) throw new DispatchPreviewError("Invalid dispatch preview");
  const expected = createHmac("sha256", secret()).update(encoded).digest();
  const received = Buffer.from(signature, "base64url");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    // Also reached by a preview signed before the signing secret changed.
    throw new DispatchPreviewError(
      "This dispatch preview is invalid or was made before an update. Refresh the preview before confirming."
    );
  }

  const payload = JSON.parse(
    Buffer.from(encoded, "base64url").toString("utf8")
  ) as DispatchPreviewTokenPayload;
  if (
    payload.version !== 1 ||
    !Number.isFinite(payload.expiresAt) ||
    payload.expiresAt < Date.now() ||
    !/^[a-f0-9]{64}$/.test(payload.sourceHash) ||
    !Array.isArray(payload.orders) ||
    payload.orders.length === 0
  ) {
    throw new DispatchPreviewError("Dispatch preview has expired or is invalid");
  }
  return payload;
}
