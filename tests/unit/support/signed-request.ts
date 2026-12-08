import { permissionsForRole, type AccessProfile, type AppRole } from "../../../lib/access-control";
import { setSignedIdentityHeaders } from "../../../lib/api/identity-signature";

export const TEST_SERVICE_ROLE_KEY = "test-service-role-key";
export const TEST_USER_ID = "00000000-0000-4000-8000-000000000001";

// A request as the proxy forwards it: identity headers signed for this method
// and path. Needs SUPABASE_SERVICE_ROLE_KEY = TEST_SERVICE_ROLE_KEY.
export function signedRequest(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    role?: AppRole | null;
    access?: AccessProfile;
    headers?: Record<string, string>;
    issuedAt?: number;
    userId?: string;
    email?: string;
  } = {}
) {
  const method = init.method ?? "GET";
  const role = init.role === undefined ? "operator" : init.role;
  const access: AccessProfile =
    init.access ?? {
      role,
      permissions: permissionsForRole(role ?? "viewer"),
    };
  const headers = new Headers(init.headers);
  const url = new URL(path, "https://stockpro.test");
  setSignedIdentityHeaders(
    headers,
    {
      userId: init.userId ?? TEST_USER_ID,
      email: init.email ?? "operator@stockpro.test",
      access,
    },
    { method, pathname: url.pathname },
    init.issuedAt
  );

  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
  }
  return new Request(url, { method, headers, body });
}
