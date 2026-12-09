import { NextResponse } from "next/server";
import type { User } from "@supabase/supabase-js";
import { z } from "zod";
import {
  AppRole,
  normalizePermissions,
  permissionsForRole,
  ROLE_VALUES,
} from "@/lib/access-control";
import { supabaseService } from "@/lib/auth";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  saveSecurityAlertRecipient,
  securityAlertRecipientIds,
} from "@/lib/security-alert-recipients";
import { hiddenErrorMessage } from "@/lib/api-error";
import { readAllPages, rowsOrThrow } from "@/lib/supabase/read-all-pages";
import { siteLink } from "@/lib/site-url";

const roleSchema = z.enum(ROLE_VALUES);

const LAST_ADMIN_MESSAGE = "The last administrator cannot be removed";

// Supabase Auth messages are not shown as is: only the cases an admin can act
// on get their own text, the rest is logged.
function inviteErrorMessage(error: { code?: string } | null) {
  if (error?.code === "email_exists") {
    return "A user with this email address already exists";
  }
  if (error?.code === "over_email_send_rate_limit") {
    return "Too many invitation emails were sent. Try again later.";
  }
  return hiddenErrorMessage("API /api/admin/users invite failed:", error, "Unable to invite user");
}

const permissionsSchema = z.record(z.string(), z.boolean()).default({});

const updateSchema = z.object({
  user_id: z.string().uuid(),
  role: roleSchema,
  permissions: permissionsSchema,
  // IT contact for the security update alert (administrators only).
  security_alerts: z.boolean().optional(),
});

const inviteSchema = z.object({
  email: z.string().email(),
  role: roleSchema,
  permissions: permissionsSchema,
});

async function saveAccess(
  userId: string,
  role: AppRole,
  rawPermissions: Record<string, boolean>
) {
  const supabase = supabaseService();
  const permissions =
    role === "admin"
      ? permissionsForRole("admin")
      : normalizePermissions(rawPermissions);
  permissions.can_admin = role === "admin";

  const { data, error } = await supabase.rpc("save_user_access", {
    p_user_id: userId,
    p_role: role,
    p_permissions: permissions,
  });
  if (error) throw error;

  return normalizePermissions(data);
}

const INVITATION_CANCELLED_MESSAGE =
  "Access could not be saved, so the invitation was cancelled. Please try again.";

// Access could not be saved after the invitation: delete the account so nobody
// stays invited without access. Inviting an email that is still pending returns
// the existing account, so an account that was already used or already has a
// role is kept. Returns true when the account was deleted.
async function cancelInvitation(
  supabase: ReturnType<typeof supabaseService>,
  user: User
) {
  if (user.email_confirmed_at || user.last_sign_in_at) return false;
  try {
    const { data: roles, error } = await supabase
      .from("user_roles")
      .select("user_id")
      .eq("user_id", user.id)
      .limit(1);
    if (error) throw error;
    if (roles.length > 0) return false;

    const { error: deleteError } = await supabase.auth.admin.deleteUser(user.id);
    if (deleteError) throw deleteError;
    return true;
  } catch (error) {
    console.error("API /api/admin/users invitation could not be cancelled:", error);
    return false;
  }
}

// Supabase Auth lists users one numbered page at a time. Reading stops on an
// empty page, so a server-side page size below perPage cannot drop users.
const AUTH_USERS_PER_PAGE = 1000;
const AUTH_USERS_MAX_PAGES = 100;

async function listAllAuthUsers(supabase: ReturnType<typeof supabaseService>) {
  const users: User[] = [];
  for (let page = 1; page <= AUTH_USERS_MAX_PAGES; page += 1) {
    const { data, error } = await supabase.auth.admin.listUsers({
      page,
      perPage: AUTH_USERS_PER_PAGE,
    });
    if (error) throw error;
    if (data.users.length === 0) return users;
    users.push(...data.users);
  }
  throw new Error("Read stopped: too many pages");
}

// Every account with its role, permissions and IT alert flag, all pages read.
function loadUserDirectory(supabase: ReturnType<typeof supabaseService>) {
  return Promise.all([
    listAllAuthUsers(supabase),
    readAllPages((from, to) =>
      supabase
        .from("user_roles")
        .select("user_id,role")
        .order("user_id")
        .range(from, to)
        .then(rowsOrThrow)
    ),
    readAllPages((from, to) =>
      supabase
        .from("user_permissions")
        .select("*")
        .order("user_id")
        .range(from, to)
        .then(rowsOrThrow)
    ),
    securityAlertRecipientIds(supabase).catch(() => null),
  ]);
}

// Admin > User Access: every account with its role, permissions and IT-contact flag.
export const GET = apiRoute(
  { access: ["can_admin"], failure: "Unable to load users" },
  async ({ identity, db: supabase }) => {
    const [users, roles, permissions, itContacts] = await loadUserDirectory(supabase);

    const roleByUser = new Map(
      roles.map((row) => [row.user_id, row.role as AppRole])
    );
    const permissionsByUser = new Map(
      permissions.map((row) => [
        row.user_id,
        normalizePermissions(row),
      ])
    );

    return {
      ok: true,
      current_user_id: identity.userId,
      users: users.map((user) => ({
        id: user.id,
        email: user.email ?? "",
        created_at: user.created_at,
        last_sign_in_at: user.last_sign_in_at ?? null,
        role: roleByUser.get(user.id) ?? null,
        permissions: permissionsByUser.get(user.id) ?? null,
        security_alerts: itContacts?.has(user.id) ?? false,
      })),
      security_alerts_available: itContacts !== null,
    };
  }
);

// Admin > User Access: change an account's role and permissions.
export const PUT = apiRoute(
  {
    access: ["can_admin"],
    body: updateSchema,
    maxBytes: 16 * 1024,
    invalid: "Invalid role or permissions",
    failure: "Unable to save access",
  },
  async ({ body, identity, db }) => {
    try {
      const permissions = await saveAccess(
        body.user_id,
        body.role,
        body.permissions
      );
      await saveSecurityAlertRecipient(
        db,
        body.user_id,
        body.role,
        body.security_alerts,
        identity.email
      );
      return NextResponse.json({
        ok: true,
        role: body.role,
        permissions,
      });
    } catch (error) {
      // Raised on purpose by save_user_access: safe and useful to show.
      if ((error as { message?: unknown } | null)?.message === LAST_ADMIN_MESSAGE) {
        return apiFailure(409, LAST_ADMIN_MESSAGE);
      }
      throw error;
    }
  }
);

// Admin > User Access: invite someone by email with a role and permissions.
export const POST = apiRoute(
  {
    access: ["can_admin"],
    body: inviteSchema,
    maxBytes: 16 * 1024,
    invalid: "A valid email, role and permissions are required",
    failure: "Unable to invite user",
  },
  async ({ req, body, db: supabase }) => {
    const { data, error } = await supabase.auth.admin.inviteUserByEmail(
      body.email.trim().toLowerCase(),
      { redirectTo: siteLink("/set-password", req.url) }
    );

    if (error || !data.user) {
      return NextResponse.json(
        { ok: false, error: inviteErrorMessage(error) },
        { status: 400 }
      );
    }

    try {
      const permissions = await saveAccess(
        data.user.id,
        body.role,
        body.permissions
      );
      return NextResponse.json(
        { ok: true, user_id: data.user.id, permissions },
        { status: 201 }
      );
    } catch (saveError) {
      const message = hiddenErrorMessage(
        "API /api/admin/users failed:",
        saveError,
        "User invited but access could not be saved"
      );
      const cancelled = await cancelInvitation(supabase, data.user);
      return NextResponse.json(
        { ok: false, error: cancelled ? INVITATION_CANCELLED_MESSAGE : message },
        { status: 500 }
      );
    }
  }
);
