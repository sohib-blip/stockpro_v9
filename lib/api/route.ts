import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";
import { hasPermission, type PermissionKey } from "../access-control";
import { supabaseService } from "../auth";
import {
  PayloadTooLargeError,
  readBodyWithinLimit,
} from "../security/request-budget";
import {
  acquireWorkloadLease,
  releaseWorkloadLease,
  workloadRejectionResponse,
  type WorkloadName,
} from "../security/workload-budget";
import { readSignedIdentity, type SignedIdentity } from "./identity-signature";

// Default ceiling for a JSON request body; routes that receive long lists
// (IMEIs, workbook rows) raise it with `maxBytes`.
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

type ApiRouteOptions<Body, Query> = {
  // Permissions that open this route: any one of them, or the admin role.
  // Must equal the proxy policy for the path (lib/access-control.ts); a test
  // checks every route against it.
  access: readonly PermissionKey[];
  // JSON body schema. The body is read with a size limit (413 above it) and
  // refused with 400 when it does not match.
  body?: z.ZodType<Body>;
  maxBytes?: number;
  // Query-string schema (unknown parameters such as cache busters are ignored
  // by z.object).
  query?: z.ZodType<Query>;
  // The route's own 400 message, when the screen shows a specific text; it
  // receives the schema issues (none when the body is not JSON). By default
  // the message names the first invalid field and why.
  invalid?: string | ((issues: readonly z.core.$ZodIssue[]) => string);
  // Error classes the handler throws for bad input (an unreadable workbook,
  // a missing file): answered 400 with their own message.
  inputErrors?: ReadonlyArray<abstract new (...args: never[]) => Error>;
  // Optional rate and concurrency budget (lib/security/workload-budget.ts).
  workload?: WorkloadName;
  // Neutral message sent to the browser for an unexpected failure; the error
  // itself goes to the server log only.
  failure: string;
};

export type ApiRouteContext<Body, Query> = {
  req: Request;
  identity: SignedIdentity;
  db: SupabaseClient;
  body: Body;
  query: Query;
};

type ApiRouteHandler<Body, Query> = (
  context: ApiRouteContext<Body, Query>
) => Promise<Response | object> | Response | object;

export type ApiRoute = ((req: Request) => Promise<Response>) & {
  access: readonly PermissionKey[];
};

export function apiFailure(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

function invalidRequest(issues: readonly z.core.$ZodIssue[]) {
  const issue = issues[0];
  if (!issue) return "Invalid request";
  const field = issue.path.map(String).join(".");
  return field
    ? `Invalid request: ${field}: ${issue.message}`
    : `Invalid request: ${issue.message}`;
}

async function readJson(req: Request, maxBytes: number) {
  const bytes = await readBodyWithinLimit(req, maxBytes);
  if (bytes.length === 0) return { ok: true as const, value: undefined };
  try {
    return { ok: true as const, value: JSON.parse(bytes.toString("utf8")) as unknown };
  } catch {
    return { ok: false as const };
  }
}

// One envelope for every API route: signed identity, required permission,
// database client, bounded and validated input, optional workload budget and
// neutral errors. The proxy still runs first; this repeats its decision from
// the signed headers without another database round trip.
export function apiRoute<Body = undefined, Query = undefined>(
  options: ApiRouteOptions<Body, Query>,
  handler: ApiRouteHandler<Body, Query>
): ApiRoute {
  if (options.access.length === 0) {
    throw new Error("apiRoute needs at least one permission");
  }

  const route = async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname;

    const signed = readSignedIdentity(req);
    if (!signed.ok) {
      if (signed.reason === "unavailable") {
        console.error(`API ${req.method} ${pathname}: identity signing key is missing`);
        return apiFailure(503, "Unable to verify permissions");
      }
      return apiFailure(401, "Authentication required");
    }
    const { identity } = signed;
    if (!hasPermission(identity.access, options.access)) {
      return apiFailure(
        403,
        identity.access.role ? "Insufficient permissions" : "No role assigned"
      );
    }

    let leaseId: string | null = null;
    try {
      const invalid = (issues: readonly z.core.$ZodIssue[], fallback: string) =>
        apiFailure(
          400,
          typeof options.invalid === "function"
            ? options.invalid(issues)
            : options.invalid ?? fallback
        );

      let query = undefined as Query;
      if (options.query) {
        const parsed = options.query.safeParse(
          Object.fromEntries(new URL(req.url).searchParams)
        );
        if (!parsed.success) {
          return invalid(parsed.error.issues, invalidRequest(parsed.error.issues));
        }
        query = parsed.data;
      }

      let body = undefined as Body;
      if (options.body) {
        const json = await readJson(req, options.maxBytes ?? DEFAULT_MAX_BODY_BYTES);
        if (!json.ok) return invalid([], "Invalid request: the body is not valid JSON");
        const parsed = options.body.safeParse(json.value);
        if (!parsed.success) {
          return invalid(parsed.error.issues, invalidRequest(parsed.error.issues));
        }
        body = parsed.data;
      }

      if (options.workload) {
        const admission = await acquireWorkloadLease(req, options.workload, {
          principal: identity.userId,
        });
        if (!admission.ok) return workloadRejectionResponse(admission);
        leaseId = admission.leaseId;
      }

      const result = await handler({
        req,
        identity,
        db: supabaseService(),
        body,
        query,
      });
      return result instanceof Response ? result : NextResponse.json(result);
    } catch (error) {
      // Size-limit messages are written by us and name the limit hit.
      if (error instanceof PayloadTooLargeError) {
        return apiFailure(413, error.message || "Request payload is too large");
      }
      if (options.inputErrors?.some((type) => error instanceof type)) {
        return apiFailure(400, (error as Error).message);
      }
      console.error(`API ${req.method} ${pathname} failed:`, error);
      return apiFailure(500, options.failure);
    } finally {
      if (leaseId) await releaseWorkloadLease(leaseId);
    }
  };

  return Object.assign(route, { access: options.access });
}
