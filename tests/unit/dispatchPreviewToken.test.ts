import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDispatchPreviewToken,
  DispatchPreviewError,
  verifyDispatchPreviewToken,
} from "../../lib/dispatch-preview-token";
import type { DispatchOrder } from "../../lib/dispatch-planning";

const saved = {
  dedicated: process.env.DISPATCH_PREVIEW_SECRET,
  serviceRole: process.env.SUPABASE_SERVICE_ROLE_KEY,
};

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function makeToken() {
  return createDispatchPreviewToken({
    sourceHash: "a".repeat(64),
    sourceFilename: "dispatch.xlsx",
    sourceGeneratedAt: null,
    orders: [{ orderId: "ORDER-1" } as unknown as DispatchOrder],
  });
}

function signature(encoded: string, secret: string) {
  return createHmac("sha256", secret).update(encoded).digest("base64url");
}

describe("dispatch preview signing secret", () => {
  beforeEach(() => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = "unit-test-service-role";
  });

  afterEach(() => {
    restore("DISPATCH_PREVIEW_SECRET", saved.dedicated);
    restore("SUPABASE_SERVICE_ROLE_KEY", saved.serviceRole);
  });

  it("signs with DISPATCH_PREVIEW_SECRET when it is set", () => {
    process.env.DISPATCH_PREVIEW_SECRET = "unit-test-dispatch-secret";
    const token = makeToken();
    const [encoded, signed] = token.split(".");
    expect(signed).toBe(signature(encoded, "unit-test-dispatch-secret"));
    expect(signed).not.toBe(signature(encoded, "unit-test-service-role"));
    expect(verifyDispatchPreviewToken(token).orders).toHaveLength(1);
  });

  it("rejects a preview signed with another secret", () => {
    process.env.DISPATCH_PREVIEW_SECRET = "previous-dispatch-secret";
    const previous = makeToken();
    process.env.DISPATCH_PREVIEW_SECRET = "unit-test-dispatch-secret";
    expect(() => verifyDispatchPreviewToken(previous)).toThrow(
      /made before an update\. Refresh the preview/
    );
    // Meant for the screen: the confirm route shows this message as is.
    expect(() => verifyDispatchPreviewToken(previous)).toThrow(DispatchPreviewError);
    expect(() => verifyDispatchPreviewToken("not-a-token")).toThrow(DispatchPreviewError);
  });

  it("never falls back to the service-role key", () => {
    process.env.DISPATCH_PREVIEW_SECRET = "unit-test-dispatch-secret";
    const token = makeToken();
    delete process.env.DISPATCH_PREVIEW_SECRET;
    expect(() => makeToken()).toThrow("DISPATCH_PREVIEW_SECRET is not set");
    expect(() => verifyDispatchPreviewToken(token)).toThrow(
      "DISPATCH_PREVIEW_SECRET is not set"
    );
    // A configuration problem: the confirm route hides this message.
    let thrown: unknown;
    try {
      verifyDispatchPreviewToken(token);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).not.toBeInstanceOf(DispatchPreviewError);
  });
});
