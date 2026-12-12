
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — STAFF MANAGEMENT EDGE FUNCTION
   Version 2.0

   FUNCTION NAME: staff-management

   SUPER ADMIN:
   - Full staff management permissions.

   ADMIN:
   - Can manage Teacher accounts only.

   TEACHER:
   - No staff management permissions.

   SUPPORTED ACTIONS:
   create_staff
   list_staff
   get_staff
   update_staff_profile
   change_staff_role
   deactivate_staff
   reactivate_staff
   reset_staff_password
   ========================================================= */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const allowedRoles = [
  "teacher",
  "admin",
  "super_admin",
] as const;

type StaffRole = typeof allowedRoles[number];

const isValidEmail = (email: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

Deno.serve(async (req: Request) => {

  /* =======================================================
     1. REQUEST HANDLING
     ======================================================= */

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed." },
      405,
    );
  }

  try {

    /* =====================================================
       2. LOAD SUPABASE ENVIRONMENT VARIABLES
       ===================================================== */

    const supabaseUrl = Deno.env.get("SUPABASE_URL");

    const publishableKeysRaw =
      Deno.env.get("TUPS_PUBLISHABLE_KEYS");

    const secretKeysRaw =
      Deno.env.get("TUPS_SECRET_KEYS");

    if (
      !supabaseUrl ||
      !publishableKeysRaw ||
      !secretKeysRaw
    ) {
      console.error("Required Supabase environment variables are missing.");

      return jsonResponse(
        { error: "Server configuration is incomplete." },
        500,
      );
    }

    let publishableKeys: Record<string, string>;
    let secretKeys: Record<string, string>;

    try {
      publishableKeys = JSON.parse(publishableKeysRaw);
      secretKeys = JSON.parse(secretKeysRaw);
    } catch {
      console.error("Supabase key configuration could not be parsed.");

      return jsonResponse(
        { error: "Invalid Supabase key configuration." },
        500,
      );
    }

    const publishableKey = publishableKeys.default;
    const secretKey = secretKeys.default;

    if (!publishableKey || !secretKey) {
      return jsonResponse(
        { error: "Default Supabase API keys are unavailable." },
        500,
      );
    }

    /* =====================================================
       3. AUTHENTICATE REQUESTING USER
       ===================================================== */

    const authHeader = req.headers.get("Authorization");

    if (
      !authHeader ||
      !authHeader.startsWith("Bearer ")
    ) {
      return jsonResponse(
        { error: "Authentication required." },
        401,
      );
    }

    const accessToken = authHeader.substring(7).trim();

    if (!accessToken) {
      return jsonResponse(
        { error: "Authentication token is missing." },
        401,
      );
    }

    const authClient = createClient(
      supabaseUrl,
      publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );

    const {
      data: { user },
      error: authError,
    } = await authClient.auth.getUser(accessToken);

    if (authError || !user) {
      return jsonResponse(
        { error: "Invalid or expired authentication." },
        401,
      );
    }

    /* =====================================================
       4. CREATE PRIVILEGED SERVER CLIENT
       ===================================================== */

    // This secret key bypasses RLS.
    // It must never be exposed to the frontend.

    const adminClient = createClient(
      supabaseUrl,
      secretKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );

    /* =====================================================
       5. VERIFY CALLER PROFILE AND PERMISSIONS
       ===================================================== */

    const {
      data: callerProfile,
      error: callerError,
    } = await adminClient
      .from("user_profiles")
      .select("id, full_name, staff_code, role, admin_level, active, school_id")
      .eq("id", user.id)
      .maybeSingle();

    if (callerError) {
      console.error("Caller profile lookup failed:", callerError);

      return jsonResponse(
        { error: "Unable to verify staff permissions." },
        500,
      );
    }

    if (
      !callerProfile ||
      callerProfile.active !== true ||
      !((["super_admin", "admin"].includes(callerProfile.role)) || (["super_admin", "admin"].includes(callerProfile.admin_level || "none")) )
    ) {
      return jsonResponse(
        { error: "Active staff management permission required." },
        403,
      );
    }

    const callerRole = callerProfile.role as StaffRole;

    const isSuperAdmin = callerRole === "super_admin" && callerProfile.school_id === null;
    const isAdmin = !isSuperAdmin && !!callerProfile.school_id &&
      (callerRole === "admin" || callerProfile.admin_level === "admin");
    const schoolId = callerProfile.school_id || null;
    if (isAdmin) {
      const { data: callerSchool, error: callerSchoolError } = await adminClient
        .from("schools").select("id,status").eq("id", schoolId).maybeSingle();
      if (callerSchoolError) throw callerSchoolError;
      if (!callerSchool || callerSchool.status !== "active") {
        return jsonResponse({ error: "Your school workspace is unavailable or suspended." }, 403);
      }
    }

    /* =====================================================
       6. READ REQUEST BODY
       ===================================================== */

    let body: Record<string, unknown>;

    try {
      body = await req.json();
    } catch {
      return jsonResponse(
        { error: "Invalid JSON request body." },
        400,
      );
    }

    const action = cleanString(body.action);
    const targetId = cleanString(body.staff_id);

    /* =====================================================
       7. SHARED HELPER FUNCTIONS
       ===================================================== */

    async function getTargetProfile(staffId: string) {
      const { data, error } = await adminClient
        .from("user_profiles")
        .select(
          "id, full_name, staff_code, role, admin_level, active, school_id, created_at, updated_at",
        )
        .eq("id", staffId)
        .maybeSingle();

      if (!isSuperAdmin) {
        // School administrators may only resolve staff profiles in their own school.
        if (data && data.school_id !== schoolId) return null;
      }

      if (error) {
        console.error("Target profile lookup failed:", error);
        throw new Error("Unable to retrieve staff profile.");
      }

      return data;
    }

    async function getTargetAuthUser(staffId: string) {
      const { data, error } =
        await adminClient.auth.admin.getUserById(staffId);

      if (error || !data.user) {
        throw new Error(
          "Unable to retrieve staff authentication record.",
        );
      }

      return data.user;
    }

    function canManageTarget(
      target: { id: string; role: string; school_id?: string | null } | null,
    ) {
      if (!target) return false;

      if (isSuperAdmin) return true;
      return isAdmin && target.school_id === schoolId && target.role === "teacher";
    }

    async function recordActivity(
      activity: string,
      entityId: string,
      metadata: Record<string, unknown> = {},
    ) {
      const { error } = await adminClient
        .from("activity_logs")
        .insert({
          school_id: schoolId,
          actor_user_id: user.id,
          action: activity,
          entity_type: "user_profile",
          entity_id: entityId,
          metadata: {
            performed_by: callerProfile.full_name,
            performed_by_role: callerRole,
            ...metadata,
          },
        });

      if (error) {
        console.error(
          "Activity logging failed:",
          activity,
          error,
        );
      }
    }

    async function countActiveSuperAdmins() {
      const { count, error } = await adminClient
        .from("user_profiles")
        .select("id", {
          count: "exact",
          head: true,
        })
        .eq("active", true)
        .eq("role", "super_admin").is("school_id", null);

      if (error) {
        throw new Error(
          "Unable to verify active Super Admin count.",
        );
      }

      return count ?? 0;
    }

    /* =====================================================
       8. CREATE STAFF ACCOUNT
       ===================================================== */

    if (action === "create_staff") {

      const fullName = cleanString(body.full_name);
      const email = cleanString(body.email).toLowerCase();
      const staffCode = cleanString(body.staff_code).toUpperCase();
      const role = cleanString(body.role);

      const password =
        typeof body.password === "string"
          ? body.password
          : "";

      if (
        !fullName ||
        !email ||
        !staffCode ||
        !role ||
        !password
      ) {
        return jsonResponse(
          { error: "All staff fields are required." },
          400,
        );
      }

      if (!allowedRoles.includes(role as StaffRole)) {
        return jsonResponse(
          { error: "Invalid staff role." },
          400,
        );
      }

      if (staffCode === "TUPSADMIN" && role !== "super_admin") {
        return jsonResponse(
          { error: "TUPSADMIN is a reserved platform Super Admin staff code." },
          403,
        );
      }

      if (isAdmin && role !== "teacher") {
        return jsonResponse(
          { error: "Admins can create Teacher accounts only." },
          403,
        );
      }

      let targetSchoolId: string | null = null;
      if (role === "super_admin") {
        if (!isSuperAdmin) return jsonResponse({ error: "Only the TUPS platform Super Admin can create another platform Super Admin." }, 403);
      } else if (isAdmin) {
        targetSchoolId = schoolId;
      } else if (isSuperAdmin) {
        targetSchoolId = cleanString(body.school_id) || null;
        if (!targetSchoolId) return jsonResponse({ error: "Choose the school for this staff account." }, 400);
        const { data: targetSchool, error: targetSchoolError } = await adminClient
          .from("schools").select("id,status").eq("id", targetSchoolId).maybeSingle();
        if (targetSchoolError) throw targetSchoolError;
        if (!targetSchool || targetSchool.status !== "active") return jsonResponse({ error: "The selected school is unavailable." }, 404);
      } else {
        return jsonResponse({ error: "Staff management permission required." }, 403);
      }

      if (
        fullName.length > 120 ||
        email.length > 254 ||
        staffCode.length > 40
      ) {
        return jsonResponse(
          { error: "One or more fields exceed the permitted length." },
          400,
        );
      }

      if (!isValidEmail(email)) {
        return jsonResponse(
          { error: "Invalid email address." },
          400,
        );
      }

      if (password.length < 12) {
        return jsonResponse(
          { error: "Password must be at least 12 characters." },
          400,
        );
      }

      let existingCodeQuery = adminClient
        .from("user_profiles")
        .select("id")
        .eq("staff_code", staffCode);
      existingCodeQuery = targetSchoolId
        ? existingCodeQuery.eq("school_id", targetSchoolId)
        : existingCodeQuery.is("school_id", null);
      const { data: existingCode, error: codeError } = await existingCodeQuery.maybeSingle();

      if (codeError) {
        return jsonResponse(
          { error: "Unable to check staff code." },
          500,
        );
      }

      if (existingCode) {
        return jsonResponse(
          { error: "Staff code already exists." },
          409,
        );
      }

      const {
        data: createdAuth,
        error: createAuthError,
      } = await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });

      if (createAuthError || !createdAuth.user) {
        console.error(
          "Auth account creation failed:",
          createAuthError,
        );

        return jsonResponse(
          {
            error:
              "Unable to create account. The email may already be registered.",
          },
          400,
        );
      }

      const newUserId = createdAuth.user.id;

      const { error: profileError } = await adminClient
        .from("user_profiles")
        .insert({
          id: newUserId,
          school_id: targetSchoolId,
          full_name: fullName,
          staff_code: staffCode,
          role,
          active: true,
        });

      if (profileError) {
        console.error(
          "Profile creation failed:",
          profileError,
        );

        const { error: rollbackError } =
          await adminClient.auth.admin.deleteUser(newUserId);

        if (rollbackError) {
          console.error("Auth rollback failed:", rollbackError);
        }

        return jsonResponse(
          {
            error:
              "Profile creation failed. Auth account rollback was attempted.",
          },
          500,
        );
      }

      await recordActivity(
        "staff_created",
        newUserId,
        {
          full_name: fullName,
          email,
          staff_code: staffCode,
          role,
        },
      );

      return jsonResponse({
        success: true,
        message: "Staff account created successfully.",
        staff: {
          id: newUserId,
          full_name: fullName,
          email,
          staff_code: staffCode,
          role,
          active: true,
        },
      });
    }

    /* =====================================================
       9. LIST STAFF
       ===================================================== */

    if (action === "list_staff") {

      const requestedPage = Number(body.page ?? 1);
      const requestedLimit = Number(body.limit ?? 50);

      const page =
        Number.isInteger(requestedPage) && requestedPage > 0
          ? Math.min(requestedPage, 10000)
          : 1;

      const limit =
        Number.isInteger(requestedLimit) && requestedLimit > 0
          ? Math.min(requestedLimit, 100)
          : 50;

      const from = (page - 1) * limit;
      const to = from + limit - 1;

      let query = adminClient
        .from("user_profiles")
        .select(
          "id, full_name, staff_code, role, admin_level, active, school_id, created_at, updated_at",
          { count: "exact" },
        )
        .order("created_at", { ascending: false });

      if (!isSuperAdmin) query = query.eq("school_id", schoolId);

      // School administrators see only teachers in their own school.
      if (isAdmin) {
        query = query.eq("school_id", schoolId).eq("role", "teacher");
      } else if (isSuperAdmin && cleanString(body.school_id)) {
        // The platform Super Admin may narrow the staff list to the selected school workspace.
        query = query.eq("school_id", cleanString(body.school_id));
      }

      const {
        data: profiles,
        error,
        count,
      } = await query.range(from, to);

      if (error) {
        console.error("Staff listing failed:", error);

        return jsonResponse(
          { error: "Unable to retrieve staff records." },
          500,
        );
      }

      const staff = await Promise.all(
        (profiles ?? []).map(async (profile) => {

          const {
            data: authData,
            error: authUserError,
          } = await adminClient.auth.admin.getUserById(
            profile.id,
          );

          if (authUserError) {
            console.error(
              "Unable to retrieve staff email:",
              profile.id,
              authUserError,
            );
          }

          return {
            ...profile,
            email: authData?.user?.email ?? null,
          };
        }),
      );

      return jsonResponse({
        success: true,
        page,
        limit,
        total: count ?? 0,
        staff,
      });
    }

    /* =====================================================
       10. GET INDIVIDUAL STAFF RECORD
       ===================================================== */

    if (action === "get_staff") {

      if (!targetId) {
        return jsonResponse(
          { error: "Staff ID is required." },
          400,
        );
      }

      const profile = await getTargetProfile(targetId);

      if (!profile || !canManageTarget(profile)) {
        return jsonResponse(
          { error: "Staff record not found or permission denied." },
          404,
        );
      }

      const authUser = await getTargetAuthUser(targetId);

      return jsonResponse({
        success: true,
        staff: {
          ...profile,
          email: authUser.email ?? null,
          last_sign_in_at:
            authUser.last_sign_in_at ?? null,
        },
      });
    }

    /* =====================================================
       11. UPDATE STAFF PROFILE
       ===================================================== */

    if (action === "update_staff_profile") {

      if (!targetId) {
        return jsonResponse(
          { error: "Staff ID is required." },
          400,
        );
      }

      const target = await getTargetProfile(targetId);

      if (!target || !canManageTarget(target)) {
        return jsonResponse(
          { error: "Staff record not found or permission denied." },
          404,
        );
      }

      const isProtectedTupsAdmin =
        cleanString((target as { staff_code?: string }).staff_code).toUpperCase() === "TUPSADMIN" &&
        target.role === "super_admin" &&
        !target.school_id;
      if (isProtectedTupsAdmin && targetId !== user.id) {
        return jsonResponse(
          { error: "The protected TUPSADMIN account cannot be edited by another platform staff member." },
          403,
        );
      }

      const newName = body.full_name !== undefined
        ? cleanString(body.full_name)
        : undefined;

      const newCode = body.staff_code !== undefined
        ? cleanString(body.staff_code)
        : undefined;

      const newEmail = body.email !== undefined
        ? cleanString(body.email).toLowerCase()
        : undefined;

      if (isProtectedTupsAdmin && newCode !== undefined &&
          newCode.trim().toUpperCase() !== "TUPSADMIN") {
        return jsonResponse(
          { error: "The reserved TUPSADMIN staff code cannot be changed." },
          403,
        );
      }

      if (
        newName === "" ||
        newCode === "" ||
        newEmail === ""
      ) {
        return jsonResponse(
          { error: "Updated fields cannot be empty." },
          400,
        );
      }

      if (
        newName !== undefined && newName.length > 120 ||
        newCode !== undefined && newCode.length > 40 ||
        newEmail !== undefined && newEmail.length > 254
      ) {
        return jsonResponse(
          { error: "One or more fields exceed the permitted length." },
          400,
        );
      }

      if (
        newEmail !== undefined &&
        !isValidEmail(newEmail)
      ) {
        return jsonResponse(
          { error: "Invalid email address." },
          400,
        );
      }

      if (
        newName === undefined &&
        newCode === undefined &&
        newEmail === undefined
      ) {
        return jsonResponse(
          { error: "Provide at least one field to update." },
          400,
        );
      }

      if (
        newCode !== undefined &&
        newCode !== target.staff_code
      ) {
        let duplicateQuery = adminClient
          .from("user_profiles")
          .select("id")
          .eq("staff_code", newCode)
          .neq("id", targetId);
        duplicateQuery = target.school_id
          ? duplicateQuery.eq("school_id", target.school_id)
          : duplicateQuery.is("school_id", null);
        const { data: duplicate, error: duplicateError } = await duplicateQuery.maybeSingle();

        if (duplicateError) {
          return jsonResponse(
            { error: "Unable to verify staff code." },
            500,
          );
        }

        if (duplicate) {
          return jsonResponse(
            { error: "That staff code is already in use." },
            409,
          );
        }
      }

      const authUser = await getTargetAuthUser(targetId);
      const oldEmail = authUser.email ?? null;

      if (
        newEmail !== undefined &&
        newEmail !== oldEmail
      ) {
        const { error: emailError } =
          await adminClient.auth.admin.updateUserById(
            targetId,
            {
              email: newEmail,
              email_confirm: true,
            },
          );

        if (emailError) {
          console.error("Email update failed:", emailError);

          return jsonResponse(
            { error: "Unable to update staff email." },
            400,
          );
        }
      }

      const updates: Record<string, string> = {};

      if (newName !== undefined) {
        updates.full_name = newName;
      }

      if (newCode !== undefined) {
        updates.staff_code = newCode;
      }

      if (Object.keys(updates).length > 0) {

        const { error: updateError } = await adminClient
          .from("user_profiles")
          .update(updates)
          .eq("id", targetId);

        if (updateError) {
          console.error("Profile update failed:", updateError);

          // Attempt to restore the previous email.
          if (
            newEmail !== undefined &&
            newEmail !== oldEmail &&
            oldEmail
          ) {
            const { error: rollbackError } =
              await adminClient.auth.admin.updateUserById(
                targetId,
                {
                  email: oldEmail,
                  email_confirm: true,
                },
              );

            if (rollbackError) {
              console.error(
                "Email rollback failed:",
                rollbackError,
              );
            }
          }

          return jsonResponse(
            { error: "Unable to update staff profile." },
            500,
          );
        }
      }

      await recordActivity(
        "staff_profile_updated",
        targetId,
        {
          full_name_changed: newName !== undefined,
          staff_code_changed: newCode !== undefined,
          email_changed:
            newEmail !== undefined &&
            newEmail !== oldEmail,
        },
      );

      return jsonResponse({
        success: true,
        message: "Staff profile updated successfully.",
      });
    }

    /* =====================================================
       12. CHANGE STAFF ROLE
       ===================================================== */

    if (action === "change_staff_role") {

      if (!isSuperAdmin) {
        return jsonResponse(
          { error: "Only Super Admins can change staff roles." },
          403,
        );
      }

      if (!targetId) {
        return jsonResponse(
          { error: "Staff ID is required." },
          400,
        );
      }

      if (targetId === user.id) {
        return jsonResponse(
          { error: "You cannot change your own role." },
          403,
        );
      }

      const newRole = cleanString(body.role);

      if (!allowedRoles.includes(newRole as StaffRole)) {
        return jsonResponse(
          { error: "Invalid staff role." },
          400,
        );
      }

      const target = await getTargetProfile(targetId);

      if (!target) {
        return jsonResponse(
          { error: "Staff record not found." },
          404,
        );
      }
      if (target.school_id && newRole === "super_admin") {
        return jsonResponse({ error: "A school staff account cannot be promoted to platform Super Admin through this action." }, 403);
      }
      if (target.role === "super_admin" && newRole !== "super_admin") {
        return jsonResponse({ error: "Platform Super Admin role changes require a dedicated platform account workflow." }, 403);
      }

      if (
        (target.role === "super_admin" || target.admin_level === "super_admin") &&
        newRole !== "super_admin" &&
        target.active === true
      ) {
        const activeSuperAdmins =
          await countActiveSuperAdmins();

        if (activeSuperAdmins <= 1) {
          return jsonResponse(
            { error: "The last active Super Admin cannot be demoted." },
            409,
          );
        }
      }

      const { error: roleError } = await adminClient
        .from("user_profiles")
        .update({ role: newRole })
        .eq("id", targetId);

      if (roleError) {
        console.error("Role update failed:", roleError);

        return jsonResponse(
          { error: "Unable to change staff role." },
          500,
        );
      }

      await recordActivity(
        "staff_role_changed",
        targetId,
        {
          previous_role: target.role,
          new_role: newRole,
        },
      );

      return jsonResponse({
        success: true,
        message: "Staff role changed successfully.",
        previous_role: target.role,
        new_role: newRole,
      });
    }

    /* =====================================================
       13. SET OR REMOVE A TEACHER'S ADMIN ACCESS
       ===================================================== */

    if (action === "set_staff_admin_level") {
      if (!targetId || targetId === user.id) {
        return jsonResponse({ error: "Select another teacher. You cannot change your own administrative access." }, 400);
      }
      const target = await getTargetProfile(targetId);
      if (!target || target.role !== "teacher" || !canManageTarget(target)) {
        return jsonResponse({ error: "You are not authorised to manage this teacher in your school." }, 403);
      }
      const newLevel = cleanString(body.admin_level);
      if (!["none", "admin"].includes(newLevel)) {
        return jsonResponse({ error: "Select None or Admin. Platform Super Admin is a separate account role." }, 400);
      }
      const { error: updateError } = await adminClient
        .from("user_profiles")
        .update({ admin_level: newLevel })
        .eq("id", targetId);
      if (updateError) {
        console.error("Administrative access update failed:", updateError);
        return jsonResponse({ error: "Unable to update administrative access." }, 500);
      }
      await recordActivity("staff_admin_level_changed", targetId, {
        previous_admin_level: target.admin_level || "none",
        new_admin_level: newLevel,
        primary_role_preserved: target.role,
      });
      return jsonResponse({
        success: true,
        message: newLevel === "none" ? "Administrative access removed. Teacher access is unchanged." : "Administrative access updated. Teacher access is unchanged.",
        role: target.role,
        admin_level: newLevel,
      });
    }

    /* =====================================================
       13. DEACTIVATE STAFF
       ===================================================== */

    if (action === "deactivate_staff") {

      if (!targetId) {
        return jsonResponse(
          { error: "Staff ID is required." },
          400,
        );
      }

      if (targetId === user.id) {
        return jsonResponse(
          { error: "You cannot deactivate your own account." },
          403,
        );
      }

      const target = await getTargetProfile(targetId);

      if (!target || !canManageTarget(target)) {
        return jsonResponse(
          { error: "Staff record not found or permission denied." },
          404,
        );
      }

      if (
        cleanString((target as { staff_code?: string }).staff_code).toUpperCase() === "TUPSADMIN" &&
        target.role === "super_admin" &&
        !target.school_id
      ) {
        return jsonResponse(
          { error: "The protected TUPSADMIN account cannot be deactivated." },
          403,
        );
      }

      if (target.active !== true) {
        return jsonResponse(
          { error: "This staff account is already inactive." },
          409,
        );
      }

      if (target.role === "super_admin" || target.admin_level === "super_admin") {
        const activeSuperAdmins =
          await countActiveSuperAdmins();

        if (activeSuperAdmins <= 1) {
          return jsonResponse(
            { error: "The last active Super Admin cannot be deactivated." },
            409,
          );
        }
      }

      // Disable the staff profile first.
      const { error: profileError } = await adminClient
        .from("user_profiles")
        .update({ active: false })
        .eq("id", targetId);

      if (profileError) {
        console.error("Profile deactivation failed:", profileError);

        return jsonResponse(
          { error: "Unable to deactivate staff profile." },
          500,
        );
      }

      // Block future sign-ins and token refreshes.
      const { error: banError } =
        await adminClient.auth.admin.updateUserById(
          targetId,
          { ban_duration: "876000h" },
        );

      if (banError) {
        console.error("Auth ban failed:", banError);

        const { error: rollbackError } = await adminClient
          .from("user_profiles")
          .update({ active: true })
          .eq("id", targetId);

        if (rollbackError) {
          console.error(
            "Deactivation rollback failed:",
            rollbackError,
          );
        }

        return jsonResponse(
          { error: "Auth deactivation failed. Profile rollback was attempted." },
          500,
        );
      }

      await recordActivity(
        "staff_deactivated",
        targetId,
        {
          previous_role: target.role,
        },
      );

      return jsonResponse({
        success: true,
        message: "Staff account deactivated successfully.",
        note:
          "The profile is inactive and future sign-ins are blocked. Protected backend operations must also check the profile's active status.",
      });
    }

    /* =====================================================
       14. REACTIVATE STAFF
       ===================================================== */

    if (action === "reactivate_staff") {

      if (!targetId) {
        return jsonResponse(
          { error: "Staff ID is required." },
          400,
        );
      }

      const target = await getTargetProfile(targetId);

      if (!target || !canManageTarget(target)) {
        return jsonResponse(
          { error: "Staff record not found or permission denied." },
          404,
        );
      }

      if (target.active === true) {
        return jsonResponse(
          { error: "This staff account is already active." },
          409,
        );
      }

      // Remove the Auth ban.
      const { error: unbanError } =
        await adminClient.auth.admin.updateUserById(
          targetId,
          { ban_duration: "none" },
        );

      if (unbanError) {
        console.error("Auth reactivation failed:", unbanError);

        return jsonResponse(
          { error: "Unable to restore Auth account access." },
          500,
        );
      }

      const { error: activateError } = await adminClient
        .from("user_profiles")
        .update({ active: true })
        .eq("id", targetId);

      if (activateError) {
        console.error("Profile reactivation failed:", activateError);

        const { error: rollbackError } =
          await adminClient.auth.admin.updateUserById(
            targetId,
            { ban_duration: "876000h" },
          );

        if (rollbackError) {
          console.error(
            "Reactivation rollback failed:",
            rollbackError,
          );
        }

        return jsonResponse(
          { error: "Profile reactivation failed. Auth rollback was attempted." },
          500,
        );
      }

      await recordActivity(
        "staff_reactivated",
        targetId,
        {
          previous_role: target.role,
        },
      );

      return jsonResponse({
        success: true,
        message: "Staff account reactivated successfully.",
      });
    }

    /* =====================================================
       15. PERMANENTLY DELETE TEACHER ACCOUNT
       ===================================================== */

    if (action === "delete_staff") {
      if (!targetId) {
        return jsonResponse({ error: "Staff ID is required." }, 400);
      }
      if (targetId === user.id) {
        return jsonResponse({ error: "You cannot delete your own account." }, 403);
      }
      const target = await getTargetProfile(targetId);
      if (!target || target.role !== "teacher" || !canManageTarget(target)) {
        return jsonResponse({ error: "Teacher record not found or permission denied." }, 404);
      }

      // Keep historical examinations and their creator reference intact.
      const { count: authoredCount, error: authoredError } = await adminClient
        .from("examinations")
        .select("id", { count: "exact", head: true })
        .eq("created_by", targetId)
        .eq("school_id", target.school_id);
      if (authoredError) throw authoredError;
      if ((authoredCount || 0) > 0) {
        return jsonResponse({
          error: "This teacher has created examinations. Deactivate the account instead so examination ownership and audit history are preserved."
        }, 409);
      }

      await recordActivity("staff_deleted", targetId, {
        full_name: target.full_name,
        staff_code: target.staff_code,
        role: target.role,
      });

      const { error: deleteError } = await adminClient.auth.admin.deleteUser(targetId);
      if (deleteError) {
        console.error("Teacher Auth deletion failed:", deleteError);
        return jsonResponse({ error: "Unable to delete the teacher account." }, 500);
      }

      return jsonResponse({ success: true, message: "Teacher account permanently deleted." });
    }

    /* =====================================================
       15. RESET STAFF PASSWORD
       ===================================================== */

    if (action === "reset_staff_password") {

      if (!targetId) {
        return jsonResponse(
          { error: "Staff ID is required." },
          400,
        );
      }

      const newPassword =
        typeof body.new_password === "string"
          ? body.new_password
          : "";

      if (newPassword.length < 12) {
        return jsonResponse(
          { error: "New password must be at least 12 characters." },
          400,
        );
      }

      const target = await getTargetProfile(targetId);

      if (!target || !canManageTarget(target)) {
        return jsonResponse(
          { error: "Staff record not found or permission denied." },
          404,
        );
      }

      const isProtectedTupsAdminTarget =
        cleanString((target as { staff_code?: string }).staff_code).toUpperCase() === "TUPSADMIN" &&
        target.role === "super_admin" &&
        !target.school_id;
      const isTupsAdminActor =
        cleanString((callerProfile as { staff_code?: string }).staff_code).toUpperCase() === "TUPSADMIN" &&
        callerRole === "super_admin" &&
        !callerProfile.school_id;

      if (isProtectedTupsAdminTarget && !isTupsAdminActor) {
        return jsonResponse(
          { error: "Only TUPSADMIN may administer platform staff passwords. TUPSADMIN must change its own password using the current-password form." },
          403,
        );
      }

      if (
        target.role === "super_admin" &&
        !target.school_id &&
        !isProtectedTupsAdminTarget &&
        !isTupsAdminActor
      ) {
        return jsonResponse(
          { error: "Only TUPSADMIN can reset another platform staff member's password." },
          403,
        );
      }

      if (isSuperAdmin && target.school_id) {
        if (target.role !== "admin") {
          return jsonResponse(
            { error: "The platform password-reset action is limited to School Admin accounts." },
            403,
          );
        }
        if (cleanString(body.school_id) !== target.school_id) {
          return jsonResponse(
            { error: "The selected school does not match this School Admin account." },
            403,
          );
        }
      }

      if (target.active !== true) {
        return jsonResponse(
          { error: "Reactivate the staff account before resetting its password." },
          409,
        );
      }

      if (targetId === user.id) {
        return jsonResponse(
          { error: "Use the normal account password-change process for your own password." },
          403,
        );
      }

      const { error: passwordError } =
        await adminClient.auth.admin.updateUserById(
          targetId,
          { password: newPassword },
        );

      if (passwordError) {
        console.error("Password reset failed:", passwordError);

        return jsonResponse(
          { error: "Unable to reset staff password." },
          400,
        );
      }

      // Never write passwords to the activity log.
      await recordActivity(
        "staff_password_reset",
        targetId,
        {
          target_role: target.role,
        },
      );

      return jsonResponse({
        success: true,
        message: "Staff password reset successfully.",
      });
    }

    /* =====================================================
       16. UNKNOWN ACTION
       ===================================================== */

    return jsonResponse(
      {
        error: "Unsupported staff-management action.",
        supported_actions: [
          "create_staff",
          "list_staff",
          "get_staff",
          "update_staff_profile",
          "change_staff_role",
          "set_staff_admin_level",
          "deactivate_staff",
          "reactivate_staff",
          "reset_staff_password",
          "delete_staff",
        ],
      },
      400,
    );

  } catch (error) {

    console.error("Staff management function error:", error);

    return jsonResponse(
      { error: "An unexpected server error occurred." },
      500,
    );
  }
});
