
import { createClient } from "npm:@supabase/supabase-js@2";

/* =========================================================
   LBIS CBT — GOOGLE TOKEN REFRESH
   Version 1.0

   Verify JWT: ON

   Responsibilities:
   1. Authenticate the teacher through Supabase.
   2. Confirm the teacher account is active.
   3. Retrieve the encrypted Google refresh token.
   4. Decrypt it securely.
   5. Request a new Google access token.
   6. Encrypt and save the new access token.
   7. Never expose Google tokens to the frontend.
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
    // Secret is stored as a plain string.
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

function toBase64(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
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

async function encryptToken(
  token: string,
  encryptionKey: CryptoKey,
): Promise<{ ciphertext: string; nonce: string }> {
  const nonce = crypto.getRandomValues(
    new Uint8Array(12),
  );

  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce,
    },
    encryptionKey,
    new TextEncoder().encode(token),
  );

  return {
    ciphertext: toBase64(new Uint8Array(encrypted)),
    nonce: toBase64(nonce),
  };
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

    const googleClientId = getSecret("GOOGLE_CLIENT_ID");
    const googleClientSecret = getSecret("GOOGLE_CLIENT_SECRET");

    const encryptionKeyHex = getSecret(
      "GOOGLE_TOKEN_ENCRYPTION_KEY",
    );

    /* -----------------------------------------------------
       2. AUTHENTICATE THE TEACHER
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
       4. VERIFY TEACHER PROFILE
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
       5. GET STORED GOOGLE CONNECTION
    ----------------------------------------------------- */

    const { data: connection, error: connectionError } =
      await supabase
        .from("user_google_connections")
        .select(
          "id, refresh_token_ciphertext, refresh_token_nonce",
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

    if (
      !connection ||
      !connection.refresh_token_ciphertext ||
      !connection.refresh_token_nonce
    ) {
      return jsonResponse(
        {
          success: false,
          code: "GOOGLE_NOT_CONNECTED",
          message: "Connect your Google account before continuing.",
        },
        404,
      );
    }

    /* -----------------------------------------------------
       6. IMPORT ENCRYPTION KEY AND DECRYPT REFRESH TOKEN
    ----------------------------------------------------- */

    const encryptionKey = await crypto.subtle.importKey(
      "raw",
      fromHex(encryptionKeyHex),
      {
        name: "AES-GCM",
      },
      false,
      ["decrypt", "encrypt"],
    );

    const googleRefreshToken = await decryptToken(
      connection.refresh_token_ciphertext,
      connection.refresh_token_nonce,
      encryptionKey,
    );

    /* -----------------------------------------------------
       7. REQUEST NEW GOOGLE ACCESS TOKEN
    ----------------------------------------------------- */

    const refreshResponse = await fetch(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: googleClientId,
          client_secret: googleClientSecret,
          refresh_token: googleRefreshToken,
          grant_type: "refresh_token",
        }),
      },
    );

    const refreshData = await refreshResponse.json();

    if (!refreshResponse.ok || !refreshData.access_token) {
      console.error(
        "Google token refresh failed:",
        refreshData.error || "Unknown Google error",
      );

      if (refreshData.error === "invalid_grant") {
        return jsonResponse(
          {
            success: false,
            code: "GOOGLE_REAUTH_REQUIRED",
            message: "Google authorization has expired or been revoked. Reconnect your Google account.",
          },
          401,
        );
      }

      return jsonResponse(
        {
          success: false,
          code: "GOOGLE_REFRESH_FAILED",
          message: "Unable to refresh Google authorization.",
        },
        502,
      );
    }

    /* -----------------------------------------------------
       8. ENCRYPT NEW ACCESS TOKEN
    ----------------------------------------------------- */

    const encryptedAccessToken = await encryptToken(
      refreshData.access_token,
      encryptionKey,
    );

    const expiresIn = Number(refreshData.expires_in || 3600);

    const expiresAt = new Date(
      Date.now() + expiresIn * 1000,
    ).toISOString();

    /* -----------------------------------------------------
       9. SAVE UPDATED TOKEN
    ----------------------------------------------------- */

    const updateRecord: Record<string, unknown> = {
      access_token_ciphertext: encryptedAccessToken.ciphertext,
      access_token_nonce: encryptedAccessToken.nonce,
      token_expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    };

    // Google may occasionally rotate the refresh token.
    // If supplied, encrypt and save the replacement.
    if (refreshData.refresh_token) {
      const encryptedRefreshToken = await encryptToken(
        refreshData.refresh_token,
        encryptionKey,
      );

      updateRecord.refresh_token_ciphertext =
        encryptedRefreshToken.ciphertext;

      updateRecord.refresh_token_nonce =
        encryptedRefreshToken.nonce;
    }

    const { error: updateError } = await supabase
      .from("user_google_connections")
      .update(updateRecord)
      .eq("id", connection.id)
      .eq("user_id", user.id);

    if (updateError) {
      console.error(
        "Google token update failed:",
        updateError.message,
      );

      return jsonResponse(
        { success: false, message: "Unable to save refreshed Google authorization." },
        500,
      );
    }

    /* -----------------------------------------------------
       10. SUCCESS
    ----------------------------------------------------- */

    return jsonResponse({
      success: true,
      message: "Google authorization refreshed successfully.",
      expires_at: expiresAt,
    });

  } catch (error) {
    console.error(
      "Google refresh function error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        message: "An internal error occurred while refreshing Google authorization.",
      },
      500,
    );
  }
});
