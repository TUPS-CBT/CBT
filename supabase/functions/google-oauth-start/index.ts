
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — GOOGLE OAUTH START
   Version 1.0

   PURPOSE:
   - Authenticate the signed-in teacher.
   - Verify that the teacher account is active.
   - Generate a secure, single-use OAuth state.
   - Store only the SHA-256 hash of that state.
   - Return Google's OAuth authorisation URL.

   SECURITY:
   - Supabase JWT authentication required.
   - Active teachers only.
   - Google client secret never leaves the server.
   - Raw OAuth state is never stored in the database.
   ========================================================= */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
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

/* Read Supabase secrets.
   Supports plain strings and JSON-wrapped values. */

function getSecret(name: string): string {
  const raw = Deno.env.get(name);

  if (!raw) {
    throw new Error(`Missing server secret: ${name}`);
  }

  let value = raw;

  try {
    const parsed = JSON.parse(raw);

    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.default === "string"
    ) {
      value = parsed.default;
    }
  } catch {
    // Already a plain string.
  }

  if (!value || typeof value !== "string") {
    throw new Error(`Invalid server secret: ${name}`);
  }

  return value.trim();
}

/* Convert bytes to URL-safe Base64. */

function base64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/* SHA-256 hash for OAuth state storage. */

async function sha256(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    data
  );

  return base64Url(new Uint8Array(digest));
}

Deno.serve(async (req: Request) => {

  /* CORS */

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

    /* SUPABASE CONFIGURATION */

    const supabaseUrl = Deno.env.get("SUPABASE_URL");

    if (!supabaseUrl) {
      throw new Error("Supabase URL is not configured.");
    }

    const publishableKey = getSecret(
      "SUPABASE_PUBLISHABLE_KEYS"
    );

    const serviceRoleKey = getSecret(
      "SUPABASE_SECRET_KEYS"
    );

    /* GOOGLE CONFIGURATION */

    const googleClientId = getSecret(
      "GOOGLE_CLIENT_ID"
    );

    const googleRedirectUri = getSecret(
      "GOOGLE_REDIRECT_URI"
    );

    /* AUTHENTICATION */

    const authHeader = req.headers.get("Authorization");

    if (
      !authHeader ||
      !authHeader.startsWith("Bearer ")
    ) {
      return jsonResponse({
        success: false,
        message: "Authentication required. Please sign in.",
      }, 401);
    }

    const accessToken = authHeader.slice(7).trim();

    if (!accessToken) {
      return jsonResponse({
        success: false,
        message: "Invalid authentication token.",
      }, 401);
    }

    const authClient = createClient(
      supabaseUrl,
      publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    const {
      data: authData,
      error: authError,
    } = await authClient.auth.getUser(accessToken);

    if (authError || !authData?.user) {
      return jsonResponse({
        success: false,
        message: "Your login session is invalid or expired. Please sign in again.",
      }, 401);
    }

    const authenticatedUserId = authData.user.id;

    /* PRIVILEGED DATABASE CLIENT */

    const adminClient = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    /* VERIFY ACTIVE TEACHER */

    const {
      data: profile,
      error: profileError,
    } = await adminClient
      .from("user_profiles")
      .select("id, role, active")
      .eq("id", authenticatedUserId)
      .maybeSingle();

    if (
      profileError ||
      !profile ||
      profile.active !== true ||
      profile.role !== "teacher"
    ) {
      return jsonResponse({
        success: false,
        message: "Only active teacher accounts can connect a Google account.",
      }, 403);
    }

    /* GENERATE SECURE OAUTH STATE */

    const randomBytes = crypto.getRandomValues(
      new Uint8Array(32)
    );

    const state = base64Url(randomBytes);

    const stateHash = await sha256(state);

    const expiresAt = new Date(
      Date.now() + 10 * 60 * 1000
    ).toISOString();

    /* CLEAN UP EXPIRED STATES */

    const { error: cleanupError } = await adminClient
      .from("google_oauth_states")
      .delete()
      .lt("expires_at", new Date().toISOString());

    if (cleanupError) {
      console.error(
        "OAUTH STATE CLEANUP ERROR:",
        cleanupError
      );
    }

    /* STORE HASHED STATE */

    const {
      error: stateError,
    } = await adminClient
      .from("google_oauth_states")
      .insert({
        user_id: authenticatedUserId,
        state_hash: stateHash,
        expires_at: expiresAt,
      });

    if (stateError) {
      console.error(
        "OAUTH STATE STORAGE ERROR:",
        stateError
      );

      return jsonResponse({
        success: false,
        message: "Unable to begin Google account connection. Please try again.",
      }, 500);
    }

    /* BUILD GOOGLE AUTHORISATION URL */

    const scopes = [
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/forms.body.readonly",
    ];

    const googleUrl = new URL(
      "https://accounts.google.com/o/oauth2/v2/auth"
    );

    googleUrl.searchParams.set(
      "client_id",
      googleClientId
    );

    googleUrl.searchParams.set(
      "redirect_uri",
      googleRedirectUri
    );

    googleUrl.searchParams.set(
      "response_type",
      "code"
    );

    googleUrl.searchParams.set(
      "scope",
      scopes.join(" ")
    );

    googleUrl.searchParams.set(
      "state",
      state
    );

    googleUrl.searchParams.set(
      "access_type",
      "offline"
    );

    googleUrl.searchParams.set(
      "prompt",
      "consent"
    );

    googleUrl.searchParams.set(
      "include_granted_scopes",
      "true"
    );

    /* SUCCESS */

    return jsonResponse({
      success: true,
      message: "Google authorisation started successfully.",
      authorization_url: googleUrl.toString(),
      expires_in: 600,
    });

  } catch (error) {

    console.error(
      "GOOGLE OAUTH START ERROR:",
      error
    );

    return jsonResponse({
      success: false,
      message: "Unable to start Google account connection. Please contact the CBT administrator if the problem continues.",
    }, 500);
  }
});
