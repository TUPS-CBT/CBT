
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — GOOGLE CONNECTION STATUS
   Version 1.0

   Verify JWT: ON

   Actions:
   - status: Check the teacher's Google connection.
   - disconnect: Revoke Google authorization and remove
                 the stored connection.

   Google tokens are never returned to the frontend.
========================================================= */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(
  data: Record<string, unknown>,
  status = 200,
) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

/* =========================================================
   SECRET HELPER
========================================================= */

function getSecret(name: string): string {
  const raw = Deno.env.get(name);

  if (!raw) {
    throw new Error(`Missing secret: ${name}`);
  }

  try {
    const parsed = JSON.parse(raw);

    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.default === "string"
    ) {
      return parsed.default;
    }
  } catch {
    // Plain string secret.
  }

  return raw;
}

/* =========================================================
   CRYPTO HELPERS
========================================================= */

function fromHex(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Invalid encryption key format.");
  }

  const result = new Uint8Array(32);

  for (let i = 0; i < 32; i++) {
    result[i] = parseInt(
      hex.substring(i * 2, i * 2 + 2),
      16,
    );
  }

  return result;
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

async function decryptToken(
  ciphertext: string,
  nonce: string,
  encryptionKey: CryptoKey,
): Promise<string> {
  const decrypted = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromBase64(nonce),
    },
    encryptionKey,
    fromBase64(ciphertext),
  );

  return new TextDecoder().decode(decrypted);
}

/* =========================================================
   MAIN HANDLER
========================================================= */

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, message: "Method not allowed." },
      405,
    );
  }

  try {
    /* -----------------------------------------------------
       1. LOAD SUPABASE CONFIGURATION
    ----------------------------------------------------- */

    const supabaseUrl = getSecret("SUPABASE_URL");
    const publishableKey = getSecret("SUPABASE_PUBLISHABLE_KEYS");
    const serviceRoleKey = getSecret("SUPABASE_SECRET_KEYS");

    /* -----------------------------------------------------
       2. AUTHENTICATE TEACHER
    ----------------------------------------------------- */

    const authorization = req.headers.get("Authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return jsonResponse(
        { success: false, message: "Authentication required." },
        401,
      );
    }

    const accessToken = authorization.substring(7).trim();

    if (!accessToken) {
      return jsonResponse(
        { success: false, message: "Invalid authentication token." },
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
        },
      },
    );

    const {
      data: { user },
      error: authError,
    } = await authClient.auth.getUser(accessToken);

    if (authError || !user) {
      return jsonResponse(
        { success: false, message: "Invalid or expired session." },
        401,
      );
    }

    /* -----------------------------------------------------
       3. INITIALIZE PRIVILEGED DATABASE CLIENT
    ----------------------------------------------------- */

    const supabase = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    /* -----------------------------------------------------
       4. VERIFY ACTIVE TEACHER PROFILE
    ----------------------------------------------------- */

    const { data: profile, error: profileError } =
      await supabase
        .from("user_profiles")
        .select("id, role, active")
        .eq("id", user.id)
        .maybeSingle();

    if (profileError) {
      console.error(
        "Profile lookup failed:",
        profileError.message,
      );

      return jsonResponse(
        { success: false, message: "Unable to verify teacher account." },
        500,
      );
    }

    if (
      !profile ||
      profile.active !== true ||
      profile.role !== "teacher"
    ) {
      return jsonResponse(
        { success: false, message: "Active teacher access required." },
        403,
      );
    }

    /* -----------------------------------------------------
       5. READ REQUEST ACTION
    ----------------------------------------------------- */

    let body: Record<string, unknown>;

    try {
      body = await req.json();
    } catch {
      return jsonResponse(
        { success: false, message: "Invalid request body." },
        400,
      );
    }

    const action = body.action;

    if (action !== "status" && action !== "disconnect") {
      return jsonResponse(
        {
          success: false,
          message: "Invalid action. Use status or disconnect.",
        },
        400,
      );
    }

    /* -----------------------------------------------------
       6. GET THIS TEACHER'S CONNECTION
    ----------------------------------------------------- */

    const { data: connection, error: connectionError } =
      await supabase
        .from("user_google_connections")
        .select(
          "id, google_email, google_sub, granted_scopes, connected_at, token_expires_at, refresh_token_ciphertext, refresh_token_nonce",
        )
        .eq("user_id", user.id)
        .maybeSingle();

    if (connectionError) {
      console.error(
        "Google connection lookup failed:",
        connectionError.message,
      );

      return jsonResponse(
        { success: false, message: "Unable to retrieve Google connection." },
        500,
      );
    }

    /* -----------------------------------------------------
       7. STATUS ACTION
    ----------------------------------------------------- */

    if (action === "status") {
      if (!connection) {
        return jsonResponse({
          success: true,
          connected: false,
          message: "No Google account is connected.",
        });
      }

      return jsonResponse({
        success: true,
        connected: true,
        google_email: connection.google_email,
        connected_at: connection.connected_at,
        token_expires_at: connection.token_expires_at,
        granted_scopes: connection.granted_scopes,
      });
    }

    /* -----------------------------------------------------
       8. DISCONNECT ACTION
    ----------------------------------------------------- */

    if (!connection) {
      return jsonResponse({
        success: true,
        connected: false,
        message: "No Google account is currently connected.",
      });
    }

    let revocationAttempted = false;
    let revocationSucceeded = false;

    /* -----------------------------------------------------
       9. DECRYPT REFRESH TOKEN AND REVOKE GOOGLE ACCESS
    ----------------------------------------------------- */

    if (
      connection.refresh_token_ciphertext &&
      connection.refresh_token_nonce
    ) {
      try {
        const encryptionKeyHex = getSecret(
          "GOOGLE_TOKEN_ENCRYPTION_KEY",
        );

        const encryptionKey = await crypto.subtle.importKey(
          "raw",
          fromHex(encryptionKeyHex),
          {
            name: "AES-GCM",
          },
          false,
          ["decrypt"],
        );

        const refreshToken = await decryptToken(
          connection.refresh_token_ciphertext,
          connection.refresh_token_nonce,
          encryptionKey,
        );

        revocationAttempted = true;

        const revokeResponse = await fetch(
          "https://oauth2.googleapis.com/revoke",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              token: refreshToken,
            }),
          },
        );

        revocationSucceeded = revokeResponse.ok;

        if (!revocationSucceeded) {
          console.error(
            "Google token revocation returned status:",
            revokeResponse.status,
          );
        }
      } catch (error) {
        console.error(
          "Google revocation attempt failed:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }

    /* -----------------------------------------------------
       10. REMOVE STORED CONNECTION

       Remove local credentials even if Google's revocation
       endpoint is unavailable. The frontend must no longer
       treat this account as connected.
    ----------------------------------------------------- */

    const { error: deleteError } = await supabase
      .from("user_google_connections")
      .delete()
      .eq("user_id", user.id);

    if (deleteError) {
      console.error(
        "Google connection deletion failed:",
        deleteError.message,
      );

      return jsonResponse(
        {
          success: false,
          message: "Unable to remove the stored Google connection.",
        },
        500,
      );
    }

    /* -----------------------------------------------------
       11. DISCONNECTION RESULT
    ----------------------------------------------------- */

    return jsonResponse({
      success: true,
      connected: false,
      message: "Google account disconnected from LBIS CBT.",
      revocation_attempted: revocationAttempted,
      google_revocation_confirmed: revocationSucceeded,
    });

  } catch (error) {
    console.error(
      "Google connection status error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        message: "An internal error occurred.",
      },
      500,
    );
  }
});
