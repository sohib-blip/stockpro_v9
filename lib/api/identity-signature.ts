import { createHmac, timingSafeEqual } from "node:crypto";
import {
  normalizePermissions,
  PERMISSION_KEYS,
  ROLE_VALUES,
  type AccessProfile,
  type AppRole,
  type PermissionKey,
} from "../access-control";

// The proxy checks the session and permissions once, then hands the result to
// the route in these headers. The signature lets the route trust them: a
// request that skipped the proxy (matcher mistake, framework bypass) carries
// no valid signature, whatever identity headers it sends.
export const IDENTITY_HEADERS = {
  userId: "x-stockpro-user-id",
  email: "x-stockpro-user-email",
  role: "x-stockpro-user-role",
  permissions: "x-stockpro-user-permissions",
  issuedAt: "x-stockpro-identity-at",
  signature: "x-stockpro-identity-sig",
} as const;

// A signature only covers the request it was made for, and only briefly.
const MAX_AGE_MS = 2 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 30 * 1000;

export type SignedIdentity = {
  userId: string;
  email: string;
  role: string;
  access: AccessProfile;
};

type IdentityClaims = {
  userId: string;
  email: string;
  role: string;
  permissions: readonly PermissionKey[];
  method: string;
  pathname: string;
  issuedAt: number;
};

// Derived from the service-role key, which the proxy and every route already
// hold, so no extra secret has to be configured per environment.
function signingKey() {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) return null;
  return createHmac("sha256", serviceKey)
    .update("stockpro-api-identity-v1")
    .digest();
}

function sign(claims: IdentityClaims, key: Buffer) {
  return createHmac("sha256", key)
    .update(
      [
        "v1",
        claims.userId,
        claims.email,
        claims.role,
        claims.permissions.join(","),
        claims.method.toUpperCase(),
        claims.pathname,
        String(claims.issuedAt),
      ].join("\n")
    )
    .digest("base64url");
}

export function grantedPermissions(access: AccessProfile) {
  return PERMISSION_KEYS.filter((permission) => access.permissions[permission]);
}

// Proxy side: add the identity headers and their signature.
export function setSignedIdentityHeaders(
  headers: Headers,
  identity: { userId: string; email: string; access: AccessProfile },
  request: { method: string; pathname: string },
  now = Date.now()
) {
  const key = signingKey();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");

  const claims: IdentityClaims = {
    userId: identity.userId,
    email: identity.email,
    role: identity.access.role ?? "",
    permissions: grantedPermissions(identity.access),
    method: request.method,
    pathname: request.pathname,
    issuedAt: now,
  };

  headers.set(IDENTITY_HEADERS.userId, claims.userId);
  headers.set(IDENTITY_HEADERS.email, claims.email);
  headers.set(IDENTITY_HEADERS.role, claims.role);
  headers.set(IDENTITY_HEADERS.permissions, claims.permissions.join(","));
  headers.set(IDENTITY_HEADERS.issuedAt, String(claims.issuedAt));
  headers.set(IDENTITY_HEADERS.signature, sign(claims, key));
}

export type IdentityCheck =
  | { ok: true; identity: SignedIdentity }
  | { ok: false; reason: "unsigned" | "unavailable" };

// Route side: accept the identity headers only with a valid, fresh signature
// made for this method and path.
export function readSignedIdentity(req: Request, now = Date.now()): IdentityCheck {
  const key = signingKey();
  if (!key) return { ok: false, reason: "unavailable" };

  const header = (name: string) => req.headers.get(name)?.trim() ?? "";
  const userId = header(IDENTITY_HEADERS.userId);
  const email = header(IDENTITY_HEADERS.email);
  const role = header(IDENTITY_HEADERS.role);
  const permissionList = header(IDENTITY_HEADERS.permissions);
  const issuedAt = Number(header(IDENTITY_HEADERS.issuedAt));
  const signature = header(IDENTITY_HEADERS.signature);

  if (!userId || !email || !signature || !Number.isSafeInteger(issuedAt)) {
    return { ok: false, reason: "unsigned" };
  }
  if (issuedAt > now + MAX_CLOCK_SKEW_MS || now - issuedAt > MAX_AGE_MS) {
    return { ok: false, reason: "unsigned" };
  }

  const permissions = permissionList
    ? (permissionList.split(",") as PermissionKey[])
    : [];
  const expected = sign(
    {
      userId,
      email,
      role,
      permissions,
      method: req.method,
      pathname: new URL(req.url).pathname,
      issuedAt,
    },
    key
  );

  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    return { ok: false, reason: "unsigned" };
  }

  const appRole = (ROLE_VALUES as readonly string[]).includes(role)
    ? (role as AppRole)
    : null;
  const access: AccessProfile = {
    role: appRole,
    permissions: normalizePermissions(
      Object.fromEntries(permissions.map((permission) => [permission, true]))
    ),
  };
  // Same rule as getAccessProfile: only the admin role grants can_admin.
  access.permissions.can_admin = appRole === "admin";

  return { ok: true, identity: { userId, email, role, access } };
}
