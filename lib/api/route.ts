import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";
import { hasPermission, type PermissionKey } from "../access-control";
import { supabaseService } from "../auth";
import { isCronRequestAuthorized } from "../cron/lowStockPolicy";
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

// Permissions that open a route: any one of them, or the admin role. Must
// equal the proxy policy for the path (lib/access-control.ts); a test checks
// every route against it. Two routes kinds have no signed identity, because
// the proxy lets them through on purpose: "public" (sign-in and session
// takeover, which check credentials or the bearer token themselves) and
// "cron" (scheduled jobs, authenticated here with CRON_SECRET).
export type ApiAccess = readonly PermissionKey[] | "public" | "cron";

type IdentityFor<Access extends ApiAccess> = Access extends readonly PermissionKey[]
  ? SignedIdentity
  : null;

type ApiRouteOptions<Access extends ApiAccess, Body, Query> = {
  access: Access;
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
  // Optional rate and concurrency budget (lib/security/workload-budget.ts),
  // counted per signed user: routes with a permission list only.
  workload?: Access extends readonly PermissionKey[] ? WorkloadName : never;
  // Neutral message sent to the browser for an unexpected failure; the error
  // itself goes to the server log only.
  failure: string;
};

export type ApiRouteContext<Access extends ApiAccess, Body, Query> = {
  req: Request;
  identity: IdentityFor<Access>;
  // Created on first use.
  db: SupabaseClient;
  body: Body;
  query: Query;
};

type ApiRouteHandler<Access extends ApiAccess, Body, Query> = (
  context: ApiRouteContext<Access, Body, Query>
) => Promise<Response | object> | Response | object;

export type ApiRoute = ((req: Request) => Promise<Response>) & {
  access: ApiAccess;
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
export function apiRoute<
  const Access extends ApiAccess,
  Body = undefined,
  Query = undefined,
>(
  options: ApiRouteOptions<Access, Body, Query>,
  handler: ApiRouteHandler<Access, Body, Query>
): ApiRoute {
  const access: ApiAccess = options.access;
  if (typeof access !== "string" && access.length === 0) {
    throw new Error("apiRoute needs at least one permission");
  }

  // Signed identity and permission, CRON_SECRET, or nothing for public routes.
  function admit(req: Request, pathname: string) {
    if (access === "public") return { ok: true as const, identity: null };
    if (access === "cron") {
      return isCronRequestAuthorized(req.headers.get("authorization"), process.env.CRON_SECRET)
        ? { ok: true as const, identity: null }
        : { ok: false as const, response: apiFailure(401, "Unauthorized") };
    }
    const signed = readSignedIdentity(req);
    if (!signed.ok) {
      if (signed.reason === "unavailable") {
        console.error(`API ${req.method} ${pathname}: identity signing key is missing`);
        return { ok: false as const, response: apiFailure(503, "Unable to verify permissions") };
      }
      return { ok: false as const, response: apiFailure(401, "Authentication required") };
    }
    if (!hasPermission(signed.identity.access, access)) {
      return {
        ok: false as const,
        response: apiFailure(
          403,
          signed.identity.access.role ? "Insufficient permissions" : "No role assigned"
        ),
      };
    }
    return { ok: true as const, identity: signed.identity };
  }

  const route = async (req: Request): Promise<Response> => {
    const pathname = new URL(req.url).pathname;

    const admission = admit(req, pathname);
    if (!admission.ok) return admission.response;
    const identity = admission.identity as IdentityFor<Access>;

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

      if (options.workload && admission.identity) {
        const lease = await acquireWorkloadLease(req, options.workload, {
          principal: admission.identity.userId,
        });
        if (!lease.ok) return workloadRejectionResponse(lease);
        leaseId = lease.leaseId;
      }

      let db: SupabaseClient | null = null;
      const result = await handler({
        req,
        identity,
        get db() {
          db ??= supabaseService();
          return db;
        },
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

  return Object.assign(route, { access });
}
