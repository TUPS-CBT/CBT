
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ITERATIONS = 310000;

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

  if (!raw) {
    throw new Error(`Missing server secret: ${name}`);
  }

  const parsed = JSON.parse(raw);
  const value = parsed.default;

  if (typeof value !== "string" || !value) {
    throw new Error(`Invalid server secret: ${name}`);
  }

  return value;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPassword(
  password: string,
  salt: Uint8Array,
): Promise<string> {
  const passwordKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: ITERATIONS,
    },
    passwordKey,
    256,
  );

  return toHex(new Uint8Array(derivedBits));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return jsonResponse({
      success: false,
      message: "Method not allowed.",
    }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");

    if (!supabaseUrl) {
      throw new Error("Supabase URL is not configured.");
    }

    const publishableKey = getSecret("TUPS_PUBLISHABLE_KEYS");
    const serviceRoleKey = getSecret("TUPS_SECRET_KEYS");

    const authorization = req.headers.get("Authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return jsonResponse({
        success: false,
        message: "Administrator sign-in required.",
      }, 401);
    }

    // Verify the signed-in user.
    const authClient = createClient(
      supabaseUrl,
      publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    const { data: authData, error: authError } =
      await authClient.auth.getUser(
        authorization.slice(7),
      );

    if (authError || !authData.user) {
      return jsonResponse({
        success: false,
        message: "Your administrator session is invalid or expired.",
      }, 401);
    }

    // Use the service role only after authentication.
    const adminClient = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    // Confirm the caller's role and resolve the selected school context.
    const { data: profile, error: profileError } = await adminClient
      .from("user_profiles")
      .select("id, role, admin_level, active, school_id")
      .eq("id", authData.user.id)
      .single();

    if (profileError || !profile || profile.active !== true) {
      return jsonResponse({ success: false, message: "Active administrator access is required." }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const isPlatformSuperAdmin = profile.role === "super_admin" && profile.school_id === null;
    const isSchoolAdmin = !!profile.school_id &&
      (profile.role === "admin" || profile.admin_level === "admin");
    if (!isPlatformSuperAdmin && !isSchoolAdmin) {
      return jsonResponse({ success: false, message: "School administrator access is required." }, 403);
    }
    const requestedSchoolId = typeof body.school_id === "string" ? body.school_id.trim() : "";
    if (profile.school_id && requestedSchoolId && requestedSchoolId !== profile.school_id) {
      return jsonResponse({ success: false, message: "You cannot manage another school's examination password." }, 403);
    }
    const schoolId = profile.school_id || (isPlatformSuperAdmin ? requestedSchoolId : "");
    if (!schoolId) return jsonResponse({ success: false, message: "Select a school before resetting its examination password." }, 400);

    const { data: school, error: schoolError } = await adminClient
      .from("schools").select("id,status").eq("id", schoolId).maybeSingle();
    if (schoolError) throw schoolError;
    if (!school || school.status !== "active") {
      return jsonResponse({ success: false, message: "The selected school is unavailable or suspended." }, 403);
    }

    if (body.action !== "reset_global_password") {
      return jsonResponse({
        success: false,
        message: "Unknown examination password action.",
      }, 400);
    }

    const password =
      typeof body.new_password === "string"
        ? body.new_password
        : "";

    if (password.length < 8 || password.length > 128) {
      return jsonResponse({
        success: false,
        message: "Use a password between 8 and 128 characters.",
      }, 400);
    }

    // Generate a unique random salt for this password.
    const salt = crypto.getRandomValues(
      new Uint8Array(16),
    );

    // Hash the password on the server.
    const passwordHash = await hashPassword(
      password,
      salt,
    );

    // Store this school examination password.
    const { error: saveError } = await adminClient
      .from("exam_access_settings")
      .upsert({
        id: 1,
        school_id: schoolId,
        password_hash: passwordHash,
        password_salt: toHex(salt),
        hash_iterations: ITERATIONS,
        updated_at: new Date().toISOString(),
        updated_by: authData.user.id,
      }, {
        onConflict: "school_id",
      });

    if (saveError) {
      throw saveError;
    }

    return jsonResponse({
      success: true,
      message:
        "This school examination password has been reset. It applies only to this school examinations and subjects.",
    });

  } catch (error) {
    console.error("admin-exam-access error:", error);

    return jsonResponse({
      success: false,
      message: error instanceof Error
        ? error.message
        : "An unexpected server error occurred.",
    }, 500);
  }
});
