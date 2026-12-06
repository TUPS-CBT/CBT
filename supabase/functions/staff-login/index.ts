
import { createClient } from "npm:@supabase/supabase-js@2";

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

function getSecret(name: string): string {
  const raw = Deno.env.get(name);
  if (!raw) throw new Error(`Missing environment variable: ${name}`);

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.default) {
      return parsed.default;
    }
  } catch {
    // Accept a plain key if the environment value is not JSON.
  }

  return raw;
}

function roleMatches(selectedRole: string, profile: { role: string; admin_level?: string }) {
  if (selectedRole === "teacher") return profile.role === "teacher";
  if (selectedRole === "admin") {
    return ["admin", "super_admin"].includes(profile.role) ||
      ["admin", "super_admin"].includes(profile.admin_level || "none");
  }
  return false;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, message: "Method not allowed." }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const publishableKey = getSecret("SUPABASE_PUBLISHABLE_KEYS");
    const secretKey = getSecret("SUPABASE_SECRET_KEYS");

    if (!supabaseUrl) {
      throw new Error("Supabase URL is not configured.");
    }

    const body = await req.json();

    const action =
      typeof body.action === "string" ? body.action.trim() : "";

    const staffCode =
      typeof body.staff_code === "string"
        ? body.staff_code.trim()
        : "";

    const selectedRole =
      typeof body.role === "string"
        ? body.role.trim().toLowerCase()
        : "";

    const password =
      typeof body.password === "string" ? body.password : "";

    if (!["verify_staff_code", "login"].includes(action)) {
      return jsonResponse({
        success: false,
        message: "Invalid login action.",
      }, 400);
    }

    if (!staffCode || !["teacher", "admin"].includes(selectedRole)) {
      return jsonResponse({
        success: false,
        message: "Enter a valid Staff Code and select a role.",
      }, 400);
    }

    if (action === "login" && !password) {
      return jsonResponse({
        success: false,
        message: "Password is required.",
      }, 400);
    }

    const adminClient = createClient(supabaseUrl, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data: profile, error: profileError } = await adminClient
      .from("user_profiles")
      .select("id, full_name, staff_code, role, admin_level, active")
      .eq("staff_code", staffCode)
      .maybeSingle();

    if (profileError) {
      console.error("Staff profile lookup failed:", profileError.message);
      return jsonResponse({
        success: false,
        message: "Unable to verify staff details.",
      }, 500);
    }

    if (!profile || !profile.active) {
      return jsonResponse({
        success: false,
        message: "Invalid Staff Code, role or inactive account.",
      }, 401);
    }

    if (!roleMatches(selectedRole, profile)) {
      return jsonResponse({
        success: false,
        message: "The Staff Code does not match the selected role.",
      }, 403);
    }

    // First stage: verify identity before displaying the password form.
    if (action === "verify_staff_code") {
      return jsonResponse({
        success: true,
        message: "Staff Code verified.",
        staff: {
          id: profile.id,
          full_name: profile.full_name,
          staff_code: profile.staff_code,
          role: profile.role,
          admin_level: profile.admin_level || "none",
          has_admin_access: ["admin","super_admin"].includes(profile.role) || ["admin","super_admin"].includes(profile.admin_level || "none"),
        },
      });
    }

    // Second stage: resolve the email linked to this verified staff profile.
    const { data: authUser, error: authUserError } =
      await adminClient.auth.admin.getUserById(profile.id);

    if (authUserError || !authUser.user?.email) {
      console.error("Auth user lookup failed:", authUserError?.message);
      return jsonResponse({
        success: false,
        message: "Unable to verify staff login credentials.",
      }, 500);
    }

    // Authenticate with the normal Supabase password flow.
    const publicClient = createClient(supabaseUrl, publishableKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data: loginData, error: loginError } =
      await publicClient.auth.signInWithPassword({
        email: authUser.user.email,
        password,
      });

    if (loginError || !loginData.session) {
      return jsonResponse({
        success: false,
        message: "Incorrect Staff Code or password.",
      }, 401);
    }

    return jsonResponse({
      success: true,
      message: "Staff login successful.",
      session: loginData.session,
      staff: {
        id: profile.id,
        full_name: profile.full_name,
        staff_code: profile.staff_code,
        role: profile.role,
        admin_level: profile.admin_level || "none",
        has_admin_access: ["admin","super_admin"].includes(profile.role) || ["admin","super_admin"].includes(profile.admin_level || "none"),
      },
    });

  } catch (error) {
    console.error("Staff login error:", error);

    return jsonResponse({
      success: false,
      message: "The login service encountered an error.",
    }, 500);
  }
});
