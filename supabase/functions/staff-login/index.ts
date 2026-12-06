import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function getSecret(name: string): string {
  const raw = Deno.env.get(name);
  if (!raw) throw new Error(`Missing environment variable: ${name}`);
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.default === "string") return parsed.default;
  } catch { /* plain value fallback */ }
  return raw;
}

function roleMatches(selectedRole: string, profile: any, platformLogin: boolean) {
  if (selectedRole === "teacher") return profile.role === "teacher";
  if (selectedRole !== "admin") return false;
  if (platformLogin) return profile.role === "super_admin" && !profile.school_id;
  return profile.role === "admin" || profile.admin_level === "admin";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ success: false, message: "Method not allowed." }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    if (!supabaseUrl) throw new Error("Supabase URL is not configured.");
    const publishableKey = getSecret("TUPS_PUBLISHABLE_KEYS");
    const secretKey = getSecret("TUPS_SECRET_KEYS");
    const body = await req.json().catch(() => ({}));

    const action = typeof body.action === "string" ? body.action.trim() : "";
    const staffCode = typeof body.staff_code === "string" ? body.staff_code.trim().toUpperCase() : "";
    const schoolCode = typeof body.school_code === "string" ? body.school_code.trim().toUpperCase() : "";
    const selectedRole = typeof body.role === "string" ? body.role.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";

    if (!["verify_staff_code", "login"].includes(action)) {
      return jsonResponse({ success: false, message: "Invalid login action." }, 400);
    }
    if (!staffCode || !["teacher", "admin"].includes(selectedRole) ||
        (schoolCode && !/^[A-Z0-9][A-Z0-9_-]{2,19}$/.test(schoolCode))) {
      return jsonResponse({ success: false, message: "Enter a valid School Code, Staff Code and role." }, 400);
    }
    if (action === "login" && !password) {
      return jsonResponse({ success: false, message: "Password is required." }, 400);
    }

    const adminClient = createClient(supabaseUrl, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    let school: any = null;
    let platformLogin = !schoolCode;

    if (schoolCode) {
      const { data, error } = await adminClient.from("schools")
        .select("id, name, code, status").eq("code", schoolCode).maybeSingle();
      if (error) throw error;
      if (!data || data.status !== "active") {
        return jsonResponse({ success: false, message: "School Code, Staff Code or account is invalid." }, 401);
      }
      school = data;
      platformLogin = false;
    }

    let profileQuery = adminClient.from("user_profiles")
      .select("id, full_name, staff_code, role, admin_level, active, school_id")
      .eq("staff_code", staffCode)
      .eq("active", true);

    if (school) profileQuery = profileQuery.eq("school_id", school.id);
    else profileQuery = profileQuery.is("school_id", null).eq("role", "super_admin");

    const { data: profile, error: profileError } = await profileQuery.maybeSingle();
    if (profileError) {
      console.error("Staff profile lookup failed:", profileError.message);
      return jsonResponse({ success: false, message: "Unable to verify staff details." }, 500);
    }
    if (!profile || !roleMatches(selectedRole, profile, platformLogin)) {
      return jsonResponse({ success: false, message: "School Code, Staff Code or selected role is incorrect." }, 401);
    }

    if (action === "verify_staff_code") {
      return jsonResponse({
        success: true,
        message: "Staff Code verified.",
        staff: {
          id: profile.id, full_name: profile.full_name, staff_code: profile.staff_code,
          role: profile.role, admin_level: profile.admin_level || "none",
          school_id: profile.school_id || null, school_code: school?.code || null,
          school_name: school?.name || null, is_platform_super_admin: platformLogin,
          has_admin_access: profile.role === "super_admin" ||
            profile.role === "admin" || ["admin", "super_admin"].includes(profile.admin_level || "none"),
        },
      });
    }

    const { data: authUser, error: authUserError } = await adminClient.auth.admin.getUserById(profile.id);
    if (authUserError || !authUser.user?.email) {
      console.error("Auth user lookup failed:", authUserError?.message);
      return jsonResponse({ success: false, message: "Unable to verify staff login credentials." }, 500);
    }

    const publicClient = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: loginData, error: loginError } = await publicClient.auth.signInWithPassword({
      email: authUser.user.email, password,
    });
    if (loginError || !loginData.session) {
      return jsonResponse({ success: false, message: "Incorrect School Code, Staff Code or password." }, 401);
    }

    return jsonResponse({
      success: true,
      message: "Staff login successful.",
      session: loginData.session,
      staff: {
        id: profile.id, full_name: profile.full_name, staff_code: profile.staff_code,
        role: profile.role, admin_level: profile.admin_level || "none",
        school_id: profile.school_id || null, school_code: school?.code || null,
        school_name: school?.name || null, is_platform_super_admin: platformLogin,
        has_admin_access: profile.role === "super_admin" || profile.role === "admin" ||
          ["admin", "super_admin"].includes(profile.admin_level || "none"),
      },
    });
  } catch (error) {
    console.error("Staff login error:", error);
    return jsonResponse({ success: false, message: "The login service encountered an error." }, 500);
  }
});
